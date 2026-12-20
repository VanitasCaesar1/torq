# Hardening after the fifth audit

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented. Shipped in 0.6.0: #286, #287, #288, #292 and #293, with follow-ups #299 and #301. One
    known gap: React Native notifications, which shipped after this design, start inside the health window (see
    Goal 1a). #323 holds their automatic registrations until the window ends.
*   **Date:** 2026-12-19

--------------------------------------------------------------------------------

## Overview

The fifth audit of Torq 0.5 fixed seven problems in PRs #241–#245, #267 and #268. It left four gaps that need a
design decision, either because they change a rule in [torq.md](torq.md) that protects app users, or because they add
a new limit or check. This document covers all four, so the owner approves one amendment. The four changes ship as five
pull requests.

| # | Gap | Who can trigger it | Change |
|---|-----|--------------------|--------|
| 1 | The update check reads the launch answer and the bundle whole into memory, inside the 5-second health window | A hostile server, CDN, or anyone with a certificate the phone trusts | 1a: an update on its first run starts the check only after its health window ends. 1b: native code downloads both, streaming, and stops at a cap |
| 2 | A refused offer's id enters the device's failed list, which drops its oldest entry past 50 | The same | Only an update that ran on this device and failed enters the failed list. A refused offer is skipped for 24 hours |
| 3 | Anonymous launches can write rows for any number of made-up app ids | Anyone on the internet | A daily budget on the new rows anonymous launches can add |
| 4 | After a database restore, nothing notices that devices hold a newer server statement | The owner, by restoring a backup | `torq publish` and `torq doctor` compare the server's statement with the one `torq.json` says it last signed |

## The Problem

**1. Unbounded reads on the device.** The shared device code
([launch.ts](../../packages/torq-native-core/js/launch.ts)) fetches the launch answer with `reply.text()` and the bundle
with `reply.arrayBuffer()`. Neither read has a size limit, only a 10-second timer. React Native's networking inflates a
gzip body before JavaScript sees it: Android's OkHttp reads the whole body with `responseBody.bytes()`, and iOS appends
it to one `NSMutableData`. A small compressed body can therefore become a large block of memory: the audit's probe
turned 65 KB on the wire into 64 MiB handed to staging, and the ratio grows with the body.

The update check starts when `<TorqProvider>` mounts, inside the 5-second health window. If the operating system kills
the app for memory during that window, the device counts the launch as a failure of the update it was running. A good
update on its first run is then failed for good and never retried. Whether the kill happens depends on the phone's
memory limit, so a hostile server needs a body large enough for the phones it targets.

After the rollback, the embedded bundle runs the same check. Nothing can be failed any more, but the app can die on
every launch for as long as the attack lasts.

The signature does not help here. The device checks the bundle's signature and hash only after the bytes are in
memory, and the launch answer is read before it is verified.

**2. Refused offers in the failed list.** The device keeps the ids of releases that failed on it in `failed`, at most
50, dropping the oldest. The list has two jobs. It is a safety memory: an update that ran here and failed never runs
again (the `failed_before` check). It is also a hint to the server, which receives the list as `failedUpdateIds` and
stops offering those releases.

Today an offer the device refuses goes into the same list ([TorqStore.swift](../../packages/torq-native-core/ios/TorqStore.swift),
`fail` and `rejectUpdate`). That covers a manifest that does not parse (`invalid`), a signature that does not verify
(`signature`), the wrong app, platform, channel or framework id (`incompatible`), and the wrong Hermes bytecode
(`bytecode`). The id comes from the manifest, which the server chose, and for the first three reasons no signature has
verified.

A hostile server can therefore answer 50 launches with unsigned manifests that carry new random ids. Each one pushes an
older id out of `failed`. Once the id of a signed release that crashed on this device is gone, the server offers that
release again, the `failed_before` check passes, and the release runs again. That breaks the rule in torq.md that
AGENTS.md repeats: an update that fails in its health window "is rolled back and never retried on that device". It
costs the attacker one crash of the user's app per round.

A refusal also clears `pending` when it names the same id. So a hostile server can cancel a signed, staged update by
sending an unsigned manifest with that update's id.

**3. Anonymous writes without a bound.** `POST /v1/launch` needs no login. After #245, each launch's events land on at
most about 92 days and a fixed set of reasons, and events for a release id the server doesn't know are dropped. Two
kinds of row are still open to anyone:

*   a `binaries` row for every new (app id, platform, framework id, binary version) a launch names, whether or not the
    launch carries events;
*   `stats` rows under `embedded:<app id>:<platform>:<channel>` (`embeddedReleaseId` in
    [server launch.ts](../../packages/torq-server/src/launch.ts)), which count launches of the embedded bundle, for any
    app id and channel the sender makes up.

`stats` rows are never pruned. The device Worker has no rate limit on launches, and on Docker `TORQ_LAUNCH_LIMIT` is
off unless the owner sets it. The audit estimated about 26 KB of rows for one request with a full events array spread over the 92-day
window, so roughly 19,000 requests fill a free-plan D1 database (500 MB). A
full database stops publishes, stops, rollbacks and feedback.

**4. No warning after a restore.** Each app's server statement carries a sequence number (`seq`). A device remembers the
highest `seq` it has verified and refuses any answer signed under a lower one (`old_statement`). Restoring a database
copy (a Docker backup, or D1 Time Travel) older than the last `torq keys certify` brings back the older statement.
Every device that saw the newer one then refuses every answer: no updates, no rollbacks, no stop. The server also stops
counting those devices' events, so the checks see a quiet app rather than a broken one. #267 wrote the recovery steps
into the Docker docs, but nothing tells the owner to follow them.

Two sides could notice. The server sees each device's remembered `seq`: a device with signed answers sends it as
`statementSeq` on every launch. But that number arrives in an unsigned request, so anyone can send it. The CLI has a
value nobody else can write: `torq keys certify` records the `seq` it signed in the committed `torq.json`.

## Goals

1.  **A hostile server cannot make an update fail by exhausting memory, and cannot make a device hold more than a fixed
    amount of downloaded data in memory.**
    *   1a: an update on its first run starts the update check only after its health window has ended, so nothing the
        server sends can fail it.
    *   1b: the bundle is written to disk as it arrives and the download stops past the size the signed manifest
        states. The launch answer stops past a fixed cap of 1 MiB. Compressed bodies count by their decompressed bytes.
2.  **Only an update that ran on this device and failed enters `failed`.** A refused offer goes into the existing
    `rejected` list and never touches `failed`, `pending` or `current`. A hostile server can then neither push out a
    real failure nor cancel a staged update.
3.  **Anonymous launches add at most a fixed number of new rows a day.** New `binaries` rows and new embedded `stats`
    rows are charged to daily budgets the owner can change. Rows that already exist are updated as today.
4.  **The owner cannot publish into a restored server that devices refuse, and is told about it on rollout and
    rollback.** `torq publish` refuses and `torq doctor` reports when the server's statement is older than the one
    `torq.json` says this checkout last signed. `torq rollout` and `torq rollback` warn. Each says to run
    `torq keys certify`.
5.  **Honest devices and servers see the same answers and counts as today**, with these exceptions:
    *   an update's first run checks for a newer update, and sends held feedback, about 5 seconds later than today;
    *   a refused offer is checked again once a day instead of never, and refusal events are kept once per reason a day;
    *   on a day when a flood spends a budget, a build launched for the first time that day is recorded later, gets no
        new release until it is recorded, and never gets one published in between, unless it was registered with
        `torq binaries register`; that day's embedded launch counts for a new app, platform or
        channel are lost.

## Non-Goals

*   Defending against a holder of the developer's signing key. The key is the root of trust; these changes protect
    against the server, the network and anonymous senders.
*   Capping asset downloads. Asset lists and files already stream to disk and stop at their signed sizes.
*   A rate limit on launches. Every launch is still answered, so a device can always ask for an update, roll back or
    receive a stop.
