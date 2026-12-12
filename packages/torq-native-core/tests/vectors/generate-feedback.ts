// Generates feedback.json for the Swift and Kotlin tests. It reads the defaults (config, binary key, clock) from
// operations.json, so it needs no new signing key and leaves the other vector files alone.
// Run: bun packages/torq-native-core/tests/vectors/generate-feedback.ts
//
// The case format is the one in generate.ts, with these additions:
//   case.feedbackFiles:  { "<path under the store's directory>": "<text>" } written before the steps
//   expected.feedbackDir: the names in `feedback/` after the steps, sorted (a missing directory is [])
//   expected.files2:      { "<path>": "<text>" } files that must hold exactly that text after the steps
// and these steps:
//   { op: "writeCapture", text }               what captureScreenshot does: writes feedback/capture.jpg
//   { op: "queueFeedback", report | json, screenshot?: true, screenshotFile?: "<path>", returns }
//       report is sent as JSON text, or `json` as it is; `screenshot: true` passes the capture file's path and
//       `screenshotFile` passes that path under the store's directory
//   { op: "getQueuedFeedback", returnsJson }   compares the answer as JSON
//   { op: "dropQueuedFeedback", id, number, replyToken }
//   { op: "readQueuedScreenshot", id, returns } the bytes as text
//   { op: "getSentFeedback", returnsJson }
//   { op: "recordFeedbackReplies", replyToken, state, seen, checkedAt }
// The state file leaves `feedbackQueue` and `sentFeedback` out while they are empty. Ids the store hands out are
// 00000000-0000-4000-8000-00000000000N, counting from 1 (no state file means the install id takes the first).

const operations = JSON.parse(await Bun.file(new URL("./operations.json", import.meta.url)).text());
const defaults = operations.defaults;

const BINARY_KEY = defaults.binaryKey as string;
const NOW = defaults.nowMs as number;
const DAY = 24 * 60 * 60 * 1000;
const FW = "a".repeat(64);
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

const report = (message: string, extra: Json = {}): Json => ({
  appId: "my-app",
  platform: "ios",
  channel: "production",
  installId: "11111111-1111-4111-8111-111111111111",
  binaryVersion: "1.0.0",
  message,
  ...extra,
});
const entry = (n: number, message: string, o: { at?: number; screenshot?: boolean; extra?: Json } = {}): Json => ({
  id: uuid(n),
  at: o.at ?? NOW,
  report: report(message, o.extra),
  screenshot: o.screenshot ?? false,
});
const sent = (n: number, o: Json = {}): Json => ({ number: n, replyToken: `token-${n}`, state: "open", seen: 0, checkedAt: 0, ...o });

const capture = (text: string) => ({ op: "writeCapture", text });
const queue = (r: Json, returns: string, o: Json = {}) => ({ op: "queueFeedback", report: r, returns, ...o });
const queueText = (json: string, returns: string) => ({ op: "queueFeedback", json, returns });
const queued = (...items: Json[]) => ({ op: "getQueuedFeedback", returnsJson: items });
const view = (e: Json) => ({ id: e.id, report: e.report, screenshot: e.screenshot });
const drop = (id: string, number: number, replyToken: string) => ({ op: "dropQueuedFeedback", id, number, replyToken });
const read = (id: string, returns: string) => ({ op: "readQueuedScreenshot", id, returns });
const sentList = (...items: Json[]) => ({ op: "getSentFeedback", returnsJson: items });
const record = (replyToken: string, st: string, seen: number, checkedAt: number) => ({
  op: "recordFeedbackReplies",
  replyToken,
  state: st,
  seen,
  checkedAt,
});

interface Case {
  name: string;
  feedbackFiles?: Json;
  stateFile: { json: Json } | { raw: string } | null;
  nowMs?: number;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean; feedbackDir?: string[]; files2?: Json; files?: string[] };
}
const withState = (name: string, s: Json | null, steps: Json[], expected: Case["expected"], extra: Partial<Case> = {}): Case => ({
  name,
  ...extra,
  stateFile: s === null ? null : { json: s },
  steps,
  expected,
});
const done = (st: Json, extra: Partial<Case["expected"]> = {}): Case["expected"] => ({ state: st, loaded: null, launchRan: false, ...extra });

const confirmed = { id: updateId(1), frameworkId: FW, confirmed: true, attempts: 0 };
const jpg = (n: number) => `feedback/${uuid(n)}.jpg`;
const longText = (n: number) => "x".repeat(n);
const staleAt = NOW - 31 * DAY;

