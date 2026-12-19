# Notifications: push, workflows and an in-app inbox on the Torq server

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Approved (the owner's four approvals below, 2026-12-18)
*   **Version:** r7
*   **Revision log:** r1 (2026-12-18): first draft, each section approved by the author. r2 (2026-12-18): Goldfish
    review stages 5–7 resolved: the engine runs on the main event loop (one SQLite connection), an erasure section, a
    `notifier` token role, app-scoped routes, recipient and batch rules, at-least-once sending, sender circuit
    breakers, audience counts, a storage estimate, opt-in Android Firebase, an `external` mode for React Native,
    webhooks through the SSRF guard, the install secret in `state.json`, the move with a new server key, corrected
    amendments, and calibrated claims. r3 (2026-12-18): Goldfish review stage 9 resolved: a route table, the
    `notifier` permission model, the NitroUI launch-rule fix, the Android opt-in source folder, retention and webhook
    sending inside engine slices, a check item for broken credentials, the transaction rule, and the move from
    Cloudflare to Docker split out into its own design. r4 (2026-12-18): Stage 9 re-audit resolved: `notifier`
    tokens in an additive table, a recoverable wrong secrets key, a credential alert that check runs leave open, the
    native interface for both SDKs, an Android build without Firebase classes in `src/main`, the feature kept
    unreleased until PR 10, and a CLI table. r5 (2026-12-18): corrected against the providers' and libraries' current
    documents and source: APNs and FCM answer handling, stream limits and Bun issue #47959, payloads and priorities,
    credentials per APNs environment, Firebase Installation IDs, Liquid limits, Knock's batch and schedule rules, the
    inbox socket on NitroUI, the iOS delegate and Android messaging-service rules, and a narrower scene term in the
    launch rule for both SDKs. r6 (2026-12-18): a fact check against primary sources corrected the FCM bad-token rule
    (a `BadRequest` on `message.token` means a bad token, not its absence), FCM's `fid` target, APNs 5xx retries (15
    minutes, as Apple asks), the dates and kinds of environment-limited APNs keys, `aps-environment` in TestFlight
    builds, where expo-notifications puts tap data on Android, the evidence for the scene rule, the Bun release the
    sender needs (1.4.3 or later for `sensitiveHeaders`), liquidjs's limits, and which batch, throttle and schedule
    rules are Knock's and which are Torq's. r7 (2026-12-18): the owner gave the four approvals and answered Open
    Questions 2–5 (hooks only, JSON workflow files, fixed retention, two keys); NitroUI's unreleased `main` adds an
    `OTABundleProvider` on both platforms, so NitroUI iOS counts a launch from that provider's
    `notifyForegroundLaunch` once Torq moves onto it (section 8, PR 2). The plan across PRs, spikes and tests is in
    [`notifications-plan.md`](notifications-plan.md).
*   **Date:** 2026-12-18
*   **Amends:** [`torq.md`](torq.md), [`dashboard.md`](dashboard.md), [`react-native.md`](react-native.md) and
    [`AGENTS.md`](../../AGENTS.md) ("Rules that protect users"). "Sections of earlier designs this amends" in the
    Technical Plan names each section.
*   **Approved by the owner on 2026-12-18** (the owner is the person who owns the Torq repository):
    1.  Storing personal data that torq.md's Non-Functional Requirements rule out: device push tokens, the install id
        they belong to, the app's user ids, inbox messages and preferences.
    2.  Per-install rows and an install search, which dashboard.md's Non-Goals rule out ("Per-device rows, a device list
        or device search").
    3.  The first Torq feature that runs only on the Docker target. Moving a live Cloudflare deployment to Docker, which
        dashboard.md's Non-Goals rule out, is left to its own design ([`move-to-docker.md`](move-to-docker.md)).
    4.  Changing NitroUI iOS launch counting to React Native's R9 rule (torq.md, "iOS loader"; AGENTS.md, "Rules that
        protect users"), and narrowing the rule's scene term for both SDKs to scenes in the foreground (section 8).
    The description of the pull request that adds this design records the approvals, as given on 2026-12-18.
*   **Inputs:** the author's decisions of 2026-12-18, recorded as **author** rows in Decisions; a map of Torq's code for
    this feature; the Expo, Apple, Firebase and Knock documents in Additional Resources. The working notes are in
    `.egm/push/` on the author's machine and are not part of the repository.

--------------------------------------------------------------------------------

## Overview

Torq Notifications lets a team send push notifications and in-app inbox messages to the users of its NitroUI and React
Native apps from its own Torq server. It replaces a hosted relay such as Expo's push service, and it takes these
features from Knock: named workflows, templates, user preferences, delays, digests, throttles, schedules, an inbox,
and a log of every message.

It runs only on Torq's Docker target, the Bun server that already serves the update server and the console from one
process. The team still brings its own Apple Push Notification service (APNs) key and Firebase Cloud Messaging (FCM)
service account: only Apple and Google can wake a phone, and a relay does not remove the need for their keys. Torq
holds the keys encrypted in its own database and talks to Apple and Google directly.

In outline:

1.  **The app registers.** The SDK asks the user for permission, gets the device's APNs or FCM token, and sends it to
    the Torq server with the install id it already has. When the app's own sign-in finishes, the app calls
    `Torq.notifications.identify(userId, { getUserToken })`. A user token is a short JWT that the team's backend signs,
    so a device cannot claim a user id without a token the team's backend signed.
2.  **The team's backend triggers a workflow.** `POST /v1/notify/apps/shop/workflows/order-shipped/trigger` with
    recipients and data, authenticated with a Torq service token, with an `Idempotency-Key` header. The CLI and the
    console can trigger too.
3.  **The server runs the workflow** for each recipient: it checks preferences, waits, batches several events into one
    digest, throttles, renders the templates, then sends a push through APNs or FCM and writes an inbox message.
4.  **The device shows it.** A push arrives through the system. While the app is open, the inbox updates over a
    WebSocket; the SDKs give hooks (`useTorqInbox`, `useTorqPreferences`) and the NitroUI SDK an inbox component.
5.  **The team sees what happened.** Each message has a status and a reason (sent, skipped because the user opted out,
    token no longer valid). The console and `torq notify log` show it, and signed webhooks send each event to the
    team's backend.

Because the server is Torq's, it can also target by what only Torq knows: a channel, a binary version, a release, or
"every install that rolled back update X".

What exists today and changes:

*   Torq's team alerts (Slack, Discord, webhook and email messages about release health) are today called
    "notifications". They are renamed **Alerts**. Their behaviour does not change.
*   NitroUI iOS counts a launch attempt even when the app was started in the background. This design adopts React
    Native's rule (R9): only a launch that shows a screen counts. Receiving a push, and the background launch it
    causes, can then never roll back a healthy update.

### Terms

Torq terms this design relies on (defined in [torq.md](torq.md) and [dashboard.md](dashboard.md)):

*   **NitroUI**: Margelo's native React framework (`nitro-ui-*` packages). Torq's first SDK, `nitro-ui-torq`, is a
    NitroUI native module; `react-native-torq` is the SDK for React Native apps. Both are built with Nitro modules
    (`*.nitro.ts` specs, generated into `nitrogen/generated`).
*   **Update**: a JavaScript bundle Torq ships without a store release. A new update starts **unconfirmed**.
*   **Health window**: the first 5 seconds an unconfirmed update runs. If it throws or the process dies in that time,
    the device rolls back to the last good bundle and never tries that update again. If it survives, it is confirmed.
*   **Launch attempt**: a launch that counts against an unconfirmed update. Under R9 only a **counted launch** (one that
    shows a screen) is an attempt; an **uncounted load** (started in the background) never fails or confirms an update.
*   **Roles and tokens**: console members are viewers, releasers or owners. A **service token** (`torq_svc_…`) acts for
    a backend or CI with a role; this design adds the role `notifier`. The **admin token** in `.torq/` can do anything
    except member and session actions.

Terms this design adds:

*   **Install**: one installation of the app on one device, identified by the random `installId` the SDK already
    creates. It changes when the app is reinstalled.
*   **Install secret**: a random value the server gives an install on its first registration; later install calls send
    it. The server stores only its SHA-256.
*   **Device token**: the address Apple (APNs) or Google (FCM) gives one install for pushes. It can change at any time.
    Not to be confused with Torq's own tokens.
*   **User**: a person in the team's app, identified by the team's own user id. An install belongs to at most one user
    at a time; a user can have several installs.
*   **User token** and **user key**: a user token is a JWT that names one user and expires, signed by the team's
    backend with its user key (a P-256 private key). The Torq server checks it with the key's public half.
*   **Recipient**: who a workflow run is for: a user, or an install that has no user.
*   **Workflow**: a named, versioned list of steps that the server runs for each recipient when it is triggered.
*   **Trigger**: one request to run a workflow for recipients or an audience, with some data.
*   **Audience**: installs selected by Torq's data (app, platform, channel, binary range, update, rollback).
*   **Run**: one workflow running for one recipient. It can wait (delay, batch) and be cancelled.
*   **Step**: one part of a workflow: a channel step (push, inbox) or a function step (delay, batch, throttle, branch).
*   **Channel**: where a message goes. Two exist: **push** and **inbox**.
*   **Notification inbox**: the per-recipient list of inbox messages in the app. The console's existing Inbox (alerts
    and feedback) and `torq inbox` are a different thing; copy and the CLI say "notification inbox" and
    `torq notify log`, never a bare "inbox", for this feature.
*   **Message**: what one channel step produced for one recipient. It has a delivery status and, for the inbox,
    engagement times (seen, read, archived, interacted).
*   **Delivery**: one push of one message to one install.
*   **Provider**: APNs or FCM.
*   **Category**: a label on a workflow (for example `marketing`, `orders`) that users can opt out of as a group.
*   **Preferences**: one recipient's choices: on or off per category, per workflow and per channel.
*   **Digest**: one message that stands for several triggers gathered by a batch step.
*   **Alert**: what Torq used to call a notification: a message to the team about release health.

## The Problem

A team that ships its NitroUI or React Native app with Torq, and wants push notifications, has three choices today, and
each one leaves a gap.

1.  **Expo's push service.** It relays to APNs and FCM, but the team still makes an APNs key and a Firebase project.
    It sends one push per call with no templates, preferences, digests or schedules, and every push passes through
    Expo's servers. NitroUI apps are not Expo apps, so the Expo tooling around it does not apply.
2.  **A hosted notification service** (Knock, OneSignal). It has the workflow features, but Knock bills by message
    volume, both keep the team's user list and message history on their servers, and neither knows about releases.
    Torq already documents relaying its alerts to Knock (`knock.mdx`).
3.  **Their own code** around APNs and FCM. Teams that do this rewrite token storage, dead-token cleanup, retries and
    opt-outs.

None of them can target by what Torq knows: which binary, channel or update an install runs, or whether an update
rolled back on it. "Tell everyone whose update rolled back to update the app" needs a join between two systems today.

A team on Torq's Docker target already runs a server it controls. Torq Notifications puts push, an inbox and the
workflow features on that server, so the team needs no other notification service, and its user list and message
history stay on that server. Apple and Google still carry each push's payload.

## Goals

1.  **Push on both platforms and both SDKs.** A Torq Docker server sends pushes through APNs (token auth, `.p8` key)
    and FCM HTTP v1 (service account) to NitroUI (`nitro-ui-torq`) and React Native (`react-native-torq`, including
    Expo SDK 58 and 59 through the config plugin) apps on iOS and Android.
2.  **Verified users.** An install is bound to a user only with a valid user token (ES256 JWT, signed by the team's
    backend, at most 24 hours valid). An install call without a user token reads and changes only that install's own
    data.
3.  **Targeting.** A trigger names recipients by user id, by install id, or by an audience built from Torq's own data:
    app, platform, channel, binary version range, the update an install runs, and installs on which a given update
    rolled back.
4.  **Workflows.** Workflows are files in the team's repository, checked by `torq notify workflows check` and uploaded
    by `torq notify workflows push`, versioned on the server. Steps: push, inbox, delay, batch (digest), throttle and
    branch, each with optional conditions. Templates use Liquid with N15's limits.
5.  **Trigger API.** `POST /v1/notify/apps/:appId/workflows/:key/trigger` with up to 1,000 recipients or one audience,
    an `Idempotency-Key` kept for 24 hours, and an optional cancellation key. Runs that are waiting can be cancelled.
    Schedules run a workflow once or repeatedly in each recipient's time zone.
6.  **Preferences.** On by default. A recipient can turn off a category, a workflow or a channel. A workflow marked
    `required` ignores them (receipts, security codes). The SDKs read and write preferences.
7.  **Inbox.** Messages per user (or per install without a user) with seen, read, archived and interacted times. An
    open app with a live socket gets a new message within 2 seconds of the message row being written; past the socket
    cap (section 6) it gets it by polling within 60 seconds. Both SDKs ship hooks; the NitroUI SDK also ships an inbox
    component.
8.  **A record of every message.** Each message has a delivery status (`queued`, `sending`, `sent`,
    `delivery_attempted`, `undelivered`, `bounced`, `skipped`) and, when skipped or failed, the reason. The console and
    the CLI show runs and messages; signed webhooks report each change to the team's backend.
9.  **Update safety.** Receiving a push, silent or visible, and any background launch it causes never count as a launch
    attempt and never fail or confirm an update, on either SDK or platform. A tap that opens a screen is a normal
    counted launch.
10. **Dead tokens go away.** A device token is deleted on the first send that APNs or FCM refuses as no longer valid.
11. **Erasure.** One API call, command or console button erases a user or an install, as listed in section 10.
12. **Throughput on a small server.** On a 2-vCPU, 4 GB container, a trigger to 10,000 installs is handed to APNs and
    FCM within 2 minutes, while launch answers keep a p95 under 50 ms. These numbers are targets that the Phase 0 spike
    measures (Open Question 1).

## Non-Goals

*   **Notifications on a Cloudflare deployment.** The device and console Workers never contain notification code. A
    team that wants notifications runs Torq on Docker.
*   **Moving a live Cloudflare deployment to Docker.** It changes how updates reach live apps, not notifications, and
    gets its own design (`move-to-docker.md`). Until then, a Cloudflare team that wants notifications starts a Docker
    deployment for a new store build.
*   **Email, SMS and chat channels.** Push and inbox only. Alerts keep their Slack, Discord, webhook and email targets
    for the team.
*   **More than one server process.** Notifications run in the single Docker replica that
    [self-hosting-docker](../../apps/docs/content/docs/self-hosting-docker.mdx) already requires. No cluster, no
    shared queue.
*   **Tenants, objects and subscriptions** (Knock's multi-customer features). One deployment serves one team's apps.
*   **Environments and promotion.** A team that wants staging runs a second deployment and pushes the same workflow
    files to it.
*   **A visual workflow editor.** Workflows are files edited in the repository. The console shows them and their runs
    but does not edit them.
*   **Translations.** Templates can read the recipient's locale, but there are no translation files.
*   **Web push, Huawei Push Kit and other providers.** APNs and FCM only.
*   **Per-message delivery receipts.** APNs and FCM send responses say a push was accepted, not delivered, so a push
    ends at `sent`. The inbox records seen and read because the app reports them.
*   **Link and open tracking** inside messages, and marketing analytics (conversion, A/B tests of copy).
*   **User ids for apps without a backend.** User ids need user tokens signed by the team's own backend. An app without
    one can still send to installs.

## Open Questions

1.  **Sending rate from one process.** How many pushes a second can one Bun process send through one `node:http2`
    session to APNs and through FCM's HTTP v1 API, and how long can an engine slice run before launch answers slow
    down? The Phase 0 spike answers it; Goal 12's numbers and N12–N13's initial limits depend on it.
2.  **The React Native inbox UI.** *Decided by the owner (2026-12-18):* hooks only; no React Native inbox component in
    v1.
3.  **Workflow file format.** *Decided by the owner (2026-12-18):* JSON with a schema (N14).
4.  **Retention settings.** *Decided by the owner (2026-12-18):* N20's defaults, not configurable per app in v1.
5.  **User key rotation.** *Decided by the owner (2026-12-18):* two unretired keys per app.

## Critical User Journeys (CUJs)

### CUJ 1: Turn notifications on for a NitroUI app

*   **Given** a team runs Torq on Docker and has an APNs `.p8` key and a Firebase service account.
*   **When** an owner runs `torq notify credentials apns --app shop --key AuthKey_ABC123.p8 --key-id ABC123 --team-id
    TEAM123 --bundle-id com.example.shop` and `torq notify credentials fcm --app shop --service-account fcm.json`, adds
    the user key's public half with `torq notify keys add --app shop backend-public.pem` (or `keys create`), runs
    `torq notify setup --app shop`, which prints the Info.plist, entitlement, AppDelegate, AndroidManifest and Gradle
    lines, adds them, and calls `Torq.notifications.requestPermission()` in the app.
*   **Then** the device registers its token; `torq notify installs --app shop` lists it with its platform, binary and
    permission; `torq notify test --install <id>` shows a push on the phone within 10 seconds.

### CUJ 2: An order-shipped push with an inbox copy, from the team's backend

*   **Given** `notifications/order-shipped.json` holds a workflow with an inbox step and a push step, pushed with
    `torq notify workflows push`, and the app called `identify('u_42', { getUserToken })` after sign-in.
*   **When** the backend calls `POST /v1/notify/apps/shop/workflows/order-shipped/trigger` with a `notifier` service
    token, an `Idempotency-Key: order-981-shipped` header and `{ "recipients": ["u_42"], "data": { "order": "981" } }`.
*   **Then** each of u_42's phones gets one push, the inbox shows the message within 2 seconds if the app is open, and a
    retry of the same request returns the first answer with `Idempotent-Replayed: true` and sends nothing.

### CUJ 3: A digest instead of ten pushes

*   **Given** a `comment-added` workflow whose first step is `batch` (window 10 minutes, key `{{ data.post_id }}`, max
    50 items, `"sendFirst": true`) followed by a push step, and user u_42 identified on one phone.
*   **When** ten comments on one post trigger it within four minutes.
*   **Then** u_42 gets one push at once for the first comment and one more push ten minutes after the first, "9 new
    comments on your post". `torq notify log --user u_42` shows one run that sent both pushes and nine runs that
    joined its batch.

### CUJ 4: A user turns marketing off

*   **Given** u_42 is identified and the `spring-sale` (category `marketing`) and `password-reset` (`required`)
    workflows exist.
*   **When** the app calls `Torq.notifications.setPreferences({ categories: { marketing: false } })`.
*   **Then** a `spring-sale` trigger records u_42's messages as `skipped` with reason `preference`, while
    `password-reset` still arrives.

### CUJ 5: Tell everyone whose update rolled back

*   **Given** an `update-available` workflow and update `U` that rolled back on some registered installs.
*   **When** a releaser runs `torq notify send update-available --app shop --rolled-back U`.
*   **Then** the CLI shows the audience count and asks for confirmation when it is over 1,000. Each registered install
    whose launches reported `U` as failed gets one push; each user with one or more such installs gets one inbox
    message; a user's other phones get nothing.

### CUJ 6: A silent push never rolls back a healthy update

*   **Given** a NitroUI or React Native iOS app running an unconfirmed update, and a workflow with a silent push.
*   **When** the silent push starts the app in the background and iOS ends the process before any scene comes to the
    foreground.
*   **Then** the update's attempt count is unchanged; the next launch that shows a screen counts as usual.

### CUJ 7: A user deletes their account

*   **Given** u_42 has two installs, inbox messages and preferences.
*   **When** the team's backend calls `DELETE /v1/notify/apps/shop/users/u_42` with a `notifier` token (or an owner runs
    `torq notify erase --app shop --user u_42`).