*   Repairing a restored database automatically. The CLI reports; the owner runs `torq keys certify`.
*   Noticing a restore from the server side within minutes. Devices' reports are unsigned, so a server-side signal
    could be forged by anyone who knows an app id.
*   Changing how React Native's or NitroUI's own `fetch` work. Other device requests (feedback, error reports) stay in
    JavaScript; PR 1 lists them and states which can read a large answer.

## Open Questions

*   **Q1 (budget defaults):** The plan proposes 1,000 new builds and 5,000 new embedded `stats` rows a day for the whole
    deployment. An honest server adds a few builds a day and a handful of embedded rows per app, platform and channel a
    day. No measured traffic from a large deployment backs these numbers yet. The owner can change both in the console,
    as with `errorDaily`.

## Technical Plan (Architecture)

Four changes in five pull requests, in this order:

| PR | Change | Where | Reaches apps |
|----|--------|-------|--------------|
| 1 | 1a: a first run checks after its health window | Shared TypeScript | With the next update the developer publishes, on any binary |
| 2 | 4: the CLI notices a restore | CLI | With the next CLI release |
| 3 | 3: daily budgets on new rows | Server | With `torq deploy` (Cloudflare) or the new image (Docker) |
| 4 | 1b: native capped downloads | Native core and the four native modules | With a new SDK version and a new store build |
| 5 | 2: only run failures enter `failed` | Native core | Released with PR 4 in the same SDK version |

The device code lives in [torq-native-core](../../packages/torq-native-core), which `bun run sync-core` copies into both
SDKs. PRs 4 and 5 change four native modules: NitroUI's on iOS and Android, and React Native's on iOS and Android.

### 1a. A first run checks after its health window

The memory attack fails a good update only because the check runs inside that update's health window. The health gate
already defers work until the bundle is healthy: `HealthGate.whenHealthy`, which the provider uses for the asset
self-check ([provider.tsx](../../packages/torq-native-core/js/provider.tsx), `selfCheckAssets`). 1a adds a sibling,
`whenWindowEnds`, that also runs when the window ends without the bundle becoming healthy and no reload follows, on
NitroUI. On React Native a load can be counted late (`onCounted` starts a new window), so there a refused mark or
failure does not end the wait.

*   **The rule.** When the running bundle is an update on its first run (the native state's `current` names the
    running update and is not confirmed), every launch check this runtime starts waits until the health window ends
    before it sends its request. That covers the provider's startup check and the app's own `Torq.checkForUpdate()`. Otherwise
    a check starts at once, as today.
*   **No conflict with the startup wait.** `waitOnLaunch` already never holds a first run (`shouldWait` in
    [launchWait.ts](../../packages/torq-native-core/js/launchWait.ts)), so a deferred check never keeps the app on its
    fallback.
*   **If the update fails its window,** the gate rolls back and reloads, and the next runtime checks at once. On NitroUI,
    if the window ends unhealthy and no reload starts (a failed save, say), the check goes ahead then: the update is
    already unconfirmed and will be failed at the next launch whatever the check does. On React Native the check waits
    for a counted window instead, and a first run whose counted save fails sends no check in that runtime. A React Native load that is never
    counted (a headless launch) never starts its window, so it never checks; the next counted launch does.
*   **What it does not fix.** The embedded bundle, and a confirmed update, still run the check at startup. A
    memory kill there fails nothing but stops the app while the attack lasts. 1b closes that.
*   **Why first.** It is JavaScript only, so it reaches every binary, old ones included, through the developer's next
    update.

### 1b. The device downloads through native code, with caps

Today the shared JavaScript does every request with the framework's `fetch` and passes the bytes to native code:

```text
 JS launch.ts                                   native store
 fetch POST /v1/launch ── reply.text() ──────▶  verifyLaunchAnswer(text)
 fetch GET  bundleUrl  ── reply.arrayBuffer() ▶  stageUpdate(manifest, sig, bytes)   all bytes in JS memory first
```

After the change, two new native methods do the requests. JavaScript gets back a short string, never the bundle:

```text
 JS launch.ts                                   native store
 fetchLaunch(url, body, deadlineMs) ─────────▶  POST, read at most 1 MiB, return { status, body } or a reason
 verifyLaunchAnswer(text) ───────────────────▶  (unchanged)
 downloadUpdate(manifest, sig, url,  ───────▶  1. the checks that need no bytes: checkOffer and failed_before
                frameworkId, deadlineMs)       2. stream to a temporary file, stop past manifest.bundle.size
                                               3. size and SHA-256, Hermes bytecode version from the file's head
                                               4. the existing placement: rename, placement record, save pending
                                               returns '' or the same reasons stageUpdate returns today
```

*   **What the caps count.** Native code counts bytes after gzip is undone: iOS's `URLSession` decodes before native
    code reads, and on Android native code asks for gzip itself and decodes the stream as it reads. So the count is
    what ends up in memory or on disk. During a bundle
    download, memory stays at about one read buffer: iOS already reads through a bounded buffer of 512 KiB that pauses
    the transfer when the reader falls behind, and Android reads its stream in small pieces. The launch answer is held
    whole, so its peak is the 1 MiB cap.
*   **Manifest before bytes.** `downloadUpdate` runs `checkOffer` (signature, app id, platform, channel, framework id,
    framework) and the `failed_before` check first, the same pair `beginAssetFetch` runs today. It trusts the bundle's
    size and SHA-256 only after that. Today the order is download, then verify. So an offer refused on its manifest now
    costs no download.
*   **Reuse.** Both methods follow the asset code's pattern: `TorqAssets` does the network work off the store's
    thread and calls the store's steps through `onStoreThread`, and files are written to a temporary name, then
    renamed into place. The asset code already stops a file past its signed size and has tests on both platforms.
*   **One request type with a deadline.** The native environment gains a request with a method, a body and a deadline,
    beside today's `fetchObject(url)`. Its real implementation starts a timer with the request that cancels it at the
    deadline: on iOS it cancels the `URLSessionTask`, on Android it disconnects the connection. This also stops a
    server that never sends its headers. Past the deadline, `fetchLaunch` answers `timeout` and `downloadUpdate`
    answers `network`, matching today's outcomes. Today JavaScript stops a request after 10 seconds with its own timer;
    a native call cannot be cancelled from JavaScript, so the deadline moves into native code.
*   **Older binaries.** As for `fetchAssets` today, JavaScript checks that both methods exist. If they don't, it uses
    today's `fetch` path, which stays open to the attack. The shared JavaScript and the native code ship in the same SDK
    version, so this matters only for an app that mixes versions, and 1a still protects first runs there.
*   **What torq.md says.** The launch-check steps change from "fetch the bundle, then stage it" to "check the manifest,
    then download the bundle to disk, stopping at its signed size". A new limit is added: the launch answer is at most
    1 MiB.

### 2. Only an update that ran and failed enters `failed`

The redrawn rule separates the two jobs of `failed`. Run outcomes stay in `failed`, which is the safety memory. Refusals
go to `rejected`, which already exists for bad transfers: at most 10 ids, each kept 24 hours, and sent to the server in
`failedUpdateIds` like `failed` (`failedUpdateIdsFor` in [launch.ts](../../packages/torq-native-core/js/launch.ts)).

| Outcome | Reason | Today | After |
|---|---|---|---|
| The update ran and was not marked healthy, failed to load, missed the hook, or threw in its window | `not_marked`, `load_error`, `hook_miss`, `js_error` and other `reportFailure` reasons | `failed` | Same |
| The binary's framework id changed under a staged or running update | `incompatible` at launch | `failed` | Same |
| The offer is refused on its manifest or bytes | `invalid`, `signature`, `incompatible` at offer time, `bytecode` | `failed`, `pending` cleared when it names the same id | `rejected`, `pending` and `current` untouched |
| JavaScript refuses the answer (`rejectUpdate`) | `invalid`, `incompatible` | `failed`, `pending` cleared | `rejected`, `pending` and `current` untouched |
| The bundle's size or SHA-256 does not match, or the server lacks a file | `hash`, `missing` | `rejected`, `pending` cleared | `rejected`, `pending` untouched |
| The offer was already failed here | `failed_before` | `failed` (already there) | Nothing changes |