const cases: Case[] = [
  withState(
    "a report is queued with its text fields; other keys, non-text values and over-long optional fields are left out",
    state(),
    [
      queue(
        report("Crash on the cart", {
          email: "a@example.com",
          screen: "Cart",
          locale: "en-US",
          os: "iOS 18.2",
          model: "iPhone17,1",
          currentUpdateId: updateId(5),
          extraKey: "not a report field",
          screenshot: "true",
        }),
        uuid(1),
      ),
      queue(report("Second", { email: "e".repeat(255), screen: 7, locale: "", os: null, model: "m".repeat(65) }), uuid(2)),
      queued(
        view(
          entry(1, "Crash on the cart", {
            extra: { email: "a@example.com", screen: "Cart", locale: "en-US", os: "iOS 18.2", model: "iPhone17,1", currentUpdateId: updateId(5) },
          }),
        ),
        view(entry(2, "Second")),
      ),
    ],
    done(
      state({
        feedbackQueue: [
          entry(1, "Crash on the cart", {
            extra: { email: "a@example.com", screen: "Cart", locale: "en-US", os: "iOS 18.2", model: "iPhone17,1", currentUpdateId: updateId(5) },
          }),
          entry(2, "Second"),
        ],
      }),
    ),
  ),
  withState(
    "a message of 4,000 characters is queued, and 4,001 is refused",
    state(),
    [queue(report(longText(4000)), uuid(1)), queue(report(longText(4001)), "")],
    done(state({ feedbackQueue: [entry(1, longText(4000))] })),
  ),
  withState(
    "a report with no usable message, and text that is not a JSON object, are refused and store nothing",
    state(),
    [
      queue(report(""), ""),
      queue(report("   \n\t"), ""),
      queue({ appId: "my-app" }, ""),
      queue(report("x", { message: 5 }), ""),
      queue(report("x", { message: null }), ""),
      queueText("garbage", ""),
      queueText("[]", ""),
      queueText('"text"', ""),
      queueText("", ""),
      queued(),
    ],
    done(state()),
  ),
  withState(
    "a capture is moved into the queue under the report's id, and its bytes can be read back",
    state(),
    [
      capture("jpeg bytes one"),
      queue(report("With a picture"), uuid(1), { screenshot: true }),
      queued(view(entry(1, "With a picture", { screenshot: true }))),
      read(uuid(1), "jpeg bytes one"),
    ],
    done(state({ feedbackQueue: [entry(1, "With a picture", { screenshot: true })] }), { feedbackDir: [`${uuid(1)}.jpg`] }),
  ),
  withState(
    "only the capture file is taken: another path is ignored and its file is left alone",
    state(),
    [
      capture("the capture"),
      queue(report("Elsewhere"), uuid(1), { screenshotFile: "other.jpg" }),
      queue(report("Traversal"), uuid(2), { screenshotFile: "feedback/../other.jpg" }),
      queued(view(entry(1, "Elsewhere")), view(entry(2, "Traversal"))),
      read(uuid(1), ""),
    ],
    // The unused capture is cleared out when the queue is read.
    done(state({ feedbackQueue: [entry(1, "Elsewhere"), entry(2, "Traversal")] }), {
      feedbackDir: [],
      files2: { "other.jpg": "someone else's file" },
    }),
    { feedbackFiles: { "other.jpg": "someone else's file" } },
  ),
  withState(
    "a report queued without a screenshot never gets one, even when an old capture is lying there",
    state(),
    [capture("stale capture"), queue(report("No picture"), uuid(1)), queued(view(entry(1, "No picture"))), read(uuid(1), "")],
    done(state({ feedbackQueue: [entry(1, "No picture")] }), { feedbackDir: [] }),
  ),
  withState(
    "a refused report keeps nothing, and its capture is cleared out when the queue is read",
    state(),
    [capture("kept for nothing"), queue(report(""), "", { screenshot: true }), queued()],
    done(state(), { feedbackDir: [] }),
  ),
  withState(
    "the queue keeps 5 reports: the 6th drops the oldest with its screenshot",
    state(),
    [
      ...[1, 2, 3, 4, 5, 6].flatMap((n) => [capture(`shot ${n}`), queue(report(`Report ${n}`), uuid(n), { screenshot: true })]),
      read(uuid(1), ""),
      read(uuid(2), "shot 2"),
      read(uuid(6), "shot 6"),
    ],
    done(state({ feedbackQueue: [2, 3, 4, 5, 6].map((n) => entry(n, `Report ${n}`, { screenshot: true })) }), {
      feedbackDir: [2, 3, 4, 5, 6].map((n) => `${uuid(n)}.jpg`),
    }),
  ),
  withState(
    "readQueuedScreenshot answers empty for an unknown id, a report without a screenshot, and a file the queue does not own",
    state({ feedbackQueue: [entry(1, "No picture"), entry(2, "Has one", { screenshot: true })] }),
    [read("nope", ""), read(uuid(1), ""), read("stray", ""), read(uuid(2), "owned")],
    done(state({ feedbackQueue: [entry(1, "No picture"), entry(2, "Has one", { screenshot: true })] })),
    { feedbackFiles: { [jpg(2)]: "owned", "feedback/stray.jpg": "not in the queue" } },
  ),
  withState(
    "a screenshot whose file is gone reads as none, and the queue says so",
    state({ feedbackQueue: [entry(1, "Lost it", { screenshot: true })] }),
    [queued(view(entry(1, "Lost it"))), read(uuid(1), "")],
    done(state({ feedbackQueue: [entry(1, "Lost it", { screenshot: true })] })),
  ),
  withState(
    "a report that was sent leaves the queue with its screenshot and is recorded with its reply token",
    state({ feedbackQueue: [entry(1, "First", { screenshot: true }), entry(2, "Second")] }),
    [drop(uuid(1), 7, "token-7"), queued(view(entry(2, "Second"))), sentList(sent(7)), read(uuid(1), "")],
    done(state({ feedbackQueue: [entry(2, "Second")], sentFeedback: [sent(7)] }), { feedbackDir: [] }),
    { feedbackFiles: { [jpg(1)]: "pixels" } },
  ),
  withState(
    "a report the server refused leaves the queue and is not recorded",
    state({ feedbackQueue: [entry(1, "Refused", { screenshot: true })] }),
    [drop(uuid(1), 0, ""), drop(uuid(1), 5, ""), drop(uuid(1), 0, "token"), queued(), sentList()],
    done(state(), { feedbackDir: [] }),
    { feedbackFiles: { [jpg(1)]: "pixels" } },
  ),
  withState(
    "a reply token is recorded once, even when the report is no longer queued",
    state(),
    [drop("gone", 3, "token-3"), drop("gone", 3, "token-3"), drop("gone", 4, "token-4"), sentList(sent(3), sent(4))],
    done(state({ sentFeedback: [sent(3), sent(4)] })),
  ),
  withState(
    "20 sent reports are kept, the oldest dropped",
    state(),
    Array.from({ length: 22 }, (_, i) => drop("gone", i + 1, `token-${i + 1}`)),
    done(state({ sentFeedback: Array.from({ length: 20 }, (_, i) => sent(i + 3)) })),
  ),
  withState(
    "what the app learned about a sent report is stored; an unknown token, state or count changes nothing",
    state({ sentFeedback: [sent(1), sent(2)] }),
    [
      record("token-2", "acknowledged", 1, NOW),
      record("nobody", "resolved", 1, NOW),
      record("token-1", "closed", 1, NOW),
      record("token-1", "resolved", -1, NOW),
      sentList(sent(1), sent(2, { state: "acknowledged", seen: 1, checkedAt: NOW })),
      record("token-1", "gone", 0, NOW),
    ],
    done(state({ sentFeedback: [sent(1, { state: "gone", checkedAt: NOW }), sent(2, { state: "acknowledged", seen: 1, checkedAt: NOW })] })),
  ),
  withState(
    "a report waits at most 30 days: older ones are dropped when the queue is read, with their screenshots",
    state({
      feedbackQueue: [
        entry(1, "Too old", { at: staleAt, screenshot: true }),
        entry(2, "Just inside", { at: NOW - 30 * DAY + 1000, screenshot: true }),
        entry(3, "From the future", { at: NOW + 5 * DAY }),
      ],
    }),
    [
      queued(view(entry(2, "Just inside", { screenshot: true })), view(entry(3, "From the future"))),
      read(uuid(1), ""),
      read(uuid(2), "kept"),
    ],
    done(state({ feedbackQueue: [entry(2, "Just inside", { at: NOW - 30 * DAY + 1000, screenshot: true }), entry(3, "From the future", { at: NOW + 5 * DAY })] }), {
      feedbackDir: [`${uuid(2)}.jpg`],
    }),
    { feedbackFiles: { [jpg(1)]: "old", [jpg(2)]: "kept" } },
  ),
  withState(
    "a stored queue of more than 5, and a sent list of more than 20, are read as the newest of each",
    state({
      feedbackQueue: [1, 2, 3, 4, 5, 6, 7].map((n) => entry(n, `Report ${n}`)),
      sentFeedback: Array.from({ length: 23 }, (_, i) => sent(i + 1)),
    }),
    [
      queued(...[3, 4, 5, 6, 7].map((n) => view(entry(n, `Report ${n}`)))),
      sentList(...Array.from({ length: 20 }, (_, i) => sent(i + 4))),
    ],
    // Reading writes nothing, so the file keeps what it had.
    done(
      state({
        feedbackQueue: [1, 2, 3, 4, 5, 6, 7].map((n) => entry(n, `Report ${n}`)),
        sentFeedback: Array.from({ length: 23 }, (_, i) => sent(i + 1)),
      }),
    ),
  ),
  withState(
    "an entry that cannot be read is skipped and the others are kept",
    state({ feedbackQueue: [entry(1, "Good"), { id: 5 }, "text", null, { ...entry(3, "Bad report field"), report: { message: 7 } }, entry(2, "Also good")], sentFeedback: [sent(1), { number: "x" }, sent(2)] }),
    [queued(view(entry(1, "Good")), view(entry(2, "Also good"))), sentList(sent(1), sent(2))],
    done(state({ feedbackQueue: [entry(1, "Good"), { id: 5 }, "text", null, { ...entry(3, "Bad report field"), report: { message: 7 } }, entry(2, "Also good")], sentFeedback: [sent(1), { number: "x" }, sent(2)] })),
  ),
  withState(
    "feedback fields that cannot be read do not reset the update state",
    state({ current: confirmed, feedbackQueue: "nope", sentFeedback: { a: 1 }, announcements: [] }),
    [{ op: "beginLaunch", returns: `updates/${updateId(1)}/main.hbc` }, queued(), sentList()],
    { state: state({ current: confirmed }), loaded: updateId(1), launchRan: true },
  ),
  withState(
    "feedback does not change the launch, health and rollback bookkeeping around it",
    state({ current: confirmed, pending: { id: updateId(2), frameworkId: FW } }),
    [
      { op: "beginLaunch", returns: `updates/${updateId(2)}/main.hbc` },
      queue(report("During the launch"), uuid(1)),
      { op: "reportFailure", reason: "js_error" },
      drop(uuid(1), 9, "token-9"),
      queue(report("After the rollback"), uuid(3)),
    ],
    {
      state: state({
        current: confirmed,
        failed: [updateId(2)],
        events: [{ id: uuid(2), type: "failed", updateId: updateId(2), reason: "js_error", day: defaults.today }],
        feedbackQueue: [entry(3, "After the rollback")],
        sentFeedback: [sent(9)],
      }),
      loaded: updateId(2),
      launchRan: true,
    },
  ),
  withState(
    "a new binary clears the updates and keeps the feedback",
    state({ binaryKey: "0.9.0/1/1", current: confirmed, feedbackQueue: [entry(1, "Waiting", { screenshot: true })], sentFeedback: [sent(1)] }),
    [{ op: "beginLaunch", returns: null }, queued(view(entry(1, "Waiting", { screenshot: true })))],
    { state: state({ feedbackQueue: [entry(1, "Waiting", { screenshot: true })], sentFeedback: [sent(1)] }), loaded: null, launchRan: true, feedbackDir: [`${uuid(1)}.jpg`] },
    { feedbackFiles: { [jpg(1)]: "pixels" } },
  ),
  withState(
    "resetToEmbedded keeps the feedback",
    state({ current: confirmed, feedbackQueue: [entry(1, "Waiting")], sentFeedback: [sent(1)] }),
    [{ op: "resetToEmbedded" }, queued(view(entry(1, "Waiting")))],
    done(state({ feedbackQueue: [entry(1, "Waiting")], sentFeedback: [sent(1)] })),
  ),
];

await Bun.write(new URL("./feedback.json", import.meta.url), JSON.stringify({ defaults, cases }, null, 2) + "\n");
console.log(`wrote feedback.json: ${cases.length} cases`);
