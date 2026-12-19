// Generates begin-launch.json, operations.json, stage-update.json, asset-fetch.json, download.json, cleanup.json,
// launch-rule.json and binary.json for the Swift and Kotlin tests.
// Run: bun packages/torq-native-core/tests/vectors/generate.ts
//
// Case format (all three files):
//   defaults: config, binaryKey, today, nowMs (epoch ms), freeBytes, embeddedBytecodeVersion, fonts
//   cases[]:  name, only? ("ios"), binaryKey?, today?, nowMs?, files? (update ids whose directory exists before),
//             framework? ("react-native"; the environment's framework, default "nitro-ui"),
//             stateFile (null: no file | { json } | { raw }), steps[],
//             expected { state, loaded, launchRan, files, missingFiles }
// Steps: beginLaunch (counted: false for a load with no screen), countLaunch, markHealthy, reportFailure (these return
// a boolean), and restart (a new store reads state.json, as a new process would). A step with saveFails: true runs with
// a writeState that throws an I/O error.
// An update id that stateFile names as current, previous or pending gets its main.hbc, unless the case lists it in omitFiles.
// Asset cases (stage-update.json and asset-fetch.json) also take:
//   binaryHeld ({ key: sha256 }: what the binary holds), assetFiles ({ name: base64 }: asset store files that exist before),
//   preFiles ({ path: text }: other files under the directory before), server ({ "/v1/bundles/<sha256>": response or
//   [responses used in turn] }, a response being { status, bodyBase64 } or { network: true }; anything else is a 404).
//   freeBytes (what `env.freeBytes` answers; the defaults' number is plenty), assetAges ({ name: ms }: how long before
//   nowMs each asset store file was modified; a negative number is a time after nowMs; a file with no entry was modified
//   at nowMs), delays ({ "/v1/bundles/<sha256>": ms }: the fake server waits this long before it answers that path),
//   delayAll (the same for every path not in delays).
//   Steps: fetchAssets (returns the answer), removeAsset (name), ageAsset (name, ageMs), writeAsset (name, base64),
//   readAssetFile (key; returns the file's text, or null). Expected: assetFiles (the asset store's names, none left
//   over as a temporary file), requests (the paths fetched, in order), requestsAnyOrder (the same, compared sorted: the
//   downloads of one step run four at a time), maxInFlight (the most requests open at once), assetMtimes ({ name: epoch
//   ms }), placements ({ id: the record's JSON }).
// download.json (the launch request and the bundle in native code) also takes, in `server`, keys of the form
//   "<METHOD> <path>" for what `env.fetchRequest` is asked: a response is { status, bodyBase64 | bodyLength (that many
//   bytes of "x") } or { network: true } or { timeout: true } (the request throws the timeout error), and
//   timeoutInBody: true serves the first half of the body, then throws the timeout error. `requests` then lists
//   "<METHOD> <path>" entries. Steps: downloadUpdate (manifest, signature, frameworkId, path, deadlineMs) and
//   fetchLaunch (path, body, deadlineMs); a fetchLaunch step may say returnsStatus and returnsBodyLength instead of
//   returnsJson, for a body too big to write out. Expected: requestBodies and requestContentTypes (one per request that
//   went through `fetchRequest`, "" when it had none), updatesDir (the names in updates/, none left over as `.tmp-`).
// The step writeFile (path, text) writes a file under the directory in the middle of a case.
// UUIDs handed out by the store are 00000000-0000-4000-8000-00000000000N, N counting from 1
// (a fresh state's installId takes the first one). A step's `returns` is checked against its return value.
import { canonicalAssetList, canonicalJson, canonicalManifest, generateKeyPair, sha256Hex, signManifest, type Manifest } from "torq-protocol";

const FW = "a".repeat(64);
const FW2 = "b".repeat(64);
const BINARY_KEY = "1.0.0/1/100";
const TODAY = "2026-12-03";
const NOW = 1796292000000; // 2026-12-03T10:00:00Z in epoch ms
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// Update ids used in states and manifests. Real ids are UUIDs; states may use any string.
const id = (n: number) => `0193a5c0-0000-7000-8000-${String(n).padStart(12, "0")}`;

const key = await generateKeyPair();
const otherKey = await generateKeyPair();
const config = {
  server: "https://torq.example.workers.dev",
  appId: "my-app",
  channel: "production",
  platform: "ios",
  binaryVersion: "1.0.0",
  publicKeys: [`${key.keyId}:${key.publicSpkiBase64}`],
};
const GIB = 1024 ** 3;
const HOUR = 60 * 60 * 1000;
const defaults = {
  config, binaryKey: BINARY_KEY, today: TODAY, nowMs: NOW, freeBytes: 10 * GIB, embeddedBytecodeVersion: 96, fonts: ["nitro_font_present"],
};

type Json = Record<string, any>;
const state = (o: Json = {}): Json => ({
  v: 1,
  installId: "install-1",
  binaryKey: BINARY_KEY,
  binaryFrameworkId: null,
  current: null,
  previous: null,
  pending: null,
  failed: [],
  rejected: [],
  events: [],
  lastActiveDay: null,
  ...o,
});
const cur = (n: number, confirmed: boolean, attempts = 0, frameworkId = FW) => ({ id: id(n), frameworkId, confirmed, attempts });
const ref = (n: number, frameworkId = FW) => ({ id: id(n), frameworkId });
const event = (n: number, type: string, updateId: string, reason?: string, day = TODAY): Json => ({
  id: uuid(n),
  type,
  updateId,
  ...(reason ? { reason } : {}),
  day,
});
const rej = (n: number, at = NOW) => ({ id: id(n), at });
const file = (n: number) => `updates/${id(n)}/main.hbc`;
const begin = { op: "beginLaunch" };
const headless = { op: "beginLaunch", counted: false };

interface Case {
  name: string;
  binaryKey?: string;
  today?: string;
  nowMs?: number;
  freeBytes?: number;
  files?: string[];
  omitFiles?: string[]; // update ids the state names whose main.hbc is left out
  only?: "ios" | "android"; // the case runs on this platform only
  framework?: string;
  binaryHeld?: Record<string, string>;
  assetFiles?: Record<string, string>;
  preFiles?: Record<string, string>;
  server?: Record<string, unknown>;
  assetAges?: Record<string, number>;
  delays?: Record<string, number>;
  delayAll?: number;
  stateFile: { json: Json } | { raw: string } | null;
  steps: Json[];
  expected: {
    state: Json;
    loaded: string | null;
    launchRan: boolean;
    files?: string[];
    missingFiles?: string[];
    assetFiles?: string[];
    requests?: string[];
    requestsAnyOrder?: string[];
    maxInFlight?: number;
    assetMtimes?: Record<string, number>;
    placements?: Record<string, Json | null>;
    requestBodies?: string[];
    requestContentTypes?: string[];
    updatesDir?: string[];
    files2?: Record<string, string>;
  };
}
const withState = (name: string, s: Json | null, steps: Json[], expected: Case["expected"], extra: Partial<Case> = {}): Case => ({
  name,
  stateFile: s === null ? null : { json: s },
  steps,
  expected,
  ...extra,
});

const oldEvents = Array.from({ length: 200 }, (_, i) => event(1000 + i, "active", "embedded"));
const oldFailed = Array.from({ length: 50 }, (_, i) => id(2000 + i));