*   **Why refusals need no safety memory.** A refusal is decided by checks the device runs again on every offer. Offered
    again, the same release is refused again, before it can run. Only a run outcome depends on something the device
    cannot check in advance, so only a run outcome must be remembered for good.
*   **Why a hostile server can no longer evict a failure.** Only an update that ran can enter `failed`, and only an
    update whose signature verified can run. A hostile server can fill `rejected` with unsigned ids, but `rejected`
    protects nothing: dropping an entry only means the device checks that offer again.
*   **Events.** Every refusal still queues its `failed` event with its reason, so the console counts refusals as today.
    Refusal events are kept once per reason a day, whatever the id, so a hostile server that sends new ids cannot fill
    the event queue with them.
*   **Cost.** The server stops offering a refused release for 24 hours instead of for good. Then the device checks it
    again. After 1b that check costs no download, except for `bytecode`, which is decided on the bundle's first bytes:
    a release built with the wrong Hermes version is downloaded once a day per device until it is stopped.
*   **What torq.md says.** The rule "every refusal reason marks the release failed" becomes "only an update that ran on
    this device and failed is marked failed; an offer the device refuses is skipped for 24 hours and checked again".
    This is the change to a user-protection rule that needs the owner's approval. The rule in AGENTS.md keeps its
    wording ("an update that throws or dies within its 5-second health window is rolled back and never retried on that
    device"), and after this change a hostile server cannot break it.

### 3. Daily budgets on new rows from anonymous launches

The server already bounds anonymous writes this way: error groups charge each new group to a daily budget in the
`usage` table, checked inside the insert's own SQL (`BUDGET` in
[error-groups.ts](../../packages/torq-server/src/error-groups.ts)), and feedback does the same (`ROOM` in
[feedback.ts](../../packages/torq-server/src/feedback.ts)). Change 3 applies that pattern to the two open rows.

*   **New builds.** `BINARY_UPSERT_SQL` inserts a new `binaries` row only while today's count of new rows is below the
    `launchNewBinaries` setting (default 1,000). An existing row is updated as today whatever the budget, so a
    registered build is still marked launched.
*   **New embedded rows.** The `stats` insert for an `embedded:` release id adds a new row only while today's count of
    new embedded rows is below the `launchNewEmbeddedRows` setting (default 5,000). An existing row is still counted
    up. Rows for real release ids are not budgeted: #245 already limits them to known releases.
*   **Rows, not keys.** The budget counts new embedded rows, not new embedded release ids, because `stats` rows are
    never pruned. A key the budget once let in could otherwise add rows every day for ever.
*   **Counting.** Two triggers count each new row in `usage` under SQLite's UTC date (`date('now')`), the same date
    the budget check reads, as #268's trigger keeps `item_counters`. An insert from `torq binaries register` is
    counted too. It is never refused, since that route needs the admin token.
*   **Over budget.** The launch is answered as usual and its events are accepted. Only the new row is not written, as
    for error groups. A build with no row is offered nothing, because its floor is the newest release at each launch,
    and when its row is written later it never gets a release published in between. Builds registered with
    `torq binaries register` already have their row. The cost is in Goal 5.
*   **What it bounds.** At most about 1,000 × 200 bytes of builds and 5,000 × 60 bytes of embedded rows a day: about
    0.5 MB a day, from any number of senders. A free-plan database would take years to fill.
*   **No new route, binding or secret.** The budget check reads `usage` and `settings` inside the statement that
    writes, so it adds no round trip. `usage` rows are already pruned by the daily cleanup.

### 4. The CLI notices a restore

*   **What it compares.** `torq keys certify` already writes the `seq` it signed into `torq.json` as `minStatementSeq`
    ([keys.ts](../../packages/torq-cli/src/commands/keys.ts)). `torq.json` is committed, so every checkout and CI job has
    it. The server returns each app's stored statement through `GET /v1/admin/server-statements`
    (`ServerStatementRow.seq` in [api.ts](../../packages/torq-cli/src/api.ts)). A stored `seq` below `minStatementSeq`
    means the server holds an older statement than this checkout last signed: the database was restored, or another
    checkout certified with an older `torq.json`. Either way, devices that saw the newer statement refuse every answer.
*   **Where it lives.** `signedAnswerProblems` in [publish.ts](../../packages/torq-cli/src/commands/publish.ts) already
    reads that route and checks the app's statement for `torq publish` (which refuses on any problem, `--force` or not)
    and `torq doctor` (which reports it). The new check is one more condition there, with the message: `The server's
    statement for <app> (seq <n>) is older than the one this checkout last signed (seq <m>). Devices that saw the newer
    one refuse every answer. Run \`torq keys certify\`.`
*   **Rollout and rollback warn.** They print the same line and go on. Some devices still act on answers (unsigned
    binaries, devices that never saw the newer statement, new installs), so refusing would block an incident response
    that still helps them. `certify` also needs the signing key, which the person running a rollback may not have.
*   **Cost.** `publish` and `doctor` already make the request. `rollout` and `rollback` gain one admin request, and only
    for apps with signed answers.
*   **When it doesn't apply.** Apps without signed answers (`signedAnswers` false in `torq.json`) have no statement and
    skip the check, as do checkouts with no `minStatementSeq`.
*   **Why not on the server.** A device reports its `statementSeq` in an unsigned request, so a check on the server
    could be triggered by anyone who knows an app id. The CLI compares two values that only the owner's side can write.
*   **What it misses.** A restore is caught at the owner's next `publish`, `doctor`, `rollout` or `rollback`, not within
    minutes. Until then, devices that saw the newer statement get nothing new, and the owner does not know. The Docker
    restore steps from #267 stay as written.

## Alternatives Considered

### 1c. A JavaScript-only cap on downloads

*   **Pros**: No native change.
*   **Cons**: JavaScript can refuse a `Content-Length` above the signed size and ask for `Accept-Encoding: identity`,
    but iOS undoes gzip whatever the request asks, a chunked body has no length, and React Native's `fetch` can't
    stream a body to JavaScript. A hostile server still gets the whole inflated body into memory.
*   **Reason for Rejection**: Rejected by author: it leaves the attack open on iOS and for chunked bodies.

### 1d. Only defer the check (1a without 1b)

*   **Pros**: No native change, and it removes the permanent damage.
*   **Cons**: The embedded bundle and confirmed updates still read unbounded bodies at startup, so a hostile server can
    stop the app on every launch.
*   **Reason for Rejection**: Rejected by author as the whole fix. It ships first, as 1a.

### 1e. Leave the downloads as they are

*   **Pros**: No work. A hostile server can already refuse updates.
*   **Cons**: Refusing updates is recoverable. Failing a good update for good and stopping the app on every launch is
    not.
*   **Reason for Rejection**: Rejected by author: the damage outlasts the attack.

### 2a. Keep marking every refused offer failed

*   **Pros**: No change to a user-protection rule. A refused offer is never offered again.
*   **Cons**: A hostile server controls which ids enter the 50-entry list, so it can push out a real failure and offer
    that release again. It can also cancel a staged update.
*   **Reason for Rejection**: Rejected by author: it breaks "never retried on that device".

### 2b. Make the failed list larger

*   **Pros**: Smaller change: no new rule.
*   **Cons**: Any fixed size can be filled by a server that sends unsigned ids. A list with no limit grows without end.
*   **Reason for Rejection**: Rejected by author: it moves the limit without closing the gap.

### 2c. Only a refusal whose signature verified enters `failed`

*   **Pros**: A refusal of a signed offer is still remembered for good.
*   **Cons**: Signature checks on every refusal path, a new `rejectUpdate` parameter that older callers don't send, and a
    table of verified and unverified cases. A signed refusal still clears `pending`. The remembered refusals protect
    nothing, since the device would refuse them again.
