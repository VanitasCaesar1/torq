import { expect, test } from "bun:test";
import { keyIdOf, parseManifest, verifyManifest } from "../src";
import vectors from "./vectors/signing.json";

test("signing vectors have 20 valid and 3 invalid cases that verify as labelled", async () => {
  expect(vectors.filter((v) => v.valid)).toHaveLength(20);
  expect(vectors.filter((v) => !v.valid)).toHaveLength(3);
  for (const v of vectors) {
    expect(await verifyManifest(v.manifest, v.signature, v.publicSpkiBase64)).toBe(v.valid);
    if (v.valid) {
      const spki = Uint8Array.from(atob(v.publicSpkiBase64), (c) => c.charCodeAt(0));
      expect(parseManifest(v.manifest).keyId).toBe(await keyIdOf(spki));
    }
  }
});