const beginLaunch: Case[] = [
  withState(
    "the first launch of a process deletes the temporary bundle a dead process left in updates/",
    state({ current: cur(1, true) }),
    [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true, files: [id(1)], updatesDir: [id(1)] },
    { files: [id(1)], preFiles: { "updates/.tmp-0001": "partial bundle", "updates/.tmp-0002": "another" } },
  ),
  withState("fresh state: no state.json", null, [{ ...begin, returns: null }], {
    state: state({ installId: uuid(1) }), loaded: null, launchRan: true,
  }),
  withState("corrupt state.json is replaced and leftover updates are deleted", null, [{ ...begin, returns: null }], {
    state: state({ installId: uuid(1) }), loaded: null, launchRan: true, missingFiles: [id(1)],
  }, { stateFile: { raw: "{not json" }, files: [id(1)] }),
  withState("unknown state version is replaced", state({ v: 2 }), [{ ...begin, returns: null }], {
    state: state({ installId: uuid(1) }), loaded: null, launchRan: true,
  }),
  withState("binary change wipes updates, keeps installId, events and lastActiveDay",
    state({
      binaryKey: "0.9.0/1/50", binaryFrameworkId: FW, current: cur(1, true), previous: ref(0), pending: ref(2),
      failed: [id(9)], events: [event(500, "active", "embedded", undefined, "2026-12-02")], lastActiveDay: "2026-12-02",
    }),
    [{ ...begin, returns: null }],
    {
      state: state({ events: [event(500, "active", "embedded", undefined, "2026-12-02")], lastActiveDay: "2026-12-02" }),
      loaded: null, launchRan: true, missingFiles: [id(0), id(1), id(2)],
    }, { files: [id(0), id(1), id(2)] }),
  withState("binary change clears rejected as well as failed",
    state({ binaryKey: "0.9.0/1/50", failed: [id(9)], rejected: [rej(8)] }),
    [{ ...begin, returns: null }],
    { state: state(), loaded: null, launchRan: true }),
  withState("binary change clears the install report",
    state({ binaryKey: "0.9.0/1/50", current: cur(1, true), installReport: "{\"releaseId\":null}" }),
    [{ ...begin, returns: null }, { op: "getInstallReport", returns: "" }],
    { state: state(), loaded: null, launchRan: true }),
  withState("same binary keeps the install report across a launch",
    state({ installReport: "{\"releaseId\":null}" }),
    [{ ...begin, returns: null }, { op: "getInstallReport", returns: "{\"releaseId\":null}" }],
    { state: state({ installReport: "{\"releaseId\":null}" }), loaded: null, launchRan: true }),
  withState("same binary keeps rejected across a launch",
    state({ rejected: [rej(8)], failed: [id(9)] }),
    [{ ...begin, returns: null }],
    { state: state({ rejected: [rej(8)], failed: [id(9)] }), loaded: null, launchRan: true }),
  withState("a state file from before rejected existed reads as empty and is rewritten with it",
    (() => { const old = state(); delete old.rejected; return old; })(),
    [{ ...begin, returns: null }],
    { state: state(), loaded: null, launchRan: true }),
  withState("a current update whose file is gone falls back to the embedded bundle, unreported and not failed",
    state({ current: cur(1, true) }), [{ ...begin, returns: null }],
    { state: state(), loaded: null, launchRan: true },
    { omitFiles: [id(1)] }),
  withState("a current update whose file is gone falls back to a previous update that has its file",
    state({ current: cur(2, true), previous: ref(1) }), [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, true, 0) }), loaded: id(1), launchRan: true },
    { omitFiles: [id(2)] }),
  withState("a current update and a previous update with no files fall back to the embedded bundle",
    state({ current: cur(2, false, 0), previous: ref(1), failed: [id(9)] }), [{ ...begin, returns: null }],
    { state: state({ failed: [id(9)] }), loaded: null, launchRan: true },
    { omitFiles: [id(1), id(2)] }),
  withState("a promoted pending update whose file is gone is dropped, the confirmed one before it runs",
    state({ current: cur(1, true), pending: ref(2) }), [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, true, 0) }), loaded: id(1), launchRan: true },
    { omitFiles: [id(2)] }),
  withState("an attempted, unconfirmed current whose file is gone fails (not_marked), then falls back to previous",
    state({ current: cur(2, false, 1), previous: ref(1) }), [{ ...begin, returns: file(1) }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "not_marked")] }),
      loaded: id(1), launchRan: true,
    },
    { omitFiles: [id(2)] }),
  withState("an attempted, unconfirmed current whose file is gone and no previous: failed, embedded bundle",
    state({ current: cur(2, false, 1) }), [{ ...begin, returns: null }],
    { state: state({ failed: [id(2)], events: [event(1, "failed", id(2), "not_marked")] }), loaded: null, launchRan: true },
    { omitFiles: [id(2)] }),
  withState("same binary, confirmed current: loads it, attempts unchanged",
    state({ current: cur(1, true) }), [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true }),
  withState("pending is promoted over a confirmed current, which becomes previous",
    state({ current: cur(1, true), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(1) }), loaded: id(2), launchRan: true }),
  withState("pending is promoted over an unconfirmed current, previous stays",
    state({ current: cur(1, false, 0), previous: ref(0), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(0) }), loaded: id(2), launchRan: true }),
  withState("pending over an unconfirmed current that already ran once: the current fails (not_marked) first, previous stays",
    state({ current: cur(1, false, 1), previous: ref(0), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    {
      state: state({
        current: cur(2, false, 1), previous: ref(0), failed: [id(1)], events: [event(1, "failed", id(1), "not_marked")],
      }),
      loaded: id(2), launchRan: true,
    }),
  withState("pending over an unconfirmed current that already ran once, with no previous: it fails, the pending runs",
    state({ current: cur(1, false, 1), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    {
      state: state({ current: cur(2, false, 1), failed: [id(1)], events: [event(1, "failed", id(1), "not_marked")] }),
      loaded: id(2), launchRan: true,
    }),
  withState("pending over an unconfirmed current that ran once, in a launch with no screen: it fails, nothing is counted",
    state({ current: cur(1, false, 1), previous: ref(0), pending: ref(2) }), [{ ...headless, returns: file(2) }],
    {
      state: state({
        current: cur(2, false, 0), previous: ref(0), failed: [id(1)], events: [event(1, "failed", id(1), "not_marked")],
      }),
      loaded: id(2), launchRan: true,
    }),
  withState("pending over an unconfirmed current that never ran (attempts 0): nothing fails",
    state({ current: cur(1, false, 0), previous: ref(0), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(0) }), loaded: id(2), launchRan: true }),
  // A save that fails at launch: the attempt is not on disk, so an unconfirmed update is not loaded.
  withState("a launch whose save fails does not load a promoted pending update: the confirmed one before it runs",
    state({ current: cur(1, true), pending: ref(2) }), [{ ...begin, saveFails: true, returns: file(1) }],
    { state: state({ current: cur(1, true), pending: ref(2) }), loaded: id(1), launchRan: true }),
  withState("a launch whose save fails does not load a promoted pending update: no confirmed one, the embedded bundle",
    state({ pending: ref(2) }), [{ ...begin, saveFails: true, returns: null }],
    { state: state({ pending: ref(2) }), loaded: null, launchRan: true }),
  withState("a launch whose save fails does not load an unconfirmed current: the previous one runs, nothing fails",
    state({ current: cur(2, false, 0), previous: ref(1) }), [{ ...begin, saveFails: true, returns: file(1) }],
    { state: state({ current: cur(2, false, 0), previous: ref(1) }), loaded: id(1), launchRan: true }),
  withState("a headless launch whose save fails also falls back: the previous one runs, and a later countLaunch counts nothing",
    state({ current: cur(2, false, 0), previous: ref(1) }),
    [{ ...headless, saveFails: true, returns: file(1) }, { op: "countLaunch", returns: true }],
    { state: state({ current: cur(2, false, 0), previous: ref(1) }), loaded: id(1), launchRan: true }),
  withState("a launch whose save fails falls back to the embedded bundle when the previous one has no file",
    state({ current: cur(2, false, 0), previous: ref(1) }), [{ ...begin, saveFails: true, returns: null }],
    { state: state({ current: cur(2, false, 0), previous: ref(1) }), loaded: null, launchRan: true },
    { omitFiles: [id(1)] }),
  withState("a launch whose save fails still loads a confirmed current",
    state({ current: cur(1, true) }), [{ ...begin, saveFails: true, returns: file(1) }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true }),
  withState("after a launch whose save fails, a healthy mark confirms the fallback, not the update that did not run",
    state({ current: cur(1, true), pending: ref(2) }),
    [
      { ...begin, saveFails: true, returns: file(1) },
      { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true },
    ],
    { state: state({ binaryFrameworkId: FW, current: cur(1, true) }), loaded: id(1), launchRan: true }),
  withState("pending is promoted with no current",
    state({ pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1) }), loaded: id(2), launchRan: true }),
  withState("unconfirmed current with attempts 0: attempts becomes 1",
    state({ current: cur(1, false, 0) }), [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, false, 1) }), loaded: id(1), launchRan: true }),
  withState("unconfirmed with attempts 1 rolls back to previous (not_marked)",
    state({ current: cur(2, false, 1), previous: ref(1) }), [{ ...begin, returns: file(1) }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "not_marked")] }),
      loaded: id(1), launchRan: true,
    }),
  withState("unconfirmed with attempts 1 and no previous rolls back to embedded (not_marked)",
    state({ current: cur(2, false, 1) }), [{ ...begin, returns: null }],
    {
      state: state({ failed: [id(2)], events: [event(1, "failed", id(2), "not_marked")] }),
      loaded: null, launchRan: true,
    }),
  withState("framework id mismatch with the binary fails the update (incompatible)",
    state({ binaryFrameworkId: FW2, current: cur(1, true, 0, FW) }), [{ ...begin, returns: null }],
    {
      state: state({ binaryFrameworkId: FW2, failed: [id(1)], events: [event(1, "failed", id(1), "incompatible")] }),
      loaded: null, launchRan: true,
    }),
  withState("framework id mismatch rolls back to a previous that matches",
    state({ binaryFrameworkId: FW2, current: cur(2, true, 0, FW), previous: ref(1, FW2) }), [{ ...begin, returns: file(1) }],
    {
      state: state({
        binaryFrameworkId: FW2, current: cur(1, true, 0, FW2), failed: [id(2)],
        events: [event(1, "failed", id(2), "incompatible")],
      }),
      loaded: id(1), launchRan: true,
    }),
  withState("event cap: 200 events, the oldest is dropped",
    state({ current: cur(2, false, 1), events: oldEvents }), [{ ...begin, returns: null }],
    {
      state: state({ failed: [id(2)], events: [...oldEvents.slice(1), event(1, "failed", id(2), "not_marked")] }),
      loaded: null, launchRan: true,
    }),
  withState("failed cap: 50 ids, the oldest is dropped",
    state({ current: cur(2, false, 1), failed: oldFailed }), [{ ...begin, returns: null }],
    {
      state: state({ failed: [...oldFailed.slice(1), id(2)], events: [event(1, "failed", id(2), "not_marked")] }),
      loaded: null, launchRan: true,
    }),
  withState("loaded is in memory only: it never appears in state.json",
    state({ pending: ref(3) }), [{ ...begin, returns: file(3) }],
    { state: state({ current: cur(3, false, 1) }), loaded: id(3), launchRan: true }),

  // R9: a load that shows no screen is not an attempt, and it neither fails nor confirms an update.
  withState("headless launch, then a UI launch: only the UI launch is an attempt",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1) }), loaded: id(2), launchRan: true }),
  withState("a headless launch does not touch an unconfirmed update's attempts",
    state({ current: cur(1, false, 0) }), [{ ...headless, returns: file(1) }],
    { state: state({ current: cur(1, false, 0) }), loaded: id(1), launchRan: true }),
  withState("two headless launches count nothing and fail nothing",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { ...headless, returns: file(2) }],
    { state: state({ current: cur(2, false, 0) }), loaded: id(2), launchRan: true }),
  withState("a headless launch that crashes leaves no attempt, so the next UI launch does not fail the update",
    state({ current: cur(2, false, 0), previous: ref(1) }),
    [{ ...headless, returns: file(2) }, { ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(1) }), loaded: id(2), launchRan: true }),
  withState("a UI launch that never confirmed still fails the update at the next launch, headless or not",
    state({ current: cur(2, false, 1), previous: ref(1) }), [{ ...headless, returns: file(1) }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "not_marked")] }),
      loaded: id(1), launchRan: true,
    }),
  withState("markHealthy during an uncounted load does nothing, not even the framework id",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW, returns: false }],
    { state: state({ current: cur(2, false, 0) }), loaded: id(2), launchRan: true }),
  withState("markHealthy during an uncounted load does nothing when the ids differ",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { op: "markHealthy", ranUpdateId: null, frameworkId: FW, returns: false }],
    { state: state({ current: cur(2, false, 0) }), loaded: id(2), launchRan: true }),
  withState("reportFailure during an uncounted load does nothing",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { op: "reportFailure", reason: "js_error", returns: false }],
    { state: state({ current: cur(2, false, 0) }), loaded: id(2), launchRan: true }),
  withState("countLaunch makes the load counted: the attempt is added once",
    state({ pending: ref(2) }),
    [
      { ...headless, returns: file(2) },
      { op: "countLaunch", returns: true },
      { op: "countLaunch", returns: false },
    ],
    { state: state({ current: cur(2, false, 1) }), loaded: id(2), launchRan: true }),
  withState("after countLaunch, markHealthy confirms the update",
    state({ pending: ref(2) }),
    [
      { ...headless, returns: file(2) },
      { op: "countLaunch", returns: true },
      { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW, returns: true },
    ],
    {
      state: state({ binaryFrameworkId: FW, current: cur(2, true, 0), events: [event(1, "applied", id(2))] }),
      loaded: id(2), launchRan: true,
    }),
  withState("after countLaunch, reportFailure fails the update",
    state({ current: cur(2, false, 0), previous: ref(1) }),
    [
      { ...headless, returns: file(2) },
      { op: "countLaunch", returns: true },
      { op: "reportFailure", reason: "js_error", returns: true },
    ],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "js_error")] }),
      loaded: id(2), launchRan: true,
    }),
  withState("countLaunch in a counted load does nothing",
    state({ pending: ref(2) }),
    [{ ...begin, returns: file(2) }, { op: "countLaunch", returns: false }],
    { state: state({ current: cur(2, false, 1) }), loaded: id(2), launchRan: true }),
  withState("countLaunch on a confirmed update adds no attempt",
    state({ current: cur(1, true) }),
    [{ ...headless, returns: file(1) }, { op: "countLaunch", returns: true }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true }),
  withState("countLaunch on the embedded bundle changes nothing",
    state(), [{ ...headless, returns: null }, { op: "countLaunch", returns: true }],
    { state: state(), loaded: null, launchRan: true }),
  // A failed save: the call says so, and the next launch finds the old file.
  withState("reportFailure whose save fails returns false, and the next counted launch fails the update (not_marked)",
    state({ current: cur(2, false, 0), previous: ref(1) }),
    [
      { ...begin, returns: file(2) },
      { op: "reportFailure", reason: "js_error", saveFails: true, returns: false },
      { op: "restart" },
      { ...begin, returns: file(1) },
    ],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(2, "failed", id(2), "not_marked")] }),
      loaded: id(1), launchRan: true,
    }),
  withState("reportFailure whose save works returns true",
    state({ current: cur(2, false, 0), previous: ref(1) }),
    [{ ...begin, returns: file(2) }, { op: "reportFailure", reason: "load_error", returns: true }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "load_error")] }),
      loaded: id(2), launchRan: true,
    }),
  withState("reportFailure with no loaded update returns false",
    state(), [{ ...begin, returns: null }, { op: "reportFailure", reason: "js_error", returns: false }],
    { state: state(), loaded: null, launchRan: true }),
  withState("markHealthy whose save fails returns false",
    state({ pending: ref(2) }),
    [
      { ...begin, returns: file(2) },
      { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW, saveFails: true, returns: false },
    ],
    { state: state({ current: cur(2, false, 1) }), loaded: id(2), launchRan: true }),
];

// A pending update, promoted by beginLaunch, with a confirmed current to fall back to.
const promoted = state({ current: cur(1, true), pending: ref(2) });