*   **Reason for Rejection**: Rejected by author: more code for a memory nothing needs.

### 2d. Two lists: protected run failures and a separate refusal list

*   **Pros**: Refusals can be remembered longer than 24 hours without touching the run failures.
*   **Cons**: A new list in the device state, its migration, and a second size limit.
*   **Reason for Rejection**: Rejected by author for now. It is the fallback if the owner wants refusals never offered
    again.

### 3a. Accept embedded events only for an app that has a release

*   **Pros**: Stops embedded rows for made-up app ids completely.
*   **Cons**: Drops `active` and `hook_not_run` counts for a build launched before its app's first release, and leaves
    `binaries` open.
*   **Reason for Rejection**: Rejected by author: lost counts for new apps, and half the gap.

### 3b. A per-IP limit on launches that carry events

*   **Pros**: A sender on one address is slowed at once.
*   **Cons**: It misses `binaries`, which every launch can add. A sender with many addresses is slowed only per
    address. A limit sized for carrier NAT is a guess, and devices held back resend their events on every launch,
    keeping a busy address over the limit. It needs a new Worker binding and a deploy.
*   **Reason for Rejection**: Rejected by author: it limits launches, while the damage comes from new rows.

### 3c. Accept launches only for an app with a statement or a release

*   **Pros**: Made-up app ids write nothing.
*   **Cons**: App ids are compiled into binaries, so a sender uses a real app id with a made-up channel, framework id
    or binary version.
*   **Reason for Rejection**: Rejected by author: it closes nothing a sender cares about.

### 3d. Leave launches unbounded

*   **Pros**: No budget can hold back an honest new build.
*   **Cons**: One sender fills a free-plan database in about 19,000 requests.
*   **Reason for Rejection**: Rejected by author: the database is shared by publishes, stops and rollbacks.

### 4a. A server alert when devices report a newer statement

*   **Pros**: The owner is paged within 15 minutes of a restore, without running any command.
*   **Cons**: Devices report their `statementSeq` in unsigned requests. Anyone who knows an app id can page on-call
    daily with made-up install ids, and keep the alert open after a `certify` by sending later values.
*   **Reason for Rejection**: Rejected by author: a stranger could page the owner at will.

### 4b. The same signal as an inbox item

*   **Pros**: No paging, so a forged signal costs less.
*   **Cons**: Same forgery as 4a. A real restore is seen only when someone opens the inbox.
*   **Reason for Rejection**: Rejected by author: forgeable, and slower than the CLI check for the owner, who uses the
    CLI anyway.

### 4c. Refuse rollout and rollback too

*   **Pros**: Nobody acts on a restored server without seeing the problem.
*   **Cons**: Blocks a rollback that still reaches unsigned binaries and new installs, during an incident, for someone
    who may not hold the signing key that `certify` needs.
*   **Reason for Rejection**: Rejected by author: they warn instead.

### 4d. Keep a copy of the statement outside the database and repair it

*   **Pros**: The server could notice and undo a restore by itself.
*   **Cons**: One more stored object per app, kept in step with the database. On Docker a backup may restore that
    folder too. Repair needs the admin token, and a repair loop is one more thing that can fail.
*   **Reason for Rejection**: Rejected by author: more moving parts than the CLI check.

### 4e. Docs only (#267)

*   **Pros**: Already done.
*   **Cons**: Nobody reads restore docs while devices are refusing answers.
*   **Reason for Rejection**: Rejected by author as the only guard. The docs stay.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security.** Changes 1 and 2 change what a hostile server or network can do to a device. Change 3 bounds what an
    anonymous sender can write. Change 4 adds a check that only the owner's side can trigger. No change adds a secret, a
    route or a stored credential.
*   **Performance.**
    *   1a starts a first run's check about 5 seconds later, after the first screen.
    *   1b lowers peak memory during an update to about one read buffer from the bundle's full size.
    *   Change 3 adds an indexed lookup of the row to the existing write statements, and a read of `usage` and
        `settings` when the row is new. It costs no round trip.
    *   Change 4 adds one admin request to `rollout` and `rollback` for apps with signed answers.
*   **Device Worker size.** Change 3 grows `dist/worker.js` by a few lines of SQL. If it passes the limit, its PR adds a
    named allowance in [size-check.ts](../../packages/torq-server/scripts/size-check.ts), sized to the measured growth
    rounded up to 0.5 KB.
*   **Risks.**
    *   Native requests in 1b bypass any certificate pinning or interceptors an app adds to its JavaScript networking
        (for example a custom OkHttp client on Android). The docs say so.
    *   Binaries built before 1b stay open to the startup memory attack until their users install a new store build.
        1a protects their first runs.
    *   A flood can spend a day's budget. Existing and registered builds, releases and counts are unaffected, and the
        budgets reset the next day. A build first launched that day misses the releases published before its row is
        written (see change 3).
    *   The torq.md risk row "Anyone can call /v1/launch" is amended to name the budgets.
*   **Rollout and rollback.**
    *   1a reaches apps with the next update the developer publishes; 1b and 2 only in a new SDK version and a new
        store build. JavaScript falls back to today's path when the native methods are missing.
    *   Change 3 needs `torq deploy` on Cloudflare for the migration and the new Worker; on Docker it needs the new
        image.
    *   Change 4 is in the CLI only.
    *   Each change reverts on its own. Reverting 2 alone restores today's rule.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Five pull requests. PRs 1, 2 and 3 do not depend on each other or on PRs 4 and 5; the table in the technical plan gives
the shipping order. PR 5 is stacked on PR 4 because both change `TorqStore`, and the two ship in the same SDK version.
Each PR adds a CHANGELOG line under Unreleased and updates the docs it names. Every PR that changes
`packages/torq-native-core` runs `bun run sync-core`, which rewrites the generated copies in `packages/nitro-ui-torq`,
`packages/react-native-torq/src/core`, `packages/react-native-torq/ios/loader/core/` and
`packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/`; those copies are part of the
PR.

### PR 1: Device: start a first run's update check after its health window

#### 1. `packages/torq-native-core/js/launch.ts`, `js/launchWait.ts`, `js/reload.ts`, `js/updateStore.ts` (Modify)

*   **Type / Scope**: Shared TypeScript.
*   **Proposed Changes**:
    *   `launchWait.ts`: export `isFirstRun(state, runningUpdateId)`: the running update id is set, `current.id`
        equals it, and `current.confirmed` is not true. `shouldWait` and `reload.ts`'s `onFirstRun` call it in place of
        their own copies of the test. A state that cannot be read counts as not a first run, as today.
    *   `launch.ts`: the health gate gains `whenWindowEnds(callback)`. It runs `callback` once, when the window ends
        either way: when the gate marks the bundle healthy, when `markHealthy` returns false (`windowOver`), and when a
        failure was reported but no reload starts (`reportFailure` refused, or `reloadNotStarted`). If the window has
        already ended, it runs at once. When the gate's reload replaces the runtime, the callback never runs.
    *   A gate option `countsLate`, which the provider sets when the runtime has `onCounted` (React Native). With it, a
        `markHealthy` that returns false and a refused `reportFailure` do not end the window, because the load may be
        counted later and start a new window inside which the check would then run.
    *   `updateStore.ts`: `run()` waits before it calls `deps.runLaunchCheck()` when `isFirstRun` is true:
        `await new Promise<void>((resolve) => gate.whenWindowEnds(resolve))`. Every check goes through `run()`: the
        provider's startup check (`checkOutcome()` in `provider.tsx`) and the app's `Torq.checkForUpdate()`
        (`core.ts`) both call `check()`, which calls `run()`.
    *   While it waits, the snapshot's status is `checking`, as for a check in flight, and `inflight` holds the promise,
        so a second `check()` joins it. The floor is unchanged.
    *   A React Native load that is never counted (a headless launch) never starts its window, so its check never
        sends and `check()` stays `checking` in that runtime. The next counted launch checks.
    *   On a first run, `afterLaunchCheck` (the feedback flush and reply refresh) runs after the window too, about 5
        seconds later than today.
