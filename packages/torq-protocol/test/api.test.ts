import { describe, expect, test } from "bun:test";
import { LIMITS, ValidationError, parseLaunchRequest, validateLaunchRequest } from "../src";
import { sampleLaunchRequest, uuid } from "./helpers";

function event(overrides: Record<string, unknown> = {}) {
  return { id: uuid(), type: "active", updateId: "embedded", day: "2026-12-03", ...overrides };
}

describe("validateLaunchRequest", () => {
  test("accepts a minimal request", () => {
    const body = sampleLaunchRequest();
    expect(validateLaunchRequest(body)).toEqual(body as any);
  });

  test("accepts events, failed ids and a current update", () => {
    const body = {
      ...sampleLaunchRequest(),
      currentUpdateId: uuid(),
      failedUpdateIds: [uuid(), uuid()],
      events: [event(), event({ type: "failed", updateId: uuid(), reason: "load_error" })],
    };
    expect(validateLaunchRequest(body).events).toHaveLength(2);
  });

  test("accepts 40 events and 50 failed ids", () => {
    const body = {
      ...sampleLaunchRequest(),
      failedUpdateIds: Array.from({ length: 50 }, uuid),
      events: Array.from({ length: 40 }, () => event()),
    };
    expect(() => validateLaunchRequest(body)).not.toThrow();
  });

  test("treats an empty or null event reason as no reason", () => {
    const body = { ...sampleLaunchRequest(), events: [event({ reason: "" }), event({ reason: null })] };
    for (const e of validateLaunchRequest(body).events) expect(e).not.toHaveProperty("reason");
  });

  const bad: [string, (b: Record<string, any>) => void][] = [
    ["appId", (b) => (b.appId = "Bad App")],
    ["appId missing", (b) => delete b.appId],
    ["platform", (b) => (b.platform = "web")],
    ["channel", (b) => (b.channel = "")],
    ["installId", (b) => (b.installId = "abc")],
    ["binaryVersion too long", (b) => (b.binaryVersion = "1".repeat(65))],
    ["binaryVersion empty", (b) => (b.binaryVersion = "")],
    ["frameworkId", (b) => (b.frameworkId = "abc")],
    ["currentUpdateId", (b) => (b.currentUpdateId = "abc")],
    ["currentUpdateId undefined", (b) => delete b.currentUpdateId],
    ["failedUpdateIds not array", (b) => (b.failedUpdateIds = "x")],
    ["failedUpdateIds entry", (b) => (b.failedUpdateIds = ["x"])],
    ["failedUpdateIds over limit", (b) => (b.failedUpdateIds = Array.from({ length: 51 }, uuid))],
    ["events not array", (b) => (b.events = {})],
  ];

  const badEvents: [string, unknown][] = [
    ["not an object", 1],
    ["id", event({ id: "x" })],
    ["type", event({ type: "boom" })],
    ["updateId", event({ updateId: "latest" })],
    ["day format", event({ day: "12/03/2026" })],
    ["day impossible", event({ day: "2026-02-31" })],
    ["reason too long", event({ reason: "r".repeat(129) })],
    ["reason not string", event({ reason: 4 })],
  ];
  for (const [name, bad] of badEvents) {
    test(`drops an event with a bad ${name} and keeps the rest`, () => {
      const good = event();
      const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), events: [bad, good] });
      expect(parsed.request.events).toEqual([good as any]);
      expect(parsed.eventsDropped).toBe(1);
    });
  }

  test("truncates more than 40 events to the first 40 without throwing", () => {
    const events = Array.from({ length: LIMITS.maxEvents + 5 }, () => event());
    const parsed = parseLaunchRequest({ ...sampleLaunchRequest(), events });
    expect(parsed.request.events.map((e) => e.id)).toEqual(events.slice(0, LIMITS.maxEvents).map((e) => e.id));
    expect(parsed.eventsDropped).toBe(5);
  });

  test("reports no dropped events for a clean request", () => {
    expect(parseLaunchRequest(sampleLaunchRequest()).eventsDropped).toBe(0);
  });
  for (const [name, mutate] of bad) {
    test(`rejects bad ${name}`, () => {
      const body = sampleLaunchRequest();
      mutate(body);
      expect(() => validateLaunchRequest(body)).toThrow(ValidationError);
    });
  }

  test("rejects non-objects", () => {
    for (const body of [null, 1, "x", [], undefined]) {
      expect(() => validateLaunchRequest(body)).toThrow(ValidationError);
    }
  });
});