const operations: Case[] = [
  withState("stageUpdate with the current id clears pending and writes nothing",
    state({ current: cur(1, true), pending: ref(2) }),
    [{ op: "stageUpdate", manifest: JSON.stringify({ id: id(1) }), signature: "", bundleBase64: "", frameworkId: FW, returns: "" }],
    { state: state({ current: cur(1, true) }), loaded: null, launchRan: false, missingFiles: [id(1)] }),
  withState("rejectUpdate on the pending id rejects it: failed and pending stay as they were",
    state({ current: cur(1, true), pending: ref(2) }),
    [{ op: "rejectUpdate", manifest: JSON.stringify({ id: id(2), frameworkId: FW2 }), reason: "incompatible" }],
    {
      state: state({ current: cur(1, true), pending: ref(2), rejected: [rej(2)], events: [event(1, "failed", id(2), "incompatible")] }),
      loaded: null, launchRan: false,
    }),
  withState("rejectUpdate on the current id does nothing",
    state({ current: cur(1, true) }),
    [{ op: "rejectUpdate", manifest: JSON.stringify({ id: id(1) }), reason: "incompatible" }],
    { state: state({ current: cur(1, true) }), loaded: null, launchRan: false }),
  withState("rejectUpdate on an unparseable manifest does nothing",
    state({ current: cur(1, true) }),
    [{ op: "rejectUpdate", manifest: "not json", reason: "incompatible" }],
    { state: state({ current: cur(1, true) }), loaded: null, launchRan: false }),
  withState("markHealthy without beginLaunch queues hook_not_run for embedded",
    state({ current: cur(1, false, 0) }),
    [{ op: "markHealthy", ranUpdateId: null, frameworkId: FW }],
    {
      state: state({ binaryFrameworkId: FW, current: cur(1, false, 0), events: [event(1, "hook_not_run", "embedded")] }),
      loaded: null, launchRan: false,
    }),
  withState("markHealthy confirms the update, queues applied, deletes unused updates",
    promoted,
    [{ ...begin, returns: file(2) }, { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW }],
    {
      state: state({
        binaryFrameworkId: FW, current: cur(2, true, 0), previous: ref(1), events: [event(1, "applied", id(2))],
      }),
      loaded: id(2), launchRan: true, files: [id(1), id(2)], missingFiles: [id(7)],
    }, { files: [id(1), id(2), id(7)] }),
  withState("markHealthy on the embedded bundle only stores the framework id",
    state(), [{ ...begin, returns: null }, { op: "markHealthy", ranUpdateId: null, frameworkId: FW }],
    { state: state({ binaryFrameworkId: FW }), loaded: null, launchRan: true }),
  withState("markHealthy with a mismatched id fails the loaded update (hook_miss)",
    promoted,
    [{ ...begin, returns: file(2) }, { op: "markHealthy", ranUpdateId: null, frameworkId: FW }],
    {
      state: state({
        binaryFrameworkId: FW, current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "hook_miss")],
      }),
      loaded: id(2), launchRan: true,
    }),
  withState("iOS fallback after a load error leaves loaded at the previous bundle",
    promoted,
    [{ ...begin, returns: file(2) }, { op: "loadFailed", id: id(2), returns: file(1) }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "load_error")] }),
      loaded: id(1), launchRan: true,
    }, { only: "ios" }),
  withState("iOS fallback after a load error with no previous loads the embedded bundle",
    state({ pending: ref(2) }),
    [{ ...begin, returns: file(2) }, { op: "loadFailed", id: id(2), returns: null }],
    { state: state({ failed: [id(2)], events: [event(1, "failed", id(2), "load_error")] }), loaded: null, launchRan: true }, { only: "ios" }),
  withState("iOS loadFailed during an uncounted load fails nothing and runs the embedded bundle (R9)",
    state({ pending: ref(2) }),
    [{ ...headless, returns: file(2) }, { op: "loadFailed", id: id(2), returns: null }],
    { state: state({ current: cur(2, false, 0) }), loaded: null, launchRan: true }, { only: "ios" }),
  withState("iOS loadFailed during an uncounted load, then countLaunch: no attempt for a bundle that did not run",
    state({ pending: ref(2) }),
    [
      { ...headless, returns: file(2) },
      { op: "loadFailed", id: id(2), returns: null },
      { op: "countLaunch", returns: true },
    ],
    { state: state({ current: cur(2, false, 0) }), loaded: null, launchRan: true }, { only: "ios" }),
  withState("reportEvent queues active once per day and fills id and day",
    state(),
    [
      { op: "reportEvent", event: { event: "active" } },
      { op: "reportEvent", event: { event: "active" } },
    ],
    {
      state: state({ lastActiveDay: TODAY, events: [event(1, "active", "embedded")] }), loaded: null, launchRan: false,
    }),
  withState("reportEvent queues active again on a new day",
    state({ lastActiveDay: "2026-12-02" }), [{ op: "reportEvent", event: { event: "active" } }],
    { state: state({ lastActiveDay: TODAY, events: [event(1, "active", "embedded")] }), loaded: null, launchRan: false }),
  withState("reportEvent uses the loaded update, or the given updateId and reason",
    state({ current: cur(1, true) }),
    [
      { ...begin, returns: file(1) },
      { op: "reportEvent", event: { event: "js_error" } },
      { op: "reportEvent", event: { event: "failed", updateId: id(9), reason: "custom" } },
    ],
    {
      state: state({ current: cur(1, true), events: [event(1, "js_error", id(1)), event(2, "failed", id(9), "custom")] }),
      loaded: id(1), launchRan: true,
    }),
  withState("reportEvent ignores unknown event types",
    state(), [{ op: "reportEvent", event: { event: "bogus" } }],
    { state: state(), loaded: null, launchRan: false }),
  withState("reportFailure on the embedded bundle does nothing",
    state(), [{ ...begin, returns: null }, { op: "reportFailure", reason: "js_error" }],
    { state: state(), loaded: null, launchRan: true }),
  withState("reportFailure before beginLaunch does nothing",
    state({ current: cur(1, true) }), [{ op: "reportFailure", reason: "js_error" }],
    { state: state({ current: cur(1, true) }), loaded: null, launchRan: false }),
  withState("reportFailure on a running update fails it",
    promoted, [{ ...begin, returns: file(2) }, { op: "reportFailure", reason: "js_error" }],
    {
      state: state({ current: cur(1, true, 0), failed: [id(2)], events: [event(1, "failed", id(2), "js_error")] }),
      loaded: id(2), launchRan: true,
    }),
  withState("dropEvents removes the given ids only",
    state({ events: [event(1, "active", "embedded"), event(2, "applied", id(1)), event(3, "js_error", id(1))] }),
    [{ op: "dropEvents", ids: [uuid(1), uuid(3), uuid(99)] }],
    { state: state({ events: [event(2, "applied", id(1))] }), loaded: null, launchRan: false }),
  withState("resetToEmbedded clears current, previous and pending, keeps failed",
    state({ current: cur(2, true), previous: ref(1), pending: ref(3), failed: [id(9)] }),
    [{ op: "resetToEmbedded" }, { ...begin, returns: null }],
    { state: state({ failed: [id(9)] }), loaded: null, launchRan: true }),
];

// stageUpdate with real signatures.
function bundleBytes(version = 96, magicOk = true, extra = 100): Uint8Array {
  const bytes = new Uint8Array(12 + extra);
  bytes.set(magicOk ? [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f] : [1, 2, 3, 4, 5, 6, 7, 8]);
  new DataView(bytes.buffer).setUint32(8, version, true);
  for (let i = 12; i < bytes.length; i++) bytes[i] = (i * 7) & 0xff;
  return bytes;
}
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

interface StageOptions {
  n?: number;
  bundle?: Uint8Array;
  manifest?: Partial<Manifest>;
  signer?: string;
  frameworkId?: string;
  mutate?: (manifest: string) => string;
}
async function stageStep(o: StageOptions, returns: string): Promise<Json> {
  const bundle = o.bundle ?? bundleBytes();
  const manifest: Manifest = {
    v: 1,
    id: id(o.n ?? 50),
    keyId: key.keyId,
    appId: "my-app",
    platform: "ios",
    channel: "production",
    frameworkId: FW,
    bundle: { sha256: await sha256Hex(bundle), size: bundle.length },
    requires: { classes: [], images: [], fonts: [] },
    createdAt: "2026-12-03T10:00:00.000Z",
    ...o.manifest,
  };
  const text = canonicalManifest(manifest);
  const signature = await signManifest(text, o.signer ?? key.privatePem);
  return {
    op: "stageUpdate",
    manifest: o.mutate ? o.mutate(text) : text,
    signature,
    bundleBase64: b64(bundle),
    frameworkId: o.frameworkId ?? FW,
    returns,
  };
}

async function rejectedHash(name: string, o: StageOptions, before: Json = state(), extra: Partial<Case> = {}): Promise<Case> {
  const n = o.n ?? 50;
  const step = await stageStep(o, "hash");
  const expected = state({
    ...before,
    rejected: [...before.rejected.filter((r: Json) => r.id !== id(n)), rej(n, extra.nowMs ?? NOW)].slice(-10),
    events: [...before.events, event(before.events.length + 1, "failed", id(n), "hash")],
  });
  return withState(name, before, [step], { state: expected, loaded: null, launchRan: false, missingFiles: [id(n)] }, extra);
}

async function failing(name: string, o: StageOptions, reason: string, before: Json = state(), recordsFailure = true): Promise<Case> {
  const n = o.n ?? 50;
  const step = await stageStep(o, reason);
  // A refusal goes into rejected (not for failed_before, whose id is already in failed) and queues one event a reason a day.
  const queued = before.events.some((e: Json) => e.type === "failed" && e.reason === reason && e.day === TODAY);
  const expected = recordsFailure
    ? state({
        ...before,
        rejected: reason === "failed_before" ? before.rejected : [...before.rejected.filter((r: Json) => r.id !== id(n)), rej(n)].slice(-10),
        events: queued ? before.events : [...before.events, event(before.events.length + 1, "failed", id(n), reason)],
      })
    : before;
  return withState(name, before, [step], { state: expected, loaded: null, launchRan: false, missingFiles: [id(n)] });
}