*   **Not changed**: `provider.tsx`. Its `waitOnLaunch` hold never applies to a first run (`shouldWait`), so the
    deferred check cannot keep the app on its fallback.

#### 2. `packages/torq-native-core/js/updateStore.test.ts`, `js/core.test.ts`, `js/reload.test.ts` (Modify)

*   **Type / Scope**: Tests.
*   **Proposed Changes**:
    *   `updateStore.test.ts`: on a first run, `check()` makes no launch request until the window ends, then makes one;
        it also sends when the window ends unhealthy without a reload; a second `check()` while waiting makes no second
        request; status is `checking` while waiting.
    *   `core.test.ts` (the provider harness): a first run that fails its window makes no launch request; a confirmed
        update and the embedded bundle check at once; `waitOnLaunch` still holds a confirmed update and stops holding
        once the check has an outcome.
    *   `reload.test.ts` and the `launchWait` tests: unchanged results with the shared `isFirstRun`.
    *   The gate's tests in `launch.test.ts`: `whenWindowEnds` runs once in each of the three endings, and at once
        after the window.

#### 3. `e2e/lib/device.ts` (Modify)

*   **Type / Scope**: End-to-end harness.
*   **Proposed Changes**: `session()` awaits `this.store.check()` before it calls `this.advanceHealthWindow()`, so a
    first run's deferred check would wait for ever. Start the check, advance the health window when the session is
    healthy, then await the check. Sessions with `healthy: false` advance the window to its unhealthy end before they
    await.

#### 4. The PR description

*   For each request the shared code makes before `markHealthy` (feedback, error reports, asset fetches), say whether
    its answer can be large. For each one that can, draft a follow-up issue in the description. Do not fix it in this
    PR.

#### 5. `docs/designs/torq.md`, `apps/docs/content/docs/how-it-works.mdx`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Docs.
*   **Proposed Changes**: torq.md's launch-check section and how-it-works each say that an update's first run sends its
    launch check only after its health window ends, and that `checkForUpdate()` on a first run resolves only then, because a memory kill inside the health window would otherwise fail a
    good update.

### PR 2: CLI: refuse to publish to a server whose statement is older than torq.json's

#### 1. `packages/torq-cli/src/commands/publish.ts` (Modify)

*   **Type / Scope**: CLI.
*   **Proposed Changes**:
    *   In `signedAnswerProblems`, after the existing `if (!named) … else if (!held.includes(named.keyId))` chain, add
        a separate check, so a key problem does not hide it: when `named` exists, `config.minStatementSeq` is set and
        `named.seq < config.minStatementSeq`, push the message given in the technical plan under "4. The CLI notices a
        restore", "Where it lives".
    *   Export `statementBehind(api: AdminApi, config: TorqConfig): Promise<string | null>`. It returns that message
        when the stored `seq` is below `minStatementSeq`, and null otherwise: when `signedAnswers` is not true, when
        `minStatementSeq` is missing, when the app has no row, or when the request fails.
    *   No other change to publish: the refusal already comes from `answerProblems` after the build and before any
        upload (publish.ts, the `answerProblems` check before uploading), and `publish --check` already lists
        `answerProblems`.

#### 2. `packages/torq-cli/src/commands/rollout.ts`, `packages/torq-cli/src/commands/rollback.ts` (Modify)

*   **Type / Scope**: CLI.
*   **Proposed Changes**:
    *   Each command calls `statementBehind` once, after it opens its session and before it branches into its actions.
        If it returns a message, the command prints it to stderr and continues. `rollout --status` writes nothing and
        skips the call.
    *   That covers every write: `rollout`'s percent change, `--pause`, `--unpause`, `--stop`, `--resume` and the ramp
        put, cancel and resume calls; `rollback`'s two `api.rollback` calls, `endExperiment` and `patchRelease`.
    *   Neither command's output format changes: `rollout --json` exists only with `--status`, and `rollback` has no
        `--json`.

#### 3. `packages/torq-cli/test/publish.test.ts`, `test/rn-publish.test.ts`, `test/admin.test.ts`, `test/ramp.test.ts`, `test/rollback-newest-enabled.test.ts` (Modify)

*   **Type / Scope**: CLI tests.
*   **Proposed Changes**:
    *   A stored `seq` below `minStatementSeq`: `publish` exits 1 before any upload, even with `--force`;
        `publish --check` and `doctor` list the message (`publish.test.ts`, `rn-publish.test.ts`); a rollout percent
        change, `--stop` and a ramp action print it and still write (`admin.test.ts`, `ramp.test.ts`); `rollback` and
        `rollback --embedded` print it and still write (`rollback-newest-enabled.test.ts`); `rollout --status` makes no
        statements request.
    *   An equal or higher `seq` prints nothing.
    *   An app without signed answers, or a `torq.json` without `minStatementSeq`, skips the check and makes no extra
        request.
    *   Update `test/__snapshots__/publish.test.ts.snap` if a snapshot changes.

#### 4. `docs/designs/protocol-v2.md`, `apps/docs/content/docs/cli-reference.mdx`, `apps/docs/content/docs/self-hosting-docker.mdx`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Docs.
*   **Proposed Changes**:
    *   protocol-v2.md, section "CLI": the rules gain the statement-age check, with publish refusing and rollout and
        rollback warning.
    *   cli-reference: the refusal on `publish`, the `doctor` line, the warning on `rollout` and `rollback`.
    *   self-hosting-docker: the restore steps say `torq publish` refuses until `torq keys certify` runs.

### PR 3: Server: daily budgets on new rows from launches

#### 1. `packages/torq-server/migrations/0024_launch_budgets.sql` (Create)

*   **Type / Scope**: Migration, on both targets. If another PR takes 0024 first, use the next free number.
*   **Proposed Changes**:

    ```sql
    CREATE TRIGGER binaries_new AFTER INSERT ON binaries BEGIN
      INSERT INTO usage (day, key, value) VALUES (date('now'), 'new:binaries', 1)
        ON CONFLICT (day, key) DO UPDATE SET value = value + 1;
    END;
    CREATE TRIGGER stats_new_embedded AFTER INSERT ON stats WHEN NEW.release_id LIKE 'embedded:%' BEGIN
      INSERT INTO usage (day, key, value) VALUES (date('now'), 'new:embedded', 1)
        ON CONFLICT (day, key) DO UPDATE SET value = value + 1;
    END;
    ```

    An upsert that updates an existing row fires no `AFTER INSERT` trigger, so only new rows are counted.

#### 2. `packages/torq-server/src/launch.ts` (Modify)

