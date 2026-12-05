import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { queryCandidates } from "../src/launch";
import { admin, call, daysAgo, event, freshApp, insightRows, launch, launchBody, publish, uuidv4 } from "./helpers";

describe("decision table", () => {
  it("none + embedded device: none", async () => {
    const app = freshApp();
    const { body, headers } = await launch({ appId: app });
    expect(body).toEqual({ action: "none", eventsAccepted: true });
    expect(headers.get("cache-control")).toBe("private, max-age=0");
  });

  it("none + device on an update: rollBackToEmbedded", async () => {
    const app = freshApp();
    const { body } = await launch({ appId: app }, { currentUpdateId: uuidv4() });
    expect(body.action).toBe("rollBackToEmbedded");
  });

  it("release X + device on X: none", async () => {
    const app = freshApp();
    const x = await publish({ appId: app });
    const { body } = await launch({ appId: app }, { currentUpdateId: x.id });
    expect(body.action).toBe("none");
  });

  it("release X + device on anything else: update with X", async () => {
    const app = freshApp();
    const x = await publish({ appId: app });
    for (const current of [null, uuidv4()]) {
      const { body } = await launch({ appId: app }, { currentUpdateId: current });
      expect(body.action).toBe("update");
      expect(body.bundleUrl).toBe(`/v1/bundles/${x.sha256}`);
      expect(typeof body.manifest).toBe("string");
      expect(body.signature).toBe("sig");
    }
  });

  it("a staged release that was then disabled gives the next eligible release, or rollBackToEmbedded", async () => {
    const app = freshApp();
    const older = await publish({ appId: app });
    const staged = await publish({ appId: app });
    const disable = await admin(`/v1/admin/releases/${staged.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    expect(disable.status).toBe(200);
    // Device staged `staged`; the older release is the target now.
    let { body } = await launch({ appId: app }, { currentUpdateId: staged.id });
    expect(body.action).toBe("update");
    expect(body.bundleUrl).toBe(`/v1/bundles/${older.sha256}`);
    // Device already on the older release: nothing to do.
    ({ body } = await launch({ appId: app }, { currentUpdateId: older.id }));
    expect(body.action).toBe("none");
    // Nothing enabled any more: back to the embedded bundle.
    await admin(`/v1/admin/releases/${older.id}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    ({ body } = await launch({ appId: app }, { currentUpdateId: staged.id }));
    expect(body.action).toBe("rollBackToEmbedded");
  });
});

describe("target selection", () => {
  it("serves nothing to a device with another framework id", async () => {
    const app = freshApp();
    await publish({ appId: app });
    const { body } = await launch({ appId: app, frameworkId: "b".repeat(64) });
    expect(body.action).toBe("none");
  });

  it("does not mix platforms, channels or apps", async () => {
    const app = freshApp();
    await publish({ appId: app });
    expect((await launch({ appId: app, platform: "android" })).body.action).toBe("none");
    expect((await launch({ appId: app, channel: "staging" })).body.action).toBe("none");
    expect((await launch({ appId: freshApp() })).body.action).toBe("none");
  });

  it("skips ids in failedUpdateIds", async () => {
    const app = freshApp();
    const older = await publish({ appId: app });
    const newest = await publish({ appId: app });
    let { body } = await launch({ appId: app }, { failedUpdateIds: [newest.id] });
    expect(body.bundleUrl).toBe(`/v1/bundles/${older.sha256}`);
    ({ body } = await launch({ appId: app }, { failedUpdateIds: [newest.id, older.id] }));
    expect(body.action).toBe("none");
  });

  it("serves only from the 20 newest enabled releases", async () => {
    const app = freshApp();
    const ids: { id: string; sha256: string }[] = [];
    for (let i = 0; i < 25; i++) ids.push(await publish({ appId: app }));
    const newest20 = ids.slice(5);
    // Every one of the newest 20 failed: the older five are never served.
    const { body } = await launch({ appId: app }, { failedUpdateIds: newest20.map((r) => r.id) });
    expect(body.action).toBe("none");
    // With only the newest 19 failed, the 20th newest is served.
    const second = await launch({ appId: app }, { failedUpdateIds: newest20.slice(1).map((r) => r.id) });
    expect(second.body.bundleUrl).toBe(`/v1/bundles/${newest20[0]?.sha256}`);
  });

  it("10% rollout over 1,000 install ids gives 70-130 devices, and the rest get none", async () => {
    const app = freshApp();
    await publish({ appId: app, rolloutPercent: 10 });
    let updated = 0;
    for (let i = 0; i < 1000; i++) {
      const { body } = await launch({ appId: app }, { installId: uuidv4() });
      if (body.action === "update") updated++;
    }
    expect(updated).toBeGreaterThanOrEqual(70);
    expect(updated).toBeLessThanOrEqual(130);
  }, 60_000);

  it("falls through to an older release when the newest rollout excludes the device", async () => {
    const app = freshApp();
    const full = await publish({ appId: app });
    await publish({ appId: app, rolloutPercent: 1 });
    let served = 0;
    for (let i = 0; i < 50; i++) {
      const { body } = await launch({ appId: app });
      if (body.bundleUrl === `/v1/bundles/${full.sha256}`) served++;
    }
    expect(served).toBeGreaterThan(40);
  });
});

describe("validation", () => {
  it("rejects a bad body with 400 invalid_request", async () => {
    const response = await call("/v1/launch", { method: "POST", body: JSON.stringify({ appId: "x" }) });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_request");
    const notJson = await call("/v1/launch", { method: "POST", body: "nope" });
    expect(notJson.status).toBe(400);
  });

  it("does not look at the content type: a launch without a JSON type behaves as before", async () => {
    const app = freshApp();
    await publish({ appId: app });
    // A valid launch under text/plain, and one in a binary body with no type at all, are both answered.
    const text = await call("/v1/launch", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(launchBody({ appId: app })),
    });
    expect(text.status).toBe(200);
    expect(((await text.json()) as { action: string }).action).toBe("update");
    const bare = await call("/v1/launch", {
      method: "POST",
      body: new TextEncoder().encode(JSON.stringify(launchBody({ appId: app }))),
    });
    expect(bare.status).toBe(200);
    // An invalid body is a 400 invalid_request, never a 415.
    const invalid = await call("/v1/launch", { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: string }).error).toBe("invalid_request");
  });

  it("records the binary once", async () => {
    const app = freshApp();
    await launch({ appId: app });
    await launch({ appId: app });
    const response = await admin(`/v1/admin/binaries?appId=${app}&platform=ios`);
    const { binaries } = (await response.json()) as { binaries: { frameworkId: string }[] };
    expect(binaries).toHaveLength(1);
    expect(binaries[0]?.frameworkId).toBe("a".repeat(64));
  });
});

