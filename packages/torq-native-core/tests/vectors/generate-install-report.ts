// Generates install-report.json for the Swift and Kotlin tests. It reads the defaults (config, binary key, clock) from
// operations.json, so it needs no new signing key and leaves the other vector files alone.
// Run: bun packages/torq-native-core/tests/vectors/generate-install-report.ts
//
// The case format is the one in generate.ts, with these steps:
//   { op: "setInstallReport", json }              the text JavaScript gives native, stored as it is
//   { op: "getInstallReport", returns }           the stored text, or "" when there is none
//   { op: "stateJsonHas", key, returns }          "yes" or "no": whether `getState()` has a top-level `key`
// The state file leaves `installReport` out while there is none. Native never parses the text, so the cases use text
// that is not a report on purpose.

const operations = JSON.parse(await Bun.file(new URL("./operations.json", import.meta.url)).text());
const defaults = operations.defaults;

const BINARY_KEY = defaults.binaryKey as string;
const FW = "a".repeat(64);
const updateId = (n: number) => `0193a5c0-0000-7000-8000-${String(n).padStart(12, "0")}`;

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

const REPORT = JSON.stringify({
  releaseId: updateId(2),
  label: 13,
  at: defaults.nowMs,
  install: { outcome: "staged" },
  launch: null,
});
const OTHER = JSON.stringify({
  releaseId: null,
  label: null,
  at: defaults.nowMs,
  install: { outcome: "failed", step: "verify", code: "invalid" },
  launch: null,
});

const set = (json: string) => ({ op: "setInstallReport", json });
const get = (returns: string) => ({ op: "getInstallReport", returns });
const stateHas = (key: string, returns: "yes" | "no") => ({ op: "stateJsonHas", key, returns });
const confirmed = { id: updateId(1), frameworkId: FW, confirmed: true, attempts: 0 };

interface Case {
  name: string;
  stateFile: { json: Json } | { raw: string } | null;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean };
}
const withState = (name: string, s: Json | null, steps: Json[], expected: Case["expected"]): Case => ({
  name,
  stateFile: s === null ? null : { json: s },
  steps,
  expected,
});
const done = (st: Json): Case["expected"] => ({ state: st, loaded: null, launchRan: false });

const cases: Case[] = [
  withState("there is no report until one is set", state(), [get("")], done(state())),
  withState(
    "a report is stored as the text it was given, and read back",
    state(),
    [set(REPORT), get(REPORT)],
    done(state({ installReport: REPORT })),
  ),
  withState(
    "native does not parse the text: anything is stored and returned",
    state(),
    [set("not json at all"), get("not json at all")],
    done(state({ installReport: "not json at all" })),
  ),
  withState(
    "a later report replaces the earlier one",
    state(),
    [set(REPORT), set(OTHER), get(OTHER)],
    done(state({ installReport: OTHER })),
  ),
  withState(
    "an empty string clears the report, and the file leaves the field out",
    state({ installReport: REPORT }),
    [set(""), get("")],
    done(state()),
  ),
  withState(
    "a report in state.json is still there after a reload",
    state({ installReport: REPORT }),
    [get(REPORT)],
    done(state({ installReport: REPORT })),
  ),
  withState("a state file without the field loads as before", state({ current: confirmed }), [
    { op: "beginLaunch", returns: `updates/${updateId(1)}/main.hbc` },
    get(""),
  ], { state: state({ current: confirmed }), loaded: updateId(1), launchRan: true }),
  withState(
    "a value that is not text counts as no report and does not reset the update state",
    state({ current: confirmed, installReport: 7 }),
    [{ op: "beginLaunch", returns: `updates/${updateId(1)}/main.hbc` }, get("")],
    { state: state({ current: confirmed }), loaded: updateId(1), launchRan: true },
  ),
  withState(
    "getState does not carry the report",
    state({ installReport: REPORT }),
    [stateHas("installReport", "no"), stateHas("config", "yes"), get(REPORT)],
    done(state({ installReport: REPORT })),
  ),
  withState(
    "the same binary keeps the report across a launch",
    state({ current: confirmed, installReport: REPORT }),
    [{ op: "beginLaunch", returns: `updates/${updateId(1)}/main.hbc` }, get(REPORT)],
    { state: state({ current: confirmed, installReport: REPORT }), loaded: updateId(1), launchRan: true },
  ),
  withState(
    "resetToEmbedded keeps the report",
    state({ current: confirmed, installReport: REPORT }),
    [{ op: "resetToEmbedded" }, get(REPORT)],
    done(state({ installReport: REPORT })),
  ),
];

await Bun.write(new URL("./install-report.json", import.meta.url), JSON.stringify({ defaults, cases }, null, 2) + "\n");
console.log(`wrote install-report.json: ${cases.length} cases`);
