// Generates launch-answer.json for the Swift and Kotlin tests: what the device does with a launch answer's check result
// (protocol-v2.md, "Device"). The check itself is tested with torq-protocol/test/vectors/launch.json. Signatures are
// randomized, so run this once and commit the JSON. The keys in the file are throwaway test keys.
// Run: bun packages/torq-native-core/tests/vectors/generate-launch-answer.ts
//
// The case format is the one in generate.ts, with these differences:
//   defaults.config and a case's `config` (merged over the defaults) may carry `signedAnswers` and `minStatementSeq`.
// And these steps added:
//   { op: "verifyLaunchAnswer", requestBody, status, responseBody, returnsJson: <object> }
//   { op: "stateConfig", returnsJson: <object> }   the `config` part of what JavaScript reads from getState(),
//   including `bytecodeVersion`, the defaults' embeddedBytecodeVersion
import { canonicalManifest, generateKeyPair, pemToDer, sha256Hex, signLaunchAnswer, signManifest, signStatement, statementText, type Manifest } from "torq-protocol";

const FW = "a".repeat(64);
const BINARY_KEY = "1.0.0/1/100";
const TODAY = "2026-12-03";
const YESTERDAY = "2026-12-02";
const NOW = 1796292000000;
const SERVER = "https://torq.example.workers.dev";
const SEQ_OLD = 1790000000;
const SEQ_NEW = 1795000000;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const id = (n: number) => `0193a5c0-0000-7000-8000-${String(n).padStart(12, "0")}`;