const badBundle = bundleBytes();
const flipped = bundleBytes();
flipped[40] ^= 0xff;
const stageUpdate: Case[] = [
  withState("valid update is written, staged and queued as downloaded", state(), [await stageStep({}, "")], {
    state: state({ binaryFrameworkId: FW, pending: ref(50), events: [event(1, "downloaded", id(50))] }),
    loaded: null, launchRan: false, files: [id(50)],
  }),
  withState(
    "valid update with an installed font",
    state(),
    [await stageStep({ manifest: { requires: { classes: [], images: [], fonts: ["nitro_font_present"] } } }, "")],
    {
      state: state({ binaryFrameworkId: FW, pending: ref(50), events: [event(1, "downloaded", id(50))] }),
      loaded: null, launchRan: false, files: [id(50)],
    },
  ),
  await failing("manifest that is not JSON is invalid and records nothing", { mutate: () => "not json" }, "invalid", state(), false),
  await failing("manifest with v 2 is invalid", { mutate: (t) => t.replace('"v":1', '"v":2') }, "invalid"),
  await failing("manifest with a non-UUID id is invalid and records nothing", { mutate: (t) => t.replace(id(50), "../evil") }, "invalid", state(), false),
  await failing("unknown keyId", { manifest: { keyId: "deadbeef" } }, "signature"),
  await failing("signed by another key", { signer: otherKey.privatePem }, "signature"),
  await failing("manifest changed after signing", { mutate: (t) => t.replace("production", "producti0n") }, "signature"),
  await failing("appId differs", { manifest: { appId: "other" } }, "incompatible"),
  await failing("platform differs", { manifest: { platform: "android" } }, "incompatible"),
  await failing("channel differs", { manifest: { channel: "beta" } }, "incompatible"),
  await failing("frameworkId argument differs from the manifest", { frameworkId: FW2 }, "incompatible"),
  // A hash mismatch is a bad transfer, not a bad release: it goes into rejected (not failed) and is retried after 24 h.
  await rejectedHash("bundle size differs: rejected, not failed", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } }),
  await rejectedHash("bundle content differs: rejected, not failed", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: flipped.length } }, bundle: flipped }),
  await rejectedHash("hash mismatch leaves pending alone when pending holds that id", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } }, state({ pending: ref(50) })),
  await rejectedHash("hash mismatch leaves a different pending update alone", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } }, state({ pending: ref(7) })),
  await rejectedHash(
    "hash mismatch on an id already rejected replaces its entry",
    { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } },
    state({ rejected: [rej(50, NOW - 3600000), rej(51, NOW - 1000)] }),
    { nowMs: NOW + 60000 },
  ),
  await rejectedHash(
    "rejected keeps at most 10 entries, the oldest is dropped",
    { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } },
    state({ rejected: Array.from({ length: 10 }, (_, i) => rej(100 + i, NOW - 100000 + i)) }),
  ),
  await failing("bundle without the Hermes magic", { bundle: bundleBytes(96, false) }, "bytecode"),
  await failing("bytecode version differs from the embedded bundle", { bundle: bundleBytes(97) }, "bytecode"),
  await failing("font missing from the binary", { manifest: { requires: { classes: [], images: [], fonts: ["nitro_font_missing"] } } }, "incompatible"),
  await failing("id already failed", {}, "failed_before", state({ failed: [id(50)] })),
  // The `failed` check comes before any byte check: an id that is already failed is `failed_before` whatever the bytes.
  await failing("id already failed, with a bundle that does not match: failed_before, not hash", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } }, "failed_before", state({ failed: [id(50)] })),
  await failing("id already failed, with a bundle that has no Hermes magic: failed_before, not bytecode", { bundle: bundleBytes(96, false) }, "failed_before", state({ failed: [id(50)] })),
  // A second framework: the environment's framework must equal the manifest's, and a manifest without one is nitro-ui.
  withState("a nitro-ui environment refuses a react-native manifest (incompatible)", state(),
    [await stageStep({ manifest: { framework: "react-native" } }, "incompatible")],
    {
      state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "incompatible")] }),
      loaded: null, launchRan: false, missingFiles: [id(50)],
    }),
  withState("a react-native environment stages a react-native manifest", state(),
    [await stageStep({ manifest: { framework: "react-native" } }, "")],
    {
      state: state({ binaryFrameworkId: FW, pending: ref(50), events: [event(1, "downloaded", id(50))] }),
      loaded: null, launchRan: false, files: [id(50)],
    }, { framework: "react-native" }),
  withState("a react-native environment refuses a manifest with no framework (incompatible)", state(),
    [await stageStep({}, "incompatible")],
    {
      state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "incompatible")] }),
      loaded: null, launchRan: false, missingFiles: [id(50)],
    }, { framework: "react-native" }),
  withState("a react-native environment still checks the signature", state(),
    [await stageStep({ manifest: { framework: "react-native" }, signer: otherKey.privatePem }, "signature")],
    {
      state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "signature")] }),
      loaded: null, launchRan: false, missingFiles: [id(50)],
    }, { framework: "react-native" }),
];

// Refusals never reach `failed`. A hostile server's unsigned ids fill neither the failed list nor the event queue, and
// a refusal never withdraws a staged update.
const unsigned = (n: number) => ({ signer: otherKey.privatePem, n });
const refusals = async (from: number, count: number) => {
  const steps: Json[] = [];
  for (let i = 0; i < count; i++) steps.push(await stageStep(unsigned(from + i), "signature"));
  return steps;
};
const lastRejected = (from: number, count: number) => Array.from({ length: Math.min(count, 10) }, (_, i) => rej(from + count - Math.min(count, 10) + i));
stageUpdate.push(
  withState("51 unsigned refusals with distinct ids leave failed unchanged and queue one event",
    state({ failed: oldFailed }), await refusals(300, 51),
    {
      state: state({ failed: oldFailed, rejected: lastRejected(300, 51), events: [event(1, "failed", id(300), "signature")] }),
      loaded: null, launchRan: false, missingFiles: [id(300)],
    }),
  withState("201 unsigned refusals with distinct ids leave an earlier run-failure event queued",
    state({ failed: [id(2)], events: [event(99, "failed", id(2), "not_marked")] }), await refusals(300, 201),
    {
      state: state({
        failed: [id(2)], rejected: lastRejected(300, 201),
        events: [event(99, "failed", id(2), "not_marked"), event(1, "failed", id(300), "signature")],
      }),
      loaded: null, launchRan: false, missingFiles: [id(300)],
    }),
  await failing("a refusal that names the pending id leaves pending in place",
    { signer: otherKey.privatePem }, "signature", state({ current: cur(1, true), pending: ref(50) })),
  withState("a refusal queues one event a reason a day, and another the next day",
    state({ events: [event(99, "failed", id(7), "signature", "2026-12-02")] }),
    [await stageStep(unsigned(60), "signature"), await stageStep(unsigned(61), "signature"), await stageStep({ n: 62, frameworkId: FW2 }, "incompatible")],
    {
      state: state({
        rejected: [rej(60), rej(61), rej(62)],
        events: [event(99, "failed", id(7), "signature", "2026-12-02"), event(1, "failed", id(60), "signature"), event(2, "failed", id(62), "incompatible")],
      }),
      loaded: null, launchRan: false, missingFiles: [id(60)],
    }),
  withState("a run failure enters failed and the same release is then refused failed_before",
    state({ current: cur(2, false, 1) }),
    [{ ...begin, returns: null }, await stageStep({ n: 2 }, "failed_before")],
    {
      state: state({ failed: [id(2)], events: [event(1, "failed", id(2), "not_marked"), event(2, "failed", id(2), "failed_before")] }),
      loaded: null, launchRan: true,
    }),
);

