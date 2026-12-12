// Generates announcements.json for the Swift and Kotlin tests. It reads the defaults (config, binary key, clock)
// from operations.json, so it needs no new signing key and leaves the other vector files alone.
// Run: bun packages/torq-native-core/tests/vectors/generate-announcements.ts
//
// The case format is the one in generate.ts, with these steps added:
//   { op: "setAnnouncements", json: <text> } or { op: "setAnnouncements", items: <value, sent as JSON> }
//   { op: "dismissAnnouncement", id }
//   { op: "getAnnouncements", returnsJson: <array> }   compares the answer as JSON, so key order does not matter
// The state file leaves `announcements` and `dismissedAnnouncements` out while they are empty.

const operations = JSON.parse(await Bun.file(new URL("./operations.json", import.meta.url)).text());
const defaults = operations.defaults;

const BINARY_KEY = defaults.binaryKey as string;
const FW = "a".repeat(64);
const id = (n: number) => `0193a5c0-0000-7000-8000-${String(n).padStart(12, "0")}`;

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

const item = (n: number, extra: Json = {}): Json => ({ id: `ann-${n}`, title: `Title ${n}`, body: `Body ${n}`, ...extra });

const set = (items: unknown) => ({ op: "setAnnouncements", items });
const setText = (json: string) => ({ op: "setAnnouncements", json });
const dismiss = (announcement: string) => ({ op: "dismissAnnouncement", id: announcement });
const shows = (...items: Json[]) => ({ op: "getAnnouncements", returnsJson: items });

interface Case {
  name: string;
  stateFile: { json: Json } | { raw: string } | null;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean; files?: string[]; missingFiles?: string[] };
}
const withState = (name: string, s: Json, steps: Json[], expectedState: Json, loaded: string | null = null, launchRan = false): Case => ({
  name,
  stateFile: { json: s },
  steps,
  expected: { state: expectedState, loaded, launchRan },
});

const withEnd = item(1, { url: "https://example.com/news", endsAt: "2026-12-24T02:00:00.000Z" });
const confirmed = { id: id(1), frameworkId: FW, confirmed: true, attempts: 0 };
const manyIds = Array.from({ length: 52 }, (_, i) => `ann-${100 + i}`);

