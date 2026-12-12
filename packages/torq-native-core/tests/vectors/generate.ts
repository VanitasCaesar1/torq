// Generates begin-launch.json, operations.json and stage-update.json for the Swift and Kotlin tests.
// Run: bun packages/torq-native-core/tests/vectors/generate.ts
//
// Case format (all three files):
//   defaults: config, binaryKey, today, nowMs (epoch ms), embeddedBytecodeVersion, fonts
//   cases[]:  name, only? ("ios"), binaryKey?, today?, nowMs?, files? (update ids whose directory exists before),
//             stateFile (null: no file | { json } | { raw }), steps[],
//             expected { state, loaded, launchRan, files, missingFiles }
// UUIDs handed out by the store are 00000000-0000-4000-8000-00000000000N, N counting from 1
// (a fresh state's installId takes the first one). A step's `returns` is checked against its return value.
import { canonicalManifest, generateKeyPair, sha256Hex, signManifest, type Manifest } from "torq-protocol";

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
const defaults = { config, binaryKey: BINARY_KEY, today: TODAY, nowMs: NOW, embeddedBytecodeVersion: 96, fonts: ["nitro_font_present"] };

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

interface Case {
  name: string;
  binaryKey?: string;
  today?: string;
  nowMs?: number;
  files?: string[];
  only?: "ios" | "android"; // the case runs on this platform only
  stateFile: { json: Json } | { raw: string } | null;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean; files?: string[]; missingFiles?: string[] };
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
  withState("same binary, confirmed current: loads it, attempts unchanged",
    state({ current: cur(1, true) }), [{ ...begin, returns: file(1) }],
    { state: state({ current: cur(1, true) }), loaded: id(1), launchRan: true }),
  withState("pending is promoted over a confirmed current, which becomes previous",
    state({ current: cur(1, true), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(1) }), loaded: id(2), launchRan: true }),
  withState("pending is promoted over an unconfirmed current, previous stays",
    state({ current: cur(1, false, 0), previous: ref(0), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(0) }), loaded: id(2), launchRan: true }),
  withState("pending is promoted over an unconfirmed current that already ran once: previous stays, nothing fails",
    state({ current: cur(1, false, 1), previous: ref(0), pending: ref(2) }), [{ ...begin, returns: file(2) }],
    { state: state({ current: cur(2, false, 1), previous: ref(0) }), loaded: id(2), launchRan: true }),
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
];

// A pending update, promoted by beginLaunch, with a confirmed current to fall back to.
const promoted = state({ current: cur(1, true), pending: ref(2) });

const operations: Case[] = [
  withState("stageUpdate with the current id clears pending and writes nothing",
    state({ current: cur(1, true), pending: ref(2) }),
    [{ op: "stageUpdate", manifest: JSON.stringify({ id: id(1) }), signature: "", bundleBase64: "", frameworkId: FW, returns: "" }],
    { state: state({ current: cur(1, true) }), loaded: null, launchRan: false, missingFiles: [id(1)] }),
  withState("rejectUpdate on the pending id fails it and clears pending",
    state({ current: cur(1, true), pending: ref(2) }),
    [{ op: "rejectUpdate", manifest: JSON.stringify({ id: id(2), frameworkId: FW2 }), reason: "incompatible" }],
    {
      state: state({ current: cur(1, true), failed: [id(2)], events: [event(1, "failed", id(2), "incompatible")] }),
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
    pending: before.pending?.id === id(n) ? null : before.pending,
    rejected: [...before.rejected.filter((r: Json) => r.id !== id(n)), rej(n, extra.nowMs ?? NOW)].slice(-10),
    events: [...before.events, event(before.events.length + 1, "failed", id(n), "hash")],
  });
  return withState(name, before, [step], { state: expected, loaded: null, launchRan: false, missingFiles: [id(n)] }, extra);
}

async function failing(name: string, o: StageOptions, reason: string, before: Json = state(), recordsFailure = true): Promise<Case> {
  const n = o.n ?? 50;
  const step = await stageStep(o, reason);
  const expected = recordsFailure
    ? state({
        ...before,
        failed: [...before.failed.filter((x: string) => x !== id(n)), id(n)],
        events: [...before.events, event(before.events.length + 1, "failed", id(n), reason)],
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
  await rejectedHash("hash mismatch clears pending when pending holds that id", { manifest: { bundle: { sha256: await sha256Hex(badBundle), size: 113 } } }, state({ pending: ref(50) })),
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
];

async function write(name: string, cases: Case[]) {
  const path = new URL(`./${name}.json`, import.meta.url);
  await Bun.write(path, JSON.stringify({ defaults, cases }, null, 2) + "\n");
  console.log(`wrote ${name}.json: ${cases.length} cases`);
}
await write("begin-launch", beginLaunch);
await write("operations", operations);
await write("stage-update", stageUpdate);
