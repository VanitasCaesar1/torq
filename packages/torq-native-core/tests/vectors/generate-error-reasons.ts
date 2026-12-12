// Generates error-reasons.json for the Swift and Kotlin tests. It reads the defaults (config, binary key, clock) from
// operations.json, so it needs no new signing key and leaves the other vector files alone.
// Run: bun packages/torq-native-core/tests/vectors/generate-error-reasons.ts
//
// The case format is the one in generate.ts, with the steps `reportFailure` and `reportEvent`. A `js_error@<frames>`
// reason (error-reports.md, E11) is stored as given and sent as given: native never reads it.

const operations = JSON.parse(await Bun.file(new URL("./operations.json", import.meta.url)).text());
const defaults = operations.defaults;

const BINARY_KEY = defaults.binaryKey as string;
const FW = "a".repeat(64);
const TODAY = defaults.today as string;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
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
const cur = (n: number, confirmed: boolean, attempts = 0) => ({ id: updateId(n), frameworkId: FW, confirmed, attempts });
const ref = (n: number) => ({ id: updateId(n), frameworkId: FW });
const event = (n: number, type: string, id: string, reason: string): Json => ({
  id: uuid(n),
  type,
  updateId: id,
  reason,
  day: TODAY,
});

// The strings a device writes: the shared stack vectors' frames, and the 96-character worst case.
const REASONS = [
  "js_error@3217.3301",
  "js_error@3930.3978.146",
  "js_error@9",
  "js_error@2147483647.2147483646.2147483645.2147483644.2147483643.2147483642.2147483641.2147483640",
];

const begin = { op: "beginLaunch" };

interface Case {
  name: string;
  stateFile: { json: Json } | null;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean };
}
const done = (st: Json, loaded: string): Case["expected"] => ({ state: st, loaded, launchRan: true });

const cases: Case[] = REASONS.flatMap((reason): Case[] => [
  {
    name: `reportFailure stores ${reason} unchanged on the failed event`,
    stateFile: { json: state({ current: cur(1, true), pending: ref(2) }) },
    steps: [{ ...begin, returns: `updates/${updateId(2)}/main.hbc` }, { op: "reportFailure", reason }],
    expected: done(
      state({ current: cur(1, true, 0), failed: [updateId(2)], events: [event(1, "failed", updateId(2), reason)] }),
      updateId(2),
    ),
  },
  {
    name: `reportEvent stores ${reason} unchanged on the js_error event`,
    stateFile: { json: state({ current: cur(1, true) }) },
    steps: [
      { ...begin, returns: `updates/${updateId(1)}/main.hbc` },
      { op: "reportEvent", event: { event: "js_error", reason } },
    ],
    expected: done(state({ current: cur(1, true), events: [event(1, "js_error", updateId(1), reason)] }), updateId(1)),
  },
]);

await Bun.write(new URL("./error-reasons.json", import.meta.url), JSON.stringify({ defaults, cases }, null, 2) + "\n");
console.log(`wrote error-reasons.json: ${cases.length} cases`);