*   **Type / Scope**: Device Worker.
*   **Proposed Changes**:
    *   `BINARY_UPSERT_SQL`. Today's `SELECT … FROM releases WHERE true` is an aggregate with no `GROUP BY`, so it
        always yields one row and a `WHERE` on it cannot refuse the insert. Make `MAX(seq)` a scalar subquery and drop
        the `FROM`, so the condition applies to the one row. (A subquery in `FROM` also refuses the insert, but SQLite
        then scans every release for `MAX(seq)`: 136 rows read against 2 in the cost test.)

        ```sql
        INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers, framework)
          SELECT ?1, ?2, ?3, ?4, ?5, COALESCE((SELECT MAX(seq) FROM releases), 0), ?6, ?7
          WHERE EXISTS (SELECT 1 FROM binaries WHERE app_id = ?1 AND platform = ?2 AND framework_id = ?3 AND binary_version = ?4)
            OR IFNULL((SELECT value FROM usage WHERE day = date('now') AND key = 'new:binaries'), 0)
              < IFNULL((SELECT value + 0 FROM settings WHERE key = 'launch_new_binaries'), 1000)
          ON CONFLICT (app_id, platform, framework_id, binary_version) DO UPDATE
            SET launched = 1, first_seen = excluded.first_seen, signed_answers = excluded.signed_answers
            WHERE binaries.launched = 0
        ```

        The bound values and the `ON CONFLICT` clause are unchanged, so `writeBinary` and the floor rule
        (`min_seq`) keep working.
    *   The `stats` insert in `recordEvents` keeps its `ON CONFLICT` clause and becomes:

        ```sql
        INSERT INTO stats (release_id, day, event, reason, count) SELECT ?1, ?2, ?3, ?4, ?5
          WHERE ?1 NOT LIKE 'embedded:%'
            OR EXISTS (SELECT 1 FROM stats WHERE release_id = ?1 AND day = ?2 AND event = ?3 AND reason = ?4)
            OR IFNULL((SELECT value FROM usage WHERE day = date('now') AND key = 'new:embedded'), 0)
              < IFNULL((SELECT value + 0 FROM settings WHERE key = 'launch_new_embedded_rows'), 5000)
          ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count
        ```

    *   Export the `stats` statement as `STATS_UPSERT_SQL`, so the cost test can bind it.
    *   `eventsAccepted` is decided as today. A row the budget refuses is not written and not reported.
    *   Update the comment above `BINARY_UPSERT_SQL` for the subquery and the budget.
    *   Cost of a refused build row: while a build has no row, the candidate read's floor is the newest `seq` at each
        launch (`NEWER_CANDIDATES_SQL`), so it is offered nothing; when its row is written, its floor is the newest
        `seq` then. A release published in between is never offered to it. A build registered with
        `torq binaries register` has its row already and is not affected.

#### 3. `packages/torq-server/src/dash-settings.ts`, `packages/torq-protocol/src/console.ts`, `packages/torq-dashboard/src/routes/settings-feedback.tsx` (Modify)

*   **Type / Scope**: Console Worker, the shared console types, and the console's settings page.
*   **Proposed Changes**:
    *   `dash-settings.ts`: add `launchNewBinaries` (`launch_new_binaries`, default 1,000, 1 to 100,000) and
        `launchNewEmbeddedRows` (`launch_new_embedded_rows`, default 5,000, 1 to 1,000,000), each with its own range
        branch as `errorDaily` has. 0 is refused: it would stop every new build from being recorded.
    *   `console.ts`: add both fields to `DashSettings`.
    *   `settings-feedback.tsx`: two number fields beside the error budget. Labels and help lines: "New builds a day"
        ("Launches record at most this many builds the server has not seen before. Registered builds are never
        refused.") and "New launch counts a day" ("Launches of embedded bundles add at most this many new count rows.
        Existing rows keep counting.").

#### 4. Tests (Modify)

*   **Type / Scope**: Server and console tests.
*   **Files and cases**:
    *   `packages/torq-server/test/launch.test.ts`, with the budget set to 2:
        *   two new builds get rows and a third does not, with no releases and with releases;
        *   a new build written under budget gets `min_seq` from the newest release, as today;
        *   a launch of an existing or registered build still sets `launched` when the budget is spent;
        *   the same for embedded rows: an existing embedded row is still counted up when the budget is spent, and rows
            for real releases are never budgeted;
        *   the launch is answered, with `eventsAccepted` as today, in every case;
        *   a release published while a build's row was refused is not offered once the row is written (the cost
            above).
        *   Each budget test deletes today's `new:*` rows in `usage` first and restores the setting after, since tests
            in one file share storage.
    *   `packages/torq-server/test/migrations.test.ts`, a `describe` for 0024: an insert counts, an upsert that updates
        does not, a `torq binaries register` insert counts and is not refused.
    *   `packages/torq-server/test/console-settings.test.ts`: the two settings, their defaults and ranges.
    *   `packages/torq-server/test/cloudflare-only/launch-cost.test.ts`: the bindings are unchanged. Measure the new
        statements and set the `rows_read` bounds to what they read: for an existing build, the existing lookup plus the
        `EXISTS` probe; for a new build, those plus one `usage` row and one `settings` row. Add the same for
        `STATS_UPSERT_SQL` with an embedded id.
    *   `packages/torq-dashboard/tests/alerts-mock.ts`, `tests/feedback-mock.ts`, `tests/team-mock.ts`: add the two
        fields; `tests/feedback-settings.spec.ts`: the two fields save.
    *   `packages/torq-dashboard/tests/__screenshots__/screens-{desktop,phone}/settings-feedback*.png`: regenerate with
        `bun run --cwd packages/torq-dashboard test:e2e:update`.
    *   `packages/torq-server/scripts/size-check.ts` (Modify only if `dist/worker.js` passes its limit): a named
        allowance, sized to the measured growth rounded up to 0.5 KB.

#### 5. `docs/designs/torq.md`, `docs/designs/dashboard.md`, `apps/docs/content/docs/console.mdx`, `apps/docs/content/docs/self-hosting-and-costs.mdx`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Docs.
*   **Proposed Changes**:
    *   torq.md: the risk row "Anyone can call /v1/launch" names the two budgets.
    *   dashboard.md: the two settings, next to `errorDaily`.
    *   console.mdx: the Settings → Feedback fields gain the two settings and their ranges.
    *   self-hosting-and-costs: the paragraph on error-group budgets gains the two launch budgets, what they bound
        (about 0.5 MB a day) and what a spent budget costs. The note from #245 that made-up app ids still write rows is
        replaced by the budgets.
    *   CHANGELOG: the line says `torq deploy` is needed.

### PR 4: Device: download the launch answer and the bundle in native code, capped

#### 1. `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt`: the environment (Modify)

*   **Type / Scope**: Native environment.
*   **Proposed Changes**:
    *   `TorqEnvironment` gains `fetchRequest(TorqRequest) -> TorqFetched`, where `TorqRequest` holds a URL, a method,
        an optional body and content type, and a deadline in milliseconds. Like `fetchObject`, it has a default: the
        real implementation in item 2. So the SDK modules and the e2e device programs that build an environment do not
        change for it.
    *   A `TorqFetched` from `fetchRequest` carries the body for every status, not only 200. `fetchObject(url)` stays
        as it is for assets.
    *   A new error, `TorqFetchError.timeout` (Kotlin: `TorqTimeoutException`), is thrown by `fetchRequest` and by
        `TorqFetched.next()` when the deadline has passed. Every other failure keeps today's errors.

#### 2. `packages/torq-native-core/ios/TorqAssets.swift`, `packages/torq-native-core/android/TorqAssets.kt` (Modify)

