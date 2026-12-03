import { describe, expect, test } from "bun:test";
import { canonicalManifest, generateKeyPair, keyIdOf, sha256Hex, signManifest, verifyManifest } from "../src";
import { sampleManifest } from "./helpers";

describe("signing", () => {
  test("sign then verify succeeds", async () => {
    const { privatePem, publicSpkiBase64 } = await generateKeyPair();
    const text = canonicalManifest(sampleManifest());
    const signature = await signManifest(text, privatePem);
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(await verifyManifest(text, signature, publicSpkiBase64)).toBe(true);
  });

  test("a one-byte change to the manifest fails", async () => {
    const { privatePem, publicSpkiBase64 } = await generateKeyPair();
    const text = canonicalManifest(sampleManifest());
    const signature = await signManifest(text, privatePem);
    const changed = text.replace("my-app", "my-apq");
    expect(changed).not.toBe(text);
    expect(await verifyManifest(changed, signature, publicSpkiBase64)).toBe(false);
  });

  test("another key, a bad signature length and garbage fail without throwing", async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const text = canonicalManifest(sampleManifest());
    const signature = await signManifest(text, a.privatePem);
    expect(await verifyManifest(text, signature, b.publicSpkiBase64)).toBe(false);
    expect(await verifyManifest(text, signature.slice(0, 80), a.publicSpkiBase64)).toBe(false);
    expect(await verifyManifest(text, "!!!", a.publicSpkiBase64)).toBe(false);
    expect(await verifyManifest(text, signature, "not base64 spki")).toBe(false);
  });

  test("keyId is the first 4 bytes of SHA-256 of the SPKI DER", async () => {
    const { publicSpkiBase64, keyId } = await generateKeyPair();
    const der = Uint8Array.from(atob(publicSpkiBase64), (c) => c.charCodeAt(0));
    expect(keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(keyId).toBe(await keyIdOf(der));
    expect(keyId).toBe((await sha256Hex(der)).slice(0, 8));
  });

  test("private key is a PKCS8 PEM", async () => {
    const { privatePem } = await generateKeyPair();
    expect(privatePem.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
    expect(privatePem.trimEnd().endsWith("-----END PRIVATE KEY-----")).toBe(true);
  });
});