const cases: Case[] = [
  withState(
    "a launch response's announcements are stored, with url and endsAt",
    state(),
    [set([withEnd, item(2)]), shows(withEnd, item(2))],
    state({ announcements: [withEnd, item(2)] }),
  ),
  withState(
    "only the first 3 are kept",
    state(),
    [set([item(1), item(2), item(3), item(4), item(5)]), shows(item(1), item(2), item(3))],
    state({ announcements: [item(1), item(2), item(3)] }),
  ),
  withState(
    "items without a usable id, title or body are skipped, and a repeated id keeps its first",
    state(),
    [
      set([
        { title: "no id", body: "x" },
        { id: "", title: "empty id", body: "x" },
        { id: "a", title: "", body: "empty title" },
        { id: "b", title: "no body" },
        { id: "c", title: "number body", body: 5 },
        "not an object",
        null,
        item(1, { url: 7, endsAt: false }),
        item(1, { title: "repeated id" }),
        item(2),
      ]),
      shows(item(1), item(2)),
    ],
    state({ announcements: [item(1), item(2)] }),
  ),
  withState(
    "text that is not a JSON array changes nothing",
    state({ announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
    [setText("garbage"), setText("{}"), setText(""), setText('"text"'), setText("null"), shows()],
    state({ announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
  ),
  withState(
    "an empty array clears the announcements and the dismissals",
    state({ announcements: [item(1), item(2)], dismissedAnnouncements: ["ann-1"] }),
    [set([]), shows()],
    state(),
  ),
  withState(
    "a dismissed announcement is hidden, and the others stay",
    state({ announcements: [item(1), item(2)] }),
    [dismiss("ann-1"), shows(item(2))],
    state({ announcements: [item(1), item(2)], dismissedAnnouncements: ["ann-1"] }),
  ),
  withState(
    "a dismissal survives the next launch response that still sends the announcement",
    state({ announcements: [item(1), item(2)], dismissedAnnouncements: ["ann-1"] }),
    [set([item(1), item(2), item(3)]), shows(item(2), item(3))],
    state({ announcements: [item(1), item(2), item(3)], dismissedAnnouncements: ["ann-1"] }),
  ),
  withState(
    "a dismissal is dropped once its announcement is no longer sent, so it shows again if it comes back",
    state({ announcements: [item(1), item(2)], dismissedAnnouncements: ["ann-1"] }),
    [set([item(2)]), shows(item(2)), set([item(1), item(2)]), shows(item(1), item(2))],
    state({ announcements: [item(1), item(2)] }),
  ),
  withState(
    "dismissing an empty or a repeated id changes nothing",
    state({ announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
    [dismiss(""), dismiss("ann-1"), shows()],
    state({ announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
  ),
  withState(
    "at most 50 dismissed ids are kept, the oldest dropped",
    state(),
    manyIds.map(dismiss),
    state({ dismissedAnnouncements: manyIds.slice(2) }),
  ),
  withState(
    "a stored list longer than 3 is read as its first 3",
    state({ announcements: [item(1), item(2), item(3), item(4), item(5)] }),
    [shows(item(1), item(2), item(3))],
    // Reading writes nothing, so the file keeps what it had.
    state({ announcements: [item(1), item(2), item(3), item(4), item(5)] }),
  ),
  withState(
    "announcements that cannot be read do not reset the update state",
    state({ current: confirmed, announcements: "nope", dismissedAnnouncements: { a: 1 } }),
    [{ op: "beginLaunch", returns: `updates/${id(1)}/main.hbc` }, shows()],
    state({ current: confirmed }),
    id(1),
    true,
  ),
  withState(
    "announcement items of the wrong shape read as none, and the update state stays",
    state({ current: confirmed, announcements: [{ id: 5 }, 7], dismissedAnnouncements: [1, 2] }),
    [{ op: "beginLaunch", returns: `updates/${id(1)}/main.hbc` }, shows()],
    state({ current: confirmed }),
    id(1),
    true,
  ),
  withState(
    "announcements do not change the launch, health and rollback bookkeeping around them",
    state({ current: confirmed, pending: { id: id(2), frameworkId: FW }, announcements: [item(1)] }),
    [
      { op: "beginLaunch", returns: `updates/${id(2)}/main.hbc` },
      set([item(1), item(2)]),
      dismiss("ann-1"),
      { op: "reportFailure", reason: "js_error" },
      shows(item(2)),
    ],
    state({
      current: confirmed,
      failed: [id(2)],
      events: [
        { id: "00000000-0000-4000-8000-000000000001", type: "failed", updateId: id(2), reason: "js_error", day: defaults.today },
      ],
      announcements: [item(1), item(2)],
      dismissedAnnouncements: ["ann-1"],
    }),
    id(2), // reportFailure falls back in the state; the loaded id of this process stays
    true,
  ),
  withState(
    "a new binary clears the updates and keeps the announcements",
    state({ binaryKey: "0.9.0/1/1", current: confirmed, announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
    [{ op: "beginLaunch", returns: null }, shows()],
    state({ announcements: [item(1)], dismissedAnnouncements: ["ann-1"] }),
    null,
    true,
  ),
  withState(
    "resetToEmbedded keeps the announcements",
    state({ current: confirmed, announcements: [item(1)] }),
    [{ op: "resetToEmbedded" }, shows(item(1))],
    state({ announcements: [item(1)] }),
  ),
];

await Bun.write(new URL("./announcements.json", import.meta.url), JSON.stringify({ defaults, cases }, null, 2) + "\n");
console.log(`wrote announcements.json: ${cases.length} cases`);
