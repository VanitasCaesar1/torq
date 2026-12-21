# Notifications: the plan from today to release

*   **Author:** Chakravarthi Chintapatla
*   **Status:** In progress. React Native and the server shipped in 0.6.0; the NitroUI part waits for NitroUI's
    release (section 1, "State on 2026-12-20").
*   **Date:** 2026-12-18
*   **Covers:** [`notifications.md`](notifications.md) (r7) and [`move-to-docker.md`](move-to-docker.md) (r1): the
    order of every pull request, the spikes, the gates between them, end-to-end and device testing, CI, and the
    release. The two designs say *what* is built; this says *in what order*, *how it is proven*, and *what blocks
    what*. Where they disagree, the designs win and this file is fixed.

--------------------------------------------------------------------------------

## 1. Where things stand

### State on 2026-12-21

*   NitroUI 0.7.0 is published with `OTABundleProvider`, so P4 (#237), P1 (#276) and PR 9 for NitroUI (#277) no
    longer wait for NitroUI.
*   **PR 2 for NitroUI (#274) is on hold** (owner, 2026-12-21). Under it every NitroUI iOS load begins uncounted, so a
    native crash, abort or watchdog kill before the first scene is active would never roll an update back. That is
    wider than approval 4 names, and the owner chose to keep counting every NitroUI iOS load. #274 stays a draft,
    PR 9 for NitroUI ships without it, and the server's silent-push floor for NitroUI iOS moves to 0.8.0, so the
    nitro-ui-torq 0.7.0 release gets no silent pushes.

### State on 2026-12-20 (0.6.0 released)

*   **Done:** P3 and O5 (#233), PR 0 (#234), PR 1 (#236), PR 2 for React Native and P2 (#240), PR 3 (#238), PR 4
    (#246), PR 5 (#248), PR 6 (#249), PR 7 (#250), PR 8 (#251), PR 9 for React Native (#289), PR 10 (#254, the console;
    #290, the release for React Native apps on a Docker server). The move: O3, its design review (#252), M1
    (#253), the spike (#279), M2 (#278) and M3 (#281).
*   **NitroUI 0.7.0 shipped `OTABundleProvider` on 2026-12-20** (0.6.1 lacks it): P4 (draft #237), P1 (draft #276), PR 2
    for NitroUI (draft #274) and PR 9 for NitroUI (draft #277) target it. The server sends no
    silent push to a NitroUI iOS install below 0.7.0 (#305), so PR 2's NitroUI part must ship in nitro-ui-torq 0.7.0 or
    later.
*   **Not run:** the server spike (APNs and FCM rates, the stream cap, launch p95 during a send; `notifications.md`
    still has no measured numbers) and the device matrix (section 7). #240 recorded one simulator run with a real APNs
    sandbox push. No phone has run notifications yet.
*   **Open:** O6 in part (#240 used a sandbox-only APNs key; there is no test Firebase project). The four owner
    approvals `move-to-docker.md` asks for were given on 2026-12-20, after the move shipped.

The rest of this section is the state on 2026-12-18, when the plan was written.

*   `notifications.md` passed four Goldfish review rounds (stages 5–9, twice for stage 9) and was then corrected
    against current provider, library and SDK sources (r5), then fact-checked claim by claim against primary sources
    (r6). The owner gave its four approvals and answered Open Questions 2–5 on 2026-12-18 (r7): it is Approved.
*   `move-to-docker.md` is a first draft with no review yet.
*   Research for r5 and r6 found two things to settle before notification code (section 3): NitroUI support past 0.3
    (no user impact today: the CLI refuses those versions) and the scene term of React Native's launch rule.
*   NitroUI 0.7.0 (from `main` commit `5f7ab2b`, 2026-12-17) changes the ground under both NitroUI loaders: it
    breaks Torq's iOS loader and offers the hooks Torq needs to support NitroUI past 0.3 (P4).

## 2. Owner decisions

| # | Decision | Answer | Blocks |
| --- | --- | --- | --- |
| O1 | The four approvals in `notifications.md` (personal data, per-install rows, Docker-only feature, launch rule for NitroUI and the narrower scene term) | **Approved, 2026-12-18** | PR 2 (approval 4), PR 3 (1–3) |
| O2 | How Torq supports NitroUI past 0.3.x (P1) | **Decided 2026-12-18: build on the newest NitroUI.** Move both NitroUI loaders onto NitroUI's own `OTABundleProvider` (P4) (NitroUI 0.7.0); no shim; NitroUI PR #1101 is no longer needed | P4 |
| O3 | Run Goldfish review on `move-to-docker.md` before its PRs | **Open.** Recommendation: one round (zoom-out, design, implementation readiness) | M1–M3 |
| O4 | Notification Open Questions 2–5: React Native inbox UI, workflow file format, retention settings, two user keys | **Decided 2026-12-18:** hooks only; JSON; defaults only; two keys | — |
| O5 | Move CI's Bun pin from 1.4.0 to 1.4.5 | **Yes, 2026-12-18** (P3) | PR 4 |
| O6 | A test Apple developer team key and a test Firebase project for spikes and device checks, kept out of the repo | **Open.** Needed; nothing can be proven on devices without them | Spikes, PR 2, PR 9 |

## 3. Prerequisites found by research (separate pull requests, before PR 2)

### P1. Torq supports only NitroUI 0.3.x; NitroUI is at 0.6.1 (no user impact today)

*   **What is true today.** `torq doctor` and `torq publish` resolve NitroUI through `resolveNitroUI`
    (`packages/torq-cli/src/bundle/resolve.ts`), which refuses any `nitro-ui-cli` outside `>=0.3.0 <0.4.0`, with no
    override; the docs' limitations page says "NitroUI 0.3.x". An app on NitroUI 0.4.0 or later cannot publish a Torq
    update, so no device runs into the loader problem below.
*   **Why widening the range is not enough.** From `nitro-ui-runtime` 0.4.0 (checked in 0.4.0, 0.5.0, 0.6.0 and
    0.6.1), Android's `startBundled()` creates `JSRuntime(this)` first and then reads the APK asset directly with
    `runtime.evaluateAsset(applicationContext.assets, bundleAsset)`. `TorqLoadHook` arms on the `bundleAsset` read and
    swaps the update in from `JSRuntime.<init>`'s `getApplicationContext()` call, so on a cold start it never arms
    (`hook_not_run`), and after a reload in the same activity it fires but the embedded bundle runs anyway, failing the
    update with `hook_miss`. On iOS, NitroUI 0.7.0 breaks `TorqLoader`'s build (P4).
*   **Fix (O2): P4,** on NitroUI's own `OTABundleProvider`, with the CLI's bundle pipeline checked against the same
    release. The Kotlin shim and NitroUI PR #1101 (open since 2026-12-04, no reviews) are no longer needed.
*   **No pull request before P4.** The loader-check PR planned in r5 is dropped: on a newer `create-nitro-ui` the smoke
    test stops at `torq doctor`'s refusal, which is the intended behaviour.
*   **As built (P1, #276).** The CLI accepts `nitro-ui-cli` `>=0.3.0 <0.4.0` or `>=0.7.0 <0.8.0`. For 0.4.0 to 0.6.1 the
    refusal says to upgrade NitroUI to 0.7.x or to stay on 0.3.x with `nitro-ui-torq` 0.6.x, and 0.8 and later are
    refused until Torq has been checked against them. The split call and the bundler options were checked against the
    published 0.7.0 `nitro-ui-bundler` and `nitro-ui-cli`. The env file
    is read the way NitroUI reads it: `NITRO_ENV_FILE`, else what `prepare --env-file` recorded (the xcconfig on iOS,
    `packages.json` on Android), else the `.env` files. `torq build` passes it to `prepare`.
*   **Issue draft:** section 10.

### P2. The launch rule may count a background scene connect (React Native today)

*   `TorqLaunchRule.counts(scenesConnected:applicationState:)` counts a load when any scene is connected. A silent
    push launch can connect a scene that never reaches the foreground, and Expo SDK 58 starts React Native in
    `scene(_:willConnectTo:)`. A React Native app could then count a background launch and fail a healthy update, the
    case R9 exists to prevent. Evidence so far: Apple developer forum thread 856301 (November 2026, unanswered) shows
    `willConnectTo` 0.2 s after a push launch with the app in the background and the scene `unattached`; React Native
    Firebase's docs say the same. Apple documents neither. Unproven on our own device.
*   The opposite case also exists: expo/expo#52878 shows an iOS 27.2 iPhone where a background relaunch connected no
    scene for over an hour, so an SDK 58 app's JavaScript never ran. That cannot fail an update, but it means silent
    push handlers in JavaScript may not run.
*   It is fixed in PR 2 for both SDKs (`notifications.md` section 8). Before PR 2, the device spike (section 4)
    records what activation state iOS 27 reports for a background push launch, to confirm the bug and the fix.
*   **Issue draft:** section 10.

### P3. Bun pin (O5)

`ci/bun-1.4.5`: CI, the Dockerfile's `oven/bun` image (by digest), `bun-types` and the contributor docs move to 1.4.5.
The packages' `engines` stay at `>=1.4.0`: the CLI does not need 1.4.5, and PR 4's sender checks `Bun.version` when
notifications are on. bun-types 1.4.5 types `File` with `json`, `image` and `formData`, so two test fakes stop casting
a form part to `File` and check that it is not a string instead. The move is required, not optional: Bun
before 1.4.3 sends a literal `nodejs.http2.sensitiveheaders` header whenever `sensitiveHeaders` is used, which the
APNs sender does for `authorization`; 1.4.4 fixed WebSocket bugs the inbox relies on; 1.4.5 is a security release
(SQLite 3.54.1, BoringSSL, llhttp). Bun issue #47959 (stream limits) is not fixed in any release, so the sender's own
cap stays.

### P4. NitroUI's `OTABundleProvider` (both NitroUI loaders)

NitroUI 0.7.0 (from `main` commit `5f7ab2b`, 2026-12-17; not in 0.6.1) adds what Torq's
`docs/upstream/nitro-ui-bundle-hooks.md` asked for, and torq.md's Alternative C said "can replace the workaround
later":

*   **The provider** (#1485), on iOS `NitroUIAppDelegate.otaBundleProvider` and on Android
    `NitroActivity.otaBundleProvider`: `resolveBundle` picks the file to run (a path, a source URL, `isOTA`);
    `handleLaunchFailure` is asked when evaluating or mounting an update throws and may return one other update before
    NitroUI falls back to the embedded bundle in the same launch; `willBootEmbedded`; `notifyForegroundLaunch`, once
    per runtime boot when the app is in the foreground (iOS: a `foregroundActive` window scene, never while
    prewarming; Android: the Activity started); `reportUncaughtError` for JavaScript, microtask, dispatcher and UI
    callback errors.
*   **Android modules can hook the Activity without a subclass:** a module's `package.json` may name
    `nitroUI.android.activityInitializer`, and `nitro-ui prepare` generates the list `NitroActivity.onCreate` calls.
*   **`OTAAssetRegistry`** (iOS and Android) resolves images and fonts from an update on disk, which update-assets.md
    deferred for NitroUI images.
*   **Breaking for Torq on iOS:** `DevLoader.showLauncher(onAppLoaded:)` became `showLauncher(modules:onAppLoaded:)`
    (#1518), and `JSRuntime()` became `JSRuntime(modules:bundle:)`. `TorqLoader` as published will not compile
    against NitroUI 0.7.0. With `devLoader` set, NitroUI also skips `notifyForegroundLaunch`.
*   **NitroUI's own OTA** (`nitro-ota`, #1487–#1494) uses the same provider and asset registry, with Callstack's hosted
    service or a custom `UpdateDriver`. Both are one static slot, so an app cannot run `nitro-ota` and Torq together.
    Building Torq as an `UpdateDriver` was considered and rejected: the driver checks signatures in JavaScript and
    `nitro-ota`'s store decides rollback, against torq.md's rule that native code checks every signature.

The change (branch `nitro-ui/ota-provider`, one PR, amending torq.md's "iOS loader" and "Android activity" sections):

*   iOS `TorqBundleProvider` (replaces `TorqLoader`): `resolveBundle` runs the store's `beginLaunch()` and returns the
    update's `main.hbc` with source URL `app:///main.hbc`; `handleLaunchFailure` calls `store.loadFailed(id)` and
    returns the next good update or `nil`; `reportUncaughtError` passes the error to the store's report path, so
    errors in UI callbacks that the JavaScript capture misses are reported too.
    `registerTorqLoader()` keeps its name and sets the provider in Release builds, before
    `super.application(_:didFinishLaunchingWithOptions:)` (NitroUI resolves the bundle there).
*   Android: `TorqInitializer` (`nitroUI.android.activityInitializer`) sets `NitroActivity.otaBundleProvider`;
    `resolveBundle` runs `beginLaunch()` and returns the update's path. `TorqLoadHook` and the stack check go;
    `TorqActivity` stays one release as an empty subclass, so apps that extend it still build, and the docs drop the
    `MainActivity` step.
*   The notification hooks that design puts in `TorqActivity.onCreate` (tap extras, the permission launcher) move to
    `TorqInitializer.onCreate`.
*   `nitro-ui-torq` declares `nitro-ui-runtime` as a peer dependency at the first release with the provider, and
    `torq doctor` (and the docs) refuse an app that also depends on `nitro-ota`.
*   Tests: the Kotlin and Swift unit tests drive the provider with a fake store (update chosen, failure falls back
    once, foreground counts once per boot); `pack-smoke` scaffolds that NitroUI release; by hand, a Release build on an
    Android emulator and on an iOS simulator publishes an update and reads the loaded id, one device at a time.
*   The CLI: `resolveNitroUI`'s range moves to the first release with the provider; `torq doctor`'s framework pin
    (`pin.ts`) and the bundle build (`build.ts`) are checked against that release's bundler, which `main` changed for
    its own OTA (#1487: Static Hermes compiles the full public surface of React and NitroUI when OTA is on; #1538;
    #961). A short spike before P4 answers whether Torq's framework id and bytecode build still hold.
*   NitroUI 0.7.0 shipped the provider on 2026-12-20, and this change targets that release (peer range
    `>=0.7.0 <0.8.0`). NitroUI images through `OTAAssetRegistry` are a separate change to update-assets.md, not part
    of P4.
*   **Decided 2026-12-18 (the owner took the recommended defaults).** In the CLI change that widens
    `resolveNitroUI`'s range: `torq doctor` and `torq publish` refuse an app built with NitroUI's `ota.enabled`,
    whose full-surface framework split gives a framework id Torq's split does not produce; `torq doctor` warns when
    the app depends on `nitro-ota`, whose iOS module sets the provider when the runtime starts and replaces Torq's;
    and Torq's split passes the app's bundler plugins and env file as NitroUI's `bundleApp.ts` does. Forwarding
    NitroUI's native `reportUncaughtError` to the server would need a new event in the protocol, and is left for
    later.

## 4. Spikes (not merged)

| Spike | When | Questions | Output |
| --- | --- | --- | --- |
| **Server** (`notifications.md`, "Spike") | Before PR 4 | APNs and FCM rates through one process; how many streams APNs advertises and that the sender's own cap holds on Bun 1.4.5 (#47959 is unfixed); launch p95 and the slowest slice (COMMIT and checkpoint included) during a 10,000-recipient send in `docker run --cpus 2 --memory 4g` | N9, N12, N13 values and Goal 12 numbers in the design |
| **Device** | Before PR 2 and PR 9 | iOS 27 activation state in a silent-push launch, NitroUI and React Native; `registerForRemoteNotifications` on an ARM64 simulator; real APNs sandbox delivery to a local Apple silicon simulator; FCM to a Google APIs emulator; expo-notifications and Torq side by side (which service wins) | Confirms P2 and the PR 2 check; device steps for PR 9 |
| **Move** (`move-to-docker.md`) | Before M1 | Custom Domain removal and DNS; export time for 1 GB | Open Questions 1–2 of that design |

Device spike rules (this Mac): one agent-owned simulator prepared with `agent-sim`, at most two booted simulators on
the machine, iOS and Android never at once, one Metro server, everything shut down after.

## 5. Pull request order

```
P3 Bun 1.4.5 ────┐
PR 0 designs ────┼─▶ PR 1 Alerts rename ─▶ PR 3 foundation ─▶ PR 4 senders ─▶ PR 5 workflows ─▶ PR 6 batch ─▶ PR 8 ops ─┐
                 │                                              ▲                                                         │
Device spike ────┴─▶ PR 2 launch rule (both SDKs) ──────────────┘ (release of PR 2 before PR 4's MIN_SILENT check ships)   │
                                                                       PR 5 ─▶ PR 7 inbox ─────────────────────────────────┤
                                                                                                PR 9 SDKs (after PR 7) ────┤
                                                                                                                           ▼
                                                                                                     PR 10 console + release
P4 NitroUI provider (NitroUI 0.7.0)            ─▶ PR 2's NitroUI part and PR 9 (both need it)
Move: O3 review ─▶ Move spike ─▶ M1 server ─▶ M2 CLI ─▶ M3 e2e fixture   (independent of PR 3–10; ships before or with PR 10)
```

| PR | Branch | Needs | Gate before merge |
| --- | --- | --- | --- |
| PR 0 | `docs/notifications` | O1 | Owner approvals recorded in the PR description |
| P3 | `ci/bun-1.4.5` | — | Full CI green on 1.4.5; the e2e harness on both targets |
| P4 | `nitro-ui/ota-provider` | NitroUI's first release with `OTABundleProvider` | Provider unit tests; smoke and a Release build on that NitroUI; the Android emulator check loads the update; owner approves the torq.md amendment |
| PR 1 | `alerts/rename` | PR 0 | Existing alert e2e checks pass under the new names; old docs address links to the new one |
| PR 2 | `nitro-ui/launch-rule` | PR 0, device spike, P4 (NitroUI part only) | Device check proving `counted=false` on a real background push, NitroUI and React Native |
| PR 3 | `notifications/foundation` | PR 1 | Cloudflare target answers 404 on notify routes; `me()` says false |
| PR 4 | `notifications/senders` | PR 3, server spike, PR 2 released | Fake-provider tests incl. stream-limit fake; bench p95 recorded |
| PR 5 | `notifications/workflows` | PR 4 | Template limits tests; `workflows check` CLI |
| PR 6 | `notifications/batch` | PR 5 | Knock-parity batch and schedule tests |
| PR 7 | `notifications/inbox` | PR 5 | Socket tests on Bun 1.4.5 |
| PR 8 | `notifications/ops` | PR 6, PR 7 | Erasure test leaves no row |
| PR 9 | `sdk/notifications` | PR 7, P4 | Device matrix (section 7) recorded in the PR |
| PR 10 | `console/notifications` | PR 8, PR 9 | Full e2e on both targets; release checklist (section 9) |
| M1–M3 | per `move-to-docker.md` | O3, move spike | One real staging move per variant |

Each PR is one change, from up-to-date `main`, with its own docs and `CHANGELOG.md` line, per AGENTS.md. Nothing is
committed or pushed without the owner asking.

## 6. End-to-end harness additions

All of these land with the server PR that needs them (3, 4, 7, 8) and run on `bun run e2e --target docker`.

**Server hooks, only with `TORQ_DEV=1`:**

*   `TORQ_DEV_NOTIFY_APNS_ORIGIN`, `_FCM_ORIGIN`, `_OAUTH_URL`, `_CA` (the fixture CA file), feeding
    `ServerConfig.notify` in the child process.
*   `TORQ_DEV_WEBHOOK_LOOPBACK=1`: the webhook guard allows `127.0.0.1` and `::1`, nothing else.
*   `POST /v1/dev/notify/slice { now }`: runs engine slices at a given time until nothing is due, so delays, digests,
    schedules, retries and retention need no real waiting.
*   Each refuses to start without `TORQ_DEV=1`, and a unit test proves the routes answer 404 in production.

**Fakes in `e2e/lib/`, shared with `packages/torq-server/test-bun/notifications/`:**

*   `fake-apns.ts`: HTTP/2 with the fixture certificate; checks the provider JWT against the uploaded `.p8` and every
    header; scripted answers per token (200, 400 reasons, 403 reasons, 410 with `timestamp`, 429, 500, 503, `GOAWAY`);
    advertises 1 stream until the first answer, then 100, and fails the test if more streams open than allowed.
*   `fake-fcm.ts`: HTTPS; OAuth token endpoint; `messages:send` with answers carrying `FcmError` and `BadRequest`
    details, 401, 403 `SENDER_ID_MISMATCH`, 429 with and without `Retry-After`.
*   `webhook-sink.ts`: records bodies and checks signatures.

**Devices.** `Device` gains a `notifications` client that runs the real `js/notifications.ts` in Bun, a scripted
native half (token, kind, permission), and new bridge commands so the real Swift and Kotlin stores keep the install
secret. A delivered push is taken from the fake provider's log and handed to the JavaScript `onMessage` and tap paths.

**Results.** `--update-results --target docker` writes a "Docker target" section of `e2e/RESULTS.md` (the Workers
run is above it), so notification checks reach tracked results.

**Checks** (each for `ios` and `android` where it applies):

*   Registration: first registration returns a secret kept across restarts; a registration without the used secret is
    refused and the SDK makes a new install id; identify, rebind, sign-out; an expired user token makes the SDK call
    `getUserToken` once; a launch updates the install at the next slice and its answer is unchanged.
*   Sending: one APNs request with the message id as collapse id; one FCM request after one token exchange; a visible
    FCM push is a notification message with high priority, a silent one data only with normal priority; a silent APNs
    push has only `content-available`, push type `background`, priority 5; a NitroUI iOS binary below the PR 2 release
    is skipped `sdk_too_old`; a third silent push within an hour is skipped `silent_rate`.
*   Provider answers: APNs 410 deletes the token unless the token was registered after the answer's `timestamp`; FCM
    `UNREGISTERED`, `SENDER_ID_MISMATCH` and `INVALID_ARGUMENT` whose `BadRequest` field is `message.token` are
    bounced, any other `INVALID_ARGUMENT` undelivered with the token kept; an FID is sent in `message.fid`; APNs 5xx
    waits 15 minutes before a retry; `InvalidProviderToken` opens the breaker and a `push_credential` item, check runs leave it open, an
    upload closes both; FCM 429 pauses for `Retry-After` or 60 s; `GOAWAY` reconnects and retries in-flight deliveries
    once; the stream-limit fake is never exceeded; a restart after the sending commit sends again with the same
    collapse id; an idempotency key replays within 24 h and sends nothing.
*   Workflows: ten triggers in a batch window send one digest with `total_activities: 10`; `sendFirst` sends the
    first at once and a digest of the other nine; cancelling before a delay ends sends nothing; preferences block a
    category but not a `required` workflow; a `rolledBack` audience reaches exactly the devices that rolled back; a
    template over its render limit fails the step, not the server.
*   Inbox: an inbox step creates an unread item; a read on one install sends a `status` frame to another; a sixth
    ticket over the cap answers `429` and the SDK polls; an unbound install reads only its own inbox.
*   Safety: erasure leaves no row; a `releaser` token is refused on the trigger route and a `notifier` token allowed;
    webhooks are signed and redirects not followed; a headless launch leaves `attempts` unchanged on an unconfirmed
    update; a wrong `TORQ_SECRETS_KEY` keeps the server running with credentials unreadable; on the Workers target the
    notify routes answer 404 and `me()` reports false.
*   Move (M3): a Workers database exported and loaded into the Docker entry keeps devices on signed answers, their
    events, the ramp and `releases.seq`.

## 7. Device matrix

The harness cannot exercise the operating systems' notification systems. These run by hand, are recorded in PR 2 and
PR 9, and again before release.

| Check | iOS (NitroUI, React Native, Expo 58) | Android (NitroUI, React Native, Expo 58) |
| --- | --- | --- |
| Permission prompt; provisional; `undetermined` before asking | local Apple silicon simulator | Android 13+ emulator (`POST_NOTIFICATIONS`) |
| Real token, sent to the server; refreshed token re-sent | simulator with real APNs sandbox | Google APIs emulator with a test Firebase project |
| Visible push in foreground, background, killed | simulator + phone | emulator + phone |
| Tap from a cold start opens the URL and posts `opened` | simulator | emulator |
| Silent push on an unconfirmed update: `counted=false`, `attempts` unchanged | **phone and simulator, real APNs** | not applicable (Android counts every load) |
| Same message twice shows one notification | simulator | emulator |
| Uninstall, then send: bounced and token deleted | phone | emulator |
| Alongside expo-notifications (`external` mode): both libraries' pushes arrive; `push_conflict` when both services are present in `torq` mode | simulator | emulator |
| NitroUI inbox socket through `nitro-networking`; polling after `429` | simulator | emulator |
| APNs production environment | TestFlight build on a phone | — |

CI cannot run real APNs (macOS virtual machines get no token), so CI keeps the builds and the harness, and device
results come from the owner's machine with an agent-owned simulator or from a phone. Firebase's emulator suite does
not emulate FCM; the Google APIs emulator uses the real service.

## 8. CI changes

*   P4: `pack-smoke` scaffolds that NitroUI release; the `native` job moves to the first NitroUI release with the provider; 0.3.0 stays while the docs support it.
*   P3: Bun 1.4.5 everywhere.
*   PR 4: the bench stays out of CI (it needs a quiet machine); the fakes run in `bun run test`.
*   PR 9: `native` builds NitroUI Android with and without `--notifications` and checks the APK's classes with
    `dexdump`; `rn-smoke` adds `--notifications`; `rn-expo-builds` adds `--expo-notifications`.
*   PR 10: `bun run e2e --target docker` becomes a required job, writing the Docker section of the results.

## 9. Release

*   The owner releases (RELEASING.md); nothing here publishes.
*   **First release, after PR 2:** `nitro-ui-torq` (minor) and `react-native-torq` (patch) with the narrower launch
    rule. Its version becomes `MIN_SILENT_NITRO_IOS` in PR 4. Release notes say every iOS app gets the new counting
    rule whether or not it uses notifications.
*   **Between PR 3 and PR 10:** releases may include the unreleased server code; `me()` reports notifications off and
    the docs stay in `apps/docs/drafts/`.
*   **PR 10 release:** `torq-cli`, the server image, `nitro-ui-torq` and `react-native-torq` together (minor versions).
    Checklist: section 7's matrix on the release candidates; e2e on both targets; a staging Docker server sends to a
    real phone on each platform; the docs pages move out of `drafts/`; the changelog lists the Alerts rename for
    anyone who linked the old page.
*   **Move release:** M1–M3 can ship before PR 10 so Cloudflare teams can move first; its docs page links to the
    notifications page once that is public.

## 10. Issue drafts (not filed)

**Title:** Support NitroUI past 0.3 (0.4.0–0.6.1 and 0.7.0)

**Labels:** `enhancement`, `upstream`, `area: native`, `area: cli`, `triage: needs-decision`

> Torq supports NitroUI 0.3.x only: `torq doctor` and `torq publish` refuse any other `nitro-ui-cli`
> (`resolveNitroUI`). NitroUI is at 0.7.0. Widening the range alone would not work:
>
> *   **Android, 0.4.0 and later:** `NitroActivity.startBundled()` creates the runtime first and evaluates the APK asset
>     directly, so `TorqLoadHook` never arms on a cold start (`hook_not_run`) and fails the update with `hook_miss`
>     after a reload. Checked in the published 0.4.0, 0.5.0, 0.6.0 and 0.6.1 packages.
> *   **iOS, 0.7.0:** NitroUI (#1518) changed `DevLoader.showLauncher(onAppLoaded:)` to
>     `showLauncher(modules:onAppLoaded:)` and `JSRuntime()` to `JSRuntime(modules:bundle:)`, so `TorqLoader` will not
>     compile.
>
> **Proposed:** move both loaders onto NitroUI's `OTABundleProvider` (NitroUI #1485, released in 0.7.0), check the
> CLI's framework pin and bundle build against that release, and declare the supported `nitro-ui-runtime` range
> (`docs/designs/notifications-plan.md`, P4).

**Title:** A background launch with a connected scene may count as a launch attempt on iOS

**Labels:** `bug`, `area: native`, `os: ios`, `urgency: medium`, `triage: needs info`

> `TorqLaunchRule.counts(scenesConnected:applicationState:)` counts a load when any scene is connected. iOS can
> connect a scene for a background launch (a silent push, a background fetch) that never comes to the foreground, and
> Expo SDK 58 starts React Native in `scene(_:willConnectTo:)`. Such a load would count as an attempt, and a crash in
> it would fail a healthy update, which the React Native rule (R9) is meant to prevent.
>
> **Expected:** only a load that shows a screen counts. **Needs:** a device repro: an unconfirmed update, the app
> terminated, a real silent push through the APNs sandbox, then `attempts` read from `state.json`. **Proposed fix:**
> count scenes whose `activationState` is `foregroundInactive` or `foregroundActive` (`notifications.md`, section 8).