*   **Type / Scope**: Native networking.
*   **Proposed Changes**:
    *   **The real `fetchRequest`**, beside `httpFetch`:
        *   It starts a timer with the request. At the deadline it sets a flag and cancels: iOS cancels the
            `URLSessionTask`, Android calls `disconnect()` from a scheduled task, whether the headers have arrived or
            not. An error raised after the flag is set is thrown as the timeout error.
        *   Android and the JVM: it sends `Accept-Encoding: gzip` itself and wraps the stream in `GZIPInputStream`
            when the answer has `Content-Encoding: gzip`. Android's connection decodes only when the caller did not
            set that header, so this decodes once on a device and also on the JVM the tests run on. Android reads
            `errorStream` for a status of 400 or more.
        *   iOS: `URLSession` decodes gzip itself, so the bytes read are already decoded.
    *   **`readCapped(fetched, maxBytes)`**: reads pieces until the end, or answers `tooLarge` once the total passes
        `maxBytes`.
    *   **`downloadToTemporary(fetched, size, sha256, folder)`**: the streaming part of today's `downloadOnce`, split
        out. It writes `.tmp-<uuid>` in `folder`, stops past `size`, checks size and SHA-256 while it streams, and
        returns the file, or a reason, deleting the file on failure. `downloadOnce` becomes this plus today's rename,
        and `download` keeps its retry, so assets are unchanged.
    *   **`TorqAssets.fetchLaunch(env, url, body, deadlineMs) -> String`**: one POST with content type
        `application/json`, the body read with a cap of 1 MiB (1,048,576 bytes). It returns `{"status": n, "body":
        "…"}` with the whole body when it is at most 1 MiB, otherwise `{"error": "too_large"}`; the timeout error gives
        `{"error": "timeout"}` and any other failure `{"error": "network"}`.
    *   **`TorqAssets.downloadUpdate(store, manifest, signature, url, frameworkId, deadlineMs) -> String`**, built like
        `TorqAssets.fetch(store:)`: it takes the same process-wide lock, runs off the store's thread, and calls the
        store through `onStoreThread`.
        1.  Call the store's `beginBundleDownload` (item 3). If it answers, return that answer.
        2.  `fetchRequest` a GET for the bundle. A 404 answers `missing`, another error status `server:<status>`.
        3.  `downloadToTemporary` into `updates/`, with no retry. The timeout error or another read error answers
            `network`; a write error `storage`; a size or SHA-256 mismatch calls the store's `rejectHash` and answers
            `hash`.
        4.  Call the store's `stageFile` with the file and return its answer.
        5.  On every answer but step 4's, call the store's `endFetching()`, so `fetching` is empty after, as
            `stageUpdate` guarantees today.
        6.  `missing` does not touch `rejected` for a bundle: today a bundle 404 is a network outcome, and it stays
            one.

#### 3. `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt`: the store's steps (Modify)