*   **Then** everything section 10 lists is deleted in one transaction and the audit row records a hash of the user
    id, not the id.

## Technical Plan (Architecture)

### Decisions

Rows marked **author** were decided by the author on 2026-12-18; the pull request that adds this design records them.
Rows marked **proposed** are the draft's choice, kept after the review unless noted.

| # | Decision | Choice | Reason | Alternatives |
| --- | --- | --- | --- | --- |
| N1 | Scope of v1 | Push, a Knock-style engine and an inbox, for both SDKs. **author** | Torq's advantage is targeting by release data in the same server that holds it; delays, digests, preferences and an inbox need to live next to that data, or the team runs a second system and copies installs into it. | Push core first (L); a separate service (C); Knock (I) |
| N2 | Proof of a user | ES256 user tokens signed by the team's backend; Torq stores public keys. **author** | Device requests are unauthenticated; without proof anyone can read another user's inbox. | HMAC user hash; installs only (B) |
| N3 | Runtime | The Docker (Bun) server only. **author** | APNs wants a long-lived HTTP/2 connection, the inbox wants WebSockets, and Workers cap outbound calls per invocation. | Both targets (A); separate service (C) |
| N4 | Cloudflare teams | Notifications need a Docker deployment. Moving a live Cloudflare deployment is its own design (`move-to-docker.md`). **author**, split out in r3 | One server, one database, one console; the move touches update delivery, not notifications. | Companion container (D); push server as its own product (C) |
| N5 | Provider credentials | Encrypted in SQLite (AES-256-GCM), master key `TORQ_SECRETS_KEY` in `.env`. **author** | A copied database or backup is useless without `.env`; several apps; rotation without restart. | `.env` values; plain rows (E) |
| N6 | Background launches on NitroUI iOS | Port R9: only a launch that shows a screen counts. **author** | A silent push must never roll back a healthy update. | Refuse silent pushes; allow with a warning (F) |
| N7 | Name | "Notifications"; today's alerts become "Alerts". **author** | One word per concept, and "notifications" is the word app developers use for pushes and inboxes. | Push; Messages (G) |
| N8 | Where the code lives | `packages/torq-server/src/notifications/`, imported only by `src/bun.ts`. Routes are matched in `bun.ts` before the device and console handlers. **proposed** | `worker.js` and `console.js` must not gain notification code; the size check gets a marker for this folder. | A third package (inline: shares auth, DB and migrations, so a package adds only wiring) |
| N9 | Where the engine runs | On the main event loop, in slices: each slice stops taking new work after 6 ms (initial value), so the slice including its COMMIT stays near 10 ms, ends in one transaction, then yields with `setTimeout(0)`. **proposed**, measured by Phase 0 | `bun:sqlite` is synchronous and the server has one connection; one connection means no write ever waits on another, so a launch write never blocks behind the engine. | An engine thread with its own connection (K) |
| N10 | Schedule store | One `notify_runs` table with `wake_at`; the engine sleeps until the earliest `wake_at` (at most 30 s) or until a route wakes it. **proposed** | One place for delays, batch windows, retries and schedules; survives restarts. | An in-memory timer wheel (inline: lost on restart) |
| N11 | Migrations | The new tables join the shared sequence (`0021_notify.sql` onward). On Cloudflare they stay empty. **proposed** | One schema sequence for both targets, so a database moved at the same migration number needs no conversion. | A Docker-only migrations folder (inline: two schema numbers to keep in step) |
| N12 | APNs transport | `node:http2`, one session per key and environment, kept open; at most `min(500, the peer's MAX_CONCURRENT_STREAMS)` streams, the first request alone (section 5). **proposed**, Phase 0 sets the limit | Apple's "Sending notification requests to APNs" requires HTTP/2 and asks providers to keep connections open; Bun's `fetch` is not known to keep one HTTP/2 connection to APNs (Open Question 1). | `fetch` (inline) |
| N13 | FCM transport | `fetch` with keep-alive to the HTTP v1 API, an OAuth token from the service account cached until 5 minutes before it expires, at most 100 concurrent requests (initial value). **proposed**, Phase 0 sets the limit | FCM v1 has no batch send. | The Firebase Admin SDK (inline: a large dependency for two calls) |
| N14 | Workflow files | JSON files in `notifications/` checked against a JSON Schema the CLI ships; `torq notify workflows push` uploads them. **owner** | Reviewable in git, no build step, and the same schema checks the console's read-only view. | TypeScript files compiled by the CLI (rejected by the owner, Open Question 3) |
| N15 | Templates | Liquid through `liquidjs` 10.31 or later (never below 10.27.2) with `renderSync`: `templates: {}` and `relativeReference: false` so no file is read, `include`, `render` and `layout` replaced by tags that throw, `strictVariables`, `strictFilters`, `ownPropertyOnly`; `parseLimit` 16,384 characters, `renderLimit` 50 ms, `memoryLimit` 1 MB, and a replacement `for` tag that stops at 100 items (liquidjs has no loop cap, and its `templateLimit` is not enforced). The limits are checked between template nodes, so one slow filter can pass them, and there is no output limit: output is checked after rendering, 4 KB per field. Templates receive plain objects parsed from JSON, because `ownPropertyOnly` still lets `join`, `for` and `reverse` read inherited array indices. Parsed once per workflow version; fields that read no `recipient.*` or `install.*` render once per trigger. **proposed** | The syntax Knock users know; `liquidjs` runs without a file system. | Mustache (inline: no filters or conditions) |
| N16 | Install proof | The first registration returns a random 32-byte install secret; the SDK keeps it in `state.json`, as it keeps feedback reply tokens, and every later install call sends it. Only its SHA-256 is stored. The store's folder is excluded from iCloud backup on iOS and kept in
`noBackupFilesDir` on Android, so a restored phone does not inherit it. **proposed** | Install ids travel in every launch request; re-registering an install or reading its inbox needs more than its id. | Keychain / EncryptedSharedPreferences (inline: new storage the core does not use, and EncryptedSharedPreferences is deprecated); install id alone (inline) |
| N17 | Live inbox | Bun.serve WebSockets with one topic per recipient; a 60-second ticket from `POST …/inbox/ticket` opens the socket; past the caps the SDK polls every 60 seconds. **proposed** | Inbox-only messages and read state on a user's other open phones reach the app without a push; Bun has WebSockets built in; a ticket keeps user tokens out of URLs and logs. | Server-sent events (inline: carry the same server-to-client frames; WebSockets chosen because Bun.serve has topics built in); polling only (Future Improvements) |
| N18 | Tracking an install's release | `NOTIFY_LAUNCH` records the launch's channel, binary, update and failed updates in memory, with no I/O; the engine's next slice writes them for registered installs whose values changed, and `last_launch_day` at most once a day. **proposed** | Targeting by release and rollback needs fresh data; the launch request already carries it; the launch path gains no database write. | A separate report from the SDK (inline: one more request per launch) |
| N19 | Preferences | Knock's model, reduced: per category, per workflow and per channel, each optionally per channel inside a category or workflow; unset means on; any `false` blocks; `required` workflows ignore preferences. No conditions in v1. **proposed** | Covers opt-outs and quiet channels; conditions can come later without a format change. | Knock's full model with conditions (Future Improvements) |
| N20 | Retention | Push messages, deliveries and runs: 30 days. Inbox messages: 90 days from creation. Trigger rows and idempotency keys: 30 days (a key replays for 24 hours). Deleted once a day in chunks inside engine slices (section 5). **proposed** | Bounded storage (see "Sizes, parity and cost"); enough to debug a campaign. | Keep forever (inline) |
| N21 | Who may send | A service-token role `notifier` holds only the notification actions (section 9), and only a Docker deployment can create one; existing `releaser` tokens gain none. **proposed** | A CI token that publishes updates must not be able to push to every user. | Grant to `releaser` (inline: widens every existing CI token) |

### Where the work happens

```
 team backend / CLI / console                     the Torq Docker container: one process, one event loop, one SQLite
 ───────────────────────────                      ──────────────────────────────────────────────────────────────────
 POST /v1/notify/apps/:app/workflows/:key/trigger ─▶ routes.ts: auth, idempotency, trigger row,
   notifier token + Idempotency-Key                     runs for explicit recipients ── wake ──┐
                                                                                               ▼
 app (NitroUI / React Native SDK)                     engine (same loop, ≤ 10 ms slices, one transaction each)
 ────────────────────────────────                       resolve audiences in chunks; due runs (wake_at <= now):
 POST /v1/notify/installs     (install secret) ──────▶    branch / throttle / delay / batch / inbox / push
 POST /v1/notify/identify     (user token)     ──────▶    write launch updates from NOTIFY_LAUNCH's map
 GET  /v1/notify/inbox, WS …/inbox/socket      ◀─────▶    push → senders ──▶ APNs (node:http2)
 GET/PUT /v1/notify/preferences                ──────▶                  └─▶ FCM v1 (fetch)
 POST /v1/notify/opened       (push tapped)    ──────▶    inbox → server.publish(topic) to open sockets
 POST /v1/launch (unchanged) ─▶ launch handler ─▶ NOTIFY_LAUNCH (in-memory map, no I/O)
                                                         retention (N20) and the webhook outbox, in slices
 signed webhooks to the team's backend  ◀───────────── notify_events through the guarded fetch
```

### 1. Data model (`0021_notify.sql`)

All tables carry `app_id`. A recipient is written `u:<user id>` or `i:<install id>`, so one column serves both kinds.

*   **`notify_installs`**: `install_id` (PK), `app_id`, `platform` (`ios`/`android`), `framework` (`nitro-ui`/
    `react-native`), `sdk_version`, `provider` (`apns`/`fcm`), `device_token`, `token_kind` (`token`, or `fid` for a Firebase Installation ID, section 7), `apns_environment` (`production`/
    `sandbox`, iOS only), `secret_hash`, `user_id` (NULL until identified), `permission` (`granted`/`denied`/
    `provisional`/`undetermined`), `locale`, `timezone`, `channel`, `binary_version`, `binary_key` (the version's parts
    zero-padded, so ranges sort as text), `update_id`, `created_at`, `updated_at`, `last_launch_day`, `token_error`
    (last provider refusal). Unique index on `(provider, device_token)`: when a token registers under a new install id
    (a reinstall), the old row is deleted and its user unbound. Indexes on `(app_id, user_id)` and
    `(app_id, channel, binary_key)`. `secret_used_at`: the first call made with the install secret (section 2, recovery).
*   **`notify_install_failures`**: `(install_id, update_id)` PK, `reported_at`. The updates each install's launches
    reported as failed (at most 20 per install, oldest dropped). Index `(update_id)` serves `rolledBack` audiences.
*   **`notify_users`**: `(app_id, user_id)` PK, `timezone`, `locale`, `properties` (JSON, at most 4 KB, readable in
    templates as `recipient.*`), `created_at`, `updated_at`.
*   **`notify_user_keys`**: `(app_id, kid)` PK, `public_key` (SPKI, P-256), `created_at`, `retired_at`. At most two
    unretired keys per app.
*   **`notify_credentials`**: `(app_id, provider, environment)` PK (`environment` is `sandbox`, `production` or `all`:
    since 17 February 2025 Apple issues team-scoped keys limited to sandbox or production, at most two per environment,
    and topic-specific keys limited to some bundle ids in one environment; older keys and FCM use `all`). A key's
    environment is entered at upload (`--environment`, default `all`), because APNs only reveals it by answering
    `BadEnvironmentKeyIdInToken`. `meta` (JSON: APNs `key_id`, `team_id`, `topic`; FCM
    `project_id`, `client_email`), `ciphertext`, `iv`, `fingerprint` (first 8 bytes of the plaintext's SHA-256, in
    hex, shown in the console), `created_by`, `created_at`. The ciphertext holds the `.p8` text or the service account
    JSON. **`notify_secrets_check`**: one row holding an AES-GCM encryption of a fixed text, written on first use, so a
    changed `TORQ_SECRETS_KEY` is detected at start. Notifications stay on; credentials that no longer decrypt are
    listed as unreadable and their senders' breakers open (`credential_unreadable`) until they are uploaded again, and
    an upload rewrites the check row under the current key.
*   **`notify_workflows`**: `(app_id, key, version)` PK, `definition` (JSON), `hash`, `category`, `required`,
    `created_by`, `created_at`. **`notify_workflow_heads`**: `(app_id, key)` PK, `version`, `active`. A push whose
    content hashes the same as the head adds no version.
*   **`notify_triggers`**: `id` (PK), `app_id`, `workflow_key`, `version`, `idempotency_key`, `body_hash`, `data`
    (JSON, at most 32 KB; runs read it from here), `audience` (JSON), `confirm`, `status` (`resolving`/`ready`/
    `refused`), `resolve_phase` (`count`/`write`), `resolve_cursor` (the last install id handled),
    `resolved_recipients`, `counts` (JSON: recipients, installs, unknown users, no installs; never recipient ids),
    `cancellation_key`, `actor`, `created_at`. Unique index on `(app_id, workflow_key, idempotency_key)`; a key
    replays for 24 hours; a request whose key belongs to a row older than 24 hours clears that row's key and takes it
    in the same transaction.
*   **`notify_runs`**: `id` (PK), `trigger_id`, `app_id`, `workflow_key`, `version`, `recipient`, `installs` (JSON:
    the install ids this run may push to; NULL means all of the recipient's installs), `state` (`waiting`/`running`/
    `done`/`cancelled`/`failed`/`exited`), `step` (index of the next step), `extra` (JSON: batch activities handed to
    this run), `wake_at`, `cancellation_key`, `log` (JSON, the last 20 `{ step, outcome, reason, at }`), `attempts`,
    `created_at`, `updated_at`. Index `(state, wake_at)`; index `(app_id, workflow_key, cancellation_key)`.
*   **`notify_batches`**: `(app_id, workflow_key, recipient, batch_key)` PK, `run_id` (the owning run), `opened_at`,
    `closes_at`, `total`, `activities` (JSON: per joining run, its run id and its trigger's data flattened, strings
    cut at 256 characters; the first 10 and last 10 kept), `actors` (JSON, at most 10).
*   **`notify_throttles`**: `(app_id, workflow_key, recipient, throttle_key, window_start)` PK, `count`, `run_ids`
    (JSON, the runs counted, so a re-run step does not count twice).
*   **`notify_messages`**: `id` (PK, ULID), `run_id`, `app_id`, `workflow_key`, `channel` (`push`/`inbox`),
    `recipient`, `status`, `reason`, `title`, `body`, `url`, `data` (JSON, at most 4 KB), `seen_at`, `read_at`,
    `archived_at`, `interacted_at`, `created_at`, `updated_at`. Index `(app_id, recipient, channel, created_at)`.
    Deliveries are deleted with their message.
*   **`notify_deliveries`**: `(message_id, install_id)` PK, `provider`, `status`, `reason`, `provider_id` (the
    `apns-id` or FCM message name), `attempts`, `next_at`, `sent_at`. A message's status is the first of its
    deliveries' statuses in this order: `sent`, `sending`, `delivery_attempted`, `queued`, `bounced`, `undelivered`;
    `skipped` when it has none.
*   **`notify_preferences`**: `(app_id, recipient)` PK, `preferences` (JSON), `updated_at`.
*   **`notify_schedules`**: `id` (PK), `app_id`, `workflow_key`, `recipients` (JSON, at most 100), `data`, `repeats`
    (JSON), `scheduled_at`, `ending_at`, `next_at`, `last_at`, `created_by`, `created_at`.
*   **`notify_webhooks`**: `id` (PK), `app_id`, `url`, `secret`, `events` (JSON list), `enabled`, `last_error`,
    `last_error_at`, `created_by`, `created_at`. **`notify_events`**: the outbox (`id`, `webhook_id`, `recipient`,
    `type`, `payload`, `attempts`, `next_at`, `sent_at`, `error`), retried on the alert outbox's schedule.