// Update assets: stageUpdate's presence check, `fetchAssets` and the placement record (update-assets.md, section 4).
const enc = new TextEncoder();
const imgA = enc.encode("image a, as the binary has it");
const imgB = enc.encode("image b, shipped with an update");
const imgC = enc.encode("image c, with a changed content");
const KEY_A = "assets/src/a.png";
const KEY_B = "assets/src/b.png";
const entry = (key: string, bytes: Uint8Array, from: "update" | "binary") => ({ key, sha256: sha256OfSync(bytes), size: bytes.length, from });
function sha256OfSync(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
const listBytes = (list: Json): Uint8Array => enc.encode(canonicalAssetList(list as any));
const listWithExtraKey = (list: Json): Uint8Array => enc.encode(canonicalJson({ ...list, packs: [] }));
const listPath = (bytes: Uint8Array) => `/v1/bundles/${sha256OfSync(bytes)}`;
const body = (bytes: Uint8Array) => ({ status: 200, bodyBase64: b64(bytes) });
const assetRef = (bytes: Uint8Array) => ({ sha256: sha256OfSync(bytes), size: bytes.length });
const nameOf = (e: { sha256: string; key: string }) => `${e.sha256}.${e.key.slice(e.key.lastIndexOf(".") + 1).toLowerCase()}`;
const placementOf = (listSha: string, placed: Json) => ({ v: 1, list: listSha, placed });
const stored = (bytes: Uint8Array) => ({ [`${sha256OfSync(bytes)}.json`]: b64(bytes) });

const aBinary = entry(KEY_A, imgA, "binary");
const bBinary = entry(KEY_B, imgB, "binary");
const bUpdate = entry(KEY_B, imgB, "update");
const cBinary = entry(KEY_B, imgC, "binary");
const listAB = listBytes({ v: 1, files: [aBinary, bBinary] });
const heldAB = { [KEY_A]: aBinary.sha256, [KEY_B]: bBinary.sha256 };
const listAbUpdate = listBytes({ v: 1, files: [aBinary, bUpdate] });

/** The offer a case works with: the manifest naming `list`, signed, and the matching stage step. */
async function offerOf(list: Uint8Array | null, o: StageOptions = {}) {
  const manifest = { framework: "react-native" as const, ...(list === null ? {} : { assets: assetRef(list) }), ...o.manifest };
  return stageStep({ ...o, manifest }, "");
}
const fetchStep = (offer: Json, returns: string): Json => ({
  op: "fetchAssets",
  manifest: offer.manifest,
  signature: offer.signature,
  frameworkId: offer.frameworkId,
  returns,
});
const stagedState = (extra: Json = {}) => state({ binaryFrameworkId: FW, pending: ref(50), events: [event(1, "downloaded", id(50))], ...extra });
// A refused offer: its id is in rejected, never in failed, and one refusal event is queued.
const refusedState = (reason: string, extra: Json = {}) => state({ rejected: [rej(50)], events: [event(1, "failed", id(50), reason)], ...extra });

const none = { loaded: null, launchRan: false };
const withAssets = (name: string, before: Json | null, steps: Json[], expected: Case["expected"], extra: Partial<Case> = {}): Case =>
  withState(name, before, steps, expected, { framework: "react-native", ...extra });

const stage = async (list: Uint8Array | null, returns: string, o: StageOptions = {}): Promise<Json> => ({
  ...(await offerOf(list, o)),
  returns,
});

const abOffer = await offerOf(listAB);
const abUpdateOffer = await offerOf(listAbUpdate);
const noAssetsOffer = await offerOf(null);
const badKeyList = listBytes({ v: 1, files: [{ ...aBinary, key: "assets/../a.png" }] });
const unknownKeyList = listWithExtraKey({ v: 1, files: [aBinary, bBinary] });
const changedImageList = listBytes({ v: 1, files: [aBinary, cBinary] });
const wrongListBytes = new Uint8Array(listAB.length).fill(120);
const abServer = { [listPath(listAB)]: body(listAB) };

const assetFetch: Case[] = [
  withAssets(
    "every entry held by the binary: nothing to download but the list, and the release stages",
    state(),
    [fetchStep(abOffer, ""), { ...abOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`],
      requests: [listPath(listAB)], placements: { [id(50)]: placementOf(sha256OfSync(listAB), {}) },
    },
    { binaryHeld: heldAB, server: abServer },
  ),
  withAssets(
    "one entry the binary does not hold is incompatible, and the list stays stored",
    state(),
    [fetchStep(abOffer, "incompatible")],
    { state: refusedState("incompatible"), ...none, assetFiles: [`${sha256OfSync(listAB)}.json`], missingFiles: [id(50)] },
    { binaryHeld: { [KEY_A]: aBinary.sha256 }, server: abServer },
  ),
  withAssets(
    "a key the binary holds with other content is not held: a changed image keeps its path",
    state(),
    [fetchStep(await offerOf(listBytes({ v: 1, files: [aBinary, cBinary] })), "incompatible")],
    { state: refusedState("incompatible"), ...none, assetFiles: [`${sha256OfSync(changedImageList)}.json`] },
    { binaryHeld: heldAB, server: { [listPath(changedImageList)]: body(changedImageList) } },
  ),
  withAssets(
    "a shipped entry whose file is in the asset store: nothing to fetch, and the placement names the file",
    state(),
    [fetchStep(abUpdateOffer, ""), { ...abUpdateOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [`${sha256OfSync(listAbUpdate)}.json`, nameOf(bUpdate)].sort(),
      requests: [listPath(listAbUpdate)],
      placements: { [id(50)]: placementOf(sha256OfSync(listAbUpdate), { [KEY_B]: nameOf(bUpdate) }) },
    },
    {
      binaryHeld: { [KEY_A]: aBinary.sha256 }, server: { [listPath(listAbUpdate)]: body(listAbUpdate) },
      assetFiles: { [nameOf(bUpdate)]: b64(imgB) },
    },
  ),
  withAssets(
    "a list already in the asset store is not downloaded again",
    state(),
    [fetchStep(abOffer, ""), { ...abOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`], requests: [],
      placements: { [id(50)]: placementOf(sha256OfSync(listAB), {}) },
    },
    { binaryHeld: heldAB, assetFiles: stored(listAB) },
  ),
  withAssets(
    "a stored list that does not match its name is replaced",
    state(),
    [fetchStep(abOffer, "")],
    { state: state(), ...none, assetFiles: [`${sha256OfSync(listAB)}.json`], requests: [listPath(listAB)] },
    { binaryHeld: heldAB, server: abServer, assetFiles: { [`${sha256OfSync(listAB)}.json`]: b64(wrongListBytes) } },
  ),
  withAssets(
    "a list with an unknown top-level key is accepted",
    state(),
    [fetchStep(await offerOf(unknownKeyList), "")],
    { state: state(), ...none, assetFiles: [`${sha256OfSync(unknownKeyList)}.json`] },
    { binaryHeld: heldAB, server: { [listPath(unknownKeyList)]: body(unknownKeyList) } },
  ),
  withAssets(
    "a list with a bad key is invalid",
    state(),
    [fetchStep(await offerOf(badKeyList), "invalid")],
    { state: refusedState("invalid"), ...none, assetFiles: [`${sha256OfSync(badKeyList)}.json`], missingFiles: [id(50)] },
    { server: { [listPath(badKeyList)]: body(badKeyList) } },
  ),
  withAssets(
    "a list whose bytes do not match its hash is rejected after one more try",
    state(),
    [fetchStep(abOffer, "hash")],
    {
      state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "hash")] }), ...none, assetFiles: [],
      requests: [listPath(listAB), listPath(listAB)],
    },
    { binaryHeld: heldAB, server: { [listPath(listAB)]: body(wrongListBytes) } },
  ),
  withAssets(
    "a list that is wrong once and right on the retry is accepted",
    state(),
    [fetchStep(abOffer, "")],
    { state: state(), ...none, assetFiles: [`${sha256OfSync(listAB)}.json`], requests: [listPath(listAB), listPath(listAB)] },
    { binaryHeld: heldAB, server: { [listPath(listAB)]: [body(wrongListBytes), body(listAB)] } },
  ),
  withAssets(
    "a list that is longer than the manifest says is a mismatch",
    state(),
    [fetchStep(abOffer, "hash")],
    {
      state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "hash")] }), ...none, assetFiles: [],
      requests: [listPath(listAB), listPath(listAB)],
    },
    { binaryHeld: heldAB, server: { [listPath(listAB)]: body(new Uint8Array([...listAB, 32])) } },
  ),
  withAssets(
    "a list the server does not have (404) is rejected with no event",
    state(),
    [fetchStep(abOffer, "missing")],
    { state: state({ rejected: [rej(50)] }), ...none, assetFiles: [], requests: [listPath(listAB)] },
    { binaryHeld: heldAB },
  ),
  withAssets(
    "a list answered with 500 changes no state",
    state(),
    [fetchStep(abOffer, "server")],
    { state: state(), ...none, assetFiles: [], requests: [listPath(listAB)] },
    { binaryHeld: heldAB, server: { [listPath(listAB)]: { status: 500, bodyBase64: "" } } },
  ),
  withAssets(
    "a list whose fetch throws changes no state",
    state(),
    [fetchStep(abOffer, "network")],
    { state: state(), ...none, assetFiles: [], requests: [listPath(listAB)] },
    { binaryHeld: heldAB, server: { [listPath(listAB)]: { network: true } } },
  ),
  withAssets(
    "a manifest that names no list has nothing to fetch",
    state(),
    [fetchStep(noAssetsOffer, "")],
    { state: state(), ...none, assetFiles: [], requests: [] },
  ),
  withAssets(
    "a manifest signed by another key is refused before any request",
    state(),
    [fetchStep(await offerOf(listAB, { signer: otherKey.privatePem }), "signature")],
    { state: refusedState("signature"), ...none, assetFiles: [], requests: [] },
    { binaryHeld: heldAB, server: abServer },
  ),
  withAssets(
    "a manifest for another app is incompatible before any request",
    state(),
    [fetchStep(await offerOf(listAB, { manifest: { appId: "other" } }), "incompatible")],
    { state: refusedState("incompatible"), ...none, assetFiles: [], requests: [] },
    { binaryHeld: heldAB, server: abServer },
  ),
  withAssets(
    "an id that already failed is refused before any request",
    state({ failed: [id(50)] }),
    [fetchStep(abOffer, "failed_before")],
    {
      state: state({ failed: [id(50)], events: [event(1, "failed", id(50), "failed_before")] }), ...none, assetFiles: [],
      requests: [],
    },
    { binaryHeld: heldAB, server: abServer },
  ),
  withAssets(
    "staging an existing release folder again replaces its two files and deletes nothing",
    state(),
    [fetchStep(abOffer, ""), { ...abOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`],
      placements: { [id(50)]: placementOf(sha256OfSync(listAB), {}) },
      files2: { [`updates/${id(50)}/keep.txt`]: "kept" },
    },
    {
      binaryHeld: heldAB, server: abServer,
      preFiles: { [`updates/${id(50)}/.torq-assets.json`]: "stale", [`updates/${id(50)}/keep.txt`]: "kept" },
    },
  ),
  withAssets(
    "without assets, a release stages as it always did and writes no placement record",
    state(),
    [{ ...noAssetsOffer, returns: "" }],
    { state: stagedState(), ...none, files: [id(50)], assetFiles: [], requests: [], placements: { [id(50)]: null } },
  ),
];

// stageUpdate's presence check, for a caller that downloaded nothing (an older JavaScript on this native module).
const stageWithAssets: Case[] = [
  withAssets(
    "stageUpdate with no download and the list missing is incompatible and writes nothing",
    state(),
    [await stage(listAB, "incompatible")],
    { state: refusedState("incompatible"), ...none, missingFiles: [id(50)], assetFiles: [] },
    { binaryHeld: heldAB },
  ),
  withAssets(
    "stageUpdate with no download, the list stored and a shipped file missing is incompatible",
    state(),
    [await stage(listAbUpdate, "incompatible")],
    { state: refusedState("incompatible"), ...none, missingFiles: [id(50)], assetFiles: [`${sha256OfSync(listAbUpdate)}.json`] },
    { binaryHeld: { [KEY_A]: aBinary.sha256 }, assetFiles: stored(listAbUpdate) },
  ),
  withAssets(
    "stageUpdate with no download, the list and every file already stored stages",
    state(),
    [await stage(listAbUpdate, "")],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [`${sha256OfSync(listAbUpdate)}.json`, nameOf(bUpdate)].sort(),
      placements: { [id(50)]: placementOf(sha256OfSync(listAbUpdate), { [KEY_B]: nameOf(bUpdate) }) },
    },
    { binaryHeld: { [KEY_A]: aBinary.sha256 }, assetFiles: { ...stored(listAbUpdate), [nameOf(bUpdate)]: b64(imgB) } },
  ),
  withAssets(
    "stageUpdate with a stored list that does not match its name is incompatible",
    state(),
    [await stage(listAB, "incompatible")],
    { state: refusedState("incompatible"), ...none, missingFiles: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`] },
    { binaryHeld: heldAB, assetFiles: { [`${sha256OfSync(listAB)}.json`]: b64(wrongListBytes) } },
  ),
  withAssets(
    "a list that vanished after the download is write_failed and changes no state",
    state(),
    [fetchStep(abOffer, ""), { op: "removeAsset", name: `${sha256OfSync(listAB)}.json` }, { ...abOffer, returns: "write_failed" }],
    { state: state(), ...none, missingFiles: [id(50)], assetFiles: [], requests: [listPath(listAB)] },
    { binaryHeld: heldAB, server: abServer },
  ),
  withAssets(
    "a bundle whose hash is wrong is rejected before the asset check",
    state(),
    [{ ...(await offerOf(listAB, { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } })), returns: "hash" }],
    { state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "hash")] }), ...none, missingFiles: [id(50)], assetFiles: [] },
    { binaryHeld: heldAB },
  ),
];

// File downloads (UA PR 4): up to four at a time, with a stop flag, a free-space check and the same bytes under two extensions.
const fileBytes = (n: string) => enc.encode(`file ${n}, shipped with an update`);
const shipped = (key: string, bytes: Uint8Array) => entry(key, bytes, "update");
const fileServer = (...files: Uint8Array[]) => Object.fromEntries(files.map((bytes) => [listPath(bytes), body(bytes)]));
const listFile = (list: Uint8Array) => `${sha256OfSync(list)}.json`;
const wrongSameSize = (bytes: Uint8Array) => bytes.map((byte, i) => (i === 0 ? byte ^ 0xff : byte));
const longer = (bytes: Uint8Array) => new Uint8Array([...bytes, 33]);

const listB = listAbUpdate;
const offerB = abUpdateOffer;
const heldA = { [KEY_A]: aBinary.sha256 };
const KEY_C = "assets/src/c.png";
const cUpdate = shipped(KEY_C, fileBytes("c"));
const listBC = listBytes({ v: 1, files: [aBinary, bUpdate, cUpdate] });
const offerBC = await offerOf(listBC);
const bcServer = { [listPath(listBC)]: body(listBC), ...fileServer(imgB, fileBytes("c")) };

// Twelve shipped files, f01 to f12.
const twelve = Array.from({ length: 12 }, (_, i) => shipped(`assets/src/f${String(i + 1).padStart(2, "0")}.png`, fileBytes(`f${i + 1}`)));
const listTwelve = listBytes({ v: 1, files: [aBinary, ...twelve] });
const twelveBytes = twelve.map((e, i) => fileBytes(`f${i + 1}`));
const twelveServer = { [listPath(listTwelve)]: body(listTwelve), ...fileServer(...twelveBytes) };
const twelvePlaced = Object.fromEntries(twelve.map((e) => [e.key, nameOf(e)]));

// Six shipped files for the stop flag: g1 fails, g2 to g4 are in flight when it does, g5 and g6 never start.
const six = Array.from({ length: 6 }, (_, i) => shipped(`assets/src/g${i + 1}.png`, fileBytes(`g${i + 1}`)));
const sixBytes = six.map((e, i) => fileBytes(`g${i + 1}`));
const listSix = listBytes({ v: 1, files: [aBinary, ...six] });
const offerSix = await offerOf(listSix);
const sixPath = (i: number) => listPath(sixBytes[i]);

// The same bytes under two extensions, one with capitals.
const twoExt = [shipped("assets/src/b.PNG", imgB), shipped("assets/src/b.jpg", imgB)];
const listTwoExt = listBytes({ v: 1, files: [aBinary, ...twoExt] });
const offerTwoExt = await offerOf(listTwoExt);
const pngName = `${sha256OfSync(imgB)}.png`;
const jpgName = `${sha256OfSync(imgB)}.jpg`;

const hashRejected = { state: state({ rejected: [rej(50)], events: [event(1, "failed", id(50), "hash")] }), ...none };

