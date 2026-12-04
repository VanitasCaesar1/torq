import { describe, expect, test } from "bun:test";
import { inRollout } from "../src";
import { uuid } from "./helpers";

describe("inRollout", () => {
  const releaseId = uuid();

  test("is deterministic", async () => {
    const installId = uuid();
    const first = await inRollout(installId, releaseId, 37);
    for (let i = 0; i < 5; i++) expect(await inRollout(installId, releaseId, 37)).toBe(first);
  });

  test("0 includes nobody and 100 includes everybody", async () => {
    for (let i = 0; i < 50; i++) {
      const installId = uuid();
      expect(await inRollout(installId, releaseId, 0)).toBe(false);
      expect(await inRollout(installId, releaseId, 100)).toBe(true);
    }
  });

  test("raising the percent never removes a device", async () => {
    const ids = Array.from({ length: 2000 }, uuid);
    let previous = new Set<string>();
    for (const percent of [1, 5, 10, 25, 50, 75, 100]) {
      const current = new Set<string>();
      for (const id of ids) if (await inRollout(id, releaseId, percent)) current.add(id);
      for (const id of previous) expect(current.has(id)).toBe(true);
      previous = current;
    }
  });

  test("puts 8-12% of 10,000 random ids in a 10% rollout", async () => {
    let count = 0;
    for (let i = 0; i < 10_000; i++) if (await inRollout(uuid(), releaseId, 10)) count++;
    expect(count).toBeGreaterThanOrEqual(800);
    expect(count).toBeLessThanOrEqual(1200);
  });

  test("different releases pick different subsets", async () => {
    const other = uuid();
    const ids = Array.from({ length: 1000 }, uuid);
    let same = 0;
    for (const id of ids) {
      if ((await inRollout(id, releaseId, 50)) === (await inRollout(id, other, 50))) same++;
    }
    expect(same).toBeLessThan(700);
  });
});
