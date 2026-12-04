import type { Manifest } from "../src";

export function sampleManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    v: 1,
    id: "0193a5c0-7b3e-7c1a-8f2d-3b5e9a1c4d6f",
    keyId: "a1b2c3d4",
    appId: "my-app",
    platform: "ios",
    channel: "production",
    frameworkId: "a".repeat(64),
    bundle: { sha256: "b".repeat(64), size: 1234 },
    requires: { classes: ["my.Native"], images: [], fonts: [] },
    createdAt: "2026-12-03T10:00:00.000Z",
    ...overrides,
  };
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function sampleLaunchRequest(): Record<string, unknown> {
  return {
    appId: "my-app",
    platform: "ios",
    channel: "production",
    installId: uuid(),
    binaryVersion: "1.0.0",
    frameworkId: "c".repeat(64),
    currentUpdateId: null,
    failedUpdateIds: [],
    events: [],
  };
}