const assetDownloads: Case[] = [
  withAssets(
    "a shipped file the server does not have (404) is missing: rejected with no event, and the list stays stored",
    state(),
    [fetchStep(offerB, "missing")],
    {
      state: state({ rejected: [rej(50)] }), ...none, assetFiles: [listFile(listB)],
      requests: [listPath(listB), listPath(imgB)],
    },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB) } },
  ),
  withAssets(
    "every shipped file is downloaded, checked and stored, and the release then stages",
    state(),
    [fetchStep(offerBC, ""), { ...offerBC, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(),
      requestsAnyOrder: [listPath(listBC), listPath(imgB), listPath(fileBytes("c"))],
      assetMtimes: { [nameOf(bUpdate)]: NOW, [nameOf(cUpdate)]: NOW },
      placements: { [id(50)]: placementOf(sha256OfSync(listBC), { [KEY_B]: nameOf(bUpdate), [KEY_C]: nameOf(cUpdate) }) },
    },
    { binaryHeld: heldA, server: bcServer },
  ),
  withAssets(
    "every file already in the asset store: nothing is downloaded and each file's time moves to now",
    state(),
    [fetchStep(offerBC, ""), { ...offerBC, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(), requests: [],
      assetMtimes: { [nameOf(bUpdate)]: NOW, [nameOf(cUpdate)]: NOW },
      placements: { [id(50)]: placementOf(sha256OfSync(listBC), { [KEY_B]: nameOf(bUpdate), [KEY_C]: nameOf(cUpdate) }) },
    },
    {
      binaryHeld: heldA,
      assetFiles: { ...stored(listBC), [nameOf(bUpdate)]: b64(imgB), [nameOf(cUpdate)]: b64(fileBytes("c")) },
      assetAges: { [listFile(listBC)]: 72 * HOUR, [nameOf(bUpdate)]: 72 * HOUR, [nameOf(cUpdate)]: 30 * HOUR },
    },
  ),
  withAssets(
    "one file in the asset store and one missing: only the missing one is downloaded",
    state(),
    [fetchStep(offerBC, ""), { ...offerBC, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(), requests: [listPath(fileBytes("c"))],
    },
    { binaryHeld: heldA, server: bcServer, assetFiles: { ...stored(listBC), [nameOf(bUpdate)]: b64(imgB) } },
  ),
  withAssets(
    "twelve files download four at a time",
    state(),
    [fetchStep(await offerOf(listTwelve), ""), { ...(await offerOf(listTwelve)), returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listTwelve), ...twelve.map(nameOf)].sort(),
      requestsAnyOrder: [listPath(listTwelve), ...twelveBytes.map(listPath)],
      maxInFlight: 4,
      placements: { [id(50)]: placementOf(sha256OfSync(listTwelve), twelvePlaced) },
    },
    { binaryHeld: heldA, server: twelveServer, delayAll: 40 },
  ),
  withAssets(
    "a file that is wrong once and right on the retry is stored",
    state(),
    [fetchStep(offerB, "")],
    {
      state: state(), ...none, assetFiles: [listFile(listB), nameOf(bUpdate)].sort(),
      requests: [listPath(listB), listPath(imgB), listPath(imgB)],
    },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), [listPath(imgB)]: [body(wrongSameSize(imgB)), body(imgB)] } },
  ),
  withAssets(
    "a file that is wrong twice is a hash failure; the id is rejected and the good files stay",
    state(),
    [fetchStep(offerBC, "hash")],
    {
      ...hashRejected, assetFiles: [listFile(listBC), nameOf(cUpdate)].sort(),
      requestsAnyOrder: [listPath(listBC), listPath(imgB), listPath(imgB), listPath(fileBytes("c"))],
    },
    {
      binaryHeld: heldA, delays: { [listPath(imgB)]: 50 },
      server: { ...bcServer, [listPath(imgB)]: body(wrongSameSize(imgB)) },
    },
  ),
  withAssets(
    "a file longer than its listed size is a mismatch, tried once more, then a hash failure",
    state(),
    [fetchStep(offerB, "hash")],
    { ...hashRejected, assetFiles: [listFile(listB)], requests: [listPath(listB), listPath(imgB), listPath(imgB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), [listPath(imgB)]: body(longer(imgB)) } },
  ),
  withAssets(
    "a file shorter than its listed size is a mismatch too",
    state(),
    [fetchStep(offerB, "hash")],
    { ...hashRejected, assetFiles: [listFile(listB)], requests: [listPath(listB), listPath(imgB), listPath(imgB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), [listPath(imgB)]: body(imgB.slice(0, imgB.length - 1)) } },
  ),
  withAssets(
    "a file answered with 500 changes no state",
    state(),
    [fetchStep(offerB, "server")],
    { state: state(), ...none, assetFiles: [listFile(listB)], requests: [listPath(listB), listPath(imgB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), [listPath(imgB)]: { status: 500, bodyBase64: "" } } },
  ),
  withAssets(
    "a file whose fetch throws is a network failure and changes no state",
    state(),
    [fetchStep(offerB, "network")],
    { state: state(), ...none, assetFiles: [listFile(listB)], requests: [listPath(listB), listPath(imgB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), [listPath(imgB)]: { network: true } } },
  ),
  withAssets(
    "a failure while three downloads run starts no new one and keeps the three that verify",
    state(),
    [fetchStep(offerSix, "server")],
    {
      state: state(), ...none,
      assetFiles: [listFile(listSix), nameOf(six[1]), nameOf(six[2]), nameOf(six[3])].sort(),
      requestsAnyOrder: [listPath(listSix), sixPath(0), sixPath(1), sixPath(2), sixPath(3)],
    },
    {
      binaryHeld: heldA,
      server: { [listPath(listSix)]: body(listSix), ...fileServer(...sixBytes.slice(1)), [sixPath(0)]: { status: 500, bodyBase64: "" } },
      delays: { [sixPath(0)]: 50, [sixPath(1)]: 200, [sixPath(2)]: 200, [sixPath(3)]: 200 },
    },
  ),
  withAssets(
    "an entry only the binary can supply and does not hold is incompatible, and no file is downloaded",
    state(),
    [fetchStep(await offerOf(listBytes({ v: 1, files: [aBinary, bBinary, shipped(KEY_C, fileBytes("c"))] })), "incompatible")],
    {
      state: refusedState("incompatible"), ...none,
      assetFiles: [listFile(listBytes({ v: 1, files: [aBinary, bBinary, shipped(KEY_C, fileBytes("c"))] }))],
      requests: [listPath(listBytes({ v: 1, files: [aBinary, bBinary, shipped(KEY_C, fileBytes("c"))] }))],
    },
    {
      binaryHeld: heldA,
      server: { [listPath(listBytes({ v: 1, files: [aBinary, bBinary, shipped(KEY_C, fileBytes("c"))] }))]: body(listBytes({ v: 1, files: [aBinary, bBinary, shipped(KEY_C, fileBytes("c"))] })) },
    },
  ),
  withAssets(
    "free space one byte under the download plus 20 MiB is storage, and nothing is downloaded",
    state(),
    [fetchStep(offerB, "storage")],
    { state: state(), ...none, assetFiles: [listFile(listB)], requests: [listPath(listB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), ...fileServer(imgB) }, freeBytes: imgB.length + 20 * 1024 * 1024 - 1 },
  ),
  withAssets(
    "free space of exactly the download plus 20 MiB is enough",
    state(),
    [fetchStep(offerB, "")],
    { state: state(), ...none, assetFiles: [listFile(listB), nameOf(bUpdate)].sort(), requests: [listPath(listB), listPath(imgB)] },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), ...fileServer(imgB) }, freeBytes: imgB.length + 20 * 1024 * 1024 },
  ),
  withAssets(
    "the same bytes under two extensions give two asset store files from one download",
    state(),
    [fetchStep(offerTwoExt, ""), { ...offerTwoExt, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listTwoExt), pngName, jpgName].sort(),
      requests: [listPath(listTwoExt), listPath(imgB)],
      assetMtimes: { [pngName]: NOW, [jpgName]: NOW },
      placements: { [id(50)]: placementOf(sha256OfSync(listTwoExt), { "assets/src/b.PNG": pngName, "assets/src/b.jpg": jpgName }) },
    },
    { binaryHeld: heldA, server: { [listPath(listTwoExt)]: body(listTwoExt), ...fileServer(imgB) } },
  ),
  withAssets(
    "the same bytes under two extensions, one already stored: the other is downloaded",
    state(),
    [fetchStep(offerTwoExt, ""), { ...offerTwoExt, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)],
      assetFiles: [listFile(listTwoExt), pngName, jpgName].sort(), requests: [listPath(imgB)],
    },
    { binaryHeld: heldA, server: fileServer(imgB), assetFiles: { ...stored(listTwoExt), [pngName]: b64(imgB) } },
  ),
  withAssets(
    "a bundle download that fails after the files verified keeps them for the next try",
    state(),
    [fetchStep(offerBC, ""), { op: "restart" }, { op: "beginLaunch", returns: null }, { op: "markHealthy", ranUpdateId: null, frameworkId: FW, returns: true }],
    {
      state: state({ binaryFrameworkId: FW }), loaded: null, launchRan: true,
      assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(),
      requestsAnyOrder: [listPath(listBC), listPath(imgB), listPath(fileBytes("c"))],
    },
    { binaryHeld: heldA, server: bcServer, assetFiles: { [`${"d".repeat(64)}.png`]: b64(imgA) }, assetAges: { [`${"d".repeat(64)}.png`]: 72 * HOUR } },
  ),
  withAssets(
    "the loaded release's placed file is readable by key; other keys are not",
    state(),
    [
      fetchStep(offerB, ""), { ...offerB, returns: "" }, { op: "beginLaunch", returns: file(50) },
      { op: "readAssetFile", key: KEY_B, returns: new TextDecoder().decode(imgB) },
      { op: "readAssetFile", key: KEY_A, returns: null },
      { op: "readAssetFile", key: "assets/src/none.png", returns: null },
    ],
    {
      state: state({ binaryFrameworkId: FW, current: cur(50, false, 1), events: [event(1, "downloaded", id(50))] }),
      loaded: id(50), launchRan: true, files: [id(50)],
    },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), ...fileServer(imgB) } },
  ),
  withAssets(
    "with the embedded bundle running, no file is readable",
    state(),
    [{ op: "beginLaunch", returns: null }, { op: "readAssetFile", key: KEY_B, returns: null }],
    { state: state(), loaded: null, launchRan: true },
    { assetFiles: { [nameOf(bUpdate)]: b64(imgB) } },
  ),
];
assetFetch.push(...assetDownloads);

// The font rule: a `requires.fonts` name is held by the binary or shipped as `fonts/<name>.<ext>`.
const fontBytes = enc.encode("a font, shipped with an update");
const fontEntry = shipped("fonts/nitro_font_shipped.otf", fontBytes);
const fontList = listBytes({ v: 1, files: [fontEntry] });
const fontNoEntryList = listBytes({ v: 1, files: [shipped("fonts/other_font.otf", fontBytes)] });
const nitroFonts = (fonts: string[]) => ({ framework: "nitro-ui" as const, requires: { classes: [], images: [], fonts } });
const fontOffer = await offerOf(fontList, { manifest: nitroFonts(["nitro_font_shipped"]) });
const fontNoEntryOffer = await offerOf(fontNoEntryList, { manifest: nitroFonts(["nitro_font_shipped"]) });
const fontServer = { [listPath(fontList)]: body(fontList), ...fileServer(fontBytes) };
const nitro = { framework: "nitro-ui" };

assetFetch.push(
  withAssets(
    "a shipped font the binary lacks, listed as fonts/<name>.<ext>, downloads and stages",
    state(),
    [fetchStep(fontOffer, ""), { ...fontOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [listFile(fontList), nameOf(fontEntry)].sort(),
      requests: [listPath(fontList), listPath(fontBytes)],
      placements: { [id(50)]: placementOf(sha256OfSync(fontList), { [fontEntry.key]: nameOf(fontEntry) }) },
    },
    { server: fontServer, ...nitro },
  ),
);

const stageFonts: Case[] = [
  withAssets(
    "a shipped font missing from the binary stages when the list ships it as fonts/<name>.<ext>",
    state(),
    [{ ...fontOffer, returns: "" }],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [listFile(fontList), nameOf(fontEntry)].sort(),
      placements: { [id(50)]: placementOf(sha256OfSync(fontList), { [fontEntry.key]: nameOf(fontEntry) }) },
    },
    { assetFiles: { ...stored(fontList), [nameOf(fontEntry)]: b64(fontBytes) }, ...nitro },
  ),
  withAssets(
    "a font name with no fonts/<name> entry in the list is incompatible",
    state(),
    [{ ...fontNoEntryOffer, returns: "incompatible" }],
    {
      state: refusedState("incompatible"), ...none, missingFiles: [id(50)],
      assetFiles: [listFile(fontNoEntryList), nameOf(shipped("fonts/other_font.otf", fontBytes))].sort(),
    },
    { assetFiles: { ...stored(fontNoEntryList), [nameOf(shipped("fonts/other_font.otf", fontBytes))]: b64(fontBytes) }, ...nitro },
  ),
  withAssets(
    "a font name with no list at all is incompatible",
    state(),
    [{ ...(await offerOf(null, { manifest: nitroFonts(["nitro_font_shipped"]) })), returns: "incompatible" }],
    { state: refusedState("incompatible"), ...none, missingFiles: [id(50)], assetFiles: [] },
    nitro,
  ),
  withAssets(
    "a font the binary has needs no entry",
    state(),
    [{ ...(await offerOf(null, { manifest: nitroFonts(["nitro_font_present"]) })), returns: "" }],
    { state: stagedState(), ...none, files: [id(50)], assetFiles: [] },
    nitro,
  ),
  withAssets(
    "a file that vanished after the download is write_failed and changes no state",
    state(),
    [
      fetchStep(offerB, ""), { op: "removeAsset", name: nameOf(bUpdate) }, { ...offerB, returns: "write_failed" },
    ],
    {
      state: state(), ...none, missingFiles: [id(50)], assetFiles: [listFile(listB)],
      requests: [listPath(listB), listPath(imgB)],
    },
    { binaryHeld: heldA, server: { [listPath(listB)]: body(listB), ...fileServer(imgB) } },
  ),
];
stageWithAssets.push(...stageFonts);