*   **Retention indexes:** `created_at` on `notify_runs`, `notify_triggers` and `notify_messages`.
*   **`notifier_tokens`**: `token_id` (PK). A service token listed here acts as `notifier`. The `tokens` table is not
    changed (its role `CHECK` allows only `viewer` and `releaser`, and dashboard.md's migrations are additive only), so
    such a token's `tokens.role` is `viewer`; the docs say to revoke `notifier` tokens before downgrading Torq.

### 2. Device registration and identity

Device routes take `appId` in the body, as `/v1/launch` does. Limits use `adapters/rate-limit-memory.ts` with the
existing `limitKey` rule (an IPv6 /64 counts as one address).

1.  **Permission and token.** `Torq.notifications.requestPermission()` asks the system (iOS
    `UNUserNotificationCenter.requestAuthorization`, Android 13+ `POST_NOTIFICATIONS`), then registers for remote
    notifications. Native receives the token (iOS `didRegisterForRemoteNotificationsWithDeviceToken`, Android
    `FirebaseMessaging.getToken()` and `onNewToken`). In React Native's `external` mode the app passes a token it got
    from another library (section 7).
2.  **`POST /v1/notify/installs`** `{ appId, installId, platform, framework, sdkVersion, provider, deviceToken,
    apnsEnvironment, permission, locale, timezone, channel, binaryVersion }`. The first call for an install id takes no
    secret and returns `{ installSecret }`; every later call sends `X-Torq-Install-Secret` and is refused without the
    right one (`401 install_secret`). The SDK keeps the secret in `state.json` (N16). Recovery: while the install has
    made no call with its secret (`secret_used_at` is empty), a registration without one gets a new secret, so a lost
    first answer does not lock the install out; after that, the SDK answers `401 install_secret` by making a new
    install id and registering again (once, whatever number of calls were refused together). The rollout bucket and the experiment arm are drawn
    from the install id, so a new id can move the install to another bucket or arm. Limits: 60 a minute per IP, 5 a minute per install.
3.  **`POST /v1/notify/identify`** `{ appId, installId }` with the install secret and `Authorization: Bearer <user
    token>`. The server checks the user token and sets `user_id`; an install bound to another user is rebound, and
    the previous user's inbox is no longer readable from it. The install's own `i:` preferences are dropped; its `i:`
    inbox stays with the install and is no longer shown once it has a user. **`DELETE /v1/notify/identify`** unbinds
    (sign-out). The SDK keeps the user in memory only, so the app calls `identify` on every launch; until it does, calls
    from a bound install answer `401 user_token_invalid`, and the SDK stops retrying the inbox's connection and polling
    and shows the error state.
4.  **User tokens.** A compact JWT: header `{ alg: 'ES256', kid }`, claims `{ sub, aud: appId, iat, exp }`. Valid when
    `kid` names an unretired key of `aud`, the signature checks (with the P-256 verifier in
    `torq-protocol/src/signing.ts`), `exp - iat <= 86400`, and `exp` is in the future (30 seconds of clock skew
    allowed). Public keys are stored as base64 SPKI (`keys add` converts PEM with `pemToDer`), and the check is
    `verifyManifest(headerAndPayload, signature, spki)`, which already takes a JWS r||s signature. The SDK takes `getUserToken: () => Promise<string>` and calls it again when the server answers
    `401 user_token_expired`. Keys are per app. The docs recommend generating the key pair in the backend and uploading
    the public half with `torq notify keys add`; `torq notify keys create` makes a pair for teams without a key tool
    and writes the private half to `.torq/notify/<app>-user-key.pem`. The docs show signing in Node, Go and Python.
5.  **Preferences.** `GET /v1/notify/preferences?appId` and `PUT /v1/notify/preferences` `{ appId, preferences }`
    (merged into the stored JSON), with a user token (the user's preferences) or the install secret (an unbound
    install's own).
6.  **Taps.** `POST /v1/notify/opened` `{ appId, installId, messageId }` with the install secret sets the message's
    `interacted_at` and sends `message.interacted`. The SDK calls it when a Torq push is tapped.
7.  **Release data.** `NOTIFY_LAUNCH` (N18) keeps `channel`, `binary_version`, `update_id` and the failed updates of
    each launch in memory. The engine writes them in its next slice, only for registered installs and only when a
    value changed; `last_launch_day` changes at most once a day. A restart loses at most the few seconds not yet
    written; the next launch repeats them.

### 3. Workflows

A workflow file, `notifications/<key>.json`:

```json
{
  "key": "comment-added",
  "app": "shop",
  "category": "social",
  "required": false,
  "sample": { "data": { "post_id": "p1", "author": "Ana", "text": "Nice" } },
  "steps": [
    { "ref": "gather", "type": "batch", "window": "10m", "key": "{{ data.post_id }}", "maxItems": 50,
      "sendFirst": true, "render": "last" },
    { "ref": "inbox", "type": "inbox",
      "title": "{% if total_activities > 1 %}{{ total_activities }} new comments{% else %}New comment{% endif %}",
      "body": "{{ activities.last.author }}: {{ activities.last.text | truncate: 80 }}",
      "url": "shop://posts/{{ data.post_id }}",
      "conditions": [{ "variable": "recipient.kind", "operator": "equal_to", "argument": "user" }] },
    { "ref": "push", "type": "push", "title": "…", "body": "…", "url": "shop://posts/{{ data.post_id }}",
      "sound": "default", "badge": "inbox_unread", "silent": false, "ttl": "1d" }
  ]
}
```

*   **Step types.**
    *   `push` and `inbox` (channel steps). A push step takes `title`, `body`, `url`, `sound`, `badge`, `silent`,
        `collapseId`, `ttl` and `data`.
    *   `delay` (at most 365 days): `for: "2h"`; or `until: "{{ data.due_at }}"` (an ISO 8601 time); or `window: { days: ["mon", …],
        from: "09:00", to: "18:00" }`, which waits until the next time inside that weekly window in the recipient's
        time zone.
    *   `batch`: `window` (up to 90 days), `key` (at most 64 characters after rendering, Torq's limit; Knock states none), `maxItems` (2 to 1,000),
        `sendFirst` (default `false`), `render` (`"first"` or `"last"`: which 10 activities templates see; default
        `"first"`, as Knock). Templates after a batch see `activities` (those 10), `total_activities`, `actors` (the
        distinct `actor` values, at most 10) and `total_actors`. With `sendFirst`, the owner run goes on at once with
        `total_activities: 1`, and the digest that follows when the window closes holds only the later activities.
        `key` is optional (one batch per recipient) and `maxItems` defaults to 1,000. A workflow has at most one `batch`
        step. An activity is its trigger's data with `actor` added when the request named one. Strings in it are cut
        to 256 characters, as Knock does, because every join rewrites the batch row (section 1).
    *   `throttle`: `window` (up to 31 days, starting at the first run counted), `key` (under 64 characters after
        rendering, as Knock measures it after JSON and URL encoding), `limit` (default 1).
    *   `branch`: up to 10 branches of `conditions` and `steps`, one default, depth at most 3.
*   **Conditions.** `{ variable, operator, argument }`, all must hold. Variables: `data.*`, `recipient.*` (`kind`, `id`,
    `locale`, `timezone`, user properties), `install.*` (`platform`, `channel`, `binaryVersion`, `framework`; defined
    only when the run's install set has exactly one install, otherwise a condition on it is false),
    `refs.<ref>.status`. Operators: `equal_to`, `not_equal_to`, `greater_than`, `less_than`, `contains`,
    `not_contains`, `exists`, `not_exists`, `version_at_least`.
*   **Time zone.** A user's `timezone` property wins, then the time zone of the user's most recently registered install,
    then UTC. Local times follow the zone's daylight-saving rules; a time that does not exist that day runs at the next
    valid minute.
*   **Checks.** `torq notify workflows check` validates the schema, renders every template against the file's `sample`
    data, refuses unknown variables, and reports the APNs and FCM payload sizes. The server repeats the schema check.
*   **Versions.** Each push of changed content adds a version. A run keeps the version it started with. `torq notify
    workflows deactivate <key>` makes triggers answer `409 workflow_inactive` until `torq notify workflows activate
    <key>`; a push never switches a workflow back on.

### 4. Triggers, recipients, audiences, cancellation and schedules

Backend routes live under `/v1/notify/apps/:appId/…` (the route table is in section 9). An app is known once it has a
release, a `project_settings` row or a notification credential; uploading a credential makes it known. Other routes
for an unknown app answer `404 app`.

*   **`POST …/workflows/:key/trigger`** (`notify.send`): `{ recipients?, audience?, data, actor?, cancellationKey?,
    confirm? }`, exactly one of `recipients` and `audience`. `recipients` is up to 1,000 entries, each a user id string,
    `{ "user": id, "properties": {} }` (properties merged into `notify_users`) or `{ "install": id }`. `audience` is
    `{ platform?, channel?, binary?: ">=1.4.0", update?: id, rolledBack?: id, users?: "all"|"identified"|"anonymous" }`.
*   **Recipients and installs.** A run is per recipient. Its install set is:
    *   for a user id: all of the user's installs, read when its push step runs;
    *   for `{ "install": id }`: that install only; if the install has a user, the recipient is that user (their
        preferences, inbox and batches apply) but pushes go only to that install;
    *   for an audience: the matched installs, grouped by user. A user with two phones of which one matched gets one
        run, one inbox message and a push on the matched phone only. Unbound matched installs are their own recipients.
*   **Answer.** For `recipients`: the route writes the trigger and its runs in one transaction and answers
    `202 { triggerId, runs, skipped: { unknownUser, noInstall } }`. For an audience: it writes the trigger with status
    `resolving` and answers `202 { triggerId }`; the engine resolves the audience in slices and writes the runs;
    `GET …/triggers/:id` returns its status and counts.
*   **Audience count and confirmation.** `POST …/audience/count` with an audience returns `{ recipients, installs }`. An
    audience trigger whose resolution exceeds 1,000 recipients needs `confirm` set to the count the sender saw; the
    engine refuses it (`refused`, reason `audience_grew`) if the resolved count exceeds `confirm` by more than 10%, or
    if `confirm` is missing. The CLI and console show the count and ask first.
*   **Idempotency.** With `Idempotency-Key` (at most 255 characters, scoped to the app and workflow), the same key and
    body within 24 hours return the first response with `Idempotent-Replayed: true`; the same key with another body
    answers `409 idempotency_mismatch`.
*   **Cancellation.** `POST …/workflows/:key/cancel` `{ cancellationKey, recipients? }` sets matching `waiting` runs to
    `cancelled` and removes matching joined runs' activities from open batches (section 5). A run already sending is
    not stopped.
*   **Users.** `PUT …/users/:userId` (`notify.users`) `{ timezone?, locale?, properties? }`, properties merged, at most
    4 KB. `DELETE …/users/:userId` and `DELETE …/installs/:installId` erase (section 10).
*   **Schedules.** `POST …/schedules` (`notify.send`) `{ workflow, recipients, data, scheduledAt, repeats?: [{ frequency:
    hourly|daily|weekly|monthly, interval?, days?, dayOfMonth?, hours?, minutes? }], endingAt? }`, shaped like
    Knock's: `repeats` is a list, `interval` defaults to 1, `days` is for weekly rules, `hours` defaults to 0 and
    `minutes` to 0 in steps of 5 (`hours` and `minutes` are single numbers; an hourly rule takes only `minutes`).
    Torq's own choices: at most 5 rules, and a monthly rule without `dayOfMonth` runs on the 1st (a month without the
    given day uses its last day). `hours` and `minutes` are in each recipient's time zone; the engine expands a
    schedule into one run per recipient at that recipient's next local time. Without `repeats` a schedule runs once
    at `scheduledAt`, for everyone. The engine writes an occurrence's runs up to 14 hours before its earliest local
    time, so deleting a schedule also cancels the runs it wrote that have not started. A run missed by more than an
    hour is not made. `nextAt` is the next occurrence as a UTC time of day.

### 5. The engine

*   **Slices.** The engine runs on the server's event loop (N9). A slice reads up to 200 due runs (`state = 'waiting'
    AND wake_at <= now`), advances them, and takes no new run once 6 ms have passed; all its writes go in one transaction;
    then it yields with `setTimeout(0)`, so launch requests run between slices. With nothing due it sleeps until the
    earliest `wake_at` (at most 30 seconds) or until a route wakes it. On start, runs left `running` by a crash go back
    to `waiting`.
*   **The transaction rule.** The engine, erasure, cancellation and the trigger route write through the raw
    `bun:sqlite` database, not the async `env.DB` adapter: each runs as one synchronous `db.transaction(fn).immediate()`
    with its reads inside `fn` and no `await`, so no request can run in the middle of it. A step's effects and the
    run's next `step` commit together. Provider answers arrive between slices; they go to an in-memory queue that the
    next slice writes.
*   **Other slice work.** After the due runs, a slice also writes the launch updates (N18), sends up to 50
    `notify_events` with at most 10 in flight, and, once the UTC day changes, deletes expired rows (N20) 500 at a time
    until none are left.
*   **Steps.** For each step: check its conditions (false: log `skipped`, go on); then:
    *   `delay`: set `wake_at`, wait.
    *   `batch`: if no batch is open for (workflow, recipient, key), this run opens one and owns it, with `closes_at` =
        now + window. With `sendFirst`, the owner first runs the following steps at once with its own trigger alone,
        then waits. Without it, the owner just waits. Any later run for the same batch adds its activity (its run id
        and its trigger's data) and ends `exited` (`batched`). When `closes_at` passes or `maxItems` activities have
        joined, the owner runs the following steps with `activities`, `actors` and `total_activities` (the joined
        activities; with `sendFirst` the first trigger is not among them). If none joined after a `sendFirst` send,
        the owner ends `exited` (`empty_batch`). Cancelling a joined run removes its activity; a batch left empty
        ends its owner the same way.
    *   `throttle`: count this run in the window, once (`run_ids`); over the limit ends the run `exited` (`throttled`).
    *   `branch`: pick the first branch whose conditions hold, or the default.
    *   `push` / `inbox`: check preferences, render, write the message and, for push, one delivery per install in the
        run's install set, then hand the deliveries to the senders.
*   **Re-running a step.** Each step records its effect in the run's log, keyed by step, in the same transaction as the
    effect, so the log, and an operator reading it, always matches what the step did.
*   **Preferences check.** Skip with reason `preference` when the workflow is not `required` and the recipient's
    preferences turn off its category, the workflow, the channel, or the channel inside the category or workflow.
*   **Sending is at least once.** A slice marks a chunk of deliveries `sending` and commits before the requests go out.
    After a crash, `sending` deliveries are sent again, so a phone can receive a push twice. To make that harmless,
    `apns-collapse-id` defaults to the message id and Android's `notification.tag` to the message id, so a repeat
    replaces the first notification if it is still shown (a dismissed one can reappear); the SDK drops a foreground
    push whose message id is among the last 200 it handled. A step's own `collapseId` (at most 64 bytes) replaces the
    default.
*   **Senders.** One APNs sender per credential and environment, one FCM sender per credential. Each has a queue and a
    concurrency cap (N12, N13).
    *   **APNs connection.** One `node:http2` session per credential and environment, opened after an uncached DNS
        lookup. The first request goes alone; the sender waits for its answer and for the peer's SETTINGS, then sends
        at most `min(500, remoteSettings.maxConcurrentStreams)` streams at once. APNs allows one stream until a request
        with a valid token succeeds, and Bun's client opens more streams than the peer allows when requests go out
        before its SETTINGS arrive (Bun issue #47959, "node:http2 client ignores server SETTINGS_MAX_CONCURRENT_STREAMS
        → GOAWAY", open; Node's client behaves the same in that case). `:path` and `authorization` are sent as
        sensitive headers, which needs Bun 1.4.3 or later: earlier releases also send a literal
        `nodejs.http2.sensitiveheaders` header. The server refuses to turn notifications on under an older Bun. The session is kept for hours, with a PING after an
        hour idle; on `GOAWAY` (its JSON `reason` is logged) or a socket error the sender opens a new session and
        retries the in-flight deliveries once.
    *   **APNs provider token.** ES256, made when the session opens and replaced after 50 minutes. A new token is never
        made less than 20 minutes after the last one on the same session (APNs answers `TooManyProviderTokenUpdates`).
    *   **FCM.** `fetch` with keep-alive. A `token`-kind identifier goes in `message.token`, an FID in `message.fid` (Firebase now
        marks `token` deprecated and accepts FIDs there only during its transition). The OAuth token (RS256 assertion at `https://oauth2.googleapis.com/token`,
        scope `firebase.messaging`) is cached until 5 minutes before it expires. A network error (`ECONNRESET`, a
        timeout of 10 s) is `delivery_attempted` and retried, because Bun does not retry a POST on a stale socket.
        The error code is read from the `details[]` entry of type `google.firebase.fcm.v1.FcmError` (`errorCode`),
        falling back to `error.status`.

    Provider answers:

    | Answer | Delivery status | Action |
    | --- | --- | --- |
    | APNs 200, FCM 200 | `sent` | store `provider_id` (`apns-id`, or the FCM message `name`) |
    | APNs 410 (`Unregistered` or `ExpiredToken`), 400 `BadDeviceToken` / `DeviceTokenNotForTopic`; FCM 404 `UNREGISTERED`, 403 `SENDER_ID_MISMATCH`, 400 `INVALID_ARGUMENT` whose `google.rpc.BadRequest` field violation is `message.token` or `message.fid` | `bounced` | delete the device token only if the install still has the token that was sent and, for APNs 410, registered it before the answer's `timestamp`; event `message.bounced` |
    | APNs 429 `TooManyRequests` (one device token) | `delivery_attempted` | retry that delivery after 1, 5 and 15 minutes; then `undelivered` |
    | FCM 429 `QUOTA_EXCEEDED` | `delivery_attempted` | read the `google.rpc.QuotaFailure` detail: a project quota pauses the sender, a per-device quota delays only that delivery; wait `Retry-After`, or at least 60 s; retry after 1, 2 and 10 minutes with jitter |
    | APNs 500 `InternalServerError`, 503 `ServiceUnavailable` or `Shutdown` | `delivery_attempted` | reconnect on a new session; retry the delivery after 15 minutes, then 30 and 60 with jitter, as Apple asks (APNs sends no `Retry-After`); then `undelivered` |
    | FCM 500 `INTERNAL`, 503 `UNAVAILABLE` | `delivery_attempted` | retry after `Retry-After` when sent, otherwise exponential backoff from 10 s with jitter, up to 5 tries; then `undelivered` |
    | APNs 400 `IdleTimeout`, a `GOAWAY` or a socket error | `delivery_attempted` | reconnect and retry once |
    | APNs 403 `ExpiredProviderToken` | none | if the token is 20 minutes old or more, make a new one and retry once; otherwise the server clock is wrong: log it and open the breaker |
    | FCM 401 with no `FcmError` (access token expired) | none | make a new OAuth token, retry once |
    | APNs 403 `InvalidProviderToken`, `MissingProviderToken`, `BadEnvironmentKeyIdInToken`, `UnrelatedKeyIdInToken`, `Forbidden` (Apple says not to retry these; Torq holds the deliveries rather than dropping them, because a fixed credential sends them), 400 `BadTopic`, `TopicDisallowed`, `MissingTopic`; APNs 429 `TooManyProviderTokenUpdates` twice; FCM 403 `PERMISSION_DENIED`; FCM 401 `THIRD_PARTY_AUTH_ERROR` (Firebase's APNs or web credential is missing, which on
    Torq's path means an iOS token reached FCM: logged as a bug); a credential that no longer decrypts; or a retry above that fails | stays `queued` | open the breaker for that credential and environment: its deliveries wait; uploading that credential closes it; deliveries older than their `ttl` (default 1 day) end `undelivered` (`credential_broken`); a `push_credential` check item opens and goes to the team's Alerts targets on the next check run, and resolves when the credential is uploaded again; the console shows the open breaker |
    | APNs 413, FCM 400 `INVALID_ARGUMENT` naming any other field, or with no detail | `undelivered` | reason `payload_too_large`, or the field the detail names; the token is kept |
    | any other APNs 4xx (`BadCollapseId`, `BadExpirationDate`, `BadPriority`, `InvalidPushType`, `PayloadEmpty`, …) | `undelivered` | reason is the APNs `reason`; never retried. These are Torq bugs: each is logged, and the sender reconnects after 100 in a row, because APNs closes connections with many errors (410 does not count) |

*   **Payloads.**
    *   APNs, visible: `{ aps: { alert: { title, body }, sound, badge, 'thread-id': workflow key }, torq: { m: message
        id, u: url } }`, headers `apns-push-type: alert`, `apns-priority: 10` (5 when the step sets `urgent: false`),
        `apns-topic`, `apns-collapse-id`, `apns-expiration` = now + `ttl`.
    *   APNs, silent: `{ aps: { 'content-available': 1 }, torq: { m, u } }` and nothing else in `aps`, with
        `apns-push-type: background` and `apns-priority: 5`. `workflows check` refuses `title`, `body`, `sound` or
        `badge` on a silent step.
    *   FCM, visible: a notification message, `{ message: { token, notification: { title, body }, data: { torq_m,
        torq_u, ...data as strings }, android: { priority: 'high', ttl: '<n>s', notification: { channel_id, tag } } }
        }`. The system shows it whichever messaging service the app has, also with the app killed.
    *   FCM, silent: data only, `priority: 'normal'`, never shown. High priority is kept for pushes that show
        something, because FCM lowers the priority of apps whose high-priority messages show nothing.
    *   `ttl` is at most 28 days (FCM's limit; APNs stores up to 30). `check` refuses FCM's reserved data keys (`from`,
        `message_type`, `google.*`, `gcm.*`).
    *   A body that does not fit in 4 KB is cut to fit and the delivery logs `truncated`.
*   **Silent pushes.** The engine skips a silent push to a NitroUI iOS install whose `sdk_version` is below the
    `nitro-ui-torq` release that PR 2 ships in (`skipped`, `sdk_too_old`), and sends at most 2 silent pushes an hour to
    one install (`skipped`, `silent_rate`), as Apple advises.
*   **Badge.** `"badge": "inbox_unread"` sets the iOS badge to the recipient's unread inbox count, including an inbox
    message written by an earlier step of the same run.

### 6. The inbox

*   **Read.** `GET /v1/notify/inbox?appId&status=unread|all|archived&before&limit` with a user token (a user's inbox) or
    the install secret (an unbound install's own inbox). Answers `{ items, unread, unseen, next }`.
*   **Change.** `POST /v1/notify/inbox/status` `{ appId, ids?, all?, set }`, where `set` is one of `seen`, `read`,
    `unread`, `archived`, `unarchived` or `interacted`.
*   **Live.** `POST /v1/notify/inbox/ticket` returns a 60-second single-use ticket; `GET /v1/notify/inbox/socket?ticket=`
    upgrades (HTTP/1.1; Bun serves no WebSockets over HTTP/2). The server sends `{ type: 'message', item }`, `{ type:
    'status', ids, set, unread }` and `{ type: 'ping' }` every 30 seconds, so a read on one phone updates the inbox and
    unread count in the recipient's other open apps; a closed app's badge changes with its next push. Caps: at most 5
    sockets per recipient and 2,000 in total (initial values). The ticket route enforces them, answering `429` with
    `Retry-After`, because NitroUI's socket reports no close code; the SDK then polls every 60 seconds and asks again
    later. The client treats any close, and 75 seconds with no frame, as a reason to get a new ticket with backoff.
    The `websocket` handlers use `idleTimeout: 120` (the HTTP `idleTimeout` stays 30) and `sendPings` off: the
    30-second `ping` frames are the server's own, because Bun's pings come only near the idle timeout. They also keep
    reverse proxies such as Caddy from closing the socket. `server.publish` is called with compression off (frames are small).
*   **Socket per SDK.** React Native has a global `WebSocket`. NitroUI has none: its socket is
    `nitro-networking`'s `WebSocket`, which has a different API and no close code. The SDK uses a small adapter over
    each, imported unconditionally so the app's framework id does not depend on whether it uses the inbox.
*   **SDK.** `useTorqInbox({ status })` returns `{ items, unread, loading, markRead, markAllRead, archive, open, more }`.
    `open(item)` marks it interacted and opens `item.url` through the app's handler. The NitroUI SDK adds
    `<TorqInbox />` (a list with swipe to archive, an empty state, and a bell button with the unread count) built on
    the hook.

### 7. Device SDKs

*   **Shared core (`torq-native-core`).**
    *   `ios/TorqNotifications.swift`: permission, registration, the notification-center delegate, tap and foreground
        handling. `ios/TorqPushPayload.swift`: pure parsing of a push into a `PushMessage`.
    *   `android/TorqNotifications.kt` (no Firebase class): permission, channels, taps, the token registry, foreground
        handling. `android/TorqPushPayload.kt`: pure parsing and the ring of the last 200 message ids.
    *   In the opt-in folder `android/notifications/`: `TorqMessagingService.kt` (a `FirebaseMessagingService`) and
        `TorqFirebaseBridge.kt` (gets the push identifier). `TorqNotifications` finds the bridge with `Class.forName`,
        so a build without Firebase compiles and `registerForPush` answers that push is unavailable.
    *   `js/notifications.ts`: registration, identify, the inbox client with the socket adapter, preferences, the hooks,
        the recent-message ring.
    *   The install secret lives in `state.json` (N16), written by the native store. `sync-core` copies the files to
        both SDKs; the opt-in folder goes to `android/src/notifications/java`, outside `src/main`.
*   **Native callbacks.** Callbacks into JavaScript use Nitro's listener shape (`addOn…Listener` returning a
    subscription). They are cleared when the JavaScript runtime reloads (NitroUI's `reloadRuntime`, an update applying)
    and events are queued until a new listener is added.
*   **iOS registration.** Once the app has opted in (it called `requestPermission` or `registerForPush` once, remembered
    in `state.json`), the SDK calls `registerForRemoteNotifications()` on every launch, as Apple asks, and sends the
    token when it differs from the last one sent. The SDK never treats its stored copy as the token, which Apple warns
    against; it keeps it only to avoid sending the same token again. A token and silent pushes need no permission; visible pushes do.
    `requestPermission({ provisional: true })` asks for provisional authorization (quiet delivery, no prompt).
    `permission()` answers `granted`, `denied`, `provisional` or `undetermined` (`.ephemeral` counts as granted).
*   **APNs environment.** Read at run time: the `aps-environment` entitlement inside `embedded.mobileprovision` when the
    app has one (development, Ad Hoc and Enterprise builds; the file is a signed plist and reading it is not a
    documented API, so a parse failure falls back to `production`), `production` when it has none (App Store and
    TestFlight builds, which Apple re-signs without the profile), `development` on a simulator. The server sends to
    the matching host; a mismatch answers `BadDeviceToken`.
*   **iOS hooks into the app.** The app delegate calls `TorqNotifications.install()` in
    `application(_:didFinishLaunchingWithOptions:)` before `super`, in every build configuration, so a tap that
    launched the app is not missed. `install()` keeps a strong reference to its delegate object, sets it as
    `UNUserNotificationCenter`'s delegate and chains the previous delegate, as expo-notifications does. For a push Torq
    did not send (no `torq.m`), `willPresent` and `didReceive` go to the chained delegate, or use the app's configured
    presentation options when there is none. The app delegate also forwards
    `didRegisterForRemoteNotificationsWithDeviceToken`, `didFailToRegisterForRemoteNotificationsWithError` and
    `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`; Torq calls the completion within 25 seconds
    (iOS allows 30). `torq notify setup` prints these lines for NitroUI; for React Native, Torq registers an Expo
    app-delegate subscriber (`appDelegateSubscribers`), so the plugin writes no delegate code. Expo calls the system's
    completion only after every subscriber has called its own, so another library's slow subscriber can still pass 30
    seconds; the docs say so.
*   **Delegates in other libraries.** expo-notifications (SDK 58 and later) also chains the previous delegate, but it
    keeps only a weak reference and, when its own handlers answer `willPresent`, discards the chained delegate's
    options. So in `external` mode Torq installs no delegate at all; in `torq` mode an app that adds
    expo-notifications later gets a `push_conflict` report.
*   **Android push identifier.** Firebase is replacing registration tokens with Firebase Installation IDs (FIDs):
    firebase-messaging 25.1.0 added `register()` and `FirebaseMessagingService.onRegistered`, and deprecated
    `getToken()` and `onNewToken`. An app opts in with the manifest flag `firebase_messaging_installation_id_enabled`,
    and the two APIs exclude each other: with the flag `getToken()` fails, without it `register()` throws. The bridge
    reads the flag and uses one or the other; with FIDs it needs firebase-messaging 25.1.2 or later (25.1.1 and 25.1.2
    fixed re-registration bugs). FID registration runs only on Google Play services 26.12 or later; older devices
    fall back to Firebase's legacy registration. `PushToken.kind` is `token` or `fid`, and the server stores it and
    sends to `message.token` or `message.fid`. Torq never sets the flag itself: it is app-wide. expo-notifications (58
    and 59) has no FID support; React Native Firebase 27.2 does (`messaging_installation_id_enabled` in
    `firebase.json`), so in `external` mode an app may pass an FID, with `kind: 'fid'`.
*   **Android delivery.** Visible pushes are notification messages, which the Firebase SDK in the app's process (or
    Google Play services) shows while the app is in the background or was swiped away; an app the user force-stopped
    receives nothing until it is opened again. A tap opens the launcher activity with `torq_m` and `torq_u` in the
    intent extras. NitroUI reads them in `TorqInitializer.onCreate` (NitroUI's activity initializer) and an `onNewIntent` listener; React Native reads the current
    activity's intent, listens to `onNewIntent` and reads the intent again when the host resumes. When Android restarts
    a stopped process, React Native drops the new tap while its context starts, so the app's `MainActivity` overrides
    `onNewIntent` to call `setIntent` (the Expo plugin writes it, `torq notify setup` prints it for a bare app). A tap
    is handled once per message id: the ids of the last 50 handled taps are kept in `SharedPreferences`, so an old
    intent that Android restores after a process restart does not fire `onOpen` again. Silent pushes are data only and
    reach `onMessageReceived`, which records them and never shows anything. While the app is in the foreground, a
    visible push also reaches `onMessageReceived` and goes to `onMessage` in JavaScript, deduplicated by the ring.
*   **Android permission and channels.** Android 13 and later need `POST_NOTIFICATIONS` (firebase-messaging already
    declares it). NitroUI asks through a launcher that `TorqInitializer.onCreate` registers; React Native through
    `PermissionAwareActivity`. The configured channels (`dev.torq.notify.channels`, default `default`) are created at
    process start, and in `torq` mode the manifest sets
    `com.google.firebase.messaging.default_notification_channel_id` to the first one.
*   **Android, opt-in.** The messaging service, its manifest entry and `firebase-messaging` live in the
    `src/notifications` source folder. With `torqNotifications=true` in `gradle.properties`:
    *   React Native's `android/build.gradle` adds the folder, the alternate manifest with the service entry, a
        `-keep` rule for the bridge, and `com.google.firebase:firebase-messaging` (default 26.0.3, set with
        `torqFirebaseMessagingVersion`).
    *   NitroUI's runtime applies each module's `android/nitro-ui.gradle`; Torq's adds the folder, the `-keep` rule and
        the dependency. NitroUI does not merge module manifests, so `torq notify setup` prints the service entry for the
        app's manifest.
    *   The app adds `google-services.json` and the Google services Gradle plugin (4.6.0). firebase-messaging 26 needs
        minSdk 24, which matters for React Native apps only (NitroUI already needs 26).
*   **Only one messaging service.** Firebase hands every message to exactly one `MESSAGING_EVENT` service: the one with
    the highest intent-filter priority (expo-notifications declares −1, React Native Firebase 0). A Torq service next to
    either would take their messages, or tie. So `torq` mode is for apps with no other push library, and at start
    Torq reports `push_conflict` (a `js_error`-style event) when the app has more than one such service. Apps with their
    own service, or one from a library, forward to Torq with `TorqNotifications.handle(message)` and
    `TorqNotifications.newToken(token)`.
*   **React Native modes.**
    *   `native: 'torq'` (default) uses Torq's native code above.
    *   `native: 'external'` is for apps that use `expo-notifications` or React Native Firebase. The app passes the
        native token with `Torq.notifications.setDeviceToken(token)` and a tap with `Torq.notifications.opened(x)`.
        With expo-notifications, `token` is `getDevicePushTokenAsync()`'s `{ type, data }` and `x` is the notification
        response. Torq reads `trigger.payload` on iOS (`content.data` holds only the payload's `body` key there). On
        Android it reads `trigger.remoteMessage.data` when present, which is only for notifications expo-notifications
        showed itself, and `content.data` otherwise, which is where a tap on a notification the system showed puts the
        data. With React Native Firebase, the iOS token is `getAPNSToken()` (none on ARM64 simulators, where RNFB 26
        and later skip registration), and on Android `getToken()`, or the identifier from `onRegistered` when the app
        turned FIDs on (`getToken()` then fails); `x` is its `RemoteMessage`. `external` mode refuses an FCM token on
        iOS.
    *   The mode is chosen at build time: `external` when the Android build has the `:expo-notifications` or
        `:react-native-firebase_messaging` project (installed, whether or not it is in `plugins`), else `torq`. The
        JavaScript option must match, or Torq reports `push_conflict`.
*   **Expo config plugin (`withTorq.ts`).**
    *   `torq` mode: `aps-environment` (development; Xcode switches it to production when archiving), `UIBackgroundModes:
        ['remote-notification']` when silent pushes are on, the app-delegate subscriber, the Gradle property and the
        default channel. It does not add the Google services plugin: Expo's prebuild adds it when
        `android.googleServicesFile` is set.
    *   `external` mode: nothing on iOS; the docs tell the app to set expo-notifications'
        `enableBackgroundRemoteNotifications` for silent pushes.
*   **What an uncounted load does.** A silent push can start the app in the background (section 8). On NitroUI iOS the
    app's JavaScript then runs with no screen. The SDK sends `/v1/launch` only once the load is counted, so a silent
    campaign does not become a burst of launch requests; events wait for the next counted load.
*   **Public API (both SDKs).** `Torq.notifications.requestPermission(options?)`, `.permission()`, `.registerForPush()`,
    `.identify(userId, { getUserToken })`, `.signOut()`, `.onMessage(handler)` (foreground pushes), `.onOpen(handler)`
    (taps; default opens `url`), `.preferences()`, `.setPreferences(patch)`, and in React Native `external` mode
    `.setDeviceToken()` and `.opened()`; hooks `useTorqInbox`, `useTorqPreferences`, `useTorqNotificationPermission`.

### 8. NitroUI iOS counts only launches that show a screen (R9 port)

Today `TorqLoader.showLauncher` calls the store's `beginLaunch()`, which counts every load as an attempt against an
unconfirmed update; the JavaScript then starts the 5-second health window and calls `markHealthy` or `reportFailure`.
React Native already counts only launches that show a screen: its loader passes `counted: false` for a background load,
and calls `countLaunch()` when a scene comes to the foreground, which also fires the `onCounted` callback that starts
the health window. The shared store (`TorqStore.swift`) already has `beginLaunch(counted:)` and `countLaunch()`.

*   NitroUI iOS does the same through NitroUI's `OTABundleProvider` (P4 in the plan; see "NitroUI's own provider"
    below): `resolveBundle` calls `store.beginLaunch(counted: false)`, and `notifyForegroundLaunch` calls
    `store.countLaunch()`.
*   **The scene term is narrowed, for both SDKs.** Today the rule counts a load when any scene is connected. A
    background push launch can connect a scene that never comes to the foreground: a developer forum report from
    November 2026 shows `scene(_:willConnectTo:)` called 0.2 s after launch with the app in the background and the
    scene `unattached`, before `didReceiveRemoteNotification`, and React Native Firebase's docs say the same. Apple
    documents neither behaviour, only that "a system-requested scene typically moves to the background". Expo SDK 58
    starts React Native in `scene(_:willConnectTo:)` (iOS 27 requires the scene life cycle), so a React Native app
    could count a silent-push launch today, against R9.
*   The opposite also happens: expo/expo#52878 shows an iOS 27.2 iPhone where a background relaunch connected no scene
    for over an hour, so React Native never started. In an SDK 58 app a silent push may therefore never reach
    JavaScript; the native store still records it (section 7), and the docs say JavaScript handlers for silent pushes
    run only if the app's JavaScript is running.
*   `applicationState` is `background` in `didFinishLaunching` under the scene life cycle even for a tap on the icon,
    so the rule never counts at launch from the state alone; it counts at the scene's move to the foreground. The rule
    becomes: a load counts when a connected scene's `activationState` is `foregroundInactive` or `foregroundActive`,
    or the app is not in the background. The pure function takes `foregroundScenes` instead of `scenesConnected`, and
    the vectors gain the background-connected case. This is part of owner approval 4.
*   On NitroUI the JavaScript loads inside `didFinishLaunching`, before any scene exists, so every load starts
    uncounted and is counted when a scene reaches the foreground.
*   **NitroUI's own provider.** NitroUI's unreleased `main` (checked at commit `5f7ab2b`, 2026-12-17; the newest
    release is 0.6.1) adds an `OTABundleProvider` on both platforms (`NitroUIAppDelegate.otaBundleProvider`,
    `NitroActivity.otaBundleProvider`) and changes `DevLoader.showLauncher` to take the app's modules and
    `JSRuntime.init` to require them, so its next release breaks `TorqLoader` as written. Torq moves both NitroUI
    loaders onto the provider before this section's work (plan, P4). NitroUI calls the provider's
    `notifyForegroundLaunch` once per runtime boot, only when a window scene is `foregroundActive` and never during
    prewarming, so NitroUI iOS calls `store.countLaunch()` from it. `TorqLaunchRule` stays React Native's: NitroUI does
    not need a copy. The rule's meaning, which owner approval 4 covers, is unchanged: only a launch that shows a screen
    counts. NitroUI counts at `foregroundActive` rather than `foregroundInactive`, a fraction of a second later.
*   NitroUI's module spec changes `markHealthy` and `reportFailure` to return the store's `Bool`, as React Native's
    does. Today they return nothing, which the shared JavaScript reads as "saved"; in an uncounted load that would mark
    the bundle healthy in JavaScript while native refused, the counted window would never confirm it, and the next
    launch would roll it back. The spec also gains `onCounted(callback)`; Android calls the callback at once, because
    every Android load is counted.
*   NitroUI's runtime (`updateRuntime.ts`) passes `onCounted` to the shared code when the native module has it. The
    shared health gate already handles uncounted loads: native refuses `markHealthy` and `reportFailure`, errors are
    reported as `js_error`, and the counted window starts clean.
*   NitroUI Android needs no change: `beginLaunch()` runs only when an Activity starts the runtime (today
    `TorqActivity`'s load hook; after P4, NitroUI's `resolveBundle`, which only `NitroActivity` calls), so an FCM
    service started with no Activity loads no JavaScript and counts nothing (torq.md, "Android activity"). Background
    JavaScript on NitroUI Android is therefore not available; Torq's messaging service shows the notification natively.
*   This lands in its own pull request, before the first SDK release that registers for notifications (section 5,
    "Silent pushes"). Its device check must prove a background launch happened (the loader logs `counted=false`, as
    React Native's does), on a phone with a real APNs sandbox push or a local Apple silicon simulator, which receives
    real sandbox pushes; `simctl push` alone may never launch a terminated app, so the check could pass without one.

### 9. Console, CLI and permissions

*   **Permissions** (`src/permissions.ts`, N21). A row's service roles become an explicit list instead of a lowest
    role, because `notifier` is not above or below `viewer` and `releaser`. Existing rows keep their meaning (a row
    open to `viewer` lists `viewer` and `releaser`), and `notifier` is on none of them, so it gets no `read` and no
    `token.self`. New rows:

    | Action | Members | Admin token | Service roles |
    | --- | --- | --- | --- |
    | `notify.read` (runs, messages, installs, triggers, workflows, schedules) | viewer and up | yes | `viewer`, `releaser`, `notifier` |
    | `notify.send` (trigger, cancel, schedules, audience count, test) | releaser and up | yes | `notifier` |
    | `notify.workflows` (push, activate, deactivate) | releaser and up | yes | `notifier` |
    | `notify.users` (user properties, erasure) | owner | yes | `notifier` |
    | `notify.admin` (credentials, user keys, webhooks) | owner | yes | none |

    A deployment that is not running notifications (Cloudflare, or Docker without a valid `TORQ_SECRETS_KEY`) refuses
    to create a `notifier` token (`400 notifications_off`).
*   **Console** (Docker only; `GET /v1/dash/me` gains `deployment.features.notifications`, true when the server runs
    notifications and the feature is released, and the pages are hidden otherwise): a top-bar link **Notifications** with tabs Workflows (read-only definitions and versions), Messages (log
    with filters by workflow, recipient, status), Installs (search by install or user), Send (pick a workflow,
    recipients or audience, data; shows the audience count and the rendered payload before sending) and Settings
    (credentials with fingerprints and breaker state, user keys, webhooks).
*   **CLI** (`torq notify …`): `setup`, `credentials apns|fcm|list|remove`, `keys create|add|list|retire`, `workflows
    check|push|list|activate|deactivate`, `send`, `cancel`, `schedules create|list|delete`, `test --install`, `installs`, `log`,
    `erase --user|--install`, `webhooks add|list|remove|test`. A backend's `notifier` token is made in the console's
    Settings → Tokens, like other service tokens.
*   **Rename to Alerts.** Settings → Notifications becomes Settings → Alerts; `checks-and-notifications.mdx` becomes
    `checks-and-alerts.mdx`, with a page at the old address that links to the new one; `src/notify/` becomes
    `src/alerts/`; the `NOTIFY_FETCH` binding becomes `ALERT_FETCH`; copy in the console, CLI help and docs changes.
    Tables and existing migration file names stay.
*   **Webhooks.** Notification webhooks are sent by engine slices (section 5) through the same guarded fetch as alert
    webhooks (`createGuardedFetch`: `https` only, no private addresses, no redirects) and signed with `deliver.ts`'s
    `signature()`. Events: `message.sent`,
    `message.undelivered`, `message.bounced`, `message.skipped`, `message.seen`, `message.read`, `message.archived`,
    `message.interacted`, `run.completed`, `run.failed`. The outbox is separate from the alert outbox because it
    carries one event per message change, a different volume, but uses its retry schedule (`RETRY_AFTER_MINUTES`,
    `MAX_ATTEMPTS`).
*   **Route table.** Device routes take `appId` and `installId` (in the body, or the query for `GET`), the install
    secret in `X-Torq-Install-Secret`, and a user token in `Authorization` where noted. Backend routes take a service
    token, a personal token or the admin token; the console calls the same paths under `/v1/dash/notify/` with its
    session, through `handleDash`'s checks (browser rules, `authenticate`, `can`, cookie refresh). Bodies and answers
    are JSON, typed in `torq-protocol/src/notify.ts`; the notification error codes live in the server's notification
    code, not in the protocol's shared table, so `worker.js` does not grow. Every route can also answer `400 invalid_request`, `401`, `403`,
    `429`, and `503 notifications_off` when the server runs without notifications.

    | Method and path | Auth | Request | Answer | Errors |
    | --- | --- | --- | --- | --- |
    | `POST /v1/notify/installs` | secret (none on the first call) | section 2, item 2 | `{ installSecret? }` | `401 install_secret` |
    | `POST /v1/notify/identify` | secret, user token | `{ appId, installId }` | `204` | `401 user_token_expired`, `user_token_invalid` |
    | `DELETE /v1/notify/identify` | secret | `{ appId, installId }` | `204` | |
    | `GET /v1/notify/preferences` | secret, user token if bound | query | `{ preferences }` | |
    | `PUT /v1/notify/preferences` | secret, user token if bound | `{ appId, installId, preferences }` | `{ preferences }` | |
    | `POST /v1/notify/opened` | secret | `{ appId, installId, messageId }` | `204` | `404 message` |
    | `GET /v1/notify/inbox` | secret, user token if bound | query: `status`, `before`, `limit` | `{ items, unread, unseen, next }` | |
    | `POST /v1/notify/inbox/status` | secret, user token if bound | `{ appId, installId, ids? , all?, set }` | `{ unread }` | |
    | `POST /v1/notify/inbox/ticket` | secret, user token if bound | `{ appId, installId }` | `{ ticket, expiresAt }` | |
    | `GET /v1/notify/inbox/socket?ticket=` | ticket | WebSocket upgrade | frames (section 6) | `401 ticket` |
    | `POST …/workflows/:key/trigger` | `notify.send` | section 4 | `202 { triggerId, runs?, skipped? }` | `404 workflow`, `409 workflow_inactive`, `409 idempotency_mismatch` |
    | `POST …/workflows/:key/cancel` | `notify.send` | `{ cancellationKey, recipients? }` | `{ cancelled }` | |
    | `GET …/triggers/:id` | `notify.read` | | `{ status, counts, reason? }` | `404 trigger` |
    | `POST …/audience/count` | `notify.send` | `{ audience }` | `{ recipients, installs }` | |
    | `GET …/workflows` | `notify.read` | | `{ items: [{ key, version, active, category }] }` | |
    | `GET …/workflows/:key` | `notify.read` | | `{ head, versions: [{ version, hash, definition, createdAt }] }` | `404 workflow` |
    | `PUT …/workflows/:key` | `notify.workflows` | `{ definition }` | `{ version, created }` | `400 invalid_workflow { errors }` |
    | `POST …/workflows/:key/activate`, `…/deactivate` | `notify.workflows` | | `204` | `404 workflow` |
    | `POST …/schedules` | `notify.send` | section 4 | `{ id, nextAt }` | |
    | `GET …/schedules` | `notify.read` | | `{ items }` | |
    | `DELETE …/schedules/:id` | `notify.send` | | `204` | `404 schedule` |
    | `PUT …/users/:userId` | `notify.users` | `{ timezone?, locale?, properties? }` | `{ user }` | |
    | `DELETE …/users/:userId`, `…/installs/:installId` | `notify.users` | | `204` | |
    | `GET …/installs` | `notify.read` | query: `user`, `install`, `cursor` | `{ items, next }` | |
    | `GET …/messages` | `notify.read` | query: `workflow`, `recipient`, `status`, `cursor` | `{ items, next }` | |
    | `GET …/runs/:id` | `notify.read` | | `{ run, messages }` | `404 run` |
    | `POST …/test` | `notify.send` | `{ installId, title?, body? }` | `{ messageId }` | `404 install` |
    | `GET …/credentials` | `notify.admin` | | `{ items: [{ provider, meta, fingerprint, breaker }] }` | |
    | `PUT …/credentials/apns` | `notify.admin` | `{ keyP8, keyId, teamId, topic }` | `{ fingerprint }` | `400 invalid_credential` |
    | `PUT …/credentials/fcm` | `notify.admin` | `{ serviceAccount }` (the JSON file's object) | `{ fingerprint }` | `400 invalid_credential` |
    | `DELETE …/credentials/:provider` | `notify.admin` | | `204` | |
    | `GET …/keys`, `POST …/keys`, `POST …/keys/:kid/retire` | `notify.admin` | `POST`: `{ publicKeyPem }` | `{ items }`, `{ kid }`, `204` | `409 too_many_keys` |
    | `GET …/webhooks`, `POST …/webhooks` | `notify.admin` | `POST`: `{ url, events }` | `{ items }`, `{ id, secret }` (secret once) | `400 invalid_request` (a private or non-`https` URL) |
    | `DELETE …/webhooks/:id`, `POST …/webhooks/:id/test` | `notify.admin` | | `204`, `{ status }` | `404 webhook` |

    `…` is `/v1/notify/apps/:appId`.

### 10. Erasure

`DELETE /v1/notify/apps/:appId/users/:userId` and `DELETE …/installs/:installId` (`notify.users`; also `torq notify
erase` and a console button) run as one transaction between engine slices, so no run writes for the recipient
afterwards. For a user they:

1.  cancel the recipient's waiting runs;
2.  delete its rows in `notify_users`, `notify_preferences`, `notify_messages`, `notify_deliveries`, `notify_runs`,
    `notify_batches`, `notify_throttles` and `notify_events`, and remove its activities from other recipients' open
    batches;
3.  remove it from `notify_schedules.recipients`, deleting a schedule left with none;
4.  unbind its installs (for an install erasure: delete the `notify_installs` and `notify_install_failures` rows);
5.  write one audit row with the action and `sha256(appId + ":" + userId)`, not the id.

Trigger rows hold counts, never recipient ids. A trigger's `data` is the team's own payload and is not searched; it
is deleted with the trigger after 30 days (N20), and the docs tell teams not to put user ids in it. What erasure does not reach: copies of the database that the server
made before a migration (it keeps the newest 5 and deletes older ones as new ones are made), and any backup the team
made itself. The docs say so.

### Sizes, parity and cost

*   **Worker size.** Neither Worker gains notification code; `worker.js` gains only the `NOTIFY_LAUNCH` call site
    and the permission rows' new shape, measured in PR 3. `packages/torq-server/scripts/size-check.ts` fails if `worker.js` or `console.js` contains `notify_` or
    `notifications/` text.
*   **Bun test target.** The notifications suite runs only on the Bun target (`test-bun/notifications/`), against
    local fake APNs (HTTP/2) and FCM servers.
*   **Storage.** Assumed row sizes with indexes: install 500 bytes; push message with one delivery 900 bytes; inbox
    message 800 bytes; run 400 bytes (data is read from the trigger). At 100,000 installs and 1 million pushes a month
    with an inbox copy for a third of them, N20's retention holds about 1 million push messages and runs and 1 million
    inbox messages: about 0.05 + 0.9 + 0.4 + 0.8 ≈ 2.2 GB. SQLite reuses freed pages, so the file stays near that
    size once retention starts deleting. The server copies the database before each migration and keeps 5 copies, so
    the disk needs about 6 times the database size, and each upgrade spends the copy time before it listens. The docs
    say both.
*   **Cost.** No Cloudflare cost and no new paid service.

### Privacy

The server now stores, per registered install, a device token, an install secret hash, its SDK version, locale and
time zone, the updates that failed on it and, once identified, the team's user id; per user, the properties the team
sends, preferences, inbox messages and message history. Push payloads go to Apple and Google; webhook events go to the
team's own URLs. Erasure (section 10) deletes a user's or install's rows; copies made before migrations keep them
until they rotate out. torq.md's Non-Functional Requirements, dashboard.md's "Security → Personal data" and the docs'
personal-data section change to say so (owner approvals 1 and 2).

### Sections of earlier designs this amends

*   torq.md: Overview (Torq has a fifth part), Non-Goals, Non-Functional Requirements "Security", "iOS loader".
*   dashboard.md: Non-Goals ("Per-device rows, a device list or device search"), "Background checks → Notifications"
    (renamed Alerts, and a `push_credential` item kind), "Security → Personal data", Settings sections (Notifications
    → Alerts), the Docker section (features only Docker has), the service-token roles (`notifier`) and the permission
    rows.
*   react-native.md: R9 (now both SDKs), "The sync-core table", the Non-Goal "A banner, feedback sheet or announcements
    UI" (the SDK gains notification hooks, still no UI).
*   AGENTS.md: "Rules that protect users" (the headless-launch rule now covers NitroUI iOS).

## Alternatives Considered

### Alternative A: Run notifications on both targets with one engine

*   **What:** the same code on Cloudflare (D1 jobs table, a 1-minute cron, Cloudflare Queues for sends) and on Docker
    (SQLite, a timer loop), so no team hosts anything new.
*   **Reason for Rejection:** Rejected by author: APNs requires HTTP/2 and asks for long-lived connections, and no
    Cloudflare document confirms that a Worker's `fetch` reaches APNs over HTTP/2. Cloudflare's Workers limits allow
    50 subrequests per invocation on the free plan, and its Queues pricing gives the free plan 10,000 operations a day
    (about 3 per message), so a launch-day send to 20,000 phones would need the paid plan or hours. A live inbox needs
    WebSockets, which on Workers means Durable Objects, a product Torq does not use. The engine would need two
    implementations.

### Alternative B: Installs only, no user ids in Torq

*   **What:** the app reads `Torq.installId()` and the team's backend keeps the user-to-install map and sends to
    install ids. Nothing to spoof, no user data on the server.
*   **Reason for Rejection:** Rejected by author: preferences, digests and the inbox belong to a person. Per install,
    each phone has its own inbox and opt-outs, a reinstall loses them, and a digest cannot gather a user's events across
    phones. The HMAC variant (the backend computes `HMAC(secret, userId)` once) was also rejected: a leaked hash never
    expires, and rotating the secret signs every user out of notifications. Unbound installs keep their own inbox and
    preferences in this design because many apps have screens before sign-in.

### Alternative C: A separate push service

*   **What:** a standalone service with its own database, deploy, console and auth, which the SDKs and Torq's console
    call.
*   **Reason for Rejection:** Rejected by author: a second product with its own migrations, members, tokens and
    console, and Torq's release data would have to be copied into it for targeting. The Docker server already has the
    database, auth, console, CLI and the release data.

### Alternative D: A push-only companion container for Cloudflare teams

*   **What:** a Cloudflare deployment keeps its Workers and adds a container in "push mode" with its own SQLite; the
    console Worker proxies notification pages to it; SDKs get a second URL.
*   **Reason for Rejection:** Rejected by author: two deployments and two databases whose apps, members and binaries
    must stay in step, a proxy with a shared secret, and two URLs in every app. Moving the whole deployment to Docker
    (its own design) is one move instead of a permanent split.

### Alternative E: Keep provider credentials in `.env`, or as plain rows

*   **What:** `.env` follows the `RESEND_API_KEY` pattern (a secret in the environment, set by the CLI); plain rows
    follow the alert-target pattern (write-only through the API, plain text in the database).
*   **Reason for Rejection:** Rejected by author: `.env` needs one variable set per app and provider, and every change
    needs a restart. Plain rows expose an APNs key that can push to every user whenever the database file or one of
    the 5 copies made before migrations leaks. Encryption with a key that lives only in `.env` costs one module.

### Alternative F: Refuse silent pushes on NitroUI iOS, or allow them with a warning

*   **What:** refuse `silent` steps for NitroUI iOS installs until counting is fixed; or allow them and warn that they
    can roll back an update.
*   **Reason for Rejection:** Rejected by author: refusing leaves NitroUI iOS without background refresh and badge
    sync. Allowing them breaks AGENTS.md's "Rules that protect users": a silent-push campaign could roll back a healthy
    update on many phones. The shared store already supports uncounted loads, so the port is a loader change
    (section 8).

### Alternative G: Name the feature "Push" or "Messages"

*   **What:** `torq push` or `torq messages`, leaving today's alerts named "notifications".
*   **Reason for Rejection:** Rejected by author: "Push" misnames the inbox, which is not push. "Messages" collides with
    feedback threads (`feedback_messages`). Renaming the team alerts to "Alerts" gives each concept one word.

### Alternative H: Use Expo's push service as Torq's provider

*   **What:** the SDK gets an Expo push token and the server sends through `exp.host`; Expo holds the APNs and FCM
    credentials through EAS.
*   **Reason for Rejection:** Rejected by author: it saves no setup (The Problem, item 1), it sends every payload
    through Expo's servers, and NitroUI apps would need EAS credentials anyway.

### Alternative I: Keep using Knock (or OneSignal) and integrate with it

*   **What:** extend `knock.mdx`: Torq forwards release events to Knock, and teams use Knock's SDKs for push and inbox.
*   **Reason for Rejection:** Rejected by author: targeting by release would need Torq to copy every install's update
    and rollback state into Knock and keep it current, and the user list and history would leave the team's server
    (The Problem, item 2). Teams that prefer Knock keep the existing relay; this design does not remove it.

### Alternative J: Durable Objects, Cloudflare Workflows or Cloudflare Queues as the engine

*   **What:** one Durable Object per user (exact alarms, no races); or one Cloudflare Workflow per trigger (`step.sleep`,
    `step.do` with retries); or Queues for sends.
*   **Reason for Rejection:** Rejected by author together with Alternative A: notifications run on Docker only, where
    a SQLite table and a timer loop do the same work and the Bun test target can run it all.

### Alternative K: Run the engine in a separate thread

*   **What:** a Bun `Worker` thread runs the engine and the senders with its own SQLite connection.
*   **Reason for Rejection:** `bun:sqlite` is synchronous (`adapters/d1-sqlite.ts`), `batch()` takes a write lock with
    `transaction.immediate()`, and the connection waits up to 5 seconds for a lock (`busy_timeout = 5000`,
    `src/bun.ts`). Every launch writes; with a second writer, a launch write waiting on the engine's lock would stop the
    whole event loop. Kept as the fallback if Phase 0 shows that 10 ms slices slow launches: then the thread would be
    the only writer of notification tables, kept in a separate `notify.db`, at the cost of two files to back up and no
    transaction across them.

### Alternative L: Ship push first, the engine and inbox later

*   **What:** v1 is registration, a trigger API with idempotency and audiences, senders, category opt-outs, a log and
    erasure; workflows, digests, schedules, throttles, webhooks and the inbox follow as additive migrations.
*   **Reason for Rejection:** Rejected by author: the features teams compare against (Knock's digests, preferences and
    inbox) would arrive in a later release, while the first release already pays for the registration, credential and
    SDK work they build on. The review recorded the trade-off: L halves the first release's schema and PRs 5–8.

### Alternative M: A self-hosted open-source notification system next to Torq

*   **What:** run Novu (an open-source, Knock-like workflow engine with an inbox) or Gorush (a Go server that sends to
    APNs and FCM) beside Torq's container.
*   **Reason for Rejection:** Novu runs as several services with MongoDB and Redis; Gorush sends pushes but has no
    workflows, preferences or inbox. Either adds services and a database to a deployment that is one container with
    SQLite, and neither knows Torq's release data, so targeting by update would need the same copying as
    Alternative I.

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Bun's `node:http2` client misbehaves with APNs (stream limits, GOAWAY, reconnects) | iOS pushes stall or fail | Phase 0 spike against the APNs sandbox before PR 4; the sender caps streams at the peer's `MAX_CONCURRENT_STREAMS` and sends the first request alone (Bun issue #47959), reconnects on `GOAWAY`, and pings after an hour idle; Bun 1.4.5 is required (1.4.0 sends a junk header with sensitive headers); a fake HTTP/2 APNs server in tests allows 1 stream, then 100, and sends `GOAWAY`, 429 and 503 |
| Engine slices slow launch answers | Slower launches during large sends | A slice takes no new work after 6 ms, so with its COMMIT it stays near 10 ms; the WAL is checkpointed in a slice of its own (`PRAGMA wal_checkpoint(PASSIVE)` every 1,000 pages) and the spike reports the slowest slice; Phase 0 measures launch p95 during a 10,000-recipient send; Alternative K is the fallback |
| A leaked user key | Anyone can read that app's users' inboxes and bind installs to any user | Two unretired keys per app so a key is retired without downtime (`torq notify keys retire`); the docs say to keep the private key in the backend's secret store |
| A leaked `TORQ_SECRETS_KEY` together with the database | APNs and FCM credentials exposed | `.env` and the database are separate files; the server's backups copy only the database; the docs say to revoke the APNs key and FCM service account and upload new ones |
| `TORQ_SECRETS_KEY` lost or changed | Every credential unreadable | `notify_secrets_check` detects a wrong key at start; the server keeps serving updates, opens each unreadable credential's breaker (`credential_unreadable`) while the routes stay up, and an upload of the credentials makes them readable again and rewrites the check row; the docs say to back up `.env` separately |
| A revoked APNs key or FCM service account | A campaign fails | The sender's breaker holds deliveries until a new credential is uploaded (section 5) |
| One process holds every socket and timer | A restart drops sockets and delays runs | Runs live in SQLite and resume after restart; sockets reconnect with backoff and fall back to polling |
| Spam through the trigger API with a stolen `notifier` token | Pushes to all users | Only `notifier` tokens and members can send; audiences over 1,000 recipients need `confirm`; audience triggers write an audit row; tokens can be revoked in the console |
| Device token reuse after reinstall | A push to the wrong install | Unique `(provider, device_token)`: a new registration with the same token deletes the old install's row and unbinds its user |
| A crash during a send | A phone gets a push twice | At-least-once by design; collapse ids and Android tags make the repeat replace the first notification (section 5) |
| Template output too large for APNs (4 KB) or FCM (4 KB) | `undelivered` | `workflows check` renders samples and reports sizes; the engine cuts `body` to fit and logs `truncated` |
| The R9 port changes NitroUI iOS update safety | A crash in a background launch no longer rolls back | Same trade-off as React Native (react-native.md R9, approved); errors in uncounted loads are still reported as `js_error`; documented in `limitations.mdx` |
| An install on an SDK without the R9 port gets a silent push | A healthy update could roll back | The engine skips silent pushes to NitroUI iOS installs below the R9 release (section 5) |
| A template that loops or grows without end | One render blocks the event loop | `liquidjs` limits (`parseLimit`, `renderLimit`, `memoryLimit`, 100-item loops) are checked between steps, so the server also checks the output size after rendering and `workflows check` renders every template; a workflow version whose render fails 10 times in a row is deactivated with an audit row |
| Two push libraries in one Android app | Pushes go to the wrong service and are lost | `external` mode is chosen from the installed dependency; the SDK reports `push_conflict` when the app has more than one messaging service (section 7) |
| The launch rule counts a background scene connect | A silent push fails a healthy update in a React Native app | Section 8 narrows the scene term for both SDKs; PR 2's device check proves a real background launch on iOS 27 |
| The rename to Alerts breaks bookmarks and links | Dead links to the old docs page | A page at the old docs address links to the new one; the console's old `/settings/notifications` route redirects |

## Non-Functional Requirements

*   **Security.** Install routes take an install secret, except the first registration, which issues it; user routes
    take a user token; `/v1/launch` updates only release data for an install and changes no user binding.
    Credentials are encrypted at rest and never returned. User tokens are checked with `crypto.subtle.verify` (ES256).
    Webhooks go through the guarded fetch and are signed with HMAC-SHA256 like alert webhooks. Credentials, keys,
    workflow pushes, audience triggers, cancellations and erasures write audit rows.
*   **Privacy.** See Technical Plan, "Privacy". torq.md's Security requirement and dashboard.md's personal-data section
    are amended (owner approvals 1 and 2).
*   **Availability.** Notification work never fails a launch answer; launch answers keep a p95 under 50 ms during a
    10,000-recipient send (Goal 12, measured in Phase 0). If the engine throws, the error is logged, the slice's
    transaction rolls back, and the engine retries after 30 seconds while the server keeps serving updates.
*   **Performance.** Goal 12; on the Goal 12 container, an inbox read answers with a p95 under 100 ms for a recipient
    with 1,000 messages; a live socket gets a new inbox message within 2 seconds of its row being written.
*   **Cost.** No new paid service. Storage as in "Sizes, parity and cost".
*   **Compatibility.** An app that does not turn notifications on gets no permission prompt and no Firebase dependency
    (section 7, "Android, opt-in"). Every NitroUI iOS app gets the R9 counting change with the first SDK release after
    PR 2, whether or not it uses notifications.

## Additional Resources

*   Apple, "Sending notification requests to APNs":
    https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
*   Apple, "Establishing a token-based connection to APNs":
    https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns
*   Firebase, "FCM HTTP v1 API": https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages
*   Expo, "Push notifications setup" and "FAQ": https://docs.expo.dev/push-notifications/push-notifications-setup/,
    https://docs.expo.dev/push-notifications/faq/ (Expo's relay still needs the team's APNs key and FCM credentials;
    Expo Go has no push from SDK 53).
*   Cloudflare, "Workers limits" and "Queues pricing": https://developers.cloudflare.com/workers/platform/limits/,
    https://developers.cloudflare.com/queues/platform/pricing/
*   Knock documentation, read 2026-12-18 (https://docs.knock.app): workflows, batch, throttle, delay, schedules,
    cancellation, preferences, message statuses, push channels, enhanced security mode and outbound webhooks. Taken:
    workflows with conditions, batch with `render` and a first-item send, throttle, time-zone delays and schedules,
    cancellation keys, idempotency keys, two-axis message status, preferences with `required` workflows, signed user
    tokens, signed webhooks. Left out: tenants, environments, other channels, translations, audiences beyond Torq's
    own data.
*   `liquidjs` (MIT): https://liquidjs.com, its DoS guide (https://liquidjs.com/tutorials/dos) and options. 10.31.0 is
    the latest on 2026-12-18. Of its 18 advisories, GHSA-gf2q-c269-pqgc (critical remote code execution) was fixed in
    10.26.0 and the newest two in 10.27.2; GHSA-fwxr-j5w2-587m (`ownPropertyOnly` and inherited array indices) is only
    partly fixed in 10.31.0. PR 5 pins 10.31.0 exactly, in the server's `dependencies` and the CLI's `devDependencies`.
*   Bun issue #47959 ("node:http2 client ignores server SETTINGS_MAX_CONCURRENT_STREAMS → GOAWAY", open on
    2026-12-18). Bun 1.4.3 fixed `sensitiveHeaders` sending a literal `nodejs.http2.sensitiveheaders` header; 1.4.4
    fixed `Bun.serve` WebSocket bugs (close code on `stop(true)`, a reload leak, Safari with compression); 1.4.5
    (2026-11-19, the latest) is a security release.
*   Apple, "Handling notification responses from APNs" (status codes and reasons, `ExpiredToken` with `timestamp`),
    "Pushing background updates to your App" (priority 5, two or three an hour, the device keeps only the newest),
    "Establishing a token-based connection to APNs" (refresh between 20 and 60 minutes), TN3187 (iOS 27 requires the
    scene life cycle), and the news post of 17 February 2025 on team-scoped and topic-specific APNs keys
    (https://developer.apple.com/news/?id=wy4tb0uo).
*   Apple developer forums threads 856301 (a scene connected in a background push launch) and 796868 (no APNs token
    in macOS virtual machines, FB19629940); actions/runner-images#12747 (closed "not planned"); expo/expo#52878 (no
    scene during a background relaunch on iOS 27.2).
*   Firebase, "FCM error codes" (`FcmError` detail, 429 at least 60 s, 5xx at least 10 s), "Set Android message
    priority", "Migrate to Firebase Installation IDs" (firebase-messaging 25.1.0), and the firebase-messaging 26.0.3
    and BoM 35.3.0 release notes.
*   expo-notifications 58 source: `ExpoFirebaseMessagingService` priority −1, `getDevicePushTokenAsync`'s `{ type,
    data }`, and where a tap's payload lives on each platform. React Native Firebase's messaging service: priority 0.
*   NitroUI 0.6.1 source (`nitro-ui-runtime`, `nitro-networking`): the `nitro-ui.gradle` hook, no manifest merging,
    and a `WebSocket` with no close codes.
*   Phase 0 spike results go here once measured.

## Future Improvements

*   Preference conditions (Knock's `conditions` on categories and channels).
*   Translations per locale.
*   A console editor for workflows that writes the same JSON.
*   Web push and Huawei Push Kit.
*   Setting Firebase Installation IDs on by default, once expo-notifications and React Native Firebase support them.
*   FCM's `AndroidConfig` extensions (direct boot, bandwidth constraints) and APNs `relevance-score` for summaries.
*   A "wait for event" step (continue when the app reports an event, for example "cart still not checked out").
*   Feedback replies and announcements delivered by push.
*   Service tokens scoped to one app.
*   ~~Moving a live Cloudflare deployment to Docker without a new store build~~: done, `torq move` in 0.6.0
    (`move-to-docker.md`).
*   Notifications on Cloudflare, if Workers gain proven HTTP/2 to APNs and Durable Objects become worth adopting.
*   An inbox component for React Native, if teams ask for one (Open Question 2 chose hooks only for v1).

## Detailed Implementation Plan

Each pull request is one change, passes the "Every PR" checks in the Verification Plan, and adds a `CHANGELOG.md`
line. Docs change in the same pull request as the behaviour they describe. Branches follow `<area>/<topic>`. Paths are
relative to the repository root, except where a list says which package its paths are in.

**Keeping it unreleased until PR 10.** From PR 3 the server runs notifications whenever `TORQ_SECRETS_KEY` is valid
(`NOTIFY_ENABLED`), so the routes and `notifier` tokens can be tested. Nothing advertises it: `GET /v1/dash/me`
returns `deployment.features.notifications: false` whatever `NOTIFY_ENABLED` is, the console shows no notification
pages, and the user docs are written in `apps/docs/drafts/` (Create in PR 3), which the site does not build. The
`CHANGELOG.md` lines say "unreleased". PR 10 makes `me()` return `NOTIFY_ENABLED`, moves the drafts into
`apps/docs/content/docs/` and adds them to `meta.json`.

**The release goes out in two parts (owner, 2026-12-19).** `nitro-ui-torq`'s half of PR 9 builds on PR 2 and on
NitroUI's OTA provider release (0.7.0), which NitroUI's maintainers have not published yet. So the server, the CLI,
the shared core and `react-native-torq` release first: `torq notify setup` in a NitroUI project says notifications come
with the `nitro-ui-torq` release built on NitroUI 0.7.0, and the docs say the same. The shared core's notification files
are still copied into `nitro-ui-torq` (`bun run sync-core`), unused. `nitro-ui-torq`'s wiring, its `torq notify setup`
edits and the NitroUI push smoke build follow on top of PR 2 once NitroUI 0.7.0 is on npm (#277).

### PR 0: The design (`docs/notifications`)

*   `docs/designs/notifications.md` (Create).
*   `docs/designs/torq.md`, `docs/designs/dashboard.md`, `docs/designs/react-native.md` and `AGENTS.md` (Modify): an
    "Amended by notifications.md" line at the top of each section listed in "Sections of earlier designs this amends".
*   The pull request records the four owner approvals listed at the top of this document.

### Spike (not merged, before PR 4)

A Bun script in `scratch/notify-spike/` on the author's machine, run on Bun 1.4.5 (the release the server will
require), sends
1,000 pushes to the APNs sandbox through one `node:http2` session and 1,000 FCM messages to a test Firebase project.
It records the stream limit APNs advertises and whether Bun opens more streams than that before SETTINGS arrive. The machine's model is recorded with the
results. It needs an APNs `.p8` key for a test bundle id and a test service account; neither is committed. A second
run, in the Docker image with `docker run --cpus 2 --memory 4g`, adds a prototype engine loop with 10 ms slices that
writes 10,000 runs while a load generator sends 50 `POST /v1/launch` a second.

*   The measured APNs and FCM rates, in pushes a second, replace Goal 12's targets. N12's and N13's caps are half the
    rate at which errors start.
*   The launch p95 sets N9. At 50 ms or less, the engine stays on the main loop. Above 50 ms, this plan is revised for
    Alternative K and reviewed again before PR 4.
*   The numbers go into Additional Resources.
*   CI's Bun pin moves to 1.4.5 before PR 4 (plan, P3): 1.4.0 sends a junk header with sensitive headers.
*   A device half of the spike, on the author's phone and a local Apple silicon simulator (real APNs sandbox), checks
    two unknowns before PR 9: that `registerForRemoteNotifications` answers on an ARM64 simulator, and what scene
    activation state an iOS 27 background push launch reports (section 8).

### PR 1: Rename team notifications to Alerts (`alerts/rename`)

No change to the API, the database or devices. The console section, CLI help, audit copy and docs page are renamed to
Alerts, and the old console and docs addresses lead to the new ones.

*   `packages/torq-server` (Move): `src/notify/` → `src/alerts/` (`deliver.ts`, `email.ts`, `message.ts`, `url.ts`);
    `src/checks/notify.ts` → `src/checks/alerts.ts`; `test/console-notify.test.ts` → `test/console-alerts.test.ts`;
    `test/notify-helpers.ts` → `test/alerts-helpers.ts`.
*   `packages/torq-server` (Modify): imports in `src/checks/run.ts`, `src/dash-settings.ts`, `src/dash-targets.ts`,
    and in `test/console-alerts.test.ts`, `console-email.test.ts`, `console-feedback.test.ts`,
    `console-prune.test.ts`, `console-ramps-guard.test.ts`, `console-resend.test.ts`, `console-targets.test.ts`. The
    `NOTIFY_FETCH` binding becomes `ALERT_FETCH` in `src/env.ts`, `src/bun.ts` (binding and header comment),
    `src/dash-targets.ts` and `test/target.bun.ts` (the `delete env.NOTIFY_FETCH` line), so `NOTIFY_*` names belong to
    Notifications only.
*   `packages/torq-protocol/src/notifications.ts` → `alerts.ts` (Move) and `index.ts` (Modify). No exported name
    changes.
*   `packages/torq-dashboard` (Move): `src/routes/settings-notifications.tsx` → `settings-alerts.tsx`,
    `src/lib/notifications.ts` → `alerts.ts`, `src/lib/notifications.test.ts` → `alerts.test.ts`,
    `tests/notifications.spec.ts` → `alerts.spec.ts`, `tests/notifications-mock.ts` → `alerts-mock.ts`.
*   `packages/torq-dashboard` (Modify): `src/routes/settings.tsx`, `src/router.tsx` (`/settings/notifications`
    redirects to `/settings/alerts`), `src/copy.ts` (the section name, the audit sentences "notification target"
    become "alert target", and "Shown in the console and in notifications" becomes "… and in alerts"),
    `src/copy.test.ts`, `src/lib/audit.test.ts`, `src/lib/api.ts` (comment), `src/components/target-dialogs.tsx`,
    `tests/alerts.spec.ts` (headings and copy), `tests/feedback-settings.spec.ts` (Settings nav text),
    `tests/team.spec.ts` (the profile hint), `tests/screens.ts`, `playwright.config.ts`.
*   `packages/torq-dashboard/tests/__screenshots__/screens-{desktop,phone}/settings-notifications-*.png` (Delete). The
    `settings-*` baselines are regenerated with `bun run --cwd packages/torq-dashboard test:e2e:update`.
*   `packages/torq-cli` (Modify): `src/args.ts` and `src/commands/console.ts` help text.
*   `apps/docs` (Move): `content/docs/checks-and-notifications.mdx` → `checks-and-alerts.mdx`. (Modify):
    `content/docs/meta.json`, `knock.mdx`, `console.mdx`, `cli-reference.mdx`, `insights.mdx`, `guarded-rollouts.mdx`,
    `rollouts-and-rollbacks.mdx`, `limitations.mdx`, `self-hosting-docker.mdx`, `self-hosting-and-costs.mdx`. (Create):
    `app/docs/checks-and-notifications/page.tsx`. The site is a static export with `basePath: '/torq'` and
    `trailingSlash: true`, so `next.config` redirects do not apply: the page runs
    `location.replace('/torq/docs/checks-and-alerts/' + location.hash)`, with a `<meta http-equiv="refresh">` and a
    link for readers without JavaScript.
*   Tests: the moved suites pass with their imports and copy updated; a Playwright case in `tests/alerts.spec.ts`
    checks that `/settings/notifications` lands on `/settings/alerts`.

### PR 2: NitroUI iOS counts only launches that show a screen (`nitro-ui/launch-rule`)

A silent push (PR 4) can start a closed app in the background. NitroUI iOS counts that load as a launch attempt, so a
silent push could fail a healthy update. After this PR, NitroUI iOS counts only loads that show a screen, as
`react-native-torq` does (section 8).

Paths are in `packages/nitro-ui-torq/` unless stated. **Needs P4** (plan): NitroUI's loaders on NitroUI's
`OTABundleProvider`. The React Native part (the narrower scene term) does not need it and may land first.

*   `src/Torq.nitro.ts` (Modify): `markHealthy` and `reportFailure` return `boolean`, and the spec adds `static
    onCounted(callback: () => void): void`. `bun run specs` regenerates `nitrogen/generated`.
*   `ios/HybridTorq.swift` (Modify): `markHealthy` and `reportFailure` return `TorqRuntime.store?.… ?? false`.
    `onCounted` stores the callback on the `@MainActor` `TorqRuntime` and calls it at once if the store's launch is
    already counted, as React Native's `setCountedCallback` does.
*   `packages/torq-native-core/ios/TorqLaunchRule.swift` (Modify): `counts(foregroundScenes:applicationState:)`;
    callers count scenes whose `activationState` is `foregroundInactive` or `foregroundActive`. React Native's loader
    is updated to match, and the vectors add a scene connected in the background.
*   `ios/TorqBundleProvider.swift` (Modify, created by P4): `resolveBundle` calls `store.beginLaunch(counted: false)`;
    `notifyForegroundLaunch` calls `store.countLaunch()` and, only when that returns `true`, the stored callback.
    NitroUI calls it once per runtime boot, so a reload counts again, as a new load should.
*   `android/src/main/java/com/margelo/nitro/torq/HybridTorq.kt` (Modify): return the store's `Boolean` (`false`
    without a store); `onCounted` calls the callback at once, because every Android load is counted.
*   `src/updateRuntime.ts` (Modify): pass `onCounted` to the shared runtime when `typeof native.onCounted ===
    'function'`, so a JavaScript bundle on an older binary keeps today's behaviour.
*   `packages/torq-native-core/js/types.ts` (Modify): the comment that NitroUI returns nothing is removed. The shared
    `launch.ts` is unchanged.
*   `scripts/pack-smoke.ts` (Modify): `--background-push` adds `UIBackgroundModes: [remote-notification]` to the
    NitroUI app's `Info.plist`. `scripts/fixtures/silent-push.apns` (Create): `{ "aps": { "content-available": 1 } }`
    with the app's bundle id.
*   Docs: `apps/docs/content/docs/how-it-works.mdx`, `limitations.mdx`, `client-setup.mdx` (Modify): the iOS
    background-launch limitation is removed and the new rule described. `AGENTS.md` (Modify): "Rules that protect
    users" says the headless-launch rule covers both SDKs.
*   Tests: `test/updateRuntime.test.ts` (Create), with `mock.module('../src/Torq.nitro', …)` and `test/fakes.ts` as
    `test/reload.test.ts` does: when `markHealthy` returns `false` in an uncounted load, the update stays unconfirmed,
    and after `onCounted` fires the next window confirms it; when the native module has no `onCounted`, the first
    window confirms the update, as before.
*   `ios/TorqBundleProvider.swift` (Modify): logs `torq: load counted=false` at `resolveBundle` and `torq: load
    counted=true reason=foreground` at `notifyForegroundLaunch`, so a check can prove a background launch happened.
*   Device check (recorded in the PR), for NitroUI and React Native: build with `bun run smoke:pack -- --native ios
    --background-push` and an APNs sandbox key, publish an update and launch once so it is unconfirmed, terminate the
    app, then send a real silent push through the APNs sandbox (`scripts/send-apns.ts`, Create: a 40-line script that
    takes the `.p8` from `.torq/` and never prints it) to a phone or to a local Apple silicon simulator. Pass when
    the device log shows `counted=false` within 30 s and `attempts` in `state.json` is unchanged; the next normal
    launch counts it. Without the `counted=false` line the check has not run. `simctl push` is kept only as a quick
    local smoke, never as the proof.

### PR 3: Server foundation: installs, identity, credentials and permissions (`notifications/foundation`)

Paths are in `packages/torq-server/` unless stated.

*   `migrations/0021_notify.sql` (Create): every `notify_*` table and index in section 1, with a header comment naming
    this design, and `notifier_tokens (token_id TEXT PRIMARY KEY)`. Additive only, as dashboard.md requires: `tokens`
    is not rebuilt (see `src/tokens.ts` below).
*   `packages/torq-protocol/src/notify.ts` (Create) and `index.ts` (Modify): request and answer types for every route
    in section 9's route table, all named `Notify*` so `export *` does not clash with `alerts.ts`; `NotifyErrorCode`.
*   `src/notifications/errors.ts` (Create): `NOTIFY_ERRORS` (each code in the route table and its status) and
    `notifyError(code, message)`, which writes the same error envelope as `errorResponse`. They live here, not in
    `torq-protocol`'s `ERROR_CODES`, so `worker.js` does not grow.
*   `src/notifications/routes.ts` (Create): `handleNotify(request, env, db)`. It serves, in this PR, `POST
    /v1/notify/installs`, `POST` and `DELETE /v1/notify/identify`, and the backend and console routes for
    credentials, keys and installs. Console paths run `handleDash`'s checks in its order: origin and
    `requireBrowserRules` (`src/request-rules.ts`) for cookie requests, `authenticate` (`src/session.ts`), `can`
    (`src/permissions.ts`), `withCookies`. It maps `HttpError` and `ValidationError` to answers and wraps console
    answers with `withSecurityHeaders`. Limits use `createRateLimit` (`src/adapters/rate-limit-memory.ts`) and
    `limitKey` (`src/rate-limit.ts`).
*   `src/console.ts` (Modify): export `withSecurityHeaders`.
*   `src/notifications/installs.ts` (Create): register (secret from `randomToken`, stored as `sha256Url`, with the
    recovery rule in section 2), identify, sign-out; `onLaunch` puts the launch's values in an in-memory map capped at
    10,000 installs (oldest dropped) and does no I/O. Nothing reads the map until PR 4.
*   `src/notifications/user-token.ts` (Create): parses the JWT; finds the key by `kid`; checks the signature with
    `verifyManifest` (`torq-protocol/src/signing.ts`); allows 30 s of clock skew; refuses a token whose `exp - iat`
    is over 24 h.
*   `src/notifications/secrets.ts` (Create): parses `TORQ_SECRETS_KEY` (32 bytes in base64url, `fromBase64Url`);
    seals with AES-256-GCM, a random 12-byte IV and AAD `app_id:provider`; computes fingerprints; writes the
    `notify_secrets_check` row on first use and compares it at start (section 1).
*   `src/notifications/credentials.ts` (Create): upload (validates the `.p8` as a P-256 PKCS#8 key and the service
    account's `project_id`, `client_email`, `private_key`; an upload also rewrites `notify_secrets_check` under the
    current key), list (metadata, fingerprint, breaker state, `unreadable`), remove.
*   `src/notifications/keys.ts` (Create): user key add (`pemToDer`, stored as base64 SPKI, `kid = keyIdOf(spki)`),
    create is CLI-side, list, retire (two unretired at most).
*   `src/bun.ts` (Modify): `ServerConfig` gains `secretsKey?: string` and `notify?: { apnsOrigin?, fcmOrigin?,
    oauthUrl?, ca?, fetch? }` (production values by default; `fetch` defaults to the guarded fetch). `readConfig`
    reads `TORQ_SECRETS_KEY`: missing or not 32 bytes means notifications are off (one log line, every notification
    route answers `503 notifications_off`). A valid key with a mismatched check row keeps notifications on and logs
    that credentials must be uploaded again (section 5). `start()` passes its `Database` to `handleNotify`, matches
    `/v1/notify/` and `/v1/dash/notify/` before the device and console dispatch, and sets `NOTIFY_LAUNCH` and
    `NOTIFY_ENABLED`.
*   `src/env.ts` (Modify): `NOTIFY_LAUNCH?: (launch: LaunchRequest) => void` on `DeviceEnv`; `NOTIFY_ENABLED?: true` on
    `ConsoleEnv`.
*   `src/launch.ts` (Modify): `try { env.NOTIFY_LAUNCH?.(req) } catch {}` with the parsed `req`, on every `200`
    answer.
*   `src/permissions.ts` (Modify): `Row.service` becomes `services: readonly ServiceRole[]` with `ServiceRole =
    'viewer' | 'releaser' | 'notifier'`; `allows()` checks membership; `Principal` gains `notifier`; existing rows are
    rewritten to the same meaning; the five `notify.*` rows in section 9 join `PERMISSIONS` only.
*   `src/tokens.ts` (Modify): `authenticateToken` left-joins `notifier_tokens`; a `svc` token found there acts as
    `notifier`, whatever its `role` column says (stored as `viewer`, which the `CHECK` allows). `src/dash-tokens.ts`
    (Modify): creating a `notifier` token writes both rows in one batch; without `NOTIFY_ENABLED` it answers `400
    notifications_off`. The docs say to revoke `notifier` tokens before downgrading Torq, because older code would
    treat them as viewers.
*   `packages/torq-protocol/src/console.ts` (Modify): `DashToken.role` and `CreateTokenRequest.role` gain `notifier`;
    `MeResponse.deployment.features?: { notifications: boolean }`.
*   `src/dash.ts` (Modify): `me()` returns `deployment.features.notifications: false`.
*   `packages/torq-dashboard` (Modify): `src/copy.ts` (a `notifier` label in both role maps),
    `src/routes/settings-tokens.tsx`, `src/components/token-dialogs.tsx` (`ROLES` typed
    `NonNullable<DashToken['role']>[]`, still `['viewer', 'releaser']`), so the widened type compiles.
*   `packages/torq-server/scripts/size-check.ts` (Modify): `notify_` and `notifications/` must appear in neither
    `worker.js` nor `console.js`. The PR measures `worker.js` before and after (the `NOTIFY_LAUNCH` call and the
    permission rows' new shape), sets the budget to the new size, and says what the bytes are for in the comment, as
    the existing comment does.
*   `packages/torq-cli/src/docker.ts` (Modify): `TORQ_SECRETS_KEY` joins `MANAGED` and `EnvInput`;
    `packages/torq-cli/src/commands/deploy-docker.ts` (Modify): writes `randomBytes(32).toString('base64url')` to
    `.env` when it has no key and never replaces it.
*   `packages/torq-cli/src/commands/notify.ts` (Create); `src/args.ts`, `src/cli.ts`, `src/api.ts` (Modify): `torq
    notify credentials`, `keys` (including `keys create`) and `installs`, as in the CLI table below, with a
    `NotifyApi` class over the route table's paths.
*   Docs: `apps/docs/drafts/notifications.mdx` (Create): setup, credentials, user keys, the `notifier` role, backing up
    `.env`, the Docker requirement, the CLI commands. `apps/docs/content/docs/self-hosting-docker.mdx` and
    `self-hosting-and-costs.mdx` ("Running under Bun") (Modify): `TORQ_SECRETS_KEY` is written by `torq deploy` and is
    reserved for a feature that is not released yet.
*   Tests, in `packages/torq-server/test-bun/notifications/` (Create) unless stated:
    *   `helpers.ts` (Create): starts a server with `secretsKey`, the `notify` origins pointed at the fakes, a
        self-signed certificate from `test-bun/notifications/fixtures/` (Create) as `ca`, and a plain `fetch`.
    *   `installs.test.ts` (Create): the first registration returns a secret; a second registration without a secret
        gets a new secret while `secret_used_at` is empty, and `401 install_secret` once it is set; a wrong secret is
        refused; a device token registered under a new install id deletes the old row and unbinds its user; the 6th
        registration in a minute from one install answers 429.
    *   `user-token.test.ts` (Create): a token 25 s past `exp` is accepted and one 35 s past is refused
        (`user_token_expired`); a bad signature is `user_token_invalid`; a wrong `aud`, a retired `kid` and a 25-hour
        lifetime are refused; identify with a second user's token rebinds the install; sign-out unbinds it.
    *   `secrets.test.ts` (Create): seal then open returns the input; a server started with another valid key keeps
        notifications on, lists its credentials as `unreadable`, and after a new upload the check row matches; a
        server with a 16-byte key answers `503 notifications_off`; the credential upload, list and remove answers, and
        the error answers for a bad upload, do not contain the `.p8` text or `private_key`.
    *   `credentials.test.ts` (Create): a P-384 `.p8` and a service account without `private_key` answer `400
        invalid_credential`; a third user key answers `409 too_many_keys`; a retired key's tokens are refused.
    *   `console-routes.test.ts` (Create): a `/v1/dash/notify/` `PUT` without the browser rules' header is refused;
        console answers carry the CSP header and `cache-control: no-store`.
    *   `test/console-session.test.ts` (Modify): the GRID gains the `notify.*` rows and a `notifier` service column; a
        `notifier` token is refused `read`, `release.act`, `release.upload` and `token.self`; a `releaser` token is
        refused `notify.send`; creating a `notifier` token without `NOTIFY_ENABLED` answers `400 notifications_off`.
    *   `test/migrations.test.ts` (Modify): 0021 applies on D1 and on Bun and changes no existing table.
    *   `test/launch.test.ts` (Modify): a throwing `NOTIFY_LAUNCH` does not change the launch answer.
    *   `packages/torq-cli/test/docker.test.ts` (Modify): `.env` gets a 43-character key once and keeps it on a second
        deploy. `packages/torq-cli/test/notify.test.ts` (Create): `credentials`, `keys create` (writes the PEM with
        mode 0600 and prints the `kid`) and `installs` call the right routes with a fake server.

### PR 4: Engine, senders and a first push (`notifications/senders`)

Paths are in `packages/torq-server/` unless stated. PR 4 writes no `notify_events`; PR 8 adds them.

*   `src/notifications/engine.ts` (Create): the slice loop on the main event loop (section 5) under the transaction
    rule; wake-ups; crash recovery of `running` runs and `sending` deliveries; the `push` step; message and delivery
    rows; the `NOTIFY_LAUNCH` flush (changed installs, `notify_install_failures`, `last_launch_day`); the in-memory
    queue of provider answers.
*   `src/notifications/apns.ts` (Create): the provider JWT (ES256, replaced after 50 minutes, never within 20 minutes
    on one session); one `node:http2` session per credential and environment to `notify.apnsOrigin`; the first
    request alone, then streams capped at the peer's limit; reconnect on `GOAWAY`; a PING after an hour idle; the
    answer mapping in section 5.
*   `src/notifications/fcm.ts` (Create): the OAuth token from the service account (RS256 JWT bearer grant to
    `notify.oauthUrl`), refreshed on 401; sends to `notify.fcmOrigin`; the answer mapping, which
    reads `errorCode` from the `google.firebase.fcm.v1.FcmError` detail; a 400 `INVALID_ARGUMENT` counts as a bad
    token only when its `google.rpc.BadRequest` field violation is `message.token` or `message.fid`; the target field
    is `fid` for an FID and `token` otherwise.
*   `src/notifications/senders.ts` (Create): per-credential queues and concurrency caps, per-delivery retries, a
    sender pause for `Retry-After`, the breaker, device-token removal, and `credential_unreadable` when a credential
    fails to decrypt (the breaker opens with that reason).
*   `src/notifications/payload.ts` (Create): APNs and FCM payloads with the message id as collapse id and tag; silent
    pushes; trims the body so the payload fits in 4 KB; `MIN_SILENT_NITRO_IOS = '0.5.0'`, the first `nitro-ui-torq`
    release that includes PR 2. The owner's release of PR 2 is checked against this constant (RELEASING.md gains the
    line in this PR).
*   Breaker alert, a check item of kind `push_credential`:
    *   `src/notifications/credentials.ts` and `senders.ts` (Modify): when a breaker opens, insert the item with the
        same statement `src/checks/lifecycle.ts` uses for a new item (per-app `number`, fingerprint
        `push_credential:<app>:<provider>`, severity `alert`, title "The <APNs|FCM> credential for <app> is refused",
        actor `notify:breaker`); an upload of that credential resolves it with actor `member:<id>` or `token:<id>`.
    *   `src/checks/run.ts` (Modify): `ITEMS_SQL` skips `kind IN ('feedback', 'push_credential')`, so check runs never
        count it clean or resolve it. The next check run still sends it through the alert outbox.
    *   `packages/torq-protocol/src/console.ts` (`ItemKind`), `src/dash-items.ts` (`KINDS`), `src/alerts/message.ts`
        (its text), `packages/torq-dashboard/src/copy.ts`, `src/routes/inbox-detail.tsx`, `src/lib/items.ts` (close
        hint "Upload the credential to close this") (Modify).
*   `src/notifications/routes.ts` (Modify): `POST /v1/notify/apps/:appId/test`; `POST /v1/notify/opened`.
*   `src/bun.ts` (Modify): `start()` creates the engine with its `Database` and an injectable `now`, starts it after
    `Bun.serve` listens, and exposes `RunningServer.engine?: { slice(now?: Date): Promise<void> }` (absent with
    notifications off; with `timer: false` it never runs on its own). `stop()` stops the engine and awaits its slice,
    closes HTTP/2 sessions, waits for HTTP requests to finish, flushes the launch map, then closes the database.
*   `packages/torq-cli/src/commands/notify.ts` (Modify): `torq notify test`.
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): sending a test push, broken credentials.
*   Tests, in `packages/torq-server/test-bun/notifications/`:
    *   `fake-apns.ts` and `fake-fcm.ts` (Create): local HTTP/2 and HTTPS servers with scripted answers, using the
        fixture certificate.
    *   `senders.test.ts` (Create): a 410 deletes the device token and ends `bounced`, but a 410 whose `timestamp` is
        older than the install's registration keeps it; an FCM 429 with `Retry-After: 5` pauses the sender 5 s (60 s
        without the header); the fake APNs server that allows 1 stream until the first answer, then 100, never sees
        more open streams than it allows; `ExpiredProviderToken` and FCM 401 make one new token and one retry;
        `InvalidProviderToken` opens the breaker and a `push_credential` item, two `runScheduled` check runs leave the
        item open, and an upload closes the breaker and resolves the item; `GOAWAY` reconnects and the in-flight
        deliveries are retried once; an FCM 400 whose `BadRequest` field is `message.token` is `bounced`, one naming another field or with no detail
        is `undelivered` and keeps the token; an APNs 503 is retried after 15 minutes, not sooner; an FCM 429 with a
        per-device `QuotaFailure` delays only that delivery; a delivery older
        than its `ttl` behind an open breaker ends `undelivered` (`credential_broken`).
    *   `payload.test.ts` (Create): a 5 KB body is trimmed to fit and logged `truncated`; a silent push has
        `apns-push-type: background` and priority 5; a silent push to NitroUI iOS `0.4.9` is skipped `sdk_too_old` and
        to `0.5.0` is sent; a third silent push to one install within an hour is skipped `silent_rate`; a visible FCM
        push is a notification message with high priority and a silent one is data only with normal priority.
    *   `engine.test.ts` (Create): a crash after the `sending` commit sends again with the same collapse id; a crash
        before it sends once; a slice stops within its budget plus one run.
    *   `launch-hook.test.ts` (Create): a launch writes nothing; the next slice writes a changed install and not an
        unchanged one; the launch answer is the same with and without the hook.
    *   `opened.test.ts` (Create): `opened` sets `interacted_at` once; a message of another recipient answers `404
        message`.
    *   `bench.ts` (Create, not in `bun run test`): `bun test-bun/notifications/bench.ts`, run in `packages/torq-server`
        inside `docker run --cpus 2 --memory 4g`, with the fakes; 50 launches a second, 30 s of warm-up, then 10,000
        timed launches during a 10,000-recipient send; prints the p95.

### PR 5: Workflows, triggers, audiences, preferences and templates (`notifications/workflows`)

Paths are in `packages/torq-server/` unless stated.

*   `packages/torq-protocol/src/workflow.ts` (Create): workflow types and a hand-written validator in the style of
    `guards.ts`. `packages/torq-protocol/src/workflow.schema.json` (Create): a hand-written JSON Schema for editors.
    The CLI build copies it to `dist/workflow.schema.json`, and `torq notify workflows check` prints its path.
*   `src/notifications/workflows.ts` (Create): versions, heads, activate and deactivate; templates parsed once per
    version and cached.
*   `src/notifications/trigger.ts` (Create): recipients and install sets (section 4), idempotency (a key older than
    24 hours is taken over), run creation for explicit recipients, user properties (at most 4 KB).
*   `src/notifications/audience.ts` (Create): resolution in engine slices in two passes: count (a cursor over
    `notify_installs`, `resolve_phase = 'count'`), then the `confirm` check, then writing runs from the cursor
    (`resolve_phase = 'write'`).
*   `src/notifications/steps.ts` (Create): `delay`, `throttle`, `branch`, conditions (including `version_at_least`),
    `refs`, the step log.
*   `src/notifications/preferences.ts` (Create): storage and the evaluation in section 5.
*   `src/notifications/templates.ts` (Create): `liquidjs` with N15's options (no file reads, throwing `include`,
    `render` and `layout` tags, the three limits, the capped `for` tag, an output check), strict variables and
    output caps; fields without `recipient.*` or `install.*` render once per trigger.
*   `src/notifications/engine.ts` (Modify): dispatches `delay`, `throttle` and `branch`; resolves audiences.
*   `src/notifications/routes.ts` (Modify): `POST …/workflows/:key/trigger`, `GET …/triggers/:id`, `POST
    …/audience/count`, `GET …/workflows`, `GET` and `PUT …/workflows/:key`, `POST …/workflows/:key/activate` and
    `…/deactivate`, `PUT …/users/:userId`, `GET` and `PUT /v1/notify/preferences`.
*   `packages/torq-server/package.json` and `packages/torq-cli/package.json` (Modify): `liquidjs` at one exact version, 10.31.0 or later,
    version, recorded in Additional Resources when the PR lands; in the server's dependencies (bundled into `bun.js`
    only) and the CLI's devDependencies (bundled into the CLI for `workflows check`). `bun.lock` (Modify).
*   `packages/torq-cli/src/commands/notify.ts`, `src/args.ts` (Modify): `workflows check|push|list|activate|deactivate`, `send`
    (shows the audience count and asks for confirmation when it is over 1,000; `--yes` skips the question).
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): workflows, steps, conditions, templates, triggers,
    audiences, preferences. `apps/docs/drafts/notifications-reference.mdx` (Create): the workflow format.
*   Tests, in `packages/torq-server/test-bun/notifications/` (all Create):
    *   `workflows.test.ts`: pushing changed content adds version 2; pushing the same content again adds none; an
        invalid definition answers `400 invalid_workflow` with the errors; a trigger on a deactivated workflow answers
        `409 workflow_inactive`.
    *   `trigger.test.ts`: a repeated key and body replays with `Idempotent-Replayed: true`; the same key with another
        body answers 409; a key older than 24 hours starts a new trigger; an `install` recipient with a user pushes to
        that install only; unknown users are counted; no trigger row contains a recipient id; 5 KB of user properties
        answers 400.
    *   `audience.test.ts`: `rolledBack: U` selects only installs that reported U as failed; a binary range excludes
        installs outside it; a user with two matched phones gets one run; a count over 1,000 with no `confirm`, or one
        that grew by more than 10%, ends `refused`; a restart in the middle of resolution continues from the cursor.
    *   `steps.test.ts`: a `window` delay waits for the next 09:00 in the recipient's zone and skips a nonexistent DST
        minute; a throttle of 1 in 1 hour lets the first run through and ends the second `throttled`; with no matching
        branch, the default runs; `version_at_least: 1.4.0` holds for `1.10.0`.
    *   `preferences.test.ts`: a `false` on the category, the workflow, the channel, the channel in the category, and
        the channel in the workflow each skips with `preference`; a `required` workflow is sent anyway.
    *   `templates.test.ts`: `{% include %}` and `{% render %}` fail; `check` refuses an unknown variable; a second
        trigger reuses the parsed template.
    *   `packages/torq-protocol/test/workflow.test.ts`: each fixture in `test/fixtures/workflows/` is accepted or
        refused the same way by the validator and by the JSON Schema.
    *   `packages/torq-cli/test/notify.test.ts` (Modify): `workflows check` on a bad file exits non-zero and names the
        field; `send` over 1,000 asks before sending.

### PR 6: Digests, cancellation and schedules (`notifications/batch`)

Paths are in `packages/torq-server/` unless stated.

*   `src/notifications/batch.ts` (Create): the batch step in section 5: the first run opens and owns the batch, later
    runs join it and exit, the owner sends when the window ends or `maxItems` is reached, plus `sendFirst`, `render`,
    `empty_batch`, and removal of a cancelled run's activity.
*   `src/notifications/schedules.ts` (Create): create, list, delete, and expansion into one run per recipient at their
    local time.
*   `src/notifications/engine.ts` (Modify): dispatches `batch`; runs due schedules.
*   `src/notifications/routes.ts` (Modify): `POST …/workflows/:key/cancel`, `POST` and `GET …/schedules`, `DELETE
    …/schedules/:id`.
*   `packages/torq-cli/src/commands/notify.ts`, `src/args.ts` (Modify): `cancel`, `schedules`.
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): digests, cancellation and schedules.
*   Tests, in `packages/torq-server/test-bun/notifications/` (Create):
    *   `batch.test.ts`: CUJ 3 gives two pushes and nine `batched` runs; without `sendFirst`, one push with ten
        activities; cancelling a joined run removes only its activity; cancelling the only joiner after a `sendFirst`
        send ends the owner `empty_batch`.
    *   `schedules.test.ts`: a daily 09:00 schedule fires at 09:00 local time for recipients in two zones, before and
        after a DST change; deleting it stops further runs.

### PR 7: The notification inbox (`notifications/inbox`)

Paths are in `packages/torq-server/` unless stated.

*   `src/notifications/inbox.ts` (Create): the `inbox` step, reads, status changes, badge counts.
*   `src/notifications/sockets.ts` (Create): tickets, Bun WebSocket handlers, topics, caps, 30-second `ping` frames.
    The ticket route answers `429` with `Retry-After` over a cap; the SDK then polls.
*   `src/notifications/engine.ts` (Modify): dispatches `inbox`; publishes new messages.
*   `src/notifications/routes.ts` (Modify): `GET /v1/notify/inbox`, `POST /v1/notify/inbox/status`, `POST
    /v1/notify/inbox/ticket`.
*   `src/bun.ts` (Modify): `Bun.serve` gains `websocket` handlers (`idleTimeout: 120`, `sendPings: false`, `perMessageDeflate: false`). Its
    `fetch` handles `/v1/notify/inbox/socket` before `handle()`, because `server.upgrade` returns `false` for a rebuilt
    request: it checks the ticket and calls `server.upgrade(request, { data: { appId, recipient } })` on the original. The engine receives `server.publish` after `Bun.serve` returns. `stop()` closes sockets before
    the database.
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): the notification inbox and live updates.
*   Tests, in `packages/torq-server/test-bun/notifications/` (Create), connecting a real `WebSocket` to the test
    server's port:
    *   `inbox.test.ts`: a user's inbox and an unbound install's inbox are separate; an install moved to another user
        cannot read the first user's messages; the badge counts an inbox message written earlier in the same run.
    *   `sockets.test.ts`: a ticket works once and expires after 60 s; a new message reaches an open socket within 2 s;
        a read on one socket sends a `status` frame to the recipient's other socket; a sixth ticket for a recipient with
        five open sockets answers `429` with `Retry-After`; a socket left with no client frames stays open past 120 s
        because of the pings.

### PR 8: Webhooks, log, retention and erasure (`notifications/ops`)

Paths are in `packages/torq-server/` unless stated.

*   `src/notifications/events.ts` (Create): `recordEvent(tx, type, message)` writes one `notify_events` row per
    enabled webhook that wants the type, inside the caller's transaction. Call sites (Modify): `senders.ts`
    (`message.sent`, `message.undelivered`, `message.bounced`), `engine.ts` (`message.skipped`, `run.completed`,
    `run.failed`), `inbox.ts` (`message.seen`, `message.read`, `message.archived`), `routes.ts` (`message.interacted`
    from `opened` and from inbox status).
*   `src/notifications/webhooks.ts` (Create): targets (the URL checked with `checkTargetUrl` from
    `src/alerts/url.ts`, which answers `400 invalid_request`) and the sender: engine slices send up to 50 events with
    at most 10 in flight through `notify.fetch` (the guarded fetch by default), signed with `signature()` from
    `src/alerts/deliver.ts`, retried with `RETRY_AFTER_MINUTES` and `MAX_ATTEMPTS` from `src/checks/alerts.ts`.
*   `src/notifications/retention.ts` (Create): once the UTC day changes, slices delete expired rows 500 at a time
    (N20). `src/checks/prune.ts` is unchanged.
*   `src/notifications/erase.ts` (Create): deletes the rows section 10 lists, in one transaction under the transaction
    rule, and writes the hashed audit row.
*   `src/notifications/engine.ts` (Modify): runs the webhook sender and retention in slices.
*   `src/notifications/routes.ts` (Modify): `GET …/messages`, `GET …/runs/:id`, `DELETE …/users/:userId`, `DELETE
    …/installs/:installId`, and the webhook routes.
*   `packages/torq-cli/src/commands/notify.ts`, `src/args.ts` (Modify): `log`, `erase`, `webhooks`.
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): webhooks, the log, retention, erasure and what database copies
    keep, and what the database now holds and the disk it needs.
*   Tests, in `packages/torq-server/test-bun/notifications/` (Create):
    *   `webhooks.test.ts`: a URL on a private address is refused at creation; a delivered event's signature verifies
        with `signature()`; a failing target is retried on the alert schedule; a bounce writes one `message.bounced`
        event per subscribed webhook.
    *   `retention.test.ts`: after the day changes and slices run, push messages and runs older than 30 days and inbox
        messages older than 90 days are gone and newer ones remain; no slice deletes more than 500 rows.
    *   `erase.test.ts`: for a user with two installs, runs, a batch, a throttle, a schedule and events, no row in the
        tables section 10 lists names them afterwards; another user's open batch no longer holds their activity; the
        audit row holds the hash.

### PR 9: Device SDKs (`sdk/notifications`)

**Native interface.** Both SDKs gain the same methods: static in NitroUI's `Torq.nitro.ts`, instance methods in
React Native's `src/specs/Torq.nitro.ts`. JSON shapes are typed in `packages/torq-native-core/js/types.ts`.

| Method | Returns | Meaning |
| --- | --- | --- |
| `notificationPermission()` | `string` | `granted`, `denied`, `provisional` or `undetermined` |
| `requestNotificationPermission(provisional: boolean)` | `Promise<string>` | asks the system once, then answers as above |
| `registerForPush()` | `Promise<string>` | JSON `PushToken` `{ provider, kind, token, apnsEnvironment? }` (`kind` is `token` or `fid`), or `''` when Firebase is not in the build |
| `addOnPushTokenListener(callback: (json: string) => void)` | `() => void` | a new `PushToken` after a provider change |
| `setInstallSecret(secret: string)` | `void` | stores it in `state.json`; `getState()` returns it |
| `addOnPushReceivedListener(callback: (json: string) => void)` | `() => void` | `PushMessage` `{ messageId, title, body, url, data, silent }` while the app is open |
| `addOnPushOpenedListener(callback: (json: string) => void)` | `() => void` | the same shape for a tap; taps before a listener is added are queued and delivered to it. Listeners are dropped when the JavaScript runtime reloads |

In React Native's `external` mode the JavaScript does not call `registerForPush` or the listeners.

Native hooks this PR adds, as section 7 describes: iOS `TorqNotifications.install()` (delegate chaining, foreign
pushes forwarded, the token and background-fetch callbacks, registration on every launch, `apnsEnvironment` from the
provisioning profile); Android `TorqNotifications.handle` and `newToken` for apps with their own messaging service, the
`push_conflict` check, channels at process start, the permission launcher in `TorqInitializer` (NitroUI) and through
`PermissionAwareActivity`, and taps read from intent extras.

*   `packages/torq-native-core` (Create, then copied by `sync-core`):
    *   `ios/TorqNotifications.swift`, `ios/TorqPushPayload.swift` → `packages/nitro-ui-torq/ios/` and
        `packages/react-native-torq/ios/loader/core/`. NitroUI compiles Swift with C++ interop, where the SDK imports
        `UNNotificationPresentationOptions` and `PropertyListSerialization.ReadOptions` as `Int` (#308 took the files out
        of nitro-ui-torq for that), so the file compiles in both modes: it reads the provisioning profile with
        `PropertyListDecoder`, and its `willPresent` is an `@objc(userNotificationCenter:willPresentNotification:withCompletionHandler:)`
        method that takes the options as a `UInt`. It lives in a base class (`TorqNotificationsBase`) that does not
        declare the protocol, because Swift refuses such a method in the class that does. The system finds it by
        selector at run time, and the delegate chained before Torq's is called by the same selector. The selector is the SDK's (`willPresentNotification`, not the Swift
        label `willPresent`), and a test compares it with the protocol's.
    *   `android/TorqNotifications.kt` (permission, taps, the `PushToken` registry), `android/TorqPushPayload.kt` (pure
        parsing and the ring of the last 200 message ids) → each SDK's `src/main` Kotlin folder. Neither references a
        Firebase class.
    *   `android/notifications/TorqMessagingService.kt` (records silent and foreground pushes, never displays one;
        `onNewToken` and `onRegistered` into the registry) and `android/notifications/TorqFirebaseBridge.kt` (gets the
        token, or the FID when the app set `firebase_messaging_installation_id_enabled`) →
        `packages/nitro-ui-torq/android/src/notifications/java/com/margelo/nitro/torq/` and
        `packages/react-native-torq/android/src/notifications/java/com/margelo/nitro/torq/reactnative/`.
        `TorqNotifications` finds the bridge with `Class.forName`; without it, `registerForPush` answers `''`. A
        `-keep` rule for the bridge ships in `src/notifications/proguard-rules.pro`.
    *   `js/notifications.ts`: registration with the recovery rule, `identify` with `getUserToken`, the inbox client
        (a socket through the adapter in section 6, polling when none is available and after a `429` ticket answer), preferences, the
        JavaScript dedup ring, `useTorqInbox`, `useTorqPreferences`, `useTorqNotificationPermission`.
*   `packages/torq-native-core/ios/TorqStore.swift`, `android/TorqStore.kt` (Modify): `installSecret` in
    `state.json`. `tests/vectors/generate-notifications.ts` (Create) writes `tests/vectors/notifications.json`
    (payloads to parse, ring cases).
*   `scripts/sync-core.ts` (Modify): rows for each new file as listed above; the Kotlin rows rewrite the package line
    as the existing rows do.
*   NitroUI, in `packages/nitro-ui-torq/` (Modify): `src/Torq.nitro.ts` (the methods above; `bun run specs`),
    `ios/HybridTorq.swift`, `android/src/main/java/com/margelo/nitro/torq/HybridTorq.kt`, `src/index.ts`
    (`Torq.notifications`, hooks), `android/nitro-ui.gradle` (adds the source folder, the `-keep` rule and
    `firebase-messaging` when `torqNotifications=true`), `android/.../TorqInitializer.kt` (permission launcher, tap
    extras). (Create): `src/TorqInbox.tsx`, `src/socket.ts` (the `nitro-networking` adapter),
    `android/src/notifications/proguard-rules.pro`.
*   React Native, in `packages/react-native-torq/` (Modify): `src/specs/Torq.nitro.ts`, `ios/HybridTorq.swift`,
    `android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt`, `src/index.ts` (both modes,
    `setDeviceToken`, `opened`), `android/build.gradle`: when `torqNotifications == 'true'`, add
    `src/notifications/java` to the main source set, set `sourceSets.main.manifest.srcFile` to
    `src/notifications/AndroidManifest.xml` (Create: the main manifest plus the service entry), add
    `consumerProguardFiles 'src/notifications/proguard-rules.pro'` (Create), and add
    `com.google.firebase:firebase-messaging` at the version in the `torqFirebaseMessagingVersion` Gradle property,
    whose default is set in this PR and recorded in Additional Resources.
*   `packages/react-native-torq/plugin/src/withTorq.ts` (Modify): in `torq` mode, the `aps-environment` entitlement,
    the background mode, the app-delegate subscriber, the default channel meta-data and the `torqNotifications`
    property. It adds no Google services plugin (prebuild does that from `android.googleServicesFile`). `external`
    mode when `expo-notifications` or `@react-native-firebase/messaging` is installed, whatever the `plugins` list
    says; `android/build.gradle` makes the same choice from the Gradle projects present.
*   `packages/torq-cli/src/native-blocks.ts` (Modify): for NitroUI, the Info.plist, entitlement and AppDelegate lines,
    the `torqNotifications=true` Gradle property, the Google services plugin, and the service entry for the app's
    manifest (NitroUI merges no module manifests).
*   `packages/torq-cli/src/commands/notify.ts`, `src/args.ts` (Modify): `torq notify setup`, which prints those lines.
*   `scripts/pack-smoke.ts` (Modify): `--notifications` turns push on for the app's framework: for React Native it sets
    `torqNotifications=true`; for NitroUI it appends `native-blocks.ts`'s Gradle lines; both add the Google services
    plugin and a stub `google-services.json` whose package name is the app's id. `--expo-notifications` adds
    `expo-notifications` to the Expo app. After an Android Release build, it runs `dexdump` from the Android build tools
    on the APK's `classes*.dex` and fails if `Lcom/google/firebase/messaging` appears without `--notifications`, or
    is missing with it.
*   `.github/workflows/ci.yml` (Modify): `native` runs NitroUI Android with and without `--notifications` and iOS;
    `rn-smoke` adds React Native Android with `--notifications`; `rn-ios` runs as today; `rn-expo-builds` adds
    `--expo-notifications` to each Expo build.
*   Docs: `apps/docs/drafts/notifications.mdx` (Modify): app setup for both SDKs and both React Native modes;
    `apps/docs/content/docs/client-setup.mdx` and `react-native.mdx` (Modify): one line each that push setup is
    coming, removed in PR 10.
*   Tests:
    *   `packages/torq-native-core/tests/swift/Tests/NotificationsTests.swift` and
        `tests/kotlin/src/test/kotlin/NotificationsTests.kt` (Create): every case in `notifications.json` parses to the
        same `PushMessage`; the ring drops a repeated id and forgets the 201st oldest; `installSecret` survives a
        save and load.
    *   `packages/react-native-torq/tests/kotlin` (Modify): the two manifests differ only by the service entry.
    *   `packages/torq-native-core/js/notifications.test.ts` (Create): the secret is read from state and sent; a `401
        user_token_expired` calls `getUserToken` once and retries; with no socket the inbox polls every 60 s; a `429`
        ticket answer switches to polling and asks again after `Retry-After`; 75 s with no frame reconnects; listeners
        are dropped on a runtime reload and queued taps reach the next one; the inbox module is imported by
        `index.ts` whether or not the app uses it; a repeated message id is handled once; the hooks re-render on a `status`
        frame.
    *   `packages/react-native-torq/test/plugin.test.ts` (Modify): `torq` mode writes the entitlement, background mode
        and Gradle property, and no Google services plugin; with `expo-notifications` installed but not in
        `plugins`, it chooses `external` mode.
    *   `packages/torq-cli/test/native-blocks.test.ts` (Modify): the NitroUI lines include the Gradle property, the
        service entry and the AppDelegate lines.
    *   `packages/torq-native-core/tests/swift`: the delegate forwards a push without `torq.m` to the chained
        delegate and calls the background-fetch completion within 25 s; `apnsEnvironment` reads `development` and
        `production` from fixture provisioning profiles and `production` with none.
    *   The smoke builds and device checks are in the Verification Plan.

### PR 10: Console pages, and releasing the feature (`console/notifications`)

*   `packages/torq-dashboard` (Create): `src/routes/notifications.tsx` (`/notifications`, the Workflows tab),
    `notifications-workflow.tsx` (`/notifications/workflows/:key`), `notifications-messages.tsx`
    (`/notifications/messages`), `notifications-message.tsx` (`/notifications/messages/:id`),
    `notifications-installs.tsx` (`/notifications/installs`, with an Erase button shown to owners that calls `DELETE
    …/installs/:installId` or `…/users/:userId`), `notifications-send.tsx` (`/notifications/send`),
    `notifications-settings.tsx` (`/notifications/settings`: credentials, user keys, webhooks; a tab of Notifications,
    as section 9 says, so no Settings section collides with the `/settings/notifications` redirect),
    `src/lib/notify.ts`, `src/lib/notify.test.ts`, `tests/notify.spec.ts`, `tests/notify-mock.ts`.
*   `packages/torq-dashboard` (Modify): `src/router.tsx`, `src/routes/layout.tsx` (`LINKS` gains Notifications when
    `deployment.features?.notifications`), `src/components/top-bar.tsx` and `src/components/phone-menu.tsx` (`NavId`
    gains `notifications`), `src/components/token-dialogs.tsx` (`ROLES` gains `notifier` when the feature is on),
    `src/lib/api.ts` (the notification calls), `src/copy.ts`, `tests/screens.ts` (the new screens),
    `playwright.config.ts` (`testMatch`). New baselines from `test:e2e:update`.
*   `packages/torq-server/src/dash.ts` (Modify): `me()` returns `deployment.features.notifications` as
    `NOTIFY_ENABLED === true`.
*   Docs: `apps/docs/drafts/notifications.mdx` and `notifications-reference.mdx` → `apps/docs/content/docs/` (Move);
    `meta.json`, `console.mdx`, `cli-reference.mdx` (the `torq notify` commands), `client-setup.mdx`,
    `react-native.mdx` (Modify). `CHANGELOG.md`: the feature is released.
*   Tests: `src/lib/notify.test.ts`: the send form's payload preview for the sample data matches the server's
    rendering in a fixture. `tests/notify.spec.ts`, against the mock: sending to an audience shows the count and asks
    for confirmation over 1,000; uploading a credential shows its fingerprint and the mock's breaker state turns
    closed; without the feature, the top-bar link and the `notifier` role are absent.

### CLI commands

`torq notify` subcommands, all with `--app <id>` (default from `torq.json`), exit 0 on success and non-zero with the
server's error code otherwise:

| Command | PR | Arguments | Output |
| --- | --- | --- | --- |
| `credentials apns` | 3 | `--key <p8> --key-id --team-id --bundle-id` | fingerprint |
| `credentials fcm` | 3 | `--service-account <json>` | fingerprint |
| `credentials list`, `credentials remove <apns\|fcm>` | 3 | | table; nothing |
| `keys create` | 3 | | writes `.torq/notify/<app>-user-key.pem` (mode 0600), uploads the public half, prints the `kid` |
| `keys add <pem>`, `keys list`, `keys retire <kid>` | 3 | | `kid`; table; nothing |
| `installs` | 3 | `--user <id>` or `--install <id>` | table |
| `test` | 4 | `--install <id> [--title] [--body]` | message id and its status after 10 s |
| `workflows check [dir]`, `workflows push [dir]` | 5 | default `notifications/` | errors and payload sizes; versions pushed |
| `workflows list`, `workflows deactivate <key>`, `workflows activate <key>` | 5 | | table; nothing; nothing |
| `send <key>` | 5 | `--to <ids>` or audience flags (`--platform --channel --binary --update --rolled-back`), `--data <file or JSON>`, `--idempotency-key`, `--yes` | trigger id and counts |
| `cancel <key>` | 6 | `--cancellation-key <k> [--to <ids>]` | count cancelled |
| `schedules create <key>`, `list`, `delete <id>` | 6 | `--to <ids> --at <ISO time> [--daily HH:MM \| --weekly mon,tue@HH:MM] [--until]` | id and next time; table; nothing |
| `log` | 8 | `--user`, `--install`, `--workflow`, `--status`, `--limit` | table |
| `erase` | 8 | `--user <id>` or `--install <id>`, `--yes` | nothing |
| `webhooks add <url>`, `list`, `remove <id>`, `test <id>` | 8 | `--events a,b` | id and secret (once); table; nothing; status |
| `setup` | 9 | `--platform ios\|android` | the lines to add |

### Verification Plan

*   **Every PR:** `bun run typecheck`, `bun run lint`, `bun run test`, `bun run format:check`, `bun run sync-core
    --check`, `bun run --cwd packages/torq-server size`, `bun run --cwd packages/torq-server test:bun-target`.
*   **Server PRs (3–8):** the `packages/torq-server/test-bun/notifications/` suite against the fake providers; `bun
    run e2e --target docker`. From PR 4, the author runs `bench.ts` as PR 4 describes; the PR records the launch p95
    and merges only if it is 50 ms or less (Non-Functional Requirements, Availability).
*   **PR 2:** `swift test --package-path packages/torq-native-core/tests/swift`; `bun run smoke:pack -- --native ios`
    and `--native android`; the device check in PR 2.
*   **PR 9:** the Swift and Kotlin suites; `bun run smoke:pack -- --native android` without and with
    `--notifications`; `--native ios`; `--framework react-native --native android --notifications`;
    `--framework react-native --native ios`; `--framework react-native --expo 58` and `--framework react-native --expo
    59`, each without and with `--expo-notifications`.
*   **Device checks (PR 9, recorded in the PR, on a local Apple silicon simulator with real APNs sandbox pushes, an
    iPhone, a Google APIs Android emulator and an Android phone, with their models):** the matrix in
    [`notifications-plan.md`](notifications-plan.md), section 7. CI's macOS virtual machines receive no APNs token
    (forum thread 796868, FB19629940; actions/runner-images#12747, closed as an architectural limit), so these run
    outside CI.
*   **Not verified by this plan:** delivery on every Android vendor's battery manager; sending above the spike's
    measured rate.