describe("events", () => {
  it("a launch with 40 distinct events succeeds and insights equal the events posted", async () => {
    const app = freshApp();
    const release = await publish({ appId: app });
    const types = ["downloaded", "applied", "active", "failed", "js_error", "hook_not_run"] as const;
    const events = Array.from({ length: 40 }, (_, i) =>
      event(release.id, types[i % types.length] ?? "active", daysAgo(i % 3), i % 4 === 0 ? `r${i % 2}` : undefined),
    );
    const { body } = await launch({ appId: app }, { events });
    expect(body.eventsAccepted).toBe(true);
    const rows = await insightRows({ appId: app });
    expect(rows.reduce((sum, row) => sum + (row.count as number), 0)).toBe(40);
    const expected = new Map<string, number>();
    for (const e of events) {
      const key = [e.day, e.type, e.reason ?? ""].join("|");
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
    for (const row of rows) {
      expect(row.releaseId).toBe(release.id);
      expect(row.count).toBe(expected.get([row.day, row.event, row.reason].join("|")));
    }
    expect(rows).toHaveLength(expected.size);
  });

  it("adds counts across launches", async () => {
    const app = freshApp();
    const release = await publish({ appId: app });
    await launch({ appId: app }, { events: [event(release.id, "active"), event(release.id, "active")] });
    await launch({ appId: app }, { events: [event(release.id, "active")] });
    const rows = await insightRows({ appId: app });
    expect(rows).toEqual([{ releaseId: release.id, day: daysAgo(0), event: "active", reason: "", count: 3 }]);
  });

  it("accepts and counts hook_not_run", async () => {
    const app = freshApp();
    const { body } = await launch({ appId: app }, { events: [event("embedded", "hook_not_run")] });
    expect(body.eventsAccepted).toBe(true);
    const rows = await insightRows({ appId: app });
    expect(rows).toEqual([
      { releaseId: `embedded:${app}:ios:production`, day: daysAgo(0), event: "hook_not_run", reason: "", count: 1 },
    ]);
  });

  it("drops events for an unknown release or another app's release", async () => {
    const app = freshApp();
    const other = await publish({ appId: freshApp() });
    const own = await publish({ appId: app });
    const { body } = await launch(
      { appId: app },
      { events: [event(uuidv4(), "applied"), event(other.id, "applied"), event(own.id, "applied")] },
    );
    expect(body.eventsAccepted).toBe(true);
    const rows = await insightRows({ appId: app });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.releaseId).toBe(own.id);
  });

  it("stores embedded events under a synthetic id per app, platform and channel", async () => {
    const app = freshApp();
    await launch({ appId: app }, { events: [event("embedded", "active")] });
    await launch({ appId: app, platform: "android" }, { events: [event("embedded", "active")] });
    await launch({ appId: app, channel: "staging" }, { events: [event("embedded", "active")] });
    expect(await insightRows({ appId: app })).toEqual([
      { releaseId: `embedded:${app}:ios:production`, day: daysAgo(0), event: "active", reason: "", count: 1 },
    ]);
    const { results } = await env.DB.prepare("SELECT release_id FROM stats WHERE release_id LIKE ?")
      .bind(`embedded:${app}:%`)
      .all();
    expect(results).toHaveLength(3);
  });

  it("answers with eventsAccepted false when the batch fails, and still returns the decision", async () => {
    const app = freshApp();
    const release = await publish({ appId: app });
    const realBatch = env.DB.batch.bind(env.DB);
    (env.DB as { batch: unknown }).batch = () => Promise.reject(new Error("d1 down"));
    try {
      const { status, body } = await launch({ appId: app }, { events: [event(release.id, "active")] });
      expect(status).toBe(200);
      expect(body.action).toBe("update");
      expect(body.eventsAccepted).toBe(false);
    } finally {
      (env.DB as { batch: unknown }).batch = realBatch;
    }
    expect(await insightRows({ appId: app })).toEqual([]);
  });

  it("keeps the first 40 of a longer events array and answers 200", async () => {
    const app = freshApp();
    const events = Array.from({ length: 45 }, () => event("embedded", "active"));
    const { status, body } = await launch({ appId: app }, { events });
    expect(status).toBe(200);
    expect(body.eventsAccepted).toBe(true);
    expect(body.eventsDropped).toBe(5);
    expect((await insightRows({ appId: app })).reduce((sum, row) => sum + (row.count as number), 0)).toBe(40);
  });

  it("drops an invalid event, keeps the valid ones and reports eventsDropped", async () => {
    const app = freshApp();
    const raw = launchBody({ appId: app }, { events: [event("embedded", "active"), event("embedded", "active")] });
    const events = [
      ...raw.events,
      { ...event("embedded", "active"), type: "from_the_future" },
      { ...event("embedded", "active"), day: "nope" },
    ];
    const response = await call("/v1/launch", { method: "POST", body: JSON.stringify({ ...raw, events }) });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ action: "none", eventsAccepted: true, eventsDropped: 2 });
    expect((await insightRows({ appId: app })).reduce((sum, row) => sum + (row.count as number), 0)).toBe(2);
  });

  it("still answers 400 for an invalid top-level field, and for events that is not an array", async () => {
    const app = freshApp();
    for (const patch of [{ frameworkId: "x" }, { events: "nope" }, { binaryVersion: "" }]) {
      const response = await call("/v1/launch", {
        method: "POST",
        body: JSON.stringify({ ...launchBody({ appId: app }), ...patch }),
      });
      expect(response.status).toBe(400);
    }
  });

  it("omits eventsDropped when nothing was dropped", async () => {
    const { body } = await launch({ appId: freshApp() }, { events: [event("embedded", "active")] });
    expect(body).not.toHaveProperty("eventsDropped");
  });
});