// The launch request and the bundle download in native code (hardening-0.5.md, change 1b): `fetchLaunch` and
// `downloadUpdate`, against a fake `env.fetchRequest`.
const bundlePathOf = (bytes: Uint8Array) => `/v1/bundles/${sha256OfSync(bytes)}`;
const getOf = (bytes: Uint8Array) => `GET ${bundlePathOf(bytes)}`;
const downloadStep = (offer: Json, bytes: Uint8Array, returns: string): Json => ({
  op: "downloadUpdate",
  manifest: offer.manifest,
  signature: offer.signature,
  frameworkId: offer.frameworkId,
  path: bundlePathOf(bytes),
  deadlineMs: 10000,
  returns,
});
const goodBundle = bundleBytes();
const goodOffer = await stageStep({}, "");
const goodGet = getOf(goodBundle);
const downloadPlain = (name: string, before: Json | null, steps: Json[], expected: Case["expected"], extra: Partial<Case> = {}): Case =>
  withState(name, before ?? state(), steps, { ...none, ...expected }, extra);
const unchanged = state();

const downloadCases: Case[] = [
  downloadPlain(
    "a bundle of the signed size and hash is written to updates/ and staged",
    null,
    [downloadStep(goodOffer, goodBundle, "")],
    { state: stagedState(), files: [id(50)], updatesDir: [id(50)], requests: [goodGet], requestBodies: [""], requestContentTypes: [""] },
    { server: { [goodGet]: body(goodBundle) } },
  ),
  downloadPlain(
    "a body one byte past the signed size is a hash mismatch, rejected, and no file is left",
    null,
    [downloadStep(goodOffer, goodBundle, "hash")],
    { state: hashRejected.state, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: body(new Uint8Array([...goodBundle, 0])) } },
  ),
  downloadPlain(
    "a body one byte short of the signed size is a hash mismatch",
    null,
    [downloadStep(goodOffer, goodBundle, "hash")],
    { state: hashRejected.state, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: body(goodBundle.slice(0, goodBundle.length - 1)) } },
  ),
  downloadPlain(
    "a wrong SHA-256 is a hash mismatch after one request, with no retry",
    null,
    [downloadStep(goodOffer, goodBundle, "hash")],
    { state: hashRejected.state, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: body(wrongSameSize(goodBundle)) } },
  ),
  downloadPlain(
    "a timeout before the answer is network, and records nothing",
    null,
    [downloadStep(goodOffer, goodBundle, "network")],
    { state: unchanged, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: { timeout: true } } },
  ),
  downloadPlain(
    "a timeout while the body is read is network, and the partial file is deleted",
    null,
    [downloadStep(goodOffer, goodBundle, "network")],
    { state: unchanged, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: { ...body(goodBundle), timeoutInBody: true } } },
  ),
  downloadPlain(
    "a connection failure is network",
    null,
    [downloadStep(goodOffer, goodBundle, "network")],
    { state: unchanged, updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: { network: true } } },
  ),
  downloadPlain(
    "a 404 is missing, and rejected is unchanged",
    null,
    [downloadStep(goodOffer, goodBundle, "missing")],
    { state: unchanged, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
  ),
  downloadPlain(
    "a 503 is server:503",
    null,
    [downloadStep(goodOffer, goodBundle, "server:503")],
    { state: unchanged, missingFiles: [id(50)], updatesDir: [], requests: [goodGet] },
    { server: { [goodGet]: { status: 503, bodyBase64: b64(enc.encode("busy")) } } },
  ),
  downloadPlain(
    "a refused signature makes no request",
    null,
    [downloadStep(await stageStep({ signer: otherKey.privatePem }, ""), goodBundle, "signature")],
    { state: refusedState("signature"), missingFiles: [id(50)], updatesDir: [], requests: [] },
    { server: { [goodGet]: body(goodBundle) } },
  ),
  downloadPlain(
    "an offer for another app makes no request",
    null,
    [downloadStep(await stageStep({ manifest: { appId: "other" } }, ""), goodBundle, "incompatible")],
    { state: refusedState("incompatible"), missingFiles: [id(50)], updatesDir: [], requests: [] },
    { server: { [goodGet]: body(goodBundle) } },
  ),
  downloadPlain(
    "a manifest that is not JSON makes no request and records nothing",
    null,
    [downloadStep(await stageStep({ mutate: () => "not json" }, ""), goodBundle, "invalid")],
    { state: unchanged, updatesDir: [], requests: [] },
  ),
  downloadPlain(
    "the running release is same: pending is cleared and no request is made",
    state({ current: cur(50, true), pending: ref(60) }),
    [downloadStep(goodOffer, goodBundle, "same")],
    { state: state({ current: cur(50, true) }), files: [id(50)], requests: [] },
    { server: { [goodGet]: body(goodBundle) } },
  ),
  downloadPlain(
    "an id in failed is failed_before, with no request",
    state({ failed: [id(50)] }),
    [downloadStep(goodOffer, goodBundle, "failed_before")],
    { state: state({ failed: [id(50)], events: [event(1, "failed", id(50), "failed_before")] }), missingFiles: [id(50)], updatesDir: [], requests: [] },
    { server: { [goodGet]: body(goodBundle) } },
  ),
  downloadPlain(
    "a bundle with another bytecode version is bytecode, rejected, and the file is deleted",
    null,
    [downloadStep(await stageStep({ bundle: bundleBytes(97) }, ""), bundleBytes(97), "bytecode")],
    { state: refusedState("bytecode"), missingFiles: [id(50)], updatesDir: [], requests: [getOf(bundleBytes(97))] },
    { server: { [getOf(bundleBytes(97))]: body(bundleBytes(97)) } },
  ),
  withAssets(
    "the asset list first, then the bundle: the placement is written and the list stays",
    state(),
    [fetchStep(abOffer, ""), downloadStep(abOffer, goodBundle, "")],
    {
      state: stagedState(), ...none, files: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`], updatesDir: [id(50)],
      requests: [listPath(listAB), goodGet], placements: { [id(50)]: placementOf(sha256OfSync(listAB), {}) },
    },
    { binaryHeld: heldAB, server: { ...abServer, [goodGet]: body(goodBundle) } },
  ),
  withAssets(
    "the bundle's download fails after the asset list: fetching is empty and the list is kept for the retry",
    state(),
    [fetchStep(abOffer, ""), downloadStep(abOffer, goodBundle, "network")],
    { state: unchanged, ...none, missingFiles: [id(50)], assetFiles: [`${sha256OfSync(listAB)}.json`], updatesDir: [], requests: [listPath(listAB), goodGet] },
    { binaryHeld: heldAB, server: { ...abServer, [goodGet]: { timeout: true } } },
  ),
];

const launchStep = (returns: Json, path = "/v1/launch", bodyText = '{"appId":"my-app"}'): Json => ({
  op: "fetchLaunch", path, body: bodyText, deadlineMs: 10000, returnsJson: returns,
});
const LAUNCH_CAP = 1048576;
const POST = "POST /v1/launch";
const launchExpected = { state: unchanged, ...none, requests: [POST], requestBodies: ['{"appId":"my-app"}'], requestContentTypes: ["application/json"] };
const launchAnswer = JSON.stringify({ action: "none", eventsAccepted: true });
downloadCases.push(
  downloadPlain(
    "fetchLaunch posts the body as JSON and returns the status and the body",
    null,
    [launchStep({ status: 200, body: launchAnswer })],
    launchExpected,
    { server: { [POST]: { status: 200, bodyBase64: b64(enc.encode(launchAnswer)) } } },
  ),
  downloadPlain(
    "fetchLaunch returns the body of a 400",
    null,
    [launchStep({ status: 400, body: '{"error":"invalid_request"}' })],
    launchExpected,
    { server: { [POST]: { status: 400, bodyBase64: b64(enc.encode('{"error":"invalid_request"}')) } } },
  ),
  downloadPlain(
    "fetchLaunch returns the status and the body of a 503",
    null,
    [launchStep({ status: 503, body: "down" })],
    launchExpected,
    { server: { [POST]: { status: 503, bodyBase64: b64(enc.encode("down")) } } },
  ),
  downloadPlain(
    "fetchLaunch returns an answer of exactly 1 MiB",
    null,
    [{ op: "fetchLaunch", path: "/v1/launch", body: '{"appId":"my-app"}', deadlineMs: 10000, returnsStatus: 200, returnsBodyLength: LAUNCH_CAP }],
    launchExpected,
    { server: { [POST]: { status: 200, bodyLength: LAUNCH_CAP } } },
  ),
  downloadPlain(
    "fetchLaunch answers too_large for an answer one byte past 1 MiB",
    null,
    [launchStep({ error: "too_large" })],
    launchExpected,
    { server: { [POST]: { status: 200, bodyLength: LAUNCH_CAP + 1 } } },
  ),
  downloadPlain(
    "fetchLaunch answers timeout when the deadline passed before the answer",
    null,
    [launchStep({ error: "timeout" })],
    launchExpected,
    { server: { [POST]: { timeout: true } } },
  ),
  downloadPlain(
    "fetchLaunch answers timeout when the deadline passed while the body was read",
    null,
    [launchStep({ error: "timeout" })],
    launchExpected,
    { server: { [POST]: { status: 200, bodyBase64: b64(enc.encode(launchAnswer)), timeoutInBody: true } } },
  ),
  downloadPlain(
    "fetchLaunch answers network for a connection failure",
    null,
    [launchStep({ error: "network" })],
    launchExpected,
    { server: { [POST]: { network: true } } },
  ),
);

// Cleanup (update-assets.md, section 4, "Cleanup"), run by `markHealthy`; and what `beginLaunch` deletes.
const nameFor = (n: string, ext = "png") => `${sha256OfSync(enc.encode(`cleanup ${n}`))}.${ext}`;
const record = (list: string, placed: Record<string, string>) => JSON.stringify({ v: 1, list: list.replace(/\.json$/, ""), placed });
const recordPath = (n: number) => `updates/${id(n)}/.torq-assets.json`;
const anyBytes = b64(enc.encode("file"));
const files = (...names: string[]) => Object.fromEntries(names.map((name) => [name, anyBytes]));
const ages = (age: number, ...names: string[]) => Object.fromEntries(names.map((name) => [name, age]));
const healthy = [{ op: "beginLaunch", returns: file(1) }, { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true }];
const healthyState = (extra: Json = {}) => state({ binaryFrameworkId: FW, current: cur(1, true), ...extra });

const LIST = nameFor("list", "json");
const A = nameFor("a");
const B = nameFor("b");
const X = nameFor("x");
const Y = nameFor("y");
const Z = nameFor("z");
const kept1 = { [recordPath(1)]: record(LIST, { "assets/a.png": A }) };

const cleanupCases = (): Case[] => [
  withAssets(
    "a file no kept record names and older than 48 hours is deleted; the kept release's files stay however old",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], assetFiles: [LIST, A] },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, X), assetAges: ages(72 * HOUR, LIST, A, X) },
  ),
  withAssets(
    "a file younger than 48 hours is kept, so one that verified before a hash failure outlasts the 24-hour rejection",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, assetFiles: [LIST, A, X, Y, Z].sort() },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, X, Y, Z), assetAges: { [X]: 30 * HOUR, [Y]: 47 * HOUR, [Z]: 0 } },
  ),
  withAssets(
    "48 hours exactly is kept; one second more is deleted",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, assetFiles: [LIST, A, X].sort() },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, X, Y), assetAges: { [X]: 48 * HOUR, [Y]: 48 * HOUR + 1000 } },
  ),
  withAssets(
    "a file with a modification time after now (the clock moved back) is deleted",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, assetFiles: [LIST, A].sort() },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, X, Y), assetAges: { [X]: -HOUR, [Y]: -48 * HOUR } },
  ),
  withAssets(
    "a file the kept previous release names is kept",
    state({ current: cur(2, true), previous: ref(1) }),
    [{ op: "beginLaunch", returns: file(2) }, { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW, returns: true }],
    {
      state: healthyState({ current: cur(2, true), previous: ref(1) }), loaded: id(2), launchRan: true, files: [id(1), id(2)],
      assetFiles: [LIST, A, B, nameFor("list2", "json")].sort(),
    },
    {
      files: [id(1), id(2)],
      preFiles: { ...kept1, [recordPath(2)]: record(nameFor("list2", "json"), { "assets/b.png": B }) },
      assetFiles: files(LIST, A, B, X, nameFor("list2", "json")), assetAges: ages(72 * HOUR, LIST, A, B, X, nameFor("list2", "json")),
    },
  ),
  withAssets(
    "a file the pending release names is kept, however old, once stageUpdate has emptied fetching",
    state({ current: cur(1, true) }),
    [
      { op: "beginLaunch", returns: file(1) },
      fetchStep(offerBC, ""),
      { ...offerBC, returns: "" },
      { op: "ageAsset", name: nameOf(bUpdate), ageMs: 72 * HOUR },
      { op: "ageAsset", name: nameOf(cUpdate), ageMs: 72 * HOUR },
      { op: "ageAsset", name: listFile(listBC), ageMs: 72 * HOUR },
      { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true },
    ],
    {
      state: healthyState({ pending: ref(50), events: [event(1, "downloaded", id(50))] }), loaded: id(1), launchRan: true,
      files: [id(1), id(50)], assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(),
    },
    {
      files: [id(1)], binaryHeld: heldA, server: bcServer,
      assetFiles: { [X]: anyBytes }, assetAges: { [X]: 72 * HOUR },
    },
  ),
  withAssets(
    "a release that is no longer kept loses its folder and its files",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], missingFiles: [id(3)], assetFiles: [] },
    {
      files: [id(1), id(3)],
      preFiles: { [recordPath(3)]: record(LIST, { "assets/a.png": A }) },
      assetFiles: files(LIST, A), assetAges: ages(72 * HOUR, LIST, A),
    },
  ),
  withAssets(
    "a file in fetching is kept, including one stored before the download, however old",
    state({ current: cur(1, true) }),
    [
      { op: "beginLaunch", returns: file(1) },
      fetchStep(offerBC, ""),
      { op: "ageAsset", name: nameOf(bUpdate), ageMs: 72 * HOUR },
      { op: "ageAsset", name: nameOf(cUpdate), ageMs: 72 * HOUR },
      { op: "ageAsset", name: listFile(listBC), ageMs: 72 * HOUR },
      { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true },
    ],
    {
      state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)],
      assetFiles: [listFile(listBC), nameOf(bUpdate), nameOf(cUpdate)].sort(),
    },
    {
      files: [id(1)], binaryHeld: heldA, server: bcServer,
      assetFiles: { [nameOf(bUpdate)]: b64(imgB), [X]: anyBytes }, assetAges: { [nameOf(bUpdate)]: 72 * HOUR, [X]: 72 * HOUR },
    },
  ),
  withAssets(
    "a record that cannot be read deletes no asset store file",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], assetFiles: [LIST, A, X].sort() },
    { files: [id(1)], preFiles: { [recordPath(1)]: "not json" }, assetFiles: files(LIST, A, X), assetAges: ages(72 * HOUR, LIST, A, X) },
  ),
  withAssets(
    "a record of the wrong shape cannot be read either",
    state({ current: cur(1, true) }), healthy,
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], assetFiles: [LIST, A, X].sort() },
    {
      files: [id(1)], preFiles: { [recordPath(1)]: JSON.stringify({ v: 2, list: LIST, placed: {} }) },
      assetFiles: files(LIST, A, X), assetAges: ages(72 * HOUR, LIST, A, X),
    },
  ),
  withAssets(
    "one unreadable record among the kept releases deletes no asset store file",
    state({ current: cur(2, true), previous: ref(1) }),
    [{ op: "beginLaunch", returns: file(2) }, { op: "markHealthy", ranUpdateId: id(2), frameworkId: FW, returns: true }],
    {
      state: healthyState({ current: cur(2, true), previous: ref(1) }), loaded: id(2), launchRan: true, files: [id(1), id(2)],
      assetFiles: [LIST, A, X].sort(),
    },
    {
      files: [id(1), id(2)], preFiles: { ...kept1, [recordPath(2)]: "{" },
      assetFiles: files(LIST, A, X), assetAges: ages(72 * HOUR, LIST, A, X),
    },
  ),
  withAssets(
    "the loaded release's files are kept after rollBackToEmbedded clears current",
    state({ current: cur(1, true) }),
    [
      { op: "beginLaunch", returns: file(1) },
      { op: "resetToEmbedded" },
      { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true },
    ],
    { state: state({ binaryFrameworkId: FW }), loaded: id(1), launchRan: true, files: [id(1)], assetFiles: [LIST, A].sort() },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, X), assetAges: ages(72 * HOUR, LIST, A, X) },
  ),
  withAssets(
    "cleanup leaves a temporary file of a download in progress alone",
    state({ current: cur(1, true) }),
    [
      { op: "beginLaunch", returns: file(1) },
      { op: "writeAsset", name: ".tmp-in-progress", base64: anyBytes },
      { op: "ageAsset", name: ".tmp-in-progress", ageMs: 72 * HOUR },
      { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true },
    ],
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], assetFiles: [".tmp-in-progress", A, LIST].sort() },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A), assetAges: ages(1 * HOUR, LIST, A) },
  ),
  withAssets(
    "cleanup leaves a temporary bundle in updates/ alone, and deletes an unkept release folder",
    state({ current: cur(1, true) }),
    [{ op: "beginLaunch", returns: file(1) }, { op: "writeFile", path: "updates/.tmp-bundle-in-progress", text: "x" }, { op: "markHealthy", ranUpdateId: id(1), frameworkId: FW, returns: true }],
    { state: healthyState(), loaded: id(1), launchRan: true, files: [id(1)], missingFiles: [id(9)], updatesDir: [".tmp-bundle-in-progress", id(1)].sort() },
    { files: [id(1), id(9)] },
  ),
  withAssets(
    "beginLaunch deletes the temporary files a dead process left",
    state({ current: cur(1, true) }),
    [{ op: "beginLaunch", returns: file(1) }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true, assetFiles: [A] },
    { files: [id(1)], assetFiles: files(A, ".tmp-0001", ".tmp-0002") },
  ),
  withAssets(
    "a new binary deletes the asset store with the updates",
    state({ binaryKey: "0.9.0/1/50", current: cur(1, true), binaryFrameworkId: FW }),
    [{ op: "beginLaunch", returns: null }],
    { state: state(), loaded: null, launchRan: true, missingFiles: [id(1)], assetFiles: [] },
    { files: [id(1)], preFiles: kept1, assetFiles: files(LIST, A, ".tmp-0001") },
  ),
];
const cleanup = cleanupCases();

// The counting rule of each platform (TorqLaunchRule).
const launchRule = {
  ios: [
    { name: "a scene in the foreground and the app is active", foregroundScenes: 1, applicationState: "active", counts: true },
    { name: "a scene in the foreground and the app is inactive", foregroundScenes: 1, applicationState: "inactive", counts: true },
    { name: "a scene in the foreground while applicationState is still background", foregroundScenes: 1, applicationState: "background", counts: true },
    { name: "a scene connected in the background (a silent push that connects one; counted later, if it comes to the foreground)", foregroundScenes: 0, applicationState: "background", counts: false },
    { name: "a cold start in willConnectTo, its scene still unattached (counted at willEnterForeground)", foregroundScenes: 0, applicationState: "background", counts: false },
    { name: "no scene and the app is inactive (an app that starts React Native in didFinishLaunching)", foregroundScenes: 0, applicationState: "inactive", counts: true },
    { name: "no scene and the app is active", foregroundScenes: 0, applicationState: "active", counts: true },
    { name: "no scene and the app is in the background (a silent push)", foregroundScenes: 0, applicationState: "background", counts: false },
  ],
  android: [
    { name: "the created activity is a ReactActivity", activityIsReact: true, counts: true },
    { name: "another activity was created first, such as a call screen", activityIsReact: false, counts: false },
  ],
};

// torq-binary.json (TorqBinary). `platform` is the platform the device runs; `parsed` is null when the file is refused.
const HEX = "0123456789abcdef".repeat(4);
const binaryFile = (o: Json = {}) => ({
  v: 1,
  framework: "react-native",
  platform: "ios",
  frameworkId: HEX,
  engine: "expo-fingerprint@0.22.0+torq1",
  sources: [{ type: "dir", id: "ios", hash: HEX }],
  writer: "react-native-torq@0.5.0",
  ...o,
});
const without = (o: Json, key: string) => {
  const copy = { ...o };
  delete copy[key];
  return copy;
};
const binaryCase = (name: string, platform: string, file: Json | string, ok: boolean) => ({
  name,
  platform,
  text: typeof file === "string" ? file : JSON.stringify(file),
  parsed: ok
    ? { framework: "react-native", platform, frameworkId: (file as Json).frameworkId, engine: (file as Json).engine }
    : null,
});
const binary = [
  binaryCase("a good iOS file", "ios", binaryFile(), true),
  binaryCase("a good Android file", "android", binaryFile({ platform: "android" }), true),
  binaryCase("sources and writer are not needed", "ios", without(without(binaryFile(), "sources"), "writer"), true),
  binaryCase("unknown fields are ignored", "ios", binaryFile({ extra: 1 }), true),
  binaryCase("a file for the other platform", "android", binaryFile(), false),
  binaryCase("an Android file on iOS", "ios", binaryFile({ platform: "android" }), false),
  binaryCase("v is 2", "ios", binaryFile({ v: 2 }), false),
  binaryCase("v is text", "ios", binaryFile({ v: "1" }), false),
  binaryCase("v is missing", "ios", without(binaryFile(), "v"), false),
  binaryCase("framework is nitro-ui", "ios", binaryFile({ framework: "nitro-ui" }), false),
  binaryCase("framework is missing", "ios", without(binaryFile(), "framework"), false),
  binaryCase("platform is missing", "ios", without(binaryFile(), "platform"), false),
  binaryCase("platform is not a platform", "ios", binaryFile({ platform: "web" }), false),
  binaryCase("frameworkId has 63 characters", "ios", binaryFile({ frameworkId: HEX.slice(1) }), false),
  binaryCase("frameworkId has 65 characters", "ios", binaryFile({ frameworkId: HEX + "a" }), false),
  binaryCase("frameworkId has uppercase hex", "ios", binaryFile({ frameworkId: HEX.toUpperCase() }), false),
  binaryCase("frameworkId is not hex", "ios", binaryFile({ frameworkId: "g".repeat(64) }), false),
  binaryCase("frameworkId is a number", "ios", binaryFile({ frameworkId: 1 }), false),
  binaryCase("frameworkId is missing", "ios", without(binaryFile(), "frameworkId"), false),
  binaryCase("engine is empty", "ios", binaryFile({ engine: "" }), false),
  binaryCase("engine is a number", "ios", binaryFile({ engine: 3 }), false),
  binaryCase("engine is missing", "ios", without(binaryFile(), "engine"), false),
  binaryCase("invalid JSON", "ios", "{not json", false),
  binaryCase("an empty file", "ios", "", false),
  binaryCase("a JSON array", "ios", "[]", false),
  binaryCase("JSON null", "ios", "null", false),
];

async function writeJson(name: string, value: unknown) {
  await Bun.write(new URL(`./${name}.json`, import.meta.url), JSON.stringify(value, null, 2) + "\n");
  console.log(`wrote ${name}.json`);
}

async function write(name: string, cases: Case[]) {
  const path = new URL(`./${name}.json`, import.meta.url);
  await Bun.write(path, JSON.stringify({ defaults, cases }, null, 2) + "\n");
  console.log(`wrote ${name}.json: ${cases.length} cases`);
}
await write("begin-launch", beginLaunch);
await write("operations", operations);
await write("stage-update", [...stageUpdate, ...stageWithAssets]);
await write("asset-fetch", assetFetch);
await write("download", downloadCases);
await write("cleanup", cleanup);
await writeJson("launch-rule", launchRule);
await writeJson("binary", binary);
