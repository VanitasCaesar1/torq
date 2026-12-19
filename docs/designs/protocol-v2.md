# Torq protocol v2: signed launch answers and a framework field

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented
*   **Version:** 1.0 (matches the shipped code, PRs #77 to #81)
*   **Date:** 2026-12-07

--------------------------------------------------------------------------------

## Overview

Every app launch asks the Torq server one question: is there an update for this device? The answer's `action` is one
of `update` (naming a release the developer signed), `none` or `rollBackToEmbedded`. The answer may also carry
announcements to show in the app. Today only the release inside an `update` answer is signed. Anyone who can read and
change the device's HTTPS traffic can forge the rest.

Protocol v2 makes the server sign the whole launch answer, with a server key.

- The server key is separate from the developer's release keys, and they vouch for it. The developer's release key signs
  a short statement: "for app X on server S, the server key is K, as of time n".
- The binary needs no new keys, because it already trusts the release keys.
- The signature covers a hash of the exact request the device sent, and that request includes a fresh random nonce. So
  a device accepts an answer only if its own server wrote it for that request.

It also adds a `framework` field to the manifest and the launch request, so React Native support in Torq 0.3 needs no
second break. Both changes ship together in Torq 0.2. Devices built with an older SDK keep working against a v2
server.

This document amends these sections of `docs/designs/torq.md`:

- Compatibility
- Bundle format
- Public endpoints
- Choosing the response
- Admin endpoints
- D1 schema
- Handling a launch request
- Native configuration
- Native verification
- JavaScript
- Native module spec
- CLI
- Risks & Mitigations
- Future Improvements

Each pull request that changes one of these updates torq.md in the same change. Until then, where the two disagree,
this document's rules win.

### Terms

| Term | Meaning |
| --- | --- |
| **Protocol v2** | The launch protocol in this document, shipped in Torq 0.2. The path `/v1/launch` and the manifest's `v: 1` keep their numbers. |
| **v1 / v2 SDK** | `nitro-ui-torq` before 0.2, and 0.2 or later. The JavaScript half ships inside every update; the native half is fixed in the binary. |
| **v2 server** | A server deployed by `torq-cli` 0.2 or later. |
| **Release key** | The developer's P-256 signing key for releases, primary or backup (torq.md "signing key"). It never leaves the developer's machine or CI. |
| **Server key** | A P-256 key the server holds and uses only to sign launch answers. The server has two slots, `A` and `B`. One holds the current key, and the other is empty or holds the previous key for a while after a rotation. |
| **Statement** | A short JSON text, signed with an app's release key. It names the server origin, the server key for that app, and a sequence number (`seq`). |
| **Signed answers** | The native config flag `SignedAnswers`. A binary with it set accepts only signed answers. `MinStatementSeq` sits next to it. |
| **Native config** | The `Torq` dictionary in `Info.plist` and the `dev.torq.*` meta-data in `AndroidManifest.xml` (torq.md "Native configuration"). |
| **`framework`** | A name: `nitro-ui` or `react-native`. It is new in this document. |
| **Framework id** | A hash of the compiled framework code the binary runs (torq.md "Compatibility"). It already exists, and it is unrelated to `framework`. |
| **Deployment** | One Torq server: the two Workers, or one Docker container. It serves all of the developer's apps (one team). |

## The Problem

**Unsigned parts of the launch answer.** The device checks the developer's signature on a release before it runs it,
so no one can make it run code the developer did not sign. Nothing else in the answer is signed:

1.  **The `rollBackToEmbedded` action.** A forged one sends the device back to the bundle that shipped in the app
    binary, which can be months old.
2.  **The choice of release.** A release the developer has since stopped, because it had a bug, is still validly
    signed. A replayed `update` answer can put the device back on it.
3.  **The `none` action.** A forged one hides an update. Dropping the connection does the same, so signing `none` alone
    protects little. It is covered because the whole answer is signed.
4.  **The `announcements` list.** Each has a title, a body and an `https:` link that the app shows. A forged one can
    show a phishing link inside a real app, with the app's own look.

Who can do this: anyone on the network path who holds a certificate for the server's domain that the device trusts.
Examples are a corporate or school proxy, a compromised or misconfigured trust store, and a mis-issued certificate.

torq.md's Risks table lists points 1 and 3 as a known risk ("Response directives are unsigned"). It lists signed
directives under Future Improvements. Points 2 and 4 are not written down anywhere yet.

What this does not cover, on purpose: someone who controls the server itself (see Non-Goals).

**No framework field.** Torq 0.3 plans React Native support. A NitroUI release and a React Native release can share an
app id, platform and channel. Nothing in the manifest or the launch request says which framework a release or a binary
is for.

Today the framework id keeps them apart only by accident. A React Native binary's hash would differ from a NitroUI one,
but nothing in the protocol promises that. Adding the field after binaries have shipped would be a second
compatibility break.

## Goals

1.  **A binary with signed answers acts only on launch answers its own server signed for that request.**
    *   This covers the 200 answer and the launch handler's 400 refusal.
    *   A forged or replayed answer, an `update` naming another release, and injected announcements are all ignored:
        nothing in such an answer is used.
    *   Measured by tests that strip, alter and replay answers on all three implementations.
2.  **A stolen server key never runs unsigned code, and rotating it takes no store build.**
    *   With the key and a position on the network path, someone can send `update` (naming any release the developer
        signed for that app, platform, channel and framework id), `none` or `rollBackToEmbedded` to chosen devices. They
        leave no trace on the server.
    *   After a rotation, each device refuses the old key from its first verified answer under the new statement.
        Binaries built afterwards refuse it from the start, through `MinStatementSeq`.
3.  **One compatibility break, and old devices are untouched.** A v1 binary keeps updating against a v2 server and gets
    the same answers as today. That holds even when it runs an update built with the v2 SDK. The manifest stays `v: 1`.
4.  **The break is caught before it ships.** `torq doctor` and `torq publish` refuse, naming the fix, when the app uses
    signed answers and the server cannot sign answers that its binaries accept. The exact rule is in "CLI".
5.  **A server that cannot sign for an app's binaries is visible.** The console raises an alert. The developer does
    not depend on devices reporting over the channel that is broken.
6.  **Losing or leaking the server key does not stop updates or rollbacks.**
    *   A new key and new statements fix it, with no store build.
    *   The deployment's other apps keep working until they are re-certified.
    *   Losing both release keys still needs a store build, as torq.md says today.
7.  **A release, a binary and a launch request each say which framework they are for.** The server offers a release
    only to devices of the same framework.
8.  **Launches stay cheap.**
    *   Signing adds at most 1 ms of CPU per launch on the Workers free tier.
    *   The launch adds one D1 row read by primary key, in parallel with its existing reads, and no new writes.
    *   On Bun, which uses the same BoringSSL, signing a 1.7 KB answer took about 30 µs. Importing a key took about
        30 µs, and that happens once per isolate.

## Non-Goals

*   **Defending against a compromised server.** The server already chooses which signed release each device gets.
    torq.md accepts that a server compromise allows older signed code, but never unsigned code. A key held by the server
    cannot change that, and the release key must never be put on the server to try (Alternative A).
*   **Stopping a network attacker from freezing updates.** Anyone on the path can drop the connection. The device then
    keeps the bundle it has, as it does offline.
*   **Certificate pinning** (Alternative C).
*   **Signing the bundle download.** The manifest the developer signed already fixes the bundle's SHA-256 and size, and
    the device checks both.
*   **React Native support itself.** This change only adds the field and the server rule. The React Native SDK, its
    framework id and its publish pipeline are Torq 0.3 work, with their own design.
    Amended by [react-native.md](react-native.md): that design is the one, and it ships in Torq 0.5.
*   **A new manifest format version** (Alternative E).
*   **Signing console or admin API responses.** They are not shown to app users.
*   **Signing feedback replies** (`GET /v1/feedback/replies`). They are plain text with no link field, and the SDK opens
    no URL from them. They reach only the user who sent that report, through its reply token. Signing them is listed
    under Future Improvements.
*   **Signing a 413 or a 5xx.** The launch handler refuses a body over 256 KiB with a 413 (a real body is a few KB), and the
    platform may refuse a larger one first, before the handler runs. A 5xx comes from the platform or from the router's catch-all for a handler that threw. A binary
    with signed answers keeps its events for both, so a forged 413 cannot drop them. Without signed answers the SDK acts
    as it does today: it keeps them on a 5xx and drops them on a 413.
*   **Protecting Torq from its own JavaScript.** The SDK's JavaScript is part of the trusted app. The native module does
    the cryptography, but it does not stop JavaScript from skipping the check (Alternative J).

## Open Questions

*   None open. The decisions made while drafting and reviewing are recorded in Alternatives F to J and in Goal 8.

## Critical User Journeys (CUJs)

### CUJ 1: A forged rollback is ignored

*   **Given**: An app built with the v2 SDK and signed answers runs release R. A proxy on the user's network can read
    and change its HTTPS traffic.
*   **When**: The proxy does one of these:
    *   It answers a launch request with `rollBackToEmbedded`, either made up or copied from an earlier answer.
    *   It changes a field of the request, such as `frameworkId`, so that the real server answers
        `rollBackToEmbedded`.
    *   It answers with a forged 400.
*   **Then**: The check fails, and the device ignores the answer. It keeps R, its queued events and its stored
    announcements. It queues an `answer_rejected` event, which reaches the server with the next launch whose answer
    verifies.

### CUJ 2: Upgrading an existing app to v2

*   **Given**: An app on Torq 0.1, with devices running v1 binaries, on Cloudflare.
*   **When**: The developer upgrades `torq-cli` and `nitro-ui-torq`, then runs `torq deploy`.
    *   The deployment has no server key, so `deploy` creates one in slot `A`.
    *   It writes the public half to `.torq/server-key.pub`.
    *   It signs and uploads this app's statement.
    *   It sets `signedAnswers` and `minStatementSeq` in `torq.json`.
    *   It prints the native config, now with `SignedAnswers` and `MinStatementSeq`.

    The developer publishes an update, then makes a store build with the new native config.
*   **Then**:
    *   v1 devices run the update. Its JavaScript sees that their native module is v1, sends a v1 request, and acts on
        the unsigned answer as before.
    *   Devices on the new build check every answer.

### CUJ 3: The server key leaks

*   **Given**: A Cloudflare deployment serves apps X and Y, both with signed answers in the field. The server key in
    slot `A` leaks.
*   **When**: The developer runs `torq keys rotate-server` in X's repo. They copy `.torq/server-key.pub` to Y's repo and
    run `torq keys certify` there.
*   **Then**:
    *   **Rotation.** `rotate-server` puts a new key in slot `B`, makes `B` current, and certifies X.
    *   **X's devices.** They accept the new key with no store build. From their first answer under it, they refuse the
        old statement.
    *   **Y's devices, until Y is certified.** They keep getting answers signed with the key in slot `A`, because Y's
        statement still names it. They trust that key anyway until Y's statement changes, so stopping would protect
        nothing.
    *   **After `certify` in Y.** Y moves to `B`. No statement names `A` any more, so `certify` deletes slot `A` from
        the server.
    *   **New store builds.** They carry the new `MinStatementSeq`, so fresh installs refuse the leaked statement from
        their first launch.

### CUJ 4: A binary with signed answers meets a server that cannot sign for it

*   **Given**: The app uses signed answers, but one of these is true:
    *   the server is older than v2;
    *   the server holds no key;
    *   the app has no statement on the server;
    *   the app's statement names a key the server does not hold.
*   **When**: The developer runs `torq doctor` or `torq publish`.
*   **Then**: Both refuse, naming the fix: `torq deploy`, or `torq keys certify`. If such a binary ships anyway, its
    devices ignore every answer. On a v2 server, the console's `server_keys` check names the app.

## Technical Plan (Architecture)

### Trust chain

```text
binary (native config)          release key (developer)          server
----------------------          -----------------------          ------
PublicKeys: release keys ─────▶ signs, per app:                   holds server keys in slots A and B,
Server: origin                    statement = {appId, key,        one marked current
SignedAnswers: true               seq, server, v}  ─────────────▶ and each app's latest statement;
MinStatementSeq: n                                                signs each launch answer with the
                                                                  key that app's statement names
device: release key checks the statement ─▶ the statement's key checks the answer
```

The release key is the only root of trust, as in torq.md today. The server key is a working key that the release key
vouches for. It can be replaced at any time with a new statement that carries a higher `seq`.

### The statement

*   **Content.** The statement is canonical JSON: sorted keys, no spaces. It has five fields:
    *   `appId`: the app id.
    *   `key`: the server key's SPKI DER, base64.
    *   `seq`: the signer's Unix time in seconds. It must be a positive integer up to 2^31 - 1. That fits Android's
        integer meta-data until 2038 (Future Improvements).
    *   `server`: the server's origin, with no trailing slash. It must equal the native config's `Server` after the same
        trimming.
    *   `v`: 1.
*   **Signature.** The CLI signs `"torq-server-key-v1\n"` followed by the statement's UTF-8 bytes, with the app's
    primary release key, or, on a later certify, the release key that signed the stored statement (see `certify`). The result, `statementSig`, is `<releaseKeyId>.<base64url r||s>`. This is a new form: a
    release signature is the bare base64url signature, because its keyId is inside the manifest.
*   **What the CLI signs, and what it never signs.**
    *   Only `deploy`, `torq keys certify` and `torq keys rotate-server` sign statements.
    *   They sign only for the public key in the local `.torq/server-key.pub`.
    *   `seq` is the larger of the local clock and `torq.json`'s `minStatementSeq` plus 1.
    *   No value read from the network goes into a statement. Health and the stored statements are only compared, and
        the CLI refuses on a mismatch.
    *   `publish` never signs a statement.
*   **What the server keeps.** For each app it stores four things:
    *   the latest statement text, exactly as uploaded;
    *   its signature;
    *   its `seq`;
    *   the keyId it names.

    It refuses an upload that:
    *   names a key other than its current key;
    *   names an `appId` other than the upload's;
    *   has a `seq` lower than the stored one, or equal with different text;
    *   has a `seq` more than one day ahead of the server's clock.
*   **What the server cannot check.** It cannot check the signature, because it holds no release keys. The device checks
    it.
*   **The device's rules for a valid statement.** The signature is checked first. Then the text must be:
    *   a JSON object with exactly the five fields;
    *   `v` equal to 1;
    *   `appId` and `server` equal to the native config's values;
    *   `seq` a positive integer within range;
    *   `key` a P-256 SPKI.

### The signed answer

The device and the server agree on the exact bytes of the request and of the answer. A v2 request is one whose body
carries a `nonce` string. Only v2 requests get the signed form.

```text
device (v2 SDK)                          server (v2)
---------------                          -----------
nonce = 16 random bytes from the OS
body = launch request JSON, with
  "nonce", "framework" and,
  with signed answers, "statementSeq"
POST /v1/launch  body ──────────────────▶ reads the raw request bytes, hashes them,
                                          then parses the same bytes
                                          chooses the answer exactly as today
                                          sig = ECDSA P-256 / SHA-256 over M (below),
                                            with the key the app's statement names
                 ◀────────────────────── status 200 or 400, body = the envelope
                                          {"answer":       "<answer JSON, as a string>",
                                           "sig":          "<base64url r||s>",
                                           "statement":    "<statement text>",
                                           "statementSig": "<releaseKeyId>.<base64url r||s>"}
native module checks the statement, then the answer
JavaScript acts only on a verified answer
```

`M` is these bytes, in order (`||` means concatenation):

1.  The 14 ASCII bytes `torq-launch-v2` and a line feed (0x0A), 15 bytes in all.
2.  The HTTP status as 3 ASCII digits, and a line feed.
3.  The raw 32-byte SHA-256 of the request body bytes, exactly as sent.
4.  The UTF-8 bytes of the `answer` string.

*   **Why the request hash.** See Alternative B. The request travels unprotected. If only the nonce were signed, someone
    on the path could change the request and get the honest server to sign a harmful answer. The nonce makes every
    request unique, so an old answer never matches a new request.
*   **Why the status.** A signed 400 makes the device drop the events it sent. Because the status is inside `M`, a
    signed answer cannot be replayed as another kind.
*   **Why the whole answer.** The action, the manifest the server chose, `eventsAccepted` and the announcements all come
    from the answer, so nothing in it can change after signing.
*   **Why an envelope, not a header.** See Alternative H. The `answer` is a JSON string inside the envelope, so the
    device verifies the exact bytes the server signed, and only then parses them.
*   **The prefixes.** `torq-launch-v2\n` and `torq-server-key-v1\n` keep each signature from being reused as a release
    signature, or as the other kind. The server key signs nothing but launch answers.

### Device

The JavaScript half of the SDK sends the request, as today. The native module does the cryptography.

*   **Which request to send.** JavaScript ships inside updates, so an update built with the v2 SDK can run on a v1
    binary. JavaScript decides inside a `try`: the binary is v2 only if both `newLaunchNonce` and `verifyLaunchAnswer` are
    functions.
    A throw counts as v1.
    *   On a v1 binary, it sends a v1 request (no `nonce`) and acts on the unsigned answer exactly as the v1 SDK does.
        That is safe, because a v1 binary has no signed answers.
    *   On a v2 binary, it sends a v2 request.
*   **`newLaunchNonce(): string`** returns 16 fresh random bytes as base64url (iOS `SecRandomCopyBytes`, Android
    `SecureRandom`). The native module does not keep it.
    *   JavaScript passes the body it has just sent to the check, so an old answer fails the request hash.
    *   Hermes has no secure random source of its own, so the nonce comes from native.
*   **The config.** `getState().config` gains `signedAnswers` and `statementSeq`. `statementSeq` is the higher of two
    values: the highest `seq` the device has accepted, and the native config's `MinStatementSeq`.
*   **The request.** JavaScript builds the request body as a string. It adds `nonce` and `framework: 'nitro-ui'`, plus
    `statementSeq` when the binary has signed answers. It sends the body, and reads the response with `response.text()`.
*   **The check.** For a status of 200 or 400, JavaScript calls `verifyLaunchAnswer(requestBody, status, responseBody):
    string`. The native module returns JSON: `{"ok":true,"answer":"<string>"}` or `{"ok":false,"reason":"<reason>"}`.
    It checks in this order:
    1.  **No signed answers.** Nothing is checked. The answer is the envelope's `answer`, or the whole body if it is not
        an envelope (a v1 server).
    2.  **`unsigned`.** The body is not an envelope, or it lacks `sig`, `statement` or `statementSig`.
    3.  **`bad_statement`.** Any of these:
        *   `statementSig` names no release key in the binary's `PublicKeys`;
        *   the signature over `"torq-server-key-v1\n" || statement` does not verify;
        *   the statement breaks one of the validity rules in "The statement".
    4.  **`old_statement`.** The statement's `seq` is below `statementSeq`.
    5.  **`bad_signature`.** `sig` does not verify with the statement's key over `M`. `M` is built from the UTF-8 bytes
        of `requestBody`, the status and `answer`.

    When the binary has signed answers and the check passes, the native module stores the statement's `seq` if it is
    higher than the stored one. That is what retires a leaked key on this device.
*   **What JavaScript does with the result.**
    *   **`ok: true` with status 200.** It parses `answer` and acts as today: it drops the sent events if
        `eventsAccepted`, stores the announcements, and rolls back or stages the update. Before downloading, its
        existing compatibility pre-check in `applyUpdate` also compares the manifest's `framework`.
    *   **`ok: true` with status 400.** It drops the sent events.
    *   **`ok: false`.** The device ignores the answer: no events are dropped, no announcements change, and nothing is
        rolled back, staged or marked failed.
    *   **Any other status.** It keeps the events, as today.
*   **`answer_rejected`.** On every rejection, the native module queues an `answer_rejected` event. Its `updateId` is the
    bundle running now (a release id, or `embedded`), and its `reason` is the reason.
    *   It does not queue one when the queue already holds an `answer_rejected` with the same reason, day and
        `updateId`.
    *   A hostile network therefore cannot fill the queue. The queue's existing cap of 200 events applies too.
*   **The framework check in `stageUpdate`.** It checks the manifest's `framework` (absent means `nitro-ui`) against the
    SDK's own (`nitro-ui`). On a mismatch it fails with its existing reason, `incompatible`. That is a `stageUpdate`
    failure, not an `answer_rejected` reason.

### Server

Amended by [binary-registration.md](binary-registration.md): "Which binaries use signed answers": a registered row's
`signed_answers` comes from its config block until the first launch.

*   **Reading the request.** `POST /v1/launch` reads the request as bytes, hashes them, and parses the same bytes. The
    decision table and the D1 batch keep their shape.
*   **Reading the statement.** The app's `server_statements` row is read by primary key, in the same `Promise.all` as the
    candidate and announcement reads, so it adds no round trip.
*   **The 400 path.** The handler parses the body as JSON. If that fails, there is no nonce and no app, so the handler
    sends today's plain 400.

    If it parses, the handler takes `nonce` and `appId` from the raw object before validating:
    *   A string `nonce` makes the request v2.
    *   An `appId` that matches `SLUG` selects the statement.

    If validation then fails, the 400 is wrapped in the envelope. It is signed when the server holds the key that the
    app's statement names. A v2 request with no usable `appId` gets an envelope with only `answer`.
*   **The envelope.** A v2 request gets the envelope on its 200 and its 400. When the server holds the key that the
    app's statement names, the envelope carries `sig`, `statement` and `statementSig`; otherwise it carries only
    `answer`. A request without `nonce` (a v1 SDK) gets today's answer, byte for byte.
*   **Events the device will reject.** This applies only when the request carries `statementSeq`. The server does not
    record that request's events when any of these is true:
    *   it has no statement for the app;
    *   it does not hold the key the statement names;
    *   the statement's `seq` is below `statementSeq`.

    The device keeps those events for a launch that verifies. The `binaries` row is still written.
*   **Which binaries use signed answers.** The `binaries` row has a `signed_answers` column.
    It is 1 when the first request seen from that binary version carries `statementSeq`. It costs no new write.
    A build registered before its first launch takes `signed_answers` from the config block it was registered with, and
    its first launch overwrites that with what the request carries.
    `GET /v1/admin/binaries` returns one row per framework id, as today. Each row gains `signedAnswers: boolean`, which is
    true when any binary version in that row has `signed_answers = 1`.
*   **The keys.** They come from three secrets:
    *   `TORQ_SERVER_KEY_A` and `TORQ_SERVER_KEY_B`: each optional, and each the base64 of a PKCS #8 DER;
    *   `TORQ_SERVER_KEY_CURRENT`: `A` or `B`.

    On Cloudflare they are secrets of the device Worker only. On Docker they live in `.env`, which one process reads.

    Rotation writes a new key into the empty slot and flips `TORQ_SERVER_KEY_CURRENT`. The old key stays in its slot, so
    no tool ever reads a private key back.

    A shared module imports the keys once per isolate, and keeps the parse error of any slot that does not parse.
*   **Health.** A shared function, `healthBody(env, { keys })`, builds `/v1/health`. `device.ts` calls it with the key
    fields. `console.ts` calls it with the key fields only when there is no `DEVICE` binding (Docker, where the console
    answers health for the one process). On Cloudflare the console Worker holds no keys, so its health has `protocol`
    but no key fields. The CLI reads the key fields from `torq.json`'s `server`, which is the device Worker on
    Cloudflare and the one process on Docker. The fields are:
    *   `"protocol": 2`: the protocol version, which a later protocol will raise.
    *   `"serverKey"`: the current key, as `"<keyId>:<base64 SPKI DER>"`, or `null`.
    *   `"serverKeySlot"`: `"A"`, `"B"` or `null`.
    *   `"previousServerKeyId"` and `"previousServerKeySlot"`: the other slot's keyId and letter, or `null`.
    *   `"serverKeyError"`: a short text when a slot does not parse, or when `TORQ_SERVER_KEY_CURRENT` is neither `A`
        nor `B`, or names an empty slot; otherwise absent.

    A secret or `.env` value counts as unset when it is empty or only spaces: each value is trimmed first.

    `ok` stays `true` and the status stays 200, so existing callers keep working. The CLI only compares these values,
    and never signs them.
*   **Admin routes.**
    *   `GET /v1/admin/server-statements` uses the `read` permission row. It lists each app's `appId`, `seq`, `keyId`
        and `uploadedAt`, sorted by `appId`.
    *   `PUT /v1/admin/server-statements/<appId>` takes the admin token only, through a new `server.certify` row. The
        row is added to `TokenAction` and `TOKEN_ROWS`, and no role and no service token holds it. It is not a console
        `Action`, so `PERMISSIONS` and the permissions grid test do not change. It uploads a statement and its signature, under the rules in "The
        statement". It refuses with 400 `invalid_request` when the appId, the body, the signature or the
        statement is malformed, when the statement's appId is not the path's, or when its `seq` is more than a day
        ahead of the server's clock. It refuses with 409 `conflict` when the server has no current key, when the
        statement names a key other than the current one, and when its `seq` is lower than the stored one, or equal
        with different text. On success it answers `{ appId, seq, keyId }`.

    Each upload writes an `audit` row, `server_statement.upload`, in the same batch, as `createRelease` does.
*   **`framework`.** The launch request's `framework` (absent means `nitro-ui`) joins the candidate query and the
    `current` read, next to the existing framework id filter.
    *   Releases gain a `framework` column, with a default of `nitro-ui`.
    *   A device is offered only releases of its framework.
    *   An unknown value is not refused with a 400. It matches no release, so a future framework does not break older
        servers.
*   **The `server_keys` check.** A new check kind, defined in `CHECK_KINDS` and `CHECK_DEFAULTS` and on by default.
    *   **Where it runs.** On Cloudflare it reads the device Worker's health through the existing service binding. On
        Docker, which has no binding, it calls the shared health function in-process.
    *   **When it alerts.** For each app with `signed_answers` binaries and at least one release (a launch needs no
        login, so a binary row alone could be made up by anyone, and the alert would page on-call), it raises an alert when either is true:
        *   the app has no statement;
        *   the app's statement names a key the server does not hold, or holds only in a slot that does not parse.
    *   **The finding.** Its fingerprint is `server_keys:<appId>`, and its release, platform and channel are null. It
        names the app and the fix, and it clears when the problem is fixed.
    *   **When health fails.** The kind is undecided, so open items stay as they are.

### CLI

*   **`torq.json`** gains `signedAnswers` (a Boolean) and `minStatementSeq` (an integer, 0 until the first statement).
    Both are committed with the app.
*   **`.torq/server-key.pub`** holds `<keyId>:<base64 SPKI>`, like `.torq/public-key.txt`. It is public. Other app repos
    on the same deployment copy it.
*   **`torq init`** writes `"signedAnswers": true` and `"minStatementSeq": 0` in `torq.json`.
*   **`torq deploy` (Cloudflare)**
    *   **Does the server hold a key?** `deploy` reads the device Worker's secret names with `wrangler secret list`, as
        it already does for the admin token.
        *   **No key slot.** It creates a key in slot `A` and sets `TORQ_SERVER_KEY_CURRENT=A`. It writes
            `.torq/server-key.pub`. The private key is kept nowhere else.
        *   **A slot is set.** It never changes it. If exactly one slot is set and `TORQ_SERVER_KEY_CURRENT` is missing
            (an earlier deploy stopped halfway), it sets `TORQ_SERVER_KEY_CURRENT` to that slot. Both slots set with no
            `TORQ_SERVER_KEY_CURRENT` stops with the two commands that fix it. Then, if `.torq/server-key.pub` is
            missing or differs from health's `serverKey`, it stops: "Copy .torq/server-key.pub from the repo that
            deployed this server".
    *   **Certifying.** After the secrets, it waits for health to report the key, retrying for up to 30 seconds, and then
        certifies the app.
    *   **`signedAnswers`.** When `torq.json` has no `signedAnswers` (an app set up before 0.2), `deploy` sets it to
        `true`. An explicit `false` is an opt-out that `deploy` keeps. It says that devices check answers only after a
        store build with the printed native config.
    *   **Output.** It prints the native config with `SignedAnswers` and `MinStatementSeq`.
*   **`torq deploy` (Docker)** deploys nothing, as today.
    *   **No key slot in `.env`.** It first reads `${server}/v1/health`, as `adminTokenFor` does for the admin token.
        If a server answers with a `serverKey`, it stops: "Copy .torq/docker/.env and .torq/server-key.pub from the
        repo that deployed this server". Otherwise it writes a key to slot `A`, sets `TORQ_SERVER_KEY_CURRENT=A`, and
        writes `.torq/server-key.pub`.
    *   **A key slot in `.env`.** It keeps the slots as they are. If exactly one slot is set and
        `TORQ_SERVER_KEY_CURRENT` is missing, it sets it to that slot. A missing `.torq/server-key.pub` is written from
        the current slot's key, which is local, so nothing is taken from the network. A `.torq/server-key.pub` that names
        another key stops it.
    *   **Either way,** it ends with "Start the container, then run `torq keys certify`" and exits 0, so CI's `docker`
        job and the pack smoke keep passing. It sets `signedAnswers` as on Cloudflare.
    *   It uses `docker.ts`'s `parseEnvFile` and `envFile`, with the three names added to `MANAGED`.
*   **`torq keys certify`**
    1.  It checks that health's current key equals `.torq/server-key.pub`. If not, it refuses: "The server signs with
        another key: copy the current .torq/server-key.pub".
    2.  It signs a statement for that key and uploads it with the admin token. It reads the statements list first, which
        carries `signerKeyId`, the release key id before the dot in the stored signature (an older server sends none).
        *   No stored statement, or none with a signer id: it signs with the primary key.
        *   The stored signer is the primary key, or a private key with that id is in `.torq` (`private-key.pem` or
            `backup-private-key.pem`): it signs with that key, so builds made before a release-key rotation, which
            trust only their old keys, keep verifying the statement.
        *   Otherwise it refuses: builds that do not trust the primary key would ignore every answer from this server,
            rollbacks included. The fix is to put the old private key back, or to pass `--new-statement-key` (also on
            `torq deploy`) once every build in use trusts the primary key. The flag signs with the primary key.
        *   The signing key must still be in `.torq/public-key.txt` or the backup public key.
    3.  It writes the new `seq` to `torq.json`'s `minStatementSeq`, and prints the native config.
    4.  When health reports a previous slot, it reads the statements list. If no statement names the previous key, it
        deletes `previousServerKeySlot`, the letter health reports:
        *   on Cloudflare, with `wrangler secret delete`;
        *   on Docker, by rewriting `.env`, but only when the local `.env`'s current slot holds health's current key.
            Otherwise it prints what to remove by hand. In both Docker cases it ends with "restart the container".

        When health reports no previous slot, `certify` makes no `wrangler` call.
*   **`torq keys rotate-server`**
    *   **When it refuses.** While both slots are set: "certify the remaining apps first". The list of remaining apps
        comes from the statements list.
    *   **On Cloudflare.**
        1.  It writes a new key into the empty slot (health's `serverKeySlot` tells it which is current), and sets
            `TORQ_SERVER_KEY_CURRENT` to it.
        2.  It writes `.torq/server-key.pub`.
        3.  It waits for health to report the new key, retrying for up to 30 seconds, then certifies this app.
        4.  It lists the other apps whose statement names the old key. Each needs `.torq/server-key.pub` copied and
            `torq keys certify` run in its own repo.
    *   **On Docker.** It rewrites `.env` the same way and stops: "Copy the folder, restart, then run `torq keys
        certify`".
*   **`torq doctor` and `torq publish`, when `torq.json` has `signedAnswers`.** Both refuse, naming the fix, when any of
    these is true:
    1.  The server's health has no `protocol`, or one below 2.
    2.  The server holds no current key, or `serverKeyError` is set.
    3.  The app's statement is missing, or names a key the server does not hold. The fix is `torq keys certify`.
    4.  `GET /v1/admin/binaries` reports binaries with signed answers for the app, and the app's installed
        SDK does not support protocol v2: `nitro-ui-torq` (0.2 or later) for a NitroUI app, `react-native-torq` (0.5 or
        later) for a React Native app. Support is read from the package's `package.json`, which gains
        `"torq": { "protocol": 2 }` in PR 4, through `findPackageDir`. A version number is not used, because the
        workspace stays at 0.1.0 until the owner releases. When the package is not found, the rule does not apply, and
        `doctor` says it could not check. An update built with v1 JavaScript would silently turn off the check on those
        binaries.

    5.  The app's statement exists and its `seq` is below `minStatementSeq` in `torq.json`: the server holds an older
        statement than this checkout last signed (a restored database, or a checkout that certified from an older
        `torq.json`), and devices that saw the newer one refuse every answer. The fix is `torq keys certify`. It is a
        separate condition from rule 3, so a key problem does not hide it, and it does not apply without
        `minStatementSeq`. `torq rollout` and `torq rollback` print the same message to standard error and go on, since
        some devices still act on answers and `certify` needs the signing key; `rollout --status` skips it. See
        hardening-0.5.md, "The CLI notices a restore".

    `--force` does not skip these five rules. It still skips only the framework id check.

    `doctor` prints every problem it finds and exits 1 when any rule applies. With no server or no credential it says
    so and exits 0, as today. Neither command parses native project files or signs a statement. Rule 4 reuses the
    `api.binaries` call that `publish` already makes per platform.
*   **Where the keys live.** Release keys stay where torq.md puts them. The server key's private halves live only in the
    server's secret store: the Worker secrets, or `.torq/docker/.env`, which git ignores. Nothing prints or logs a
    private key.

### Manifest and request fields

*   **Manifest.** It stays `v: 1`.
    *   A new optional `framework` field is added to `parseManifest`'s allowed keys. It is left out for `nitro-ui`, so a
        NitroUI release's manifest bytes do not change.
    *   An explicit `"framework":"nitro-ui"` is refused, because the canonical form leaves it out. A value outside
        `FRAMEWORKS` is also refused.
    *   The CLI validates the field when it publishes, and the admin publish route validates it again.
    *   Both native parsers read the manifest as a loose JSON object, so v1 devices ignore the field. A test checks
        that.
*   **Launch request.** It gains three optional fields:
    *   `nonce`: 22-character base64url.
    *   `framework`: matching `SLUG`. The SDK sends `nitro-ui`.
    *   `statementSeq`: an integer from 0 to 2^31 - 1, sent only with signed answers.

    A v1 server reads only the fields it knows, so a v2 device still gets an answer from it. A binary with signed
    answers then rejects that answer as `unsigned`.
*   **Events.** A new event type, `answer_rejected`, carries a `reason`.
    *   Older servers drop event types they do not know, without refusing the request.
    *   A v2 server counts it in `stats` against the bundle in `updateId`, as it does `failed`.
    *   The console and `torq insights` list its reasons in their own list, `rejectedReasons`, beside the failure
        reasons. The two lists are never merged, because their shares have different denominators.

### Compatibility matrix

| Native half (binary) | JS half (running bundle) | Server | Result |
| --- | --- | --- | --- |
| v1 | v1 | v1 or v2 | As today. No nonce, so no envelope. |
| v1 | v2 | v1 or v2 | As today. The JS finds no `newLaunchNonce`, and sends a v1 request. |
| v2, no signed answers | v1 or v2 | v1 or v2 | As today. The answer is not checked. |
| v2, signed answers | v2 | v2, holding the key the app's statement names | Every answer checked. |
| v2, signed answers | v2 | v1, or v2 with no statement or without its key | Every answer is ignored, and `answer_rejected` is queued. `doctor` and `publish` refuse. On a v2 server the `server_keys` check alerts. |
| v2, signed answers | v1 | any | The v1 JS does not check answers, so the device acts as a v1 device would. `publish` refuses such an update, and `min_seq` keeps older releases off newer binaries (torq.md). |

## Alternatives Considered

### Alternative A: Sign answers with the developer's release key

*   **Pros**: There is one key, and the binary already trusts it.
*   **Cons**:
    *   The server would need the private release key. A server compromise would then let an attacker sign and ship any
        code to every device.
    *   The console's pause, stop and rollback buttons run in a browser that has no release key, so those answers could
        not be signed anyway.
*   **Reason for Rejection**: It breaks the rule torq.md's Risks table relies on: a compromised server can serve older
    signed code, never unsigned code. Vouching for a separate server key keeps the release key off the server.

### Alternative B: Bind the answer to a nonce only

*   **Pros**: It is simpler, because neither side has to keep the exact request bytes.
*   **Cons**: The request is not protected. Someone on the path could reuse the device's nonce in an altered request,
    with a changed `frameworkId` or `currentUpdateId`. The honest server would then sign a `rollBackToEmbedded` for it.
*   **Reason for Rejection**: It leaves CUJ 1 open. Hashing the request costs one SHA-256 on each side.

### Alternative C: Certificate pinning

*   **Pros**: It blocks a proxy with its own certificate authority, and it needs no protocol change.
*   **Cons**:
    *   `workers.dev` certificates rotate outside the developer's control.
    *   Docker deployments sit behind proxies people choose: Caddy, a load balancer, a CDN.
    *   A certificate rotation would stop every device from updating until a store build.
    *   It does nothing against a mis-issued certificate that chains to a pinned root.
*   **Reason for Rejection**: Its failure mode, updates stopping everywhere, is worse than the attack it prevents.

### Alternative D: Developer-signed channel state with an expiry (The Update Framework, TUF)

*   **Pros**: There is no key on the server at all, so a compromised server could not even choose among releases.
*   **Cons**:
    *   Every pause, stop and rollback would need the release key, which the browser console does not have.
    *   The state must be re-signed before it expires, so a missed re-sign stops updates.
    *   Expiry brings in device clocks, which can be wrong.
*   **Reason for Rejection**: It would remove the console's release actions and add a job that must run on time forever,
    to defend against a server compromise that this design does not try to cover.

### Alternative E: A new manifest version (`v: 2`), signed alongside v1 during a transition

*   **Pros**: An explicit format version for the new field.
*   **Cons**: Every release would carry two manifests and two signatures, for one optional field that v1 parsers already
    ignore. Two manifests per release also means two things to keep in step in D1 and in the console.
*   **Reason for Rejection**: An optional field in `v: 1` gives the same result with no transition.

### Alternative F: A rollback signed with the release key, as a fallback

*   **Pros**: It would give a way to stop a bad release when the server cannot sign.
*   **Cons**:
    *   It is signed offline, so it cannot be tied to a request.
    *   To be safe to replay, it must be narrowed to "revoke release X".
    *   Carrying it means reading a revocations table on every launch.
*   **Reason for Rejection**: The owner dropped it on 2026-12-07. With vouching, a lost server key is replaced with no
    store build.

### Alternative G: A server key per app

*   **Pros**: One app's rotation would not touch the deployment's other apps.
*   **Cons**:
    *   One private key per app, each held as a secret and rotated.
    *   A lookup on every launch.
    *   A server compromise exposes every key anyway.
*   **Reason for Rejection**:
    *   A deployment is one team (dashboard.md), and the admin token already works per deployment.
    *   With vouching, each app's statement already picks the key its binaries accept, and the second slot keeps the
        other apps working during a rotation.

### Alternative H: The signature in a response header

*   **Pros**: The answer keeps its v1 shape for every request.
*   **Cons**:
    *   The SDK reads no response headers today, and NitroUI's `fetch` support for them is unverified.
    *   Proxies that people put in front of Docker deployments can drop custom headers.
*   **Reason for Rejection**:
    *   The envelope does not depend on headers surviving.
    *   Only v2 requests get it, so v1 devices still receive the v1 body.
    *   The cost is escaping the answer once more, about 5 to 10 % more bytes.

### Alternative I: Server public keys in the binary (a primary and a backup), with a ratchet

*   **Pros**:
    *   No statement to sign, store or check.
    *   One verify per launch.
    *   The next store build drops a leaked key.
*   **Cons**:
    *   Two more private keys to guard.
    *   A key list in the native config that must match the server.
    *   A ratchet.
    *   A second leak within a binary's lifetime strands it until a store build.
    *   Losing both server keys needs a store build.
*   **Reason for Rejection**:
    *   This was an earlier draft. The owner chose vouching on 2026-12-07, after the Stage 8 review.
    *   `MinStatementSeq` gives back the store-build property with one integer.

### Alternative J: Native enforcement (the native module refuses actions no verified answer asked for)

*   **Pros**: It would cover an update built with v1 JavaScript, and bugs in the SDK's JavaScript.
*   **Cons**:
    *   It defends only against Torq's own JavaScript, which is trusted.
    *   It needs native tracking of the nonce.
    *   When it triggers, the device can stage nothing until a store build.
*   **Reason for Rejection**: It was removed after the Stage 8 review. Two existing checks cover the cases it was meant
    for:
    *   `publish` rule 4 refuses an update built with a v1 SDK once binaries with signed answers exist;
    *   `min_seq` keeps older releases off newer binaries.

## Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The server key leaks. | Someone with the key and a network position can steer chosen devices among the developer's signed releases, or roll them back, without a trace on the server. They cannot run unsigned code. | Run `torq keys rotate-server`, then `certify` in each other app's repo. Each device refuses the old statement from its first answer under the new one, and new builds refuse it from the start (`MinStatementSeq`). The leaked key keeps working only against installs that have not launched since and were built before the rotation. |
| Someone feeds the CLI a key or a `seq`: a network attacker on the developer's or CI's path, or a compromised Cloudflare account. | If the CLI signed what it was fed, the attacker would hold a release-key statement for their own key. | The CLI signs only the key in `.torq/server-key.pub`, with a `seq` from its own clock and `torq.json`. `publish` never signs. Health and the stored statements are only compared. |
| The developer's clock is far ahead when they sign. | That statement's `seq` would outrank later honest statements until the clock catches up. | The server refuses a `seq` more than a day ahead of its own clock. |
| The server cannot sign for an app's binaries: an older CLI redeploys v1 Workers, a secret is deleted, or `.env` is lost. | That app's binaries with signed answers ignore every answer, so no updates and no rollbacks reach them. | `doctor` and `publish` refuse. `deploy` never replaces a key. The `server_keys` check alerts per app on a v2 server. A full downgrade to v1 Workers cannot alert, because no v2 code runs; the next `publish` refuses. |
| A statement certified on another deployment, such as a test server, is used against production devices. | Whoever holds the test server's key could forge production answers. | The statement names its server origin, and the device compares it with its native config's `Server`. |
| A release key leaks. | As torq.md says today. It can now also certify a server key, but whoever holds it can already sign releases. | As torq.md says: the backup release key and a store build. |
| Someone with the admin token uploads a statement with a bad signature. | That app's devices reject every answer. | The admin token can already stop every release. Uploads are audited. `torq keys certify` repairs it, and the devices' `bad_statement` events show the cause. |
| Someone on the network path forges refusals or strips signatures. | A forged 400 would drop the queued events, `answer_rejected` among them. | The 400 is signed too, and an unverified 400 is ignored. Events stay queued, up to the existing 200-event cap. |
| The server counts events again. | Under active tampering, the honest server records events, the device rejects the altered answer, and then resends them. `stats` would be inflated. | It lasts only while the attack does, and replaying a raw request to the unauthenticated endpoint can already inflate `stats`. When the server knows the device will reject its answer, it records nothing. |
| A proxy changes the response body. | Every answer is rejected as `bad_signature`. | Rejection keeps the device on its bundle. `answer_rejected` arrives from a clean network, and the docs name the cause. |
| The private keys sit in plain `.env` on Docker. | Anyone who can read the host's files can take them. | Mode 600, never baked into the image, and documented beside the admin token, which is held the same way. |
| Unauthenticated launch calls now cost signing CPU. | More CPU per abusive request. | About 30 µs per signature. The existing request limits and torq.md's unauthenticated-launch row cover this. |
| The server itself is compromised. | Older signed code, as torq.md accepts today. | Out of scope (Non-Goals). |

## Non-Functional Requirements

*   **Security & Privacy.** See "The statement", "CLI" and the Risks table.
    *   The device sends no new personal data: the nonce is random, and `statementSeq` is the developer's signing time.
    *   Verification uses the platform crypto already used for release signatures (CryptoKit, `java.security`).
*   **Performance.** The budget is in Goal 8.
    *   A benchmark in the protocol tests, on Bun, holds signing under 1 ms.
    *   The cloudflare-only cost test asserts that the statement read reads one row.
    *   On the device, each launch costs one SHA-256 of about 2 KB and two P-256 verifies (the statement and the
        answer). Both run off the UI thread, like the existing launch work.
    *   `worker.js` stays within the budget in `scripts/size-check.ts`: the size at f91b853, plus 12 KB, plus 7 KB for
        protocol v2. The earlier 12 KB were used up before this change, and v2 added about 7 KB (35,030 bytes in all).
*   **Rollout & Rollback.**
    *   The maintainers publish `torq-cli` and `nitro-ui-torq` 0.2.
    *   Each developer then deploys the v2 server and certifies each app, upgrades the SDK and publishes, and makes store
        builds with signed answers.
    *   Each step is safe on its own, by the compatibility matrix. `publish` rule 4 applies only once binaries with
        signed answers exist.
    *   To back out signing, delete the key secrets. v1 devices are unaffected, and binaries with signed answers ignore
        answers until a key returns.
    *   The server is never downgraded: `refuseDowngrade` in `torq deploy` blocks that, and the v2 migration stays.

## Future Improvements

*   React Native support in Torq 0.3, with its own design, using the `framework` field. Amended by
    [react-native.md](react-native.md): that design is the one.
*   Signing feedback replies, with their own prefix.
*   Before 2038, a wider `seq`. `MinStatementSeq` would then be written as a string meta-data value that Android does not
    parse as a number.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Five pull requests, merged in this order. Each states what it is stacked on and the check it must pass. Each updates
the user docs, torq.md and CHANGELOG.md for the behaviour it changes, in the same change (AGENTS.md, CONTRIBUTING.md):

| PR | torq.md sections | User docs | CHANGELOG |
| --- | --- | --- | --- |
| 1 | Bundle format | none (no user-visible change) | no |
| 2 | Compatibility, Public endpoints, Admin endpoints, D1 schema, Handling a launch request, Choosing the response | `checks-and-notifications.mdx`, `insights.mdx` | yes |
| 3 | CLI | `cli-reference.mdx`, `self-hosting-and-costs.mdx`, `self-hosting-docker.mdx` | yes |
| 4 | Native configuration, Native verification, JavaScript, Native module spec | `how-it-works.mdx`, `client-setup.mdx`, `limitations.mdx` | yes |
| 5 | Risks & Mitigations, Future Improvements | none | no |

### PR 1: Protocol (`torq-protocol`)

Stacked on nothing. Exit: `bun run typecheck`, `bun run test`, `bun run lint` and `bun run format:check`.

#### 1. `packages/torq-protocol/src/signing.ts` (Modify)

*   **Type / Scope**: TypeScript module, shared by the server and the CLI.
*   **Proposed Changes**:
    *   Export `pemToDer(pem, label)`, which is today's private `pemDecode`, and `base64UrlEncode`/`base64UrlDecode`.
    *   Add `statementText(fields): string`, which returns the canonical JSON.
    *   Add `signStatement(text, releasePrivatePem): Promise<string>`, which returns `<keyId>.<base64url>`.
    *   Add `launchSignedBytes(status, requestBytes, answer): Promise<Uint8Array<ArrayBuffer>>`, which resolves to `M`.
        It is async because it hashes the request with `crypto.subtle.digest`.
    *   Add `signLaunchAnswer(serverKey: CryptoKey, status, requestBytes, answer): Promise<string>`, which returns
        base64url r||s.
    *   Add `verifyLaunchEnvelope({ releasePublicKeys, appId, server, statementSeq }, status, requestBytes,
        envelopeText)`. It returns `{ ok: true, answer, seq }` or `{ ok: false, reason }`, with the reasons in
        `ANSWER_REJECTED_REASONS`. Tests and the e2e harness use it as the reference for the native code.
    *   Server keys are generated with the existing `generateKeyPair`.

#### 2. `packages/torq-protocol/src/api.ts` (Modify)

*   **Type / Scope**: Protocol types and validators.
*   **Proposed Changes**:
    *   `LaunchRequest` gains optional `nonce` (22-character base64url), `framework` (matching `SLUG`; an unknown value
        is kept) and `statementSeq` (an integer from 0 to 2^31 - 1).
    *   `EVENT_TYPES` gains `answer_rejected`. Add `ANSWER_REJECTED_REASONS = ['unsigned', 'bad_statement',
        'old_statement', 'bad_signature']`.
    *   `HealthResponse` gains `protocol`, and the optional `serverKey`, `serverKeySlot`, `previousServerKeyId`,
        `previousServerKeySlot` and `serverKeyError`. `ok` stays `true`.
    *   Each `BinariesResponse` row gains `signedAnswers: boolean`.
    *   Add `ServerStatement` and `validateServerStatement`, `LaunchEnvelope` and `FRAMEWORKS = ['nitro-ui',
        'react-native']`.

#### 3. `packages/torq-protocol/src/manifest.ts` (Modify)

*   **Type / Scope**: Manifest type and canonical JSON.
*   **Proposed Changes**:
    *   Add `framework` to `parseManifest`'s allowed keys and to `canonicalManifest`, left out when it is `nitro-ui`.
    *   Refuse an explicit `nitro-ui`, and refuse a value outside `FRAMEWORKS`.
    *   torq.md's Bundle format gains the field, in the same PR.

#### 4. `packages/torq-protocol/test/vectors/launch.json`, `test/generate-launch-vectors.ts` (Create)

*   **Type / Scope**: Cross-language launch vectors. They go in a new file, so the existing `signing.json` and its three
    readers do not change.
*   **Proposed Changes**:
    *   Each vector carries a release key pair, a server key pair, the native config values (app id, `Server`,
        `statementSeq`), a statement and its signature, a request, a status, an envelope, and the expected result.
    *   The tampered variants:
        *   a changed request byte;
        *   a changed answer byte;
        *   a changed status;
        *   a missing `sig`;
        *   a statement signed by an unknown key;
        *   a statement for another app;
        *   a statement for another server;
        *   a `seq` below `statementSeq`;
        *   a non-envelope body.

#### 5. `packages/torq-protocol/test/signing.test.ts`, `api.test.ts`, `manifest.test.ts`, `launch-vectors.test.ts` (Modify; `launch-vectors.test.ts` is new)

*   **Type / Scope**: Unit tests.
*   **Proposed Changes**:
    *   Round trips for statements and answers, and a benchmark that holds `signLaunchAnswer` under 1 ms on Bun.
    *   Each launch vector passes, or fails with its reason, through `verifyLaunchEnvelope`.
    *   Validation of the new request fields, the statement and `framework`.
    *   A NitroUI manifest's canonical bytes equal today's.

### PR 2: Server (`torq-server`) and the `server_keys` check in the console

Stacked on PR 1. Exit: `bun run test`, `bun run --cwd packages/torq-server test:bun-target`, `bun run --cwd
packages/torq-server size`, `bun run --cwd packages/torq-dashboard test`, `build` and `budget`, and the console-e2e job
in CI (Settings → Checks gains a row, so its screenshots change).

#### 6. `packages/torq-server/src/launch.ts` (Modify)

*   **Type / Scope**: Device Worker route.
*   **Proposed Changes**:
    *   Read the body as bytes, hash it, and parse it. Follow "The 400 path" for errors.
    *   Read the app's statement in the existing `Promise.all`, through an exported `readStatement(env, appId)` that
        returns D1's `meta` as well.
    *   Wrap v2 answers in the envelope, and sign with the key the statement names when the server holds it.
    *   When the request carries `statementSeq` and the device will reject the answer, skip the `stats` writes.
    *   Write `signed_answers` in the existing `binaries` insert.
    *   Add `framework` to the candidate query and to the `current` read.

#### 7. `packages/torq-server/src/server-key.ts`, `src/health.ts` (Create)

*   **Type / Scope**: The key slots and the shared health response.
*   **Proposed Changes**:
    *   `server-key.ts` imports `TORQ_SERVER_KEY_A`, `_B` and `_CURRENT`, cached per isolate and keyed by the three
        secret values. Tests change keys by changing `env`, not by resetting a cache. It keeps each `CryptoKey`, keyId
        and SPKI, or the slot's parse error. `keyFor(keyId)` returns the slot that holds that key, or null.
    *   `health.ts` exports `healthBody(env, { keys })`, which `device.ts` and `console.ts` both call.

#### 8. `packages/torq-server/src/env.ts`, `device.ts`, `console.ts`, `admin.ts`, `permissions.ts`, `bun.ts` (Modify)

*   **Type / Scope**: Environment, routes, permissions and the Bun entry.
*   **Proposed Changes**:
    *   `env.ts` adds the three secrets to the device and console env types.
    *   `device.ts` answers `/v1/health` with `healthBody(env, { keys: true })`, and `console.ts` with
        `healthBody(env, { keys: !env.DEVICE })`.
    *   `admin.ts`:
        *   adds `GET` and `PUT /v1/admin/server-statements[/<appId>]`, with the upload rules and an audit row;
        *   makes the admin publish route store and re-validate `framework`;
        *   makes `listBinaries` return `MAX(signed_answers) = 1` as `signedAnswers: boolean` on each framework id row.
    *   `permissions.ts` adds `server.certify` to `TokenAction` and `TOKEN_ROWS` (admin token only), and not to
        `Action` or `PERMISSIONS`.
    *   `bun.ts` makes `readConfig` and the shared `env` object carry the three variables.

#### 9. `packages/torq-server/migrations/0010_protocol_v2.sql` (Create)

*   **Type / Scope**: D1 / SQLite migration.
*   **Proposed Changes**:
    *   Add `releases.framework TEXT NOT NULL DEFAULT 'nitro-ui'`.
    *   Add `binaries.signed_answers INTEGER NOT NULL DEFAULT 0`.
    *   Create `server_statements (app_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, key_id TEXT NOT NULL, statement TEXT
        NOT NULL, signature TEXT NOT NULL, uploaded_at TEXT NOT NULL)`.

#### 10. The checks job: `packages/torq-protocol/src/console.ts`, `packages/torq-server/src/checks/evaluate.ts`, `run.ts`, `notify/message.ts`, `dash-reads.ts` (Modify)

*   **Type / Scope**: The new check kind, and the server reads the console uses.
*   **Proposed Changes**:
    *   `server_keys` joins `CHECK_KINDS` and `CHECK_DEFAULTS` (on by default).
    *   `run.ts` reads health:
        *   through `DEVICE` on Cloudflare;
        *   in-process with `healthBody` on Docker;
        *   plus `server_statements`, and the apps that have `signed_answers` binaries.
    *   `evaluate.ts` builds the findings described in "Server".
    *   `notify/message.ts` gains the alert's lines.
    *   `dash-reads.ts`:
        *   `releaseDays` collects `answer_rejected` reasons into a new `rejectedReasons` field of `ReleaseDay`;
        *   the `getsNow` subquery adds the `framework` filter.

#### 11. `packages/torq-dashboard/src/routes/settings-checks.tsx`, `routes/inbox-detail.tsx`, `routes/release.tsx`, `lib/series.ts`, `lib/audit.ts`, `copy.ts` (Modify)

*   **Type / Scope**: Console UI for the new kind, the new event and the new audit action.
*   **Proposed Changes**:
    *   `settings-checks.tsx`: an entry in each `Record<CheckKind, …>` map.
    *   `inbox-detail.tsx`: a case for `server_keys`.
    *   `lib/audit.ts`: a label for `server_statement.upload`.
    *   `copy.ts`: the check's name and explanation, and labels for `answer_rejected` and its four reasons.
    *   `release.tsx` and `lib/series.ts`: `rejectedReasons` as its own list beside the failure reasons, with its own
        shares.
    *   No new screen.

#### 12. Server and dashboard tests (Modify / Create)

*   **Files**: `packages/torq-server/test/launch.test.ts`, `test/server-statements.test.ts` (new),
    `test/console-checks.test.ts`, `test/admin.test.ts`, `test/console.test.ts`, `test/migrations.test.ts`,
    `test/cloudflare-only/launch-cost.test.ts`, `vitest.config.ts` (bindings, and the inline `DEVICE` fake's health),
    `test/target.bun.ts`, `test/env.d.ts`, `test-bun/server.test.ts` (its `ServerConfig` literal gains the three
    variables), and the dashboard tests for the changed views. The per-case `server_keys` tests pass a fake `Fetcher`
    as `env.DEVICE`, because the fixed fake in `vitest.config.ts` returns one body.
*   **Proposed Changes**:
    *   **Launch.**
        *   A v2 request gets an envelope that `verifyLaunchEnvelope` accepts, for 200 and for 400.
        *   An app whose statement names the other slot is signed with that slot.
        *   A v1 request gets today's body, byte for byte.
        *   When the server holds no key at all, or not the key the statement names, the envelope has only `answer`.
        *   Unparseable JSON gets a plain 400.
    *   **Events.** With `statementSeq`, when the device will reject the answer, no `stats` rows are written, but the
        `binaries` row is.
    *   **Uploads.** Each upload rule holds, including the one-day clock limit. Each upload writes an audit row, and the
        permission row admits only the admin token.
    *   **Framework.** `framework` filters both reads, and an unknown value matches nothing.
    *   **Health.** The device Worker reports all the fields, with `ok: true` (`admin.test.ts`). The console reports the
        key fields only without `DEVICE` (`console.test.ts`).
    *   **The `server_keys` check.** It finds each per-app case, clears, and is undecided when health fails.
    *   **The migration.** It is tested in `migrations.test.ts`, following the pattern for 0009.
    *   **Cost.** The cost test asserts `readStatement`'s `rows_read` is 1. The signing benchmark is in PR 1's
        `signing.test.ts`.

#### 12a. Docs: `apps/docs/content/docs/checks-and-notifications.mdx`, `insights.mdx`; `docs/designs/torq.md`; CHANGELOG.md (Modify)

*   **Type / Scope**: User docs and design.
*   **Proposed Changes**:
    *   The `server_keys` alert, and what `answer_rejected` and its four reasons mean.
    *   torq.md: the sections the table at the top of this plan gives PR 2.
    *   A CHANGELOG line.

### PR 3: CLI (`torq-cli`) and the harnesses

Stacked on PR 2: its harnesses build the server from the same tree, and `certify` needs PR 2's health fields and
statement routes. Exit: `bun run test`, `bun run e2e`, `bun run e2e --target docker` and `bun run smoke:pack`.

#### 13. `packages/torq-cli/src/keys.ts`, `src/config.ts`, `src/docker.ts` (Modify)

*   **Type / Scope**: Keys, `torq.json` and `.env`.
*   **Proposed Changes**:
    *   `keys.ts`:
        *   makes a server key with `generateKeyPair`, and turns it into the secret's DER base64 with `pemToDer`;
        *   reads and writes `.torq/server-key.pub`;
        *   signs statements with `readPrivateKey` (the primary release key).
    *   `config.ts`: `TorqConfig`, its validator and `readTorqConfig` carry `signedAnswers` and `minStatementSeq`.
    *   `docker.ts`: `MANAGED`, `EnvInput` and `envFile` gain the three key names, each optional. An empty value counts
        as unset.

#### 14. `packages/torq-cli/src/native-blocks.ts` (Modify)

*   **Type / Scope**: The printed `Info.plist` and `AndroidManifest.xml` blocks.
*   **Proposed Changes**: When `signedAnswers` is set, add `SignedAnswers` and `dev.torq.SIGNED_ANSWERS`, and add
    `MinStatementSeq` and `dev.torq.MIN_STATEMENT_SEQ` from `torq.json`'s `minStatementSeq`.

#### 15. `packages/torq-cli/src/commands/init.ts`, `deploy.ts`, `deploy-docker.ts` (Modify)

*   **Type / Scope**: Commands.
*   **Proposed Changes**:
    *   `init` writes the two `torq.json` fields.
    *   `deploy` and `deploy-docker` follow "CLI". When the server already holds a key, a missing or different
        `.torq/server-key.pub` stops them.
    *   On Cloudflare, `deploy` waits for health and then certifies. On Docker, `deploy-docker` stops and says to run
        `certify` after the restart.

#### 16. `packages/torq-cli/src/commands/keys.ts` (Create), `src/args.ts`, `src/cli.ts`, `src/api.ts` (Modify)

*   **Type / Scope**: New commands, `torq keys certify` and `torq keys rotate-server`.
*   **Proposed Changes**:
    *   The steps in "CLI".
    *   `AdminApi` gains `serverStatements()` and `putServerStatement()`. `certify` uses `readAdminTokenOnly`.

#### 17. `packages/torq-cli/src/commands/publish.ts` (Modify; `doctor` is `publish --dry-run`)

*   **Type / Scope**: The compatibility check.
*   **Proposed Changes**:
    *   The four rules in "CLI".
    *   `doctor`'s exit code.
    *   It never signs a statement.
    *   It writes `framework` into the manifest only for non-NitroUI apps (none until Torq 0.3).
    *   `src/commands/insights.ts` also lists the `answer_rejected` reasons, beside the failure reasons.

#### 18. `e2e/lib/scaffold.ts`, `e2e/lib/server.ts`, `scripts/pack-smoke.ts` (Modify)

*   **Type / Scope**: Harnesses, so that this PR stays green.
*   **Proposed Changes**:
    *   The local servers start with `TORQ_SERVER_KEY_A` and `TORQ_SERVER_KEY_CURRENT`.
    *   The scaffold writes `.torq/server-key.pub` and runs `torq keys certify` before the first `publish`.
    *   The pack smoke starts its Cloudflare-target harness server with a key. Before `torq doctor`, it writes
        `.torq/server-key.pub` from that key and runs `torq keys certify` with `TORQ_ADMIN_TOKEN`. Its Docker `deploy`
        step only checks that `deploy` exits 0 and writes the key lines.
    *   `e2e/run.ts`'s check that the console's health equals the device Worker's ignores the key fields, which only
        the device Worker reports on Cloudflare.

#### 19. `packages/torq-cli/test/init.test.ts`, `deploy.test.ts`, `docker.test.ts`, `publish.test.ts`, `insights.snapshot.test.ts`, `keys.test.ts` (Modify; `keys.test.ts` is new)

*   **Type / Scope**: CLI tests.
*   **Proposed Changes**:
    *   `init` writes the fields, and the native blocks show them.
    *   `deploy`:
        *   creates a key only when no slot exists;
        *   never replaces a key;
        *   stops on a missing or different `.torq/server-key.pub`;
        *   marks existing apps.
    *   `certify`:
        *   refuses when the server's current key differs from the local one;
        *   takes no input from the server's stored `seq`;
        *   raises `minStatementSeq`;
        *   deletes the other slot once no statement names it.
    *   `rotate-server` refuses while both slots are set, fills the empty slot, flips the current slot, and lists the
        apps left on the old key.
    *   `publish` and `doctor` refuse on each rule. `doctor` exits 1 on a refusal and 0 without a server.
    *   `torq insights` shows `answer_rejected` reasons (the snapshot is updated).
    *   No output contains a private key.

#### 20. Docs: `apps/docs/content/docs/cli-reference.mdx`, `self-hosting-and-costs.mdx`, `self-hosting-docker.mdx`; `docs/designs/torq.md` (CLI); CHANGELOG.md (Modify)

*   **Type / Scope**: User docs and design.
*   **Proposed Changes**:
    *   The docs: the new commands; the key secrets on both targets; copying `.torq/server-key.pub`.
    *   torq.md's CLI section.
    *   A CHANGELOG line.

### PR 4: SDK (`nitro-ui-torq`)

Stacked on PRs 1, 2 and 3. It needs the server's envelope, and the CLI's `certify` for its e2e cases.

Exit: `bun run test`, `swift test --package-path packages/nitro-ui-torq/tests/swift`, `(cd
packages/nitro-ui-torq/tests/kotlin && ./gradlew test)`, `bun run e2e`, `bun run e2e --target docker` and `bun run
smoke:pack`.

#### 21. `packages/nitro-ui-torq/src/Torq.nitro.ts` and the generated `nitrogen/generated/**` (Modify; regenerated)

*   **Type / Scope**: Native module spec.
*   **Proposed Changes**:
    *   Add `newLaunchNonce(): string` and `verifyLaunchAnswer(requestBody: string, status: number, responseBody:
        string): string`.
    *   Add `config.signedAnswers` and `config.statementSeq` to `getState()`.
    *   Regenerate with nitrogen.
    *   `packages/nitro-ui-torq/package.json` gains `"torq": { "protocol": 2 }`, which `publish` rule 4 reads.

#### 22. `packages/nitro-ui-torq/src/launch.ts`, `src/types.ts` (Modify)

*   **Type / Scope**: The launch check in JavaScript.
*   **Proposed Changes**:
    *   In `types.ts`, the new `TorqNative` methods are optional.
    *   `launch.ts` follows "Device":
        *   it feature-detects inside a `try`;
        *   it sends the v1 or the v2 request;
        *   it calls `verifyLaunchAnswer` for 200 and 400;
        *   it acts on the result as listed.
    *   `applyUpdate`'s compatibility pre-check compares `framework`.

#### 23. `packages/nitro-ui-torq/ios/TorqConfig.swift`, `TorqVerify.swift`, `TorqStore.swift` (Modify), `HybridTorq.swift` (Modify; calls only)

*   **Type / Scope**: iOS native. The check lives in `TorqVerify` and `TorqStore`, which the Swift test package compiles.
    `HybridTorq` only forwards calls.
*   **Proposed Changes**:
    *   `TorqConfig` reads `SignedAnswers` and `MinStatementSeq`.
    *   The nonce comes from `SecRandomCopyBytes`.
    *   The check runs in the order given in "Device", using CryptoKit P-256.
    *   `TorqState` gains `statementSeq`. It is decoded with `decodeIfPresent` and written only when it is above 0. `v`
        stays 1.
    *   `answer_rejected` is not queued when one with the same reason, day and `updateId` is already in the queue.
    *   `stageUpdate` checks `framework`.

#### 24. `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqConfig.kt`, `TorqVerify.kt`, `TorqStore.kt` (Modify), `HybridTorq.kt` (Modify; calls only)

*   **Type / Scope**: Android native.
*   **Proposed Changes**: The same as iOS, with these differences:
    *   It uses `SecureRandom`, `MessageDigest` and `SHA256withECDSA`, with `TorqVerify.p1363ToDer`.
    *   It reads `dev.torq.SIGNED_ANSWERS` and `dev.torq.MIN_STATEMENT_SEQ` from the `AndroidManifest.xml` meta-data.
        `MIN_STATEMENT_SEQ` is read as an integer.

#### 25. Native tests and vectors (Modify / Create)

*   **Files**:
    *   `packages/nitro-ui-torq/tests/swift/Tests/TorqTests.swift`
    *   `tests/kotlin/src/test/kotlin/VectorTests.kt`
    *   `tests/kotlin/build.gradle.kts` (a system property for `launch.json`)
    *   `tests/vectors/launch-answer.json` and `generate-launch-answer.ts` (new)
    *   `tests/vectors/generate.ts`, and the state vectors it writes
*   **Type / Scope**: Native unit tests.
*   **Proposed Changes**:
    *   **Shared launch vectors.** Both runners read `torq-protocol/test/vectors/launch.json`. Every vector passes, or
        fails with its reason.
    *   **SDK behaviour vectors.** `launch-answer.json` follows the SDK's `{defaults, cases}` pattern, with new ops in
        both runners. It covers:
        *   a higher `seq` is stored, and a lower one then fails with `old_statement`;
        *   `MinStatementSeq` sets `statementSeq` on a fresh install;
        *   `answer_rejected` is queued once per reason, day and `updateId`;
        *   a manifest with `framework: 'react-native'` fails `stageUpdate` with `incompatible` on a NitroUI binary
            (amended by [react-native.md](react-native.md): a React Native binary accepts it).
    *   **Android.** The Kotlin tests use a real 10-digit `MIN_STATEMENT_SEQ` in the parsing they compile. *Not
        verified:* `TorqConfig.kt`'s meta-data read, which the JVM test build does not compile. It already reads
        values with `toString()`, which keeps an integer exact.
    *   **State vectors.** `statementSeq` is left out of the state while it is 0, so the existing state vectors did not
        change and were not regenerated. `launch-answer.json` covers the new field.

#### 26. `packages/nitro-ui-torq/test/launch.test.ts`, `test/fakes.ts` (Modify)

*   **Type / Scope**: JavaScript tests with the native fake.
*   **Proposed Changes**:
    *   With signed answers, a rejected answer leaves the events, the announcements and the bundle untouched. The cases:
        *   a forged `rollBackToEmbedded`;
        *   a forged `update`;
        *   a forged `eventsAccepted`;
        *   a forged 400.
    *   A verified answer acts as today.
    *   Without signed answers, the behaviour is today's.
    *   With a fake that has no `newLaunchNonce`, and with one whose property access throws, the SDK sends today's
        request byte for byte. That covers the "v1 native, v2 JS" row of the matrix.
    *   An update built with v1 JS on a v2 fake acts without checking. That covers the "v2 native, v1 JS" row.
    *   *Not verified on a device:* how a real v1 Nitro HostObject answers an unknown property. The `try` covers both a
        throw and `undefined`.

#### 27. `e2e/device/swift/Sources/torq-device/*.swift`, `e2e/device/kotlin/src/main/kotlin/Main.kt`, `e2e/lib/device.ts`, `e2e/run.ts` (Modify)

*   **Type / Scope**: End-to-end harness.
*   **Proposed Changes**:
    *   The simulated devices send a nonce and check answers. `e2e/lib/device.ts`'s harness `TorqNative` gains
        `newLaunchNonce`, `verifyLaunchAnswer` and the signed-answers config.
    *   New man-in-the-middle cases, each of whose answers the device ignores:
        *   a stripped `sig`;
        *   a replayed answer;
        *   an edited `frameworkId` in the request;
        *   a forged 400.
    *   A rotation case with two apps:
        *   the rotated app moves to the new key and then refuses the old statement;
        *   the other app keeps working on the old slot until its own `certify`.
    *   A v1 device against the v2 server updates as before.
    *   `e2e/RESULTS.md` is regenerated only with `bun e2e/run.ts --update-results`.

#### 28. Docs: `apps/docs/content/docs/how-it-works.mdx`, `client-setup.mdx`, `limitations.mdx`; `docs/designs/torq.md`; CHANGELOG.md (Modify)

*   **Type / Scope**: User docs and design.
*   **Proposed Changes**:
    *   The user docs: what is signed and why; `SignedAnswers` and `MinStatementSeq`; the upgrade order.
    *   torq.md: the sections this PR changes (Native configuration, Native verification, JavaScript, Native module
        spec).
    *   A CHANGELOG line.

### PR 5: Design wrap-up

Stacked on PR 4. Exit: `bun run --cwd apps/docs build`.

#### 29. `docs/designs/torq.md`, `docs/designs/dashboard.md`, this document (Modify)

*   **Type / Scope**: Approved designs.
*   **Proposed Changes**:
    *   torq.md (the sections earlier PRs did not change):
        *   Every Risks & Mitigations row from this document replaces the "Response directives are unsigned" row.
        *   Future Improvements drops "Signed response directives". It also drops the keyIds-in-the-request item, which
            vouching makes unnecessary.
        *   Link this document.
    *   dashboard.md: the `server_keys` check kind, and the `server.certify` row in the Permissions table.
    *   This document: Status becomes Implemented.

### Verification Plan

*   **Compilation/Build**:
    *   `bun run typecheck`.
    *   `bun run --cwd packages/torq-server size`.
    *   `bun run --cwd packages/torq-dashboard build` and `budget`.
    *   `bun run --cwd apps/docs build`.
    *   `bun run smoke:pack`.
*   **Unit Tests**:
    *   `bun run test`.
    *   `bun run --cwd packages/torq-server test:bun-target`.
    *   `bun run --cwd packages/torq-dashboard test`.
    *   `swift test --package-path packages/nitro-ui-torq/tests/swift`.
    *   `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)`.
*   **Static Analysis & Linting**: `bun run format:check` and `bun run lint`.
*   **Test Coverage Requirement**: Every launch vector and every rejection reason is exercised on all three
    implementations (TypeScript, Swift and Kotlin). Every row of the compatibility matrix has a named test:
    *   rows 1, 2 and 6 in item 26;
    *   rows 3 to 5 in items 12 and 27.
*   **E2E/Integration**:
    *   `bun run e2e` and `bun run e2e --target docker`, including the man-in-the-middle and two-app rotation cases.
    *   The console-e2e job in CI for PR 2, whose Settings → Checks screenshots change. Its baselines come from CI's
        pinned container.