const release = await generateKeyPair();
const server = await generateKeyPair();
const serverKey = await crypto.subtle.importKey("pkcs8", pemToDer(server.privatePem, "PRIVATE KEY"), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const encoder = new TextEncoder();

const baseConfig = {
  server: SERVER,
  appId: "my-app",
  channel: "production",
  platform: "ios",
  binaryVersion: "1.0.0",
  publicKeys: [`${release.keyId}:${release.publicSpkiBase64}`],
  signedAnswers: true,
  minStatementSeq: 0,
};
const defaults = { config: baseConfig, binaryKey: BINARY_KEY, today: TODAY, nowMs: NOW, embeddedBytecodeVersion: 96, fonts: ["nitro_font_present"] };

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
const event = (n: number, type: string, updateId: string, reason?: string, day = TODAY): Json => ({
  id: uuid(n),
  type,
  updateId,
  ...(reason ? { reason } : {}),
  day,
});

const request = JSON.stringify({
  appId: "my-app",
  platform: "ios",
  channel: "production",
  installId: "2b6f0cc9-04d6-4f0b-9c1a-6f0f3c5f7a10",
  binaryVersion: "1.0.0",
  frameworkId: FW,
  currentUpdateId: null,
  failedUpdateIds: [],
  events: [],
  nonce: "q83vEjRWeJq83vEjRWeJqg",
  framework: "nitro-ui",
  statementSeq: SEQ_OLD,
});
const answerText = JSON.stringify({ action: "none", eventsAccepted: true });

async function envelope(seq: number, status = 200, answer = answerText): Promise<string> {
  const statement = statementText({ appId: "my-app", key: server.publicSpkiBase64, seq, server: SERVER, v: 1 });
  const statementSig = await signStatement(statement, release.privatePem);
  const sig = await signLaunchAnswer(serverKey, status, encoder.encode(request), answer);
  return JSON.stringify({ answer, sig, statement, statementSig });
}

const verify = (responseBody: string, returnsJson: Json, requestBody = request, status = 200): Json => ({
  op: "verifyLaunchAnswer",
  requestBody,
  status,
  responseBody,
  returnsJson,
});
const ok = { ok: true, answer: answerText };
const rejected = (reason: string) => ({ ok: false, reason });
// The request with one byte changed: the server signed another request than the one the device sent.
const otherRequest = request.replace("nitro-ui", "nitro-uj");

interface Case {
  name: string;
  files?: string[];
  config?: Json;
  stateFile: { json: Json } | null;
  steps: Json[];
  expected: { state: Json; loaded: string | null; launchRan: boolean };
}
const make = (name: string, s: Json | null, steps: Json[], state: Json, extra: Partial<Case> = {}, loaded: string | null = null, launchRan = false): Case => ({
  name,
  stateFile: s === null ? null : { json: s },
  steps,
  expected: { state, loaded, launchRan },
  ...extra,
});

const oldEnvelope = await envelope(SEQ_OLD);
const newEnvelope = await envelope(SEQ_NEW);
const cases: Case[] = [
  make("a verified answer stores the statement's seq", state(), [verify(oldEnvelope, ok)], state({ statementSeq: SEQ_OLD })),
  make(
    "a higher seq is stored, and a lower one then fails with old_statement",
    state(),
    [verify(oldEnvelope, ok), verify(newEnvelope, ok), verify(oldEnvelope, rejected("old_statement"))],
    state({ statementSeq: SEQ_NEW, events: [event(1, "answer_rejected", "embedded", "old_statement")] }),
  ),
  make("an equal seq verifies and the stored one stays", state({ statementSeq: SEQ_NEW }), [verify(newEnvelope, ok)], state({ statementSeq: SEQ_NEW })),
  make(
    "MinStatementSeq sets statementSeq on a fresh install, so the older statement fails",
    null,
    [
      { op: "stateConfig", returnsJson: { ...baseConfig, publicKeys: undefined, minStatementSeq: undefined, statementSeq: SEQ_NEW, bytecodeVersion: 96 } },
      verify(oldEnvelope, rejected("old_statement")),
    ],
    state({ installId: uuid(1), events: [event(2, "answer_rejected", "embedded", "old_statement")] }),
    { config: { minStatementSeq: SEQ_NEW } },
  ),
  make(
    "the stored seq is used when it is above MinStatementSeq",
    state({ statementSeq: SEQ_NEW }),
    [{ op: "stateConfig", returnsJson: { ...baseConfig, publicKeys: undefined, minStatementSeq: undefined, statementSeq: SEQ_NEW, bytecodeVersion: 96 } }],
    state({ statementSeq: SEQ_NEW }),
    { config: { minStatementSeq: SEQ_OLD } },
  ),
  make(
    "MinStatementSeq is used when it is above the stored seq, and a newer statement still raises the stored one",
    state({ statementSeq: SEQ_OLD }),
    [
      { op: "stateConfig", returnsJson: { ...baseConfig, publicKeys: undefined, minStatementSeq: undefined, statementSeq: SEQ_NEW, bytecodeVersion: 96 } },
      verify(newEnvelope, ok),
    ],
    state({ statementSeq: SEQ_NEW }),
    { config: { minStatementSeq: SEQ_NEW } },
  ),
  make(
    "a rejected answer is queued as answer_rejected once per reason, day and update id",
    state(),
    [
      verify(oldEnvelope, rejected("bad_signature"), otherRequest),
      verify(oldEnvelope, rejected("bad_signature"), otherRequest),
      verify("not json", rejected("unsigned")),
      verify("not json", rejected("unsigned")),
      verify(JSON.stringify({ answer: answerText }), rejected("unsigned")),
    ],
    state({ events: [event(1, "answer_rejected", "embedded", "bad_signature"), event(2, "answer_rejected", "embedded", "unsigned")] }),
  ),
  make(
    "the same reason on another day is queued again",
    state({ events: [event(9, "answer_rejected", "embedded", "bad_signature", YESTERDAY)] }),
    [verify(oldEnvelope, rejected("bad_signature"), otherRequest)],
    state({ events: [event(9, "answer_rejected", "embedded", "bad_signature", YESTERDAY), event(1, "answer_rejected", "embedded", "bad_signature")] }),
  ),
  make(
    "the same reason for another update id is queued again, with the running update's id",
    state({
      current: { id: id(1), frameworkId: FW, confirmed: true, attempts: 0 },
      events: [event(9, "answer_rejected", "embedded", "bad_signature")],
    }),
    [{ op: "beginLaunch" }, verify(oldEnvelope, rejected("bad_signature"), otherRequest), verify(oldEnvelope, rejected("bad_signature"), otherRequest)],
    state({
      current: { id: id(1), frameworkId: FW, confirmed: true, attempts: 0 },
      events: [event(9, "answer_rejected", "embedded", "bad_signature"), event(1, "answer_rejected", id(1), "bad_signature")],
    }),
    { files: [id(1)] },
    id(1),
    true,
  ),
  make(
    "a changed signature and an unknown statement key id each fail, and change nothing else",
    state({ statementSeq: SEQ_OLD, lastActiveDay: TODAY }),
    [
      verify(oldEnvelope.replace(/"sig":"[^"]*"/, '"sig":"' + "A".repeat(86) + '"'), rejected("bad_signature")),
      verify(oldEnvelope.replace(/"statementSig":"[^.]*\./, '"statementSig":"deadbeef.'), rejected("bad_statement")),
    ],
    state({
      statementSeq: SEQ_OLD,
      lastActiveDay: TODAY,
      events: [event(1, "answer_rejected", "embedded", "bad_signature"), event(2, "answer_rejected", "embedded", "bad_statement")],
    }),
  ),
  make(
    "without signed answers nothing is checked: the answer is the envelope's answer, or the whole body",
    state(),
    [
      verify(oldEnvelope.replace(/"sig":"[^"]*"/, '"sig":"x"'), ok),
      verify(JSON.stringify({ answer: answerText }), ok),
      verify(answerText, ok),
      verify(JSON.stringify({ error: "invalid_request", message: "x" }), { ok: true, answer: JSON.stringify({ error: "invalid_request", message: "x" }) }, request, 400),
      verify("<html>proxy</html>", { ok: true, answer: "<html>proxy</html>" }),
    ],
    state(),
    { config: { signedAnswers: false } },
  ),
];

// stageUpdate checks the manifest's framework (absent means nitro-ui).
function bundleBytes(): Uint8Array {
  const bytes = new Uint8Array(112);
  bytes.set([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]);
  new DataView(bytes.buffer).setUint32(8, 96, true);
  for (let i = 12; i < bytes.length; i++) bytes[i] = (i * 7) & 0xff;
  return bytes;
}
async function stageStep(manifest: Partial<Manifest>, returns: string): Promise<Json> {
  const bundle = bundleBytes();
  const full: Manifest = {
    v: 1,
    id: id(50),
    keyId: release.keyId,
    appId: "my-app",
    platform: "ios",
    channel: "production",
    frameworkId: FW,
    bundle: { sha256: await sha256Hex(bundle), size: bundle.length },
    requires: { classes: [], images: [], fonts: [] },
    createdAt: "2026-12-03T10:00:00.000Z",
    ...manifest,
  };
  const text = canonicalManifest(full);
  return {
    op: "stageUpdate",
    manifest: text,
    signature: await signManifest(text, release.privatePem),
    bundleBase64: Buffer.from(bundle).toString("base64"),
    frameworkId: FW,
    returns,
  };
}
cases.push(
  make(
    "a manifest for another framework fails stageUpdate with incompatible",
    state(),
    [await stageStep({ framework: "react-native" }, "incompatible")],
    state({ rejected: [{ id: id(50), at: NOW }], events: [event(1, "failed", id(50), "incompatible")] }),
  ),
  make("a manifest without a framework stages", state(), [await stageStep({}, "")], state({ pending: { id: id(50), frameworkId: FW }, binaryFrameworkId: FW, events: [event(1, "downloaded", id(50))] })),
);

await Bun.write(new URL("./launch-answer.json", import.meta.url), JSON.stringify({ defaults, cases }, null, 2) + "\n");
console.log(`wrote launch-answer.json: ${cases.length} cases`);