describe("no release older than the binary", () => {
  it("gives a never-seen binary no update on its first launch, even with enabled releases", async () => {
    const app = freshApp();
    await publish({ appId: app });
    await publish({ appId: app });
    const { body } = await launch({ appId: app }, { binaryVersion: "2.0.0/7" });
    expect(body.action).toBe("none");
  });

  it("never serves that binary releases published before it was first seen, but serves later ones", async () => {
    const app = freshApp();
    const before = await publish({ appId: app });
    await launch({ appId: app }, { installId: uuidv4(), binaryVersion: "2.0.0/7" });
    // A second launch of the same binary version still gets nothing from before the first.
    expect((await launch({ appId: app }, { binaryVersion: "2.0.0/7" })).body.action).toBe("none");
    // Another binary version known from before gets the old release.
    const old = await launch({ appId: app }, { binaryVersion: "1.0.0" });
    expect(old.body.bundleUrl).toBe(`/v1/bundles/${before.sha256}`);
    const after = await publish({ appId: app });
    const next = await launch({ appId: app }, { binaryVersion: "2.0.0/7" });
    expect(next.body.action).toBe("update");
    expect(next.body.bundleUrl).toBe(`/v1/bundles/${after.sha256}`);
  });

  it("keeps the device's current release eligible when it is at or below the floor", async () => {
    const app = freshApp();
    const running = await publish({ appId: app });
    // The binary version is first seen after `running` was published (for example after the
    // 0002 migration recreated binaries), so `running` is at or below its min_seq.
    const first = await launch({ appId: app }, { binaryVersion: "4.0.0/1", currentUpdateId: running.id });
    expect(first.body.action).toBe("none");
    // A device on embedded with the same binary still gets nothing older than the binary.
    expect((await launch({ appId: app }, { binaryVersion: "4.0.0/1" })).body.action).toBe("none");
    // A newer release still wins over the current one.
    const newer = await publish({ appId: app });
    const next = await launch({ appId: app }, { binaryVersion: "4.0.0/1", currentUpdateId: running.id });
    expect(next.body.bundleUrl).toBe(`/v1/bundles/${newer.sha256}`);
    // Disabling the current release still rolls the device back as before.
    await env.DB.prepare("UPDATE releases SET enabled = 0 WHERE app_id = ?").bind(app).run();
    const gone = await launch({ appId: app }, { binaryVersion: "4.0.0/1", currentUpdateId: running.id });
    expect(gone.body.action).toBe("rollBackToEmbedded");
  });

  it("keys min_seq by binary version, so each version has its own floor", async () => {
    const app = freshApp();
    await publish({ appId: app });
    await launch({ appId: app }, { binaryVersion: "3.0.0/1" });
    const second = await publish({ appId: app });
    await launch({ appId: app }, { binaryVersion: "3.0.0/2" });
    await publish({ appId: app });
    const rows = await env.DB.prepare(
      "SELECT binary_version, min_seq, first_seen FROM binaries WHERE app_id = ? ORDER BY min_seq",
    )
      .bind(app)
      .all<{ binary_version: string; min_seq: number; first_seen: string }>();
    expect(rows.results.map((r) => r.binary_version)).toEqual(["1.0.0", "3.0.0/1", "3.0.0/2"]);
    expect(rows.results[0]!.min_seq).toBeLessThan(rows.results[1]!.min_seq);
    expect(rows.results[1]!.min_seq).toBeLessThan(rows.results[2]!.min_seq);
    expect(rows.results[2]!.first_seen).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const target = await launch({ appId: app }, { binaryVersion: "3.0.0/2" });
    expect(target.body.action).toBe("update");
    expect(target.body.bundleUrl).not.toBe(`/v1/bundles/${second.sha256}`);
  });
});

describe("launch query cost (A7)", () => {
  it("reads about 21 rows for a known binary with 25 enabled releases, and few for an unknown one", async () => {
    const app = freshApp();
    for (let i = 0; i < 25; i++) await publish({ appId: app });
    const known = launchBody({ appId: app }); // binaryVersion 1.0.0, registered by the first publish
    const knownResult = await queryCandidates(env as never, known);
    expect(knownResult.results).toHaveLength(20);
    expect(knownResult.meta.rows_read).toBeLessThanOrEqual(23);
    const unknown = launchBody({ appId: app }, { binaryVersion: "9.9.9/9" });
    const unknownResult = await queryCandidates(env as never, unknown);
    expect(unknownResult.results).toHaveLength(0);
    expect(unknownResult.meta.rows_read).toBeLessThanOrEqual(4);
  });
});