*   **Type / Scope**: Native store.
*   **Proposed Changes**:
    *   **`beginBundleDownload(manifest, signature, frameworkId)`**, built like `beginAssetFetch`. In order:
        1.  If the manifest's id is `current`'s, empty `fetching`, clear `pending`, save, and answer `same`.
        2.  Run `checkOffer`, then the `failed_before` check. On a refusal, empty `fetching` and answer the reason.
        3.  Otherwise return the parsed manifest. `fetching` stays as it is, so the asset list stays protected from
            `cleanUp` during the download.
    *   **`stageFile(manifest, parsed, file)`**: takes `held = fetching` and empties `fetching`, then runs the checks
        and placement that `stageUpdate` runs after the size and SHA-256 check today, in today's order: the Hermes
        magic and version (from the file's first bytes), the asset list's presence (using `held` to choose
        `write_failed` or `incompatible`), fonts, then the placement. The placement renames the file into the update
        folder in place of today's atomic write of the bytes, sets `binaryFrameworkId` from `parsed.frameworkId`, and
        queues the `downloaded` event, as today. `manifest` is the text `fail(manifest, reason)` needs. A file that
        fails a check is deleted.
    *   **`stageUpdate(bytes)`** keeps its signature and results. It runs `beginBundleDownload`'s steps and turns `same`
        into `""`, as today. Then it checks size and SHA-256 on the bytes as today, writes them to `updates/.tmp-<uuid>`,
        and calls `stageFile`. `failed_before` now comes before the byte checks, so a vector that expects another
        reason for an id that is already failed changes.
    *   **Temporary files.** `cleanUp()` skips names in `updates/` that start with `.tmp-`. The once-per-process sweep
        of temporary asset files in `beginLaunch` (`removeTemporaryAssets`) also removes `.tmp-` files in `updates/`:
        it runs before any download of that process, so it removes only what a killed process left.

#### 4. `packages/torq-native-core/js/types.ts`, `js/launch.ts`, `js/fakes.ts`, `js/launch.test.ts` (Modify)

*   **Type / Scope**: Shared TypeScript.
*   **Proposed Changes**:
    *   Add two optional native methods: `fetchLaunch?(url, body, deadlineMs): Promise<string>` and
        `downloadUpdate?(manifest, signature, url, frameworkId, deadlineMs): Promise<string>`. JavaScript passes
        `LAUNCH_TIMEOUT_MS` (10,000) as the deadline, the timeout `fetchWithTimeout` uses today.
    *   `runLaunchCheck`: when `fetchLaunch` exists, it replaces `fetchWithTimeout` for the launch request. The status
        and body it returns go through the same code as today's `{ status, ok, text }`: v2 reads the body of a 200 or
        400, v1 of any success. `timeout` and `network` are today's outcomes. `too_large` returns `failed('answer')`,
        keeps the events, and writes no install report, as an answer that is not JSON does today.
    *   `stageOffered`: when `downloadUpdate` exists, it replaces both `fetchWithTimeout` plus `stage` and the
        `sameAsRunning` call to `stage`. Its answers map as follows:
        *   `''`: `staged`, as today.
        *   `same`: `sameAsRunning`.
        *   `missing`: `{ kind: 'network', status: 404 }` with `failedInstall('download', 'server')`, as a bundle 404
            today.
        *   `server:<n>`: `{ kind: 'network', status: n }` with `failedInstall('download', 'server')`, as today.
        *   `network`: `{ kind: 'network' }` with `failedInstall('download', 'network')`.
        *   `storage`: `failed('staging:storage')` with `failedInstall('stage', 'storage')`.
        *   A staging reason (`hash`, `bytecode`, `invalid`, `signature`, `incompatible`, `failed_before`,
            `write_failed`): `failed('staging:<reason>')` with `installForStageReason`, as today.
        *   Anything else: `failed('staging:threw')`.
    *   Each method falls back on its own: a missing `fetchLaunch` keeps today's launch request, and a missing
        `downloadUpdate` keeps today's bundle download.
    *   Tests cover both paths of each method, each answer in the list above, `too_large`, and that a refusal from
        `beginBundleDownload` makes no download request.

#### 5. `packages/torq-native-core/tests/vectors/generate.ts`, `stage-update.json`, `cleanup.json`, `begin-launch.json`, a new `download.json`, `tests/swift/Tests/TorqTests.swift`, `tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify, Create)

*   **Type / Scope**: Shared vectors.
*   **Proposed Changes**:
    *   `generate.ts` writes `download.json` with its own write call, in the shape of `asset-fetch.json`. Its fake
        `fetchRequest` matches the method and path. A response may set `timeout: true`, which makes the fake throw the
        timeout error.
    *   `downloadUpdate` vectors: a body one byte past the signed size (`hash`, id in `rejected`); a wrong SHA-256
        (`hash`, one request, no retry); a timeout (`network`); a 404 (`missing`, `rejected` unchanged); a 503
        (`server:503`); a refused signature, with no request; the current id (`same`, `pending` cleared); an id in
        `failed` (`failed_before`, no request).
    *   `fetchLaunch` vectors: an answer of 1,048,577 bytes (`too_large`), one of exactly 1,048,576 bytes, a 400 with a
        body, and a timeout.
    *   `cleanup.json`: a `.tmp-` file in `updates/` survives `markHealthy`. `begin-launch.json`: the first launch of a
        process removes it.
    *   `stage-update.json`: the reason for an id that is already failed is `failed_before` before any byte check.
    *   Regenerate the JSON with `bun packages/torq-native-core/tests/vectors/generate.ts`. Both platforms run every
        vector.

#### 6. Real-network tests: `packages/torq-native-core/tests/swift/Tests/FetchRequestTests.swift`, `tests/kotlin/src/test/kotlin/FetchRequestTests.kt` (Create)

*   **Type / Scope**: Native tests against a local HTTP server.
*   **Proposed Changes**: The fakes cannot test decompression or a real stall, so each suite starts a local server (an
    `NWListener` on iOS, the JDK's `com.sun.net.httpserver.HttpServer` on the JVM) and checks the real `fetchRequest`:
    *   a gzip body that inflates past the cap is stopped at the cap, counted in decoded bytes;
    *   a server that accepts the connection and sends nothing is stopped at the deadline with the timeout error;
    *   a server that sends headers and then stalls is stopped the same way;
    *   the body of a 400 is read.

#### 7. The native modules (Modify)

*   **Type / Scope**: The four native modules.
*   **NitroUI** (`packages/nitro-ui-torq/src/Torq.nitro.ts`, `ios/HybridTorq.swift`,
    `android/src/main/java/com/margelo/nitro/torq/HybridTorq.kt`): expose `fetchLaunch` and `downloadUpdate` as
    `Promise<string>`, running off the JavaScript thread the way `fetchAssets` does.
*   **React Native** (`packages/react-native-torq/src/specs/Torq.nitro.ts`, `ios/HybridTorq.swift`,
    `ios/loader/TorqModuleAPI.swift`, `android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt`): the
    same. As for `stageUpdate` and `fetchAssets` today, both methods ignore the framework id JavaScript passes and use
    the binary's own (`Torq.binaryFrameworkId()` on iOS, `torq.binary.frameworkId` on Android).
*   Regenerate `nitrogen/generated` with `bun run specs` in each package.

#### 8. `e2e/lib/device.ts`, `e2e/device/swift/Sources/torq-device/main.swift`, `e2e/device/kotlin/src/main/kotlin/Main.kt` (Modify)

*   **Type / Scope**: End-to-end harness.
*   **Proposed Changes**: Add `fetchLaunch` and `downloadUpdate` to the harness's native module list and to both device
    programs' dispatch by name, so `bun run e2e` runs the new path. One harness run keeps the old path, by leaving both
    methods out, to cover the fallback.

#### 9. `docs/designs/torq.md`, `docs/designs/update-assets.md`, `apps/docs/content/docs/how-it-works.mdx`, `apps/docs/content/docs/limitations.mdx`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Design and user docs.
*   **Proposed Changes**:
    *   torq.md: the launch-check steps check the manifest, then download the bundle to disk up to its signed size,
        then run the remaining checks. Add the 1 MiB launch answer limit.
    *   update-assets.md: the bundle uses the same capped, temporary-file download as assets, without the retry.
    *   how-it-works: the device writes the bundle to disk as it arrives and holds at most 1 MiB of a launch answer in
        memory. Binaries built before this SDK version still read both into memory.
    *   limitations: a launch answer over 1 MiB is refused, and the launch request and bundle download do not go
        through an app's own certificate pinning or network interceptors.

### PR 5: Device: only an update that ran and failed enters the failed list

Stacked on PR 4.

#### 1. `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt` (Modify)

*   **Type / Scope**: Native store.
*   **Proposed Changes**:
    *   `fail(manifest, reason)` becomes the refusal path. When the manifest has an id, it puts the id in `rejected`
        and queues a `failed` event, unless a refusal event with the same reason was already queued that day. The limit
        is per reason, not per id, because the id comes from the server: at most one refusal event per reason a day,
        whatever ids a hostile server sends. It no longer calls `markFailed`.
    *   `failed_before` refusals take the same event rule and do not add to `rejected`: the id is already in `failed`.
    *   `rejectUpdate(manifest, reason)` calls the refusal path. Its signature is unchanged, and it still ignores
        `current`'s id.
    *   `addRejected` stops clearing `pending`.
    *   `markFailed` keeps only its run-path callers: `beginLaunch` (`not_marked`, and `incompatible` when the binary's
        framework id changed), `loadFailed` (`load_error`), `markHealthy` (`hook_miss`) and `reportFailure`.
    *   The comment on the `RejectedUpdate` type (both platforms) says `rejected` holds refusals, hash mismatches and
        missing files.

#### 2. `packages/torq-native-core/js/types.ts` (Modify)

*   **Type / Scope**: Shared TypeScript.
*   **Proposed Changes**: The comment on `rejected` says what item 1's comment says. No code change: JavaScript
    already sends `rejected` ids younger than 24 hours in `failedUpdateIds` (`failedUpdateIdsFor`), and the fake
    native module only records `rejectUpdate` calls.

#### 3. `packages/torq-native-core/tests/vectors/generate.ts`, `stage-update.json`, `asset-fetch.json`, `operations.json`, `download.json` (Modify)

*   **Type / Scope**: Shared vectors.
*   **Proposed Changes**:
    *   Change every vector that expects a refusal to enter `failed` or to clear `pending`, including "rejectUpdate on
        the pending id fails it and clears pending": the id goes to `rejected`, and `pending` stays.
    *   Add vectors: 51 unsigned refusals leave `failed` unchanged; 201 unsigned refusals with distinct ids leave an
        earlier run-failure event in the queue; a refusal that names the pending id leaves `pending` in place; a run
        failure still enters `failed` and is refused as `failed_before` when offered again; two refusals with the same
        reason in one day queue one event.
    *   Regenerate the JSON with `bun packages/torq-native-core/tests/vectors/generate.ts`.

#### 4. `e2e/run.ts` (Modify)

*   **Type / Scope**: End-to-end harness.
*   **Proposed Changes**: Two checks expect a refusal in `failed`: after the `incompatible` refusal (`lacking` device),
    and "the release is marked failed" after `staging:incompatible`. Both now expect the id in `rejected` and not in
    `failed`. If the run's results change, regenerate `e2e/RESULTS.md` with `bun e2e/run.ts --update-results`.

#### 5. `docs/designs/torq.md`, `apps/docs/content/docs/how-it-works.mdx`, `CHANGELOG.md` (Modify)

*   **Type / Scope**: Docs (the rule change).
*   **Proposed Changes**:
    *   torq.md: the list of permanent reasons holds run outcomes only; `rejected` is described as holding refusals,
        hash mismatches and missing files; the paragraph on `failedUpdateIds` says a refused release is offered again
        after 24 hours; refusal events are kept once per reason a day.
    *   how-it-works: one sentence saying that an offer the device refuses is skipped for 24 hours and checked again,
        while an update that failed when it ran is never retried.
    *   AGENTS.md is unchanged.

## Verification Plan

Run each command from the repository root unless it says otherwise.

*   **Every PR**: `bun run typecheck`, `bun run lint`, `bun run format:check`.
*   **PR 1**: `bun run --cwd packages/torq-native-core test`, `bun run --cwd packages/nitro-ui-torq test`,
    `bun run --cwd packages/react-native-torq test`, `bun run sync-core --check`, `bun run e2e`.
*   **PR 2**: `bun run --cwd packages/torq-cli test`.
*   **PR 3**:
    *   `bun run --cwd packages/torq-server test` (the Workers suite, `cloudflare-only` included, then the Docker
        entry) and `bun run --cwd packages/torq-server test:bun-target`;
    *   `bun run --cwd packages/torq-dashboard test`, and `bun run --cwd packages/torq-dashboard test:e2e` for
        `feedback-settings.spec.ts` and the screenshots (CI's dashboard job runs it too);
    *   `bun run --cwd packages/torq-server size`;
    *   `bun run e2e --target docker`.
*   **PRs 4 and 5**:
    *   `bun packages/torq-native-core/tests/vectors/generate.ts`, then `git diff --exit-code` on the vector JSON after
        committing it, so the committed vectors match the generator;
    *   `bun run --cwd packages/torq-native-core test` and `bun run sync-core --check`;
    *   `bun run --cwd packages/nitro-ui-torq test` and `bun run --cwd packages/react-native-torq test`, which also
        regenerate the specs;
    *   `swift test --package-path packages/torq-native-core/tests/swift`;
    *   `(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`,
        `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)` and
        `(cd packages/react-native-torq/tests/kotlin && ./gradlew test)`;
    *   for PR 4, `bun run smoke:pack -- --native ios` and `bun run smoke:pack -- --framework react-native --native
        android`. These cover two of the four module and platform pairs; CI's `native`, `rn-smoke`, `rn-ios` and
        `rn-expo-builds` jobs cover all four;
    *   `bun run e2e`.
*   **Audit probes as tests**: the gzip probe of gap 1 is PR 4's real-network test on both platforms; the 51 unsigned
    refusals of gap 2 are a PR 5 vector; the first-run deferral of gap 1 is PR 1's `updateStore` test.
