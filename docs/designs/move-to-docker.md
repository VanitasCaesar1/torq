# Moving a live Cloudflare deployment to Docker

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Approved (the owner's four approvals below, 2026-12-20). Implemented and shipped in 0.6.0 (#253, #278,
    #281; #279 records the spike). The two amendments below were made with the approvals. Open Question 3 is still
    partly open.
*   **Version:** r6
*   **Revision log:**
    *   r1 (2026-12-18): first draft, split out of [`notifications.md`](notifications.md).
    *   r2 (2026-12-18):
        *   Custom-domain servers only; a `workers.dev` server is refused and the pass-through Worker is gone.
        *   Cloudflare never receives K2; statements are signed offline and `export` writes them into `torq.db`.
        *   Five idempotent commands plus `sign` replace nine phases.
        *   The freeze becomes moving mode, in which launches still get signed answers.
        *   Objects are staged on the host first; verification runs in-process on the operator's machine.
        *   `--proxied` and the Origin CA path are dropped; terms are defined; decisions are MD1 to MD12.
    *   r3 (2026-12-18):
        *   Statements carry each app's stored `seq` and signer key; a signer change needs `--new-statement-key`.
        *   `cutover` creates the DNS records itself, Caddy starts after they resolve, and the point of no return is
            defined once.
        *   `torq deploy` on Docker keeps the console host; the host rule is stated.
        *   Docker starts with checks off until cut-over; `cutover` deletes the Workers.
        *   Added Limits, Future Work, an Alternative for every decision, links and goals tagged with CUJs.
        *   Corrected the `TORQ_AUTH_SECRET` claim and cut repetition.
    *   r4 (2026-12-18):
        *   Moving mode is an allow-list (`GET /v1/health`, `GET /v1/bundles/*`); launches in it fail safely instead of
            being answered (owner approval 3).
        *   Statements are imported by PUTting them through the existing route on an in-process server.
        *   The console origin is chosen by route; `Host` stays ignored.
        *   Checks are switched off by a generic `TORQ_CHECKS=0`; app skipping is automatic.
        *   Dropped `--keep-ramps`, `--no-recertify`, the checksums, the binding wrappers and the Host allow-list.
        *   Trimmed implementation detail from sections 2 and 4 and the PR notes.
    *   r5 (2026-12-18):
        *   The command is flat, `torq move <phase>`, with a spec per command; the plan names every credential prompt
            and Cloudflare API call.
        *   Reads while moving go to D1 through `wrangler d1 execute`, with the SQL named; Workers are redeployed by a
            factored-out step.
        *   The in-process server, object staging, health fields, `.env` and cut-over write order, the `moving` error
            mapping and the file formats are specified; abort has an explicit order.
        *   Fixed the console Worker claim: it serves only health in moving mode, and its static files still load.
        *   Added the spike gate, test cases per PR, the fakes to extend and the end-to-end hooks.
    *   r6 (2026-12-18):
        *   The dump load, `sqlite_sequence` and `_cf_` handling are written out; moving mode never ticks, and the test
            targets take env overrides.
        *   The moving body is the server's own error shape; `deployWorkers` copies this CLI's code and refuses a
            downgrade.
        *   Cut-over deletes the console Worker first, with no TTY; Caddy's second site has its own variable.
        *   One file list per PR, and the statement file path, verification request and extra tests are stated.


*   **Date:** 2026-12-18
*   **Amends:**
    *   [`dashboard.md`](dashboard.md), Non-Goals, the line "Moving a live app between Cloudflare and Docker without a
        new store build": removed (2026-12-20).
    *   [`torq.md`](torq.md), the `torq deploy` entry, which stops a change of server address unless `--move-server`
        is given: it gains "a `torq move` keeps the address and changes the target" (2026-12-20). The key
        passage (lines 1897-1905, the CLI makes the server key and keeps only its public half) is **not** amended:
        Cloudflare never receives a key during a move (MD3).
*   **Approved by the owner on 2026-12-20,** after the move shipped in 0.6.0 (recorded in the pull request that made
    this change):
    1.  Removing the dashboard.md Non-Goal above.
    2.  Scope: v1 moves custom-domain servers only; a `workers.dev` server is refused and takes the existing route.
    3.  Launches in moving mode fail safely (events kept, the installed bundle keeps running) instead of being answered;
        devices get their answer after cut-over (Alternative G).
    4.  The spike's answers to Open Questions 1 to 3 are recorded, and they settle MD8 and the moving-mode limit.
*   **Inputs:** `packages/torq-cli/src/commands/` (`deploy.ts`, `deploy-docker.ts`, `keys.ts`, `console.ts`,
    `ramp-status.ts`), `packages/torq-cli/src/` (`docker.ts`, `keys.ts`, `config.ts`, `context.ts`,
    `wrangler-config.ts`, `args.ts`), `packages/torq-cli/build.ts`; `packages/torq-server/src/` (`server-key.ts`,
    `launch.ts`, `device.ts`, `console.ts`, `admin.ts`, `bun.ts`, `health.ts`, `ceremony.ts`, `session.ts`, `tokens.ts`,
    `auth-routes.ts`, `adapters/migrate.ts`, `adapters/r2-disk.ts`, `checks/run.ts`, `checks/ramp.ts`),
    `packages/torq-server/Dockerfile`; `packages/torq-protocol/src/` (`api.ts`, `signing.ts`, `console.ts`);
    `packages/torq-native-core/ios/` (`TorqVerify.swift`, `TorqStore.swift`) and `js/launch.ts`;
    [`protocol-v2.md`](protocol-v2.md); `apps/docs/content/docs/self-hosting-docker.mdx`; the Cloudflare documents in
    Additional Resources.

--------------------------------------------------------------------------------

## Overview

Torq sends over-the-air JavaScript updates to NitroUI and React Native apps and is self-hosted, by default on the team's
Cloudflare account (Workers, D1, R2) or as a Docker server (Bun, SQLite, a folder). [`torq.md`](torq.md) is the
background. Notifications ([`notifications.md`](notifications.md)) ship on the Docker server only, so a Cloudflare team
that wants them has to move, and today that means new store builds, because the server address is compiled into every
binary. This design lands before any team has asked because of that: without it, new store builds are every Cloudflare
team's only route to notifications, and the move needs its server changes in a release first.

It moves a live custom-domain deployment to Docker **at the same address**, with no store build, no lost releases and no
lost device data. Launches fail safely in the failure windows (Terms): the device keeps its events and installed bundle,
and is answered after cut-over. It adds `torq move` with `prepare`, `export`, `cutover`, `abort`, `finish` and
the offline `sign`, plus server changes. The work is one spike and three PRs (M1 to M3) in the Detailed Implementation
Plan.

### Terms

*   **Torq**: over-the-air updates for NitroUI apps ([nitro-ui](https://github.com/margelo/nitro-ui)) and React Native
    apps.
*   **Server address**: `server` in `torq.json`, compiled into each binary; a device accepts an answer only when its
    statement names it (`packages/torq-native-core/ios/TorqVerify.swift:160-161`).
*   **Release key**: the app's P-256 key (`.torq/private-key.pem`) that signs releases and statements.
*   **Statement**: `{ appId, key, seq, server, v: 1 }` signed with the release key; it names the server key that signs
    answers. The server keeps one per app and every answer carries it (`packages/torq-server/src/launch.ts:367-383`).
*   **Server key, K1, K2**: the P-256 key that signs answers, held in slot `A` or `B`, one current
    (`packages/torq-server/src/server-key.ts:1-12`). K1 is Cloudflare's current key; K2 is the one the Docker server
    will use, made on the operator's machine.
*   **Signed-answer binary**: a build that sends `statementSeq` and ignores an answer it cannot verify
    (`packages/torq-native-core/js/launch.ts:407`). A binary without signed answers checks nothing
    (`packages/torq-native-core/ios/TorqStore.swift:593-599`) and needs no statement.
*   **`answer_rejected`**: the event a signed-answer binary queues when it rejects an answer, with a reason from
    `ANSWER_REJECTED_REASONS` (`packages/torq-protocol/src/api.ts:32`). The server counts it in `stats`
    (`packages/torq-server/src/launch.ts:339-347`) and insights show it by reason.
*   **Custom-domain server**: its address is the team's own host name, bound to the Workers as Custom Domains
    (`packages/torq-cli/src/wrangler-config.ts:62-64`). A **`workers.dev` server**'s address ends in `.workers.dev`
    (`packages/torq-cli/src/commands/deploy.ts:128`).
*   **Console host**: where members open the console: `console.<domain>` on Cloudflare, the server address on Docker.
    The `console` field of `torq.json` holds its URL (`packages/torq-cli/src/config.ts:11-12`).
*   **Check, check lease**: a check is the console's background pass over releases and stats that opens items, steps
    ramps and sends notifications, every 15 minutes (`packages/torq-server/src/checks/run.ts:1-4`); the lease is the
    `lease` row that keeps two passes apart (`checks/run.ts:62-70`).
*   **Ramp, dwell, `minSample`**: a ramp raises a release through percentage steps (`checks/ramp.ts:160-176`); a step
    must last its dwell (`:213`) and collect `minSample` applied-plus-failed reports (`:214`).
*   **Items, alerts, alert targets**: items are the console's inbox rows; an alert is one a check opened; an alert
    target is a Slack, Discord, webhook or email destination
    (`packages/torq-server/migrations/0006_notifications.sql:5`).
*   **`server_outdated`**: the alert for a device Worker older than the console, read through the `DEVICE` service
    binding, so it does not run on Docker (`packages/torq-server/src/checks/evaluate.ts:139-153`).
*   **Moving mode**: the old Workers serve only health and bundles (section 4). **Failure windows**: moving mode, from
    its start until cut-over, and the DNS change (section 6); launches fail safely in them.
*   **Point of no return**: the moment `cutover` detaches the Custom Domain. Before it nothing on Cloudflare has changed
    but moving mode; after it a device may hold K2's statement.

## The Problem

*   The private server key cannot be read back from Cloudflare (Worker secrets are write-only), so Docker cannot hold
    K1, and until a statement certifies the key Docker does hold, every signed-answer binary rejects every answer.
*   `torq deploy` on Docker refuses a checkout with `.torq/server-key.pub` and no key in `.env`, and a domain whose
    health reports a `serverKey` (`packages/torq-cli/src/commands/deploy-docker.ts:135-147,178-188`), so the move needs
    its own path.
*   The data is in D1 and R2. `wrangler d1 export` blocks the database while it runs, and wrangler cannot bulk download
    R2.
*   Passkeys are bound to the console's host name (`packages/torq-server/src/ceremony.ts:24-28`), and Docker would serve
    the console at the server address.
*   A `workers.dev` host name belongs to Cloudflare and can never point at another host.

## Goals

1.  Custom-domain teams move with a few commands, and no installed binary rejects an answer for its signature. Launches
    in the failure windows fail safely (events kept, the installed bundle keeps running) and are answered after
    cut-over. (CUJ 1)
2.  Releases, rollouts, ramps, statements, tokens, members, passkeys, alerts, items, error groups, feedback and every R2
    object arrive intact, and every `AUTOINCREMENT` counter continues. (CUJ 1)
3.  Devices keep their events: a failed launch leaves them queued, within the device caps in Limits. (CUJ 1)
4.  No publish, ramp step, check or alert runs twice or is lost silently: a publish gets `503 moving`, and Docker runs
    no check until cut-over. (CUJ 1)
5.  Every command can be run again after a stop, and `abort` undoes the move before the point of no return. (CUJ 3)
6.  A `workers.dev` server is refused with the route to Docker. (CUJ 2)

## Non-Goals

*   Moving a `workers.dev` server (MD1; Future Work).
*   Moving from Docker back to Cloudflare, beyond the manual rollback in section 8.
*   Moving between Docker hosts (copy the volume; `self-hosting-docker.mdx` covers backups).
*   Changing the server address, which needs new store builds and `--move-server`.
*   Running both servers at once.

## Non-Functional Requirements and Limits

*   **Moving mode**: proposed limit 2 hours; the CLI warns when a move command runs past it. No device gets an update
    meanwhile, and release PATCH, rollback and experiment end are refused, so `abort` is the control.
*   **Database size**: the spike measured the export at about 8 s plus 0.85 s per MB of database (Open Question 2),
    so a 1 GB database takes about 15 minutes of moving mode, well inside the 2-hour limit.
*   **Device caps**: a device keeps 200 events (oldest dropped,
    `packages/torq-native-core/ios/TorqStore.swift:226,420`), sends 40 per launch
    (`packages/torq-native-core/js/launch.ts:13`), keeps 5 feedback reports for 30 days (`:231,234`), and the server
    ignores events older than 90 days (`packages/torq-server/src/launch.ts:218`).
*   **Host**: disk for the database and objects twice over (a copy beside the live file) and room to run the image. The
    CLI cannot check it; `prepare` prints it and `cutover` asks for `--host-checked`.
*   **Rollback window**: 7 days (MD10). **Security**: secrets stay in memory or under `.torq/` (section 8).
*   **Unmeasured**: DNS caching, Caddy's issuance and an `abort` redeploy. The spike measured export time; the rest
    still needs a Docker host and a DNS token.

## Open Questions

1.  After a Custom Domain is detached through the API, is Cloudflare's DNS record removed, and can the team add its own
    A/AAAA for the name? Wrangler's source changes Custom Domains only while the config keeps one; Cloudflare's API
    documents `DELETE` ("Detaches a domain from a Worker") without saying; community reports mention orphaned read-only
    records (error 1043) after a Worker was deleted first. This comes from reading, not from a test, and the spike
    settles it. **Answered** (see Spike results): the detach call works, the Custom Domain's read-only record is gone
    within 4 s with nothing left behind, and the team's own A and AAAA records can be created at once. While the Custom
    Domain is attached, creating them is refused (code 81062).
2.  How long does `wrangler d1 export --remote` take on a 1 GB database, and does it fit the moving-mode limit?
    **Answered** (see Spike results): about 15 minutes; it fits.
3.  How long do DNS caches and Caddy's certificate take after the records exist, does an old CLI's `wrangler deploy`
    attach a Custom Domain over an existing DNS record, and does `docker compose cp` write into a created, never started
    container's volume? **Partly answered** (see Spike results): an old CLI's deploy is refused while the team's records
    exist (code 100117) and leaves them alone, and a public resolver served new records within 20 s. Docker's source
    says `docker compose cp` writes into a created container's volume (not yet run). Caddy's certificate time needs a
    Docker host and is still open.

## Critical User Journeys (CUJs)

### CUJ 1: A custom-domain server moves with no lost updates

*   **Given** `torq.example.com`, two apps (one in another checkout), 40,000 devices and a release on a ramp.
*   **When** the owner pauses the ramp's release, runs `prepare`, runs `sign` in the other checkout, runs `export`,
    copies the files, runs `cutover`, and a week later `finish`.
*   **Then** devices get signed answers from Docker, `answer_rejected` stays at zero, and launches in the failure
    windows fail and succeed at the next launch. The owner resumes the paused release after cut-over.

### CUJ 2: A `workers.dev` server is refused

*   **Given** `acme.acme-co.workers.dev`. **When** the owner runs `prepare`. **Then** it stops before changing anything
    and says the route: a fresh Docker deployment at a new address and new store builds (docs page).

### CUJ 3: The owner stops before the point of no return

*   **Given** a move exported and a host that will not start. **When** the owner runs `abort`. **Then** the Workers
    serve normally within a redeploy (unmeasured) and nothing else needs undoing.

## Technical Plan (Architecture)

### Decisions

All are **proposed**. Rejected alternatives are in Alternatives Considered.

*   **MD1, Scope.** Custom-domain servers move; a `workers.dev` server is refused.
    *   Why: a `workers.dev` address cannot leave Cloudflare, so moving it needs a permanent proxy.
    *   Alternatives: E.
*   **MD2, Same address.** The address does not change and no redirect is used.
    *   Why: a server holds one statement per app, so it cannot vouch for two addresses.
    *   Alternatives: A.
*   **MD3, Server key and statements.** Cloudflare never receives K2. `prepare` makes K2 and signs this app's statement
    offline with the release key; other checkouts use `sign`; `export` writes the statements into `torq.db`.
    *   Why: each answer carries its statement, so a device accepts K2 at Docker's first answer
        (`packages/torq-native-core/ios/TorqVerify.swift:147-170`, stored at `TorqStore.swift:603-609` in the same
        folder). No key reaches Cloudflare, so no torq.md amendment is needed.
    *   Alternatives: B, C.
*   **MD4, Data is built and checked on the operator's machine.** The CLI exports D1, builds `torq.db`, downloads R2
    with a read-only token typed at the prompt, and verifies before anything goes to the host.
    *   Why: it matches `torq deploy` on Docker, which never logs in to the host; a bad import fails locally.
    *   Alternatives: D.
*   **MD5, Moving mode is an allow-list.** Each old Worker serves `GET /v1/health` and `GET /v1/bundles/*` and answers
    `503 moving` to everything else; the cron does nothing.
    *   Why: it is the least code that keeps the database still, and publishes and rollbacks are refused anyway, so
        answering launches buys little. Devices fail safely and are answered after cut-over (approval 3).
    *   Alternatives: G.
*   **MD6, Objects are staged before moving mode.** `prepare` copies them to the host's volume; `export` moves only
    `torq.db` and the new objects.
    *   Why: the slow copy happens while launches work.
    *   Alternatives: H.
*   **MD7, The Docker server also serves the console at its old host.** A new optional `TORQ_CONSOLE_URL` is the origin
    for console routes, and a second Caddy site serves the name; `torq deploy` on Docker keeps both.
    *   Why: passkeys stay valid. The cost is one variable, one site and one record, used only by moved servers.
    *   Alternatives: I.
*   **MD8, DNS only; `cutover` creates the records itself.** It detaches the Custom Domains and creates the A/AAAA
    records in one step; Caddy starts after they resolve.
    *   Why: it shortens the gap and avoids Caddy's certificate retries against records that do not exist yet.
    *   Alternatives: F.
*   **MD9, Five idempotent commands and `sign`.** Resuming is running a command again; each reads the server's
    `/v1/health` (new `moving` and `target`) and `.torq/move/state.json`, which holds its timestamps and
    the DNS record ids.
    *   Why: the operator is needed between steps.
    *   Alternatives: J.
*   **MD10, `cutover` deletes the Workers; D1 and R2 stay 7 days.** Rollback after it redeploys (section 8).
    *   Why: a stale checkout cannot redeploy over a live Worker, and the window ends before Time Travel does:
        Cloudflare keeps D1 Time Travel 30 days on paid plans and 7 on free ones (from its documents).
    *   Alternatives: K.
*   **MD11, One Torq version.** The CLI, the Workers' schema and the image tag must match.
    *   Why: Docker refuses a migration it does not know (`packages/torq-server/src/adapters/migrate.ts:80-91`).
    *   Alternatives: L.
*   **MD12, The D1 copy is `wrangler d1 export`.**
    *   Why: it is the supported path, and launches already fail in moving mode, so its block costs only time, which the
        limit bounds.
    *   Alternatives: M.
*   **MD13, Docker starts with checks off.** `TORQ_CHECKS=0` turns off the timer behind `ServerConfig.timer`, and the
    post-cut-over command removes it. On this branch the timer drives only `runChecks`: checks, ramp steps and alert
    sending (`packages/torq-server/src/bun.ts:130,238,256`). The notification engine of `notifications.md` is not on
    this branch and must honour the same switch when it lands.
    *   Why: a started container would otherwise run a check on stale data and send alerts.
    *   Alternatives: N.

### 1. `prepare`

It changes nothing on Cloudflare. Every check passes before it writes:

*   `torq.json` has `target: cloudflare` and a custom-domain `server`; a `workers.dev` host gets the CUJ 2 message.
*   This checkout deployed the Workers (`.torq/server/wrangler.jsonc`,
    `packages/torq-cli/src/commands/keys.ts:264-267`); they answer `/v1/health` with this CLI's version and schema
    (MD11); the admin token works; wrangler is logged in.
*   No ramp is active, read as `packages/torq-cli/src/commands/ramp-status.ts` does. A paused release makes its ramp
    wait (`packages/torq-server/src/checks/ramp.ts:171`), so the owner pauses it first and resumes it after cut-over.
*   It prints the host requirements (Limits). The R2 token (Object Read on the bucket) is typed at the prompt
    (`packages/torq-cli/src/context.ts:14`).

Then it writes `.torq/move/docker/` with the existing writers `composeYaml()`, `caddyfile()` and `envFile()`
(`packages/torq-cli/src/docker.ts:62,49,122`), which take an optional console host and write the second site; without
one their output is unchanged. The `.env` holds the admin token, K2 in slot `A`, `TORQ_CONSOLE_URL`, `TORQ_CHECKS=0`, a
new `TORQ_AUTH_SECRET` and an empty `RESEND_API_KEY` (Worker secrets cannot be read back; it prints a reminder). A
second run reuses K2 from that `.env`. K2 comes from `makeServerKey()` (`packages/torq-cli/src/keys.ts:44`); its public
half goes to `.torq/move/server-key.pub` and its key id is printed. `.torq/server-key.pub` keeps K1. It then signs this
app's statements (section 2) and copies the objects (section 3).

### 2. The key and the statements

`prepare` reads `GET /v1/admin/server-statements` (`packages/torq-server/src/admin.ts:318-324`) for each app's stored
`seq`, key and signer key id, and writes them with K1's and K2's public halves and the server address to
`.torq/move/sign-input.json`. An app whose `GET /v1/admin/binaries` shows no signed-answer binary
(`packages/torq-server/src/admin.ts:281-289`) is skipped and its old row left unused. For each other app two statements
are signed with `signServerStatement` (`packages/torq-cli/src/keys.ts:116-161`): one naming K2, and one naming K1 with a
higher `seq`, kept for `abort`. It signs with the release key that signed the stored statement and refuses when that key
is gone, unless `--new-statement-key` is given (`:131-147`); `seq` is `max(stored + 1, nextStatementSeq(...))`
(`:93-98`). This checkout's go to `.torq/move/statements/<appId>.json`.

Another app's checkout runs `torq move sign` with the input file, offline. It applies the same rule and flag,
prints K2's key id to compare, and writes a file of the same shape for the operator to copy back; `prepare` lists such
apps and `export` refuses until each file is there. `sign` never changes `torq.json`: `minStatementSeq` is a floor in
new builds (`TorqStore.swift:588`; `TorqVerify.swift:165`, both in `packages/torq-native-core/ios/`), so `cutover`
raises it for this checkout only, and `sign` prints the value for the others to set afterwards.

`export` imports the statements by starting the server in-process on the outgoing `torq.db` with K2 current and the
timer off, and PUTting each through `putServerStatement` of the CLI's `AdminApi` (`packages/torq-cli/src/api.ts:562`)
into the server's handler (`packages/torq-server/src/admin.ts:333-383`). The server enforces its own checks: shape, K2
as the key, `seq` above the frozen row's and at most a day ahead. The CLI adds the two it cannot leave to the server:
the release signature verifies with the file's public keys (`admin.ts:327-329`), and the signer key matches the frozen
row's unless `--new-statement-key` was given.

*   After cut-over a device that has K2's statement rejects Cloudflare's older one as `old_statement`
    (`TorqVerify.swift:165`), so `abort` and rollback re-certify with a higher `seq`.
*   `cutover` first saves K1's public half as `.torq/move/k1-server-key.pub`, then writes `.torq/server-key.pub` for K2.

### 3. Objects

*   `prepare` downloads every R2 key not yet in `.torq/move/data/objects/`, checking each bundle's and asset's SHA-256
    against its name (details in PR M2), and prints the staging commands, which extend `dockerCopyCommands()`
    (`packages/torq-cli/src/docker.ts:20-26`): copy `compose.yaml`, `Caddyfile` and `.env`, `rsync` the objects, then
    `docker compose create torq && docker compose cp data/. torq:/data/`. `create` never starts the container, so it
    never serves partial data, and `caddy` is not created.
*   `export` asks for the token again (never stored), downloads what is new, and prints commands that move only
    `torq.db` and those objects. Both are safe to run again.

### 4. Moving mode and `export`

1.  `export` redeploys both Workers with `TORQ_MOVING=1`, a Worker variable the CLI sets in the generated config.
2.  **Moving mode**, described here once. The device Worker serves `GET /v1/health` (which reports `moving: true`) and
    `GET /v1/bundles/<sha>`, the console Worker serves only health, and each answers every other request `503 moving`,
    a new error code. The console's static files come from the assets layer without running the Worker
    (`run_worker_first` lists only `/v1/*`), so they still load while its API answers `503`. Bundles and assets are the
    only reads a device needs mid-update: bundles and update assets both download from `/v1/bundles/`
    (`packages/torq-server/src/bundles.ts:5-19`; `packages/torq-native-core/ios/TorqAssets.swift:296,336`). The cron
    does nothing (`packages/torq-server/src/console.ts:46-48`). A launch gets a `503`, which a device does not read, so
    its events stay queued and its installed bundle keeps running (`packages/torq-native-core/js/launch.ts:431-436`, and
    `:455-458` without signed answers); no `answer_rejected` is queued because the status is checked first. Sign-in,
    publishes, rollbacks and feedback are refused. `torq publish` says "This server is moving to Docker; publish after
    cut-over".
3.  It waits until both Workers report `moving: true`, then 30 seconds (proposed), longer than a launch's 10-second
    device timeout (`packages/torq-native-core/js/launch.ts:12`), so a request begun on the old version has ended, and
    until no `check_runs` row from the last five minutes lacks `finished_at`
    (`packages/torq-server/src/checks/run.ts:427,499`), so a pass that began before the deploy has finished.
4.  It runs `wrangler d1 export <db> --remote`, which blocks the database; launches already fail, so nothing more can.
5.  It builds `.torq/move/data/torq.db` (PR M2), imports the statements (section 2), verifies it (section 5) and
    compares each table's row count with D1's as a sanity check. A difference stops the move.
6.  It tops up the objects and prints the copy commands: stop the container, remove `torq.db-wal` and `torq.db-shm` in
    the volume (it may have started on an earlier run), then copy and start only `torq`.

Moving mode lasts from step 1 until `cutover` finishes: the export, the copy and the operator's pace. Limits sets the
point where the CLI warns.

### 5. Verification

`export` starts the server in-process with `start()` (`packages/torq-server/src/bun.ts:150`; PR M2 adds `bun.js` to the
CLI's `dist/server/`) on a scratch copy of `torq.db` (objects linked, not copied) with the timer off, so the launches
below write to the copy, not to the `torq.db` that goes to the host. `start()` runs `migrate`
(`packages/torq-server/src/adapters/migrate.ts:73-92`), which refuses a database from a newer Torq. It checks:

*   the schema, `d1_migrations`, `PRAGMA integrity_check` and `foreign_key_check`, and that health reports K2;
*   every bundle and asset a live release names exists with a matching hash;
*   for each app, platform and channel with a release, a signed launch through `handle()` returns an answer that
    verifies with `verifyLaunchEnvelope` (`packages/torq-protocol/src/signing.ts:169`) twice: with the app's release
    keys, and with only the key the frozen statement's signature names, as an older build trusts it. The request carries
    the frozen row's `statementSeq`, so the answer must be accepted, not `old_statement`.

The CLI does not log in to the host. `cutover` prints `ssh user@host 'cd torq && docker compose ps torq'`, which must
show `healthy` (the Dockerfile's `HEALTHCHECK`, `packages/torq-server/Dockerfile:14`), and continues only with
`--host-checked`. `/v1/health` reports no target today (`packages/torq-server/src/health.ts:9-20`), so PR M1 adds
`target: 'docker'` and `moving: true`.

### 6. `cutover`

1.  It refuses unless `exportedAt` is set, `torq.db` is there, `--host-checked` was given and, before step 2, the
    Workers still report `moving: true`.
2.  It asks for a Cloudflare API token (Zone Read, and DNS Edit on the zone, from Cloudflare's token documents), typed
    at the prompt like the R2 token, and the host's addresses (`--ip`, `--ipv6`). **Point of no return:** it detaches
    the Custom Domains for both hosts (`DELETE /accounts/:account/workers/domains/:id`), records `detachedAt`,
    and at once creates the A and AAAA records (DNS only) for the server host and the console host, recording their ids.
    It checks that the old records are gone (Open Question 1).
3.  It waits until the names resolve, then prints `docker compose up -d caddy` for the host, so Caddy asks for its
    certificates only for names that exist, and waits until `https://<server>/v1/health` answers `target: docker`.
4.  It records `cutoverAt`, deletes the console Worker, then the device Worker (`wrangler delete`; D1 and R2 stay),
    writes `.torq/docker/` and `.torq/server-key.pub`, then rewrites `torq.json` (`target: docker`,
    `minStatementSeq`; `console` unchanged); the order matters (PR M2). It prints the command that removes
    `TORQ_CHECKS=0` and restarts `torq`, and the reminder to set `target: docker` in other checkouts.

**The DNS change, described.** A launch fails while a name does not resolve (detach to record creation, seconds); while
a resolver holds the old record, whose answers lead to Cloudflare's edge, which has no Worker for the name and returns
an error status, for up to the old record's TTL; while a resolver holds a not-found answer, for the zone's SOA minimum
(resolvers cache it, RFC 2308; creating the records at once keeps this short); and from the records resolving until
Caddy holds a certificate. None is measured; the spike measures the first, third and fourth and reads the TTLs. Each
failure keeps the device's events: the fetch throws and becomes a network failure
(`packages/torq-native-core/js/launch.ts:297-298`), which returns without dropping events (`:491-493`); events are
dropped only on `eventsAccepted` (`:476`) or a refused request (`:434,458`). A server error status is not read
(`:431-436`).

**The console origin.** `bun.ts` handles every request as one for `TORQ_PUBLIC_URL`, whatever its `Host`
(`packages/torq-server/src/bun.ts:193-201`). It will choose the origin by route instead: the routes `DEVICE_ROUTES`
matches (`bun.ts:34`) use `TORQ_PUBLIC_URL`, and every other route, the console's, uses `TORQ_CONSOLE_URL` when it is
set. `Host` stays ignored. The relying party is the console origin's host
(`packages/torq-server/src/ceremony.ts:25-28`), so passkeys made at the old console host stay valid. A browser request
to the console at the server address now fails the Origin rule, which wants an `Origin` equal to the request's origin
(`packages/torq-server/src/request-rules.ts:16-19`), so sign-in and writes work only at the console host; reads and
bearer requests (`torq console`) work at either.

### 7. What carries over

| State | After the move |
| --- | --- |
| Releases, statements, members, passkeys, tokens, items, targets, feedback | Identical rows |
| Console sessions | Identical rows; the 5-minute cache cookie is remade |
| Check lease, rate limits | Start fresh |
| Email alerts | Off until `RESEND_API_KEY` is set |
| `server_outdated` | Not run on Docker |
| Events queued during the move | Devices resend them after cut-over |
| Ramps | Stored step and `step_started_at`; the owner resumes the paused release |

A new `TORQ_AUTH_SECRET` only invalidates the cache cookie signed with it
(`packages/torq-server/src/session.ts:30-47,85-87`); the session is a D1 row (`:89-95`), so members stay signed in.

### 8. `abort`, rollback and `finish`

*   **`abort` before the point of no return** redeploys both Workers without moving mode. Nothing else changed, so
    nothing else is undone. `.torq/move/` is kept.
*   **`abort` after it** (the Workers still exist): redeploys without moving mode with their routes, deletes the DNS
    records it created, and re-certifies K1 with a `seq` above K2's, because a device may hold K2's statement: this app
    directly, other apps from the K1 statements their `sign` files hold. If `.torq/move/` is lost, run `torq keys
    certify` in each app's checkout against Cloudflare; `.torq/server-key.pub` still holds K1 until `cutover` step 4.
    `abort` is also the emergency control during moving mode (Limits).
*   **Rollback after `cutoverAt`** is manual, in the docs: the Workers are gone, and with the device Worker its secrets,
    K1 included. Redeploy (`torq deploy` makes a new key, `torq.md` lines 1897-1905), put Docker in moving mode, export
    its database with `.dump`, import it into D1 (a Time Travel bookmark first), and certify each app with a `seq` above
    Docker's.
*   **`finish`** (7 days after `cutoverAt`, or `--now`) prints the commands that delete the D1 database and R2 bucket,
    after a last backup, and the certificate Cloudflare issued.

### Privacy and security

*   The R2 and DNS tokens are typed at the prompt, held in memory and never written. The R2 token is read-only.
*   `.torq/move/` holds the database (emails, token hashes, error reports) and K2 in `docker/.env`; `.torq/` is ignored
    by git and `finish` deletes the folder after asking. K2 and the host's `.env` are as private as any Docker
    deployment's. The statements and `server-key.pub` hold public halves only.
*   Cloudflare never receives K2 (MD3).

## Alternatives Considered

### Alternative A: A `308` redirect from the old Worker to a new host

*   **Description:** The Worker redirects to the Docker host's own name.
*   **Reason for Rejection:** iOS's behaviour with a POST body across a `308` is undocumented, and a statement cannot
    name two addresses.

### Alternative B: Load K2 into Cloudflare's free slot and certify there

*   **Description:** Put K2 in the Worker's empty slot as a rotation and certify every app on Cloudflare.
*   **Reason for Rejection:** It changes Cloudflare before the point of no return, needs a key made on the operator's
    machine loaded into Cloudflare, fails when both slots are set, and is unnecessary: answers carry their statements.

### Alternative C: A new key on Docker, certified after cut-over

*   **Description:** Docker starts with its own key; each app is certified once DNS has moved.
*   **Reason for Rejection:** Signed-answer binaries get no updates until each app's repository certifies.

### Alternative D: A server-side import from `/data/import/`

*   **Description:** The container imports a dump and fetches R2 itself on first start.
*   **Reason for Rejection:** The host would need the R2 token, and a failed import happens on the production host.

### Alternative E: A pass-through Worker for `workers.dev` servers

*   **Description:** A Worker at the old name forwards to the Docker host with a shared secret.
*   **Reason for Rejection:** [`notifications.md`](notifications.md) Alternative D rejected a proxy with a shared
    secret, and it keeps Cloudflare in the path. It is not needed for v1.

### Alternative F: A certificate before DNS moves, or proxied records

*   **Description:** DNS-01 issuance, or a Cloudflare Origin CA certificate with a proxied record.
*   **Reason for Rejection:** The stock `caddy:2` image has no DNS module, and the proxied path keeps Cloudflare in the
    path. Neither removes the stretch before the records exist.

### Alternative G: Answer launches read-only in moving mode

*   **Description:** The old Workers keep answering launches, signed, with `eventsAccepted: false`, by wrapping the D1
    and R2 bindings so writes are refused (r2 and r3 of this design).
*   **Reason for Rejection:** It needs binding wrappers, a SQL classifier and carve-outs for writes on read paths, and
    settle and checksum steps to prove nothing slipped through. Its benefit is updates for the hours of the move, while
    publishes and rollbacks are refused anyway. Launches fail safely instead (owner approval 3).

### Alternative H: Copy everything during moving mode

*   **Description:** Copy `torq.db` and all objects to the host after moving mode starts.
*   **Reason for Rejection:** It lengthens moving mode by the object copy, with no gain.

### Alternative I: No console host

*   **Description:** The console moves to the server address; the owner runs `torq console recover` and each member
    joins again by a new invite.
*   **Reason for Rejection:** Every member must enroll a new passkey in a move meant to be invisible, to save one
    variable and one Caddy site.

### Alternative J: One interactive command, or nine phases

*   **Description:** A single long command, or a command per step with a large state file.
*   **Reason for Rejection:** The operator is needed between steps, so one command cannot resume; nine phases hold more
    state than the server and a few timestamps already give.

### Alternative K: Keep the Workers until `finish`

*   **Description:** Leave both Workers deployed, in moving mode, for the window.
*   **Reason for Rejection:** An old checkout's `torq deploy` can redeploy them with their routes and take the name back
    (Risks).

### Alternative L: Migrate during the import

*   **Description:** Let the import apply newer migrations.
*   **Reason for Rejection:** Two changes at once; MD11 requires equal versions.

### Alternative M: Paged reads instead of `wrangler d1 export`

*   **Description:** Copy each table with keyed `SELECT` pages through D1's query API while the Workers are in moving
    mode.
*   **Reason for Rejection:** More code and a token with D1 read access. Launches already fail in moving mode, so a
    non-blocking read gains nothing.

### Alternative N: Start the Docker container only at cut-over

*   **Description:** Leave the container stopped until the records resolve, so no checks-off switch is needed.
*   **Reason for Rejection:** Nothing about the host, the image or the imported database is checked before the point of
    no return.

## Future Work

*   A `workers.dev` server could move with Alternative E's proxy if teams ask for it.

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| The D1 export runs long | Moving mode runs long | Spike; the limit and its warning |
| Detach leaves stale DNS | The address reaches Cloudflare | Not seen in the spike (Open Question 1); `cutover` checks and waits |
| Row counts differ | Data loss | `export` stops; `abort` |
| A checkout certifies after `prepare` | K2 `seq` too low | `export` checks; sign again |
| An app's release key is elsewhere | It cannot be signed here | `prepare` lists it; `sign` |
| A release key was rotated | Older builds reject K2 | `sign` keeps the signer (MD3) |
| An old CLI runs `torq deploy` | It could take the name back | Workers deleted; PR M2 refusal |
| Moving mode lasts long | No kill switch | Limit and warning; `abort` |
| Rollback after cut-over is manual | Slow recovery | Docs; Time Travel bookmark |
| The DNS change | Failed launches | Events kept; next launch works |
| A leaked token or `.torq/move/` | Data or K2 exposed | Memory-only tokens; `finish` deletes |

## Additional Resources

*   Cloudflare D1, "Import and export data" and wrangler `d1 export`:
    https://developers.cloudflare.com/d1/best-practices/import-export-data/,
    https://developers.cloudflare.com/workers/wrangler/commands/d1/ (the export blocks the database).
*   Cloudflare D1, "Time Travel": https://developers.cloudflare.com/d1/reference/time-travel/
*   Cloudflare R2, S3 API tokens and pricing: https://developers.cloudflare.com/r2/api/tokens/,
    https://developers.cloudflare.com/r2/pricing/
*   Cloudflare Workers, Custom Domains and routes:
    https://developers.cloudflare.com/workers/configuration/routing/custom-domains/,
    https://developers.cloudflare.com/workers/configuration/routing/routes/
*   Cloudflare API tokens: https://developers.cloudflare.com/fundamentals/api/get-started/create-token/
*   Bun, `S3Client`: https://bun.sh/docs/api/s3; RFC 2308 (negative caching): https://www.rfc-editor.org/rfc/rfc2308

## Detailed Implementation Plan

### Spike (not merged), and the gate

On a spare host name and a throwaway Cloudflare account: detach a Custom Domain and record whether its record goes away
and whether an A/AAAA can be added (Open Question 1); time `wrangler d1 export --remote` on a 1 GB database (2); time
DNS and Caddy, read the old record's TTL and the zone's SOA minimum, redeploy a Custom Domain with an old CLI over an
existing record, and try `docker compose cp` into a created container (3). Load the dump with `bun:sqlite` and diff
`sqlite_sequence`. Also confirm that `wrangler delete` runs with no TTY (it may need `--force`) and that the console
Worker can be deleted before the device Worker; the dump's exact contents (N1 below); the Cloudflare API paths and token
permissions in PR M2's credentials list; and that `wrangler d1 execute --remote --json` prints what the reads below
parse.

**Gate.** This document is revised with the spike's answers, and the owner approves item 4, before PR M2 starts. Until
then MD8, MD12 and the dump handling in PR M2 are provisional.

### Spike results (2026-12-19)

Run on a spare zone of a real account with wrangler 4.x and its OAuth login: two Workers with Custom Domains, and a D1
database of 288 MB (5,000 small rows with an index, 150 rows of 1.9 MB random blobs, a table with `AUTOINCREMENT` and
a trigger). About 10,200 rows were written in all, to stay inside a free plan's daily limit. Everything was deleted
afterwards.

*   **Detach (Open Question 1, part).** `DELETE /accounts/<account>/workers/domains/<id>`, with the id from
    `GET .../workers/domains`, succeeded with the OAuth token (its scopes include `workers:write` and `zone:read`). The
    name stopped reaching the Worker within 10 s, and the list was empty afterwards. That token cannot read or write DNS
    records (API error 10000), and `wrangler login` offers no DNS scope, so `cutover` still needs a token with Zone →
    DNS → Edit, as section 6 says.
*   **Detach and DNS (Open Question 1), a second run.** On a name with no record before it, with an API token holding
    Account → Workers Scripts → Edit, Zone → Workers Routes → Edit, Zone → DNS → Edit and Zone → Zone → Read on one
    zone. Which of the two Workers permissions the detach needs was not isolated.
    *   While the Custom Domain is attached, the zone shows one record for the name: `AAAA 100::`, proxied, with
        `meta.read_only: true` and `meta.origin_worker_id`. Creating an A record for the name is refused: "A DNS record
        managed by Workers already exists on that host" (code 81062). So `cutover` must detach before it creates.
    *   The detach answers with an empty body, not JSON. The record was gone at the first check, 4 s later, and none
        was left behind. HTTPS to the name then answered 522 and 530 from Cloudflare's edge.
    *   An A (`192.0.2.10`) and an AAAA (`2001:db8::10`), DNS only, with a 60 s TTL, were created at once, and
        `1.1.1.1` answered both within 20 s.
*   **A redeploy over the team's records (Open Question 3, part).** `wrangler deploy` with the Custom Domain still in its
    config, as an old CLI's deploy would run, uploads the Worker and then fails: "Hostname … already has externally
    managed DNS records (A, CNAME, etc). Delete them first or try a different hostname" (code 100117). The A and AAAA
    records were left as they were. So `abort` must delete its records before it redeploys, as section 8 orders.
*   **`wrangler delete --force`.** With stdin from `/dev/null` and no TTY it exits 0 in about 12 s, and it removes the
    Worker's Custom Domain too; the name stopped reaching the Worker within 4 s. Deleting the console Worker before the
    device Worker was not tried.
*   **Deploy.** `wrangler deploy` with a Custom Domain took 4 to 6 s for the triggers; the name answered at once.
*   **Export time (Open Question 2).** 256 s for the 288 MB database (dump 573 MB, blobs as hex); 237 s with
    `--compatibility sqlite3_cli_only`; 8 s with `--no-data`; 9 s for a 2.5 MB database. About 8 s plus 0.85 s per MB:
    1 GB is about 15 minutes. MD12 stands.
*   **Export flags.** `--remote`, `--output` (required), `--table` (repeatable), `--no-schema`, `--no-data`,
    `--compatibility d1|sqlite3_cli_only`. It runs unattended with no TTY.
*   **Dump contents (N1).** The default format starts with `PRAGMA defer_foreign_keys=TRUE;`, has no BEGIN/COMMIT, and
    quotes names (`INSERT INTO "t" ("id","v") VALUES(...)`). Tables and their rows come first, then
    `DELETE FROM sqlite_sequence;` and its rows with their `seq`, then indexes, then triggers on one line
    (`... BEGIN ...; END;`). `_cf_KV`, which D1 keeps in `sqlite_master`, is left out; no `sqlite_stat*` appeared. So
    the dump carries `sqlite_sequence`, and the import keeps it rather than rebuilding it. Both formats loaded into
    `sqlite3` in 3 to 4 s with matching counts and a clean `integrity_check`.
*   **A link to the whole database.** The export runs on Cloudflare, and wrangler prints the presigned R2 link it
    downloads the dump from, valid for an hour. Torq keeps wrangler's output out of its own output, `--json`, logs and
    error text.
*   **`wrangler d1 execute --remote --json`** prints a JSON array: `[0].results` holds the rows, `[0].meta` holds
    `rows_read`, `rows_written`, `size_after` and `duration`.
*   **`docker compose cp` into a created container (Open Question 3, from reading, not a test).** The Engine's copy
    opens the container's filesystem with `openContainerFS` (`moby/daemon/containerfs_linux.go`, master of
    2026-11-24), which calls `setupMounts` and binds every volume into a private mount namespace, with no check that
    the container runs. `docker compose cp` (`docker/compose/internal/containerops/cp.go`) lists the service's
    containers including stopped ones, sends the same `CopyToContainer` call, and reads a tar stream from stdin when
    the source is `-`. So `docker compose create torq && docker compose cp data/. torq:/data/` should fill the
    `torq-data` volume. A run on a Docker host still has to confirm it.
*   **Still open (Open Question 3).** Caddy's certificate time, resolvers that cache the old record longer than
    `1.1.1.1` did, and a run of the copy steps on a Docker host. They need a Docker host and a real Docker cutover.

### PR M1: Server pieces (`server/move-support`)

Create:

*   `packages/torq-server/src/moving.ts`: `isMoving(env)` and `movingResponse()`, which returns `errorResponse('moving',
    'This server is moving to Docker; try again after cut-over')` from `http.ts`, the `{ error, message }` body the
    CLI's `failure()` reads.
*   `packages/torq-server/test/moving.test.ts`, `packages/torq-server/test/cloudflare-only/moving-cron.test.ts`.

Modify:

*   `packages/torq-protocol/src/api.ts`: `moving: 503` in `ERROR_CODES` (`:128-154`); `HealthResponse` gains `target:
    'cloudflare' | 'docker'` and `moving: boolean` (`:288-300`).
*   `packages/torq-server/src/health.ts`: `healthBody` takes an env widened with `TORQ_TARGET?: 'docker'` and
    `TORQ_MOVING?: '1'` (`:9-20`) and reports `target` (`docker` when `TORQ_TARGET` is set, else `cloudflare`) and
    `moving`. `env.ts`: `TORQ_MOVING?: '1'` on `DeviceEnv` and `ConsoleEnv`; `TORQ_TARGET` is already on `ConsoleEnv`
    (`:34`) and set by `bun.ts:175`, and `DeviceEnv` gains it.
*   `packages/torq-server/src/device.ts` (`fetch`, `:92-98`): when moving, only `GET /v1/health` and `GET
    /v1/bundles/<sha>` run. `console.ts`: when moving, only `GET /v1/health` runs, and `scheduled` (`:46-48`) returns at
    once. The console Worker has no bundles route. Its static files (`run_worker_first` lists only `/v1/*`,
    `packages/torq-cli/src/wrangler-config.ts`) come from the assets layer without running the Worker, so they still
    load in moving mode while its API answers `503`.
*   `packages/torq-server/src/bun.ts`: `readConfig` reads `TORQ_MOVING` (`ServerConfig.moving`, passed into `env`, the
    rollback path), `TORQ_CHECKS` (`0` sets `timer: false`; any other value or none leaves it on) and `TORQ_CONSOLE_URL`
    (`ServerConfig.consoleUrl`, validated like `TORQ_PUBLIC_URL`, `ConfigError` otherwise). `handle` chooses the origin
    by route: `DEVICE_ROUTES` (`:34`) get `publicUrl`, every other route gets `consoleUrl ?? publicUrl` (replaces
    `:201`). `tick` (`:227`) returns at once when `config.moving`, so a moving server runs no pass even if a test or a
    caller ticks it; `runPass` (`:236`) has the same guard.
*   `packages/torq-server/src/feedback.ts`: export `imageType` (`:26`), so the CLI types `feedback/` objects as the
    server does.
*   `packages/torq-server/test/target.ts`, `test/target.bun.ts`, `test/target-types.ts`: `call(path, init, overrides)`
    takes `overrides: CallOverrides` (a new `Partial<TestEnv>` alias in `target-types.ts`) and calls the handler with `{
    ...env, ...overrides }`, as `consoleCall` already does; `target.ts`'s `runScheduled(at, overrides)` does the same
    for the cron.
*   `packages/torq-server/test-bun/server.test.ts`, `test-bun/helpers.ts`: tests and a `withEnv(vars, fn)` helper that
    sets and restores `process.env` around `readConfig`.
*   `apps/docs/content/docs/self-hosting-docker.mdx`: the three variables and the two-site Caddyfile.

Tests. Shared, in `test/moving.test.ts` through `call(path, init, { TORQ_MOVING: '1' })` and `consoleCall(path, init, {
TORQ_MOVING: '1' })`: the device handlers answer health (with `moving: true`) and a bundle and answer launch, publish
and feedback `503` with code `moving`; the console handlers answer health only and `503` sign-in. Workers-only: the
console's `scheduled` with `TORQ_MOVING` does nothing. In `test-bun/server.test.ts`: a server started with `moving:
true` ticks without writing a `check_runs` row; `TORQ_CHECKS=0` leaves `timer` false and `1` or unset leaves it true;
`TORQ_CONSOLE_URL` is validated; a passkey ceremony on the console origin succeeds and a console POST at the server
address fails the Origin rule; a device route at the console host is still answered as `publicUrl`; health reports
`target: docker`.

### PR M2: The CLI (`cli/move`)

Create: `packages/torq-cli/src/commands/move.ts` and, beside it, `move-d1.ts`, `move-objects.ts`, `move-cloudflare.ts`,
`move-files.ts`, `move-server.ts`; `packages/torq-cli/test/move.test.ts`, `move-files.test.ts`, `move-objects.test.ts`;
`apps/docs/content/docs/move-to-docker.mdx`.

Modify: `packages/torq-cli/src/cli.ts`, `args.ts`, `docker.ts`, `wrangler-config.ts`, `commands/deploy.ts`,
`commands/deploy-docker.ts`; `packages/torq-cli/build.ts`; `packages/torq-cli/test/cloud.ts`, `test/helpers.ts`,
`test/args.test.ts`, `test/docker.test.ts`, `test/deploy.test.ts`; `packages/torq-cli/src/upload-retry.ts`;
`apps/docs/content/docs/cli-reference.mdx`; `apps/docs/content/docs/meta.json` (add `"move-to-docker"` after
`"self-hosting-docker"`).

Reused as they are: `packages/torq-cli/src/keys.ts` (`makeServerKey` `:44`, `nextStatementSeq` `:93-98`,
`signServerStatement` `:116-161`).

**Commands.** `torq move <phase>` is flat, and Docker is the only target. `args.ts` gets `COMMANDS.move` with
`subcommands`, the one-level shape of `keys` (`packages/torq-cli/src/args.ts:68-98`, parsed by `parseCommand`,
`:645-695`):

*   `prepare`: `--account-id <id>` (string), `--new-statement-key` (boolean).
*   `export`: `--account-id <id>`, `--new-statement-key`.
*   `cutover`: `--ip <v4>` and `--ipv6 <v6>` (strings, at least one), `--host-checked` (boolean), `--account-id <id>`.
*   `abort`: `--account-id <id>`.
*   `finish`: `--now` (boolean).
*   `sign`: positional `<input-file>` (the `sign-input.json` copied from the main checkout), `--new-statement-key`,
    `--out <file>` (default `./<appId>.statements.json`; the app id comes from this checkout's `torq.json`).

`cli.ts`: `case 'move' beside `case 'keys'` (`:86`), calling `runMove(ctx, parsed, deps.move())`, and `CliDeps` gains
`move: () => MoveDeps` (`:36-44`; `realCliDeps` at `:46-52` builds it). `move.ts` holds the commands.

**`MoveDeps`**, like `DeployDeps`: `{ run: WranglerRunner, server: DeployDeps['server'], r2: (credentials) =>
ObjectStore, startServer, now, sleep, resolve }`. `ObjectStore` has `list(prefix)` and `get(key)` returning bytes and a
content type; the real one wraps `Bun.S3Client` at `https://<account>.r2.cloudflarestorage.com`. `startServer` is the
in-process seam below; `resolve` is the DNS lookup `cutover` waits on. Tests pass fakes for all of them.

**Credentials, in prompt order.** Every prompt uses `ctx.readSecret` (`packages/torq-cli/src/context.ts:14`), is held in
memory and is never written or printed. The account id comes from `--account-id`, else `CLOUDFLARE_ACCOUNT_ID`, else a
prompt first.

*   `prepare` and `export`: the R2 access key id, then the R2 secret access key (an R2 API token with Object Read on the
    bucket).
*   `cutover` and `abort` after the point of no return: a Cloudflare API token with Account, Workers Scripts, Edit and
    Zone, Workers Routes, Edit (the Custom Domain detach: a token with both detached one in the spike, which one it needs
    was not isolated), Zone, Zone, Read, and Zone, DNS, Edit.
*   The zone id is found with `GET /zones?name=<suffix>`, trying the host's parent suffixes from longest to shortest. A
    Custom Domain's record id is found with `GET /accounts/<account>/workers/domains?hostname=<host>` (confirmed by the
    spike). The DNS calls are `POST /zones/<zone>/dns_records` (`type` A or AAAA, `proxied: false`, `ttl: 60`) and
    `DELETE /zones/<zone>/dns_records/<id>`. The detach is the call in section 6. Every call goes through `ctx.fetch`,
    so a test fake sees all of them, and a non-success reply stops with Cloudflare's own message.

**Reads while moving.** Moving mode refuses the admin API, so reads go to D1 with a helper on the existing
`WranglerRunner` (`packages/torq-cli/src/commands/deploy.ts`): `d1Query(run, sql)` runs `wrangler d1 execute DB --remote
--json --command <sql>` in `.torq/server` (binding `DB`) and parses as `e2e/lib/server.ts` does,
`JSON.parse(stdout.slice(stdout.indexOf('[')))` then `flatMap(entry => entry.results)`. The SQL, all read-only:

*   (a) Active ramps: `SELECT p.release_id, p.app_id, p.platform, p.channel FROM ramps p JOIN releases r ON r.id =
    p.release_id WHERE p.state = 'active' AND r.paused = 0`. `prepare` and `export` refuse on any row and name each
    release; a `held` ramp and a paused release wait (`ramp.ts:171`).
*   (b) The checks wait: `SELECT id FROM check_runs WHERE finished_at IS NULL AND started_at > '<now minus 5 minutes,
    ISO>'`, polled every 5 seconds for 2 minutes, then it stops.
*   (c) Row counts: `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE
    '_cf_%'`, then `SELECT count(*) AS n FROM "<table>"` for each, compared with `SELECT count(*)` on the built
    `torq.db`.
*   (d) Signed-answer binaries, run on the built `torq.db` before the statements are imported: `SELECT DISTINCT app_id,
    platform FROM binaries WHERE signed_answers = 1`, for both platforms. An app with a row but no statement file stops
    `export`, so an app that gained a signed-answer build after `prepare` is never left out. `prepare` finds the same
    set from `GET /v1/admin/binaries`, which is per app and platform (`packages/torq-server/src/admin.ts:277-293`).

**Redeploying the Workers.** `deployWorkers(ctx, deps, { moving })` is factored out of `runDeploy`
(`deploy.ts:263-459`). It first runs `refuseDowngrade(ctx, config.server, schemaOf(deps.server.migrationsDir))` (`:162`,
as `:288` does), so an older CLI cannot redeploy over a newer schema. It then copies this CLI's `worker.js` and
`migrations/` into `.torq/server` and `console.js` and `assets/` into `.torq/console` from `deps.server`, removing the
old `migrations/` and `assets/` first, as `runDeploy` does (`:333-340`), so the redeployed code is this CLI's. It takes
the domain from `torq.json`'s server host and `databaseId` from the existing `.torq/server/wrangler.jsonc`, and writes
both `wrangler.jsonc` files with `deviceConfig` and `consoleConfig` (they gain `moving?: boolean`, which adds `vars: {
TORQ_MOVING: '1' }`), then runs `wrangler deploy` in `.torq/server` and `.torq/console`. It runs no migrations, secrets
or certification. `export`, `abort` and a rollback use it. `refuseServerMove` (`:111-143`) runs only inside `runDeploy`
and passes when `--domain` equals the server host, so a later `torq deploy --domain <server host>` is unaffected.

**The in-process server** (sections 2 and 5). `findServerFiles()` (`deploy.ts`) gains `bunFile` in both layouts, and
`DeployDeps.server` and `MoveDeps.server` carry it; `packages/torq-cli/build.ts:35-38` copies `bun.js` into
`dist/server/`. `startServer(deps, options)` imports the file and types it with a local interface (`start(config)`
returning `{ handle, env, stop }`). The CLI builds `ServerConfig` directly: `publicUrl` (the server origin),
`adminToken` and `authSecret` (from `.torq/move/docker/.env`), `dataDir`, `port: 0`, `trustProxy: false`, `dev: false`,
`serverKeyA` (K2) with `serverKeyCurrent: 'A'`, `migrationsDir` and `consoleDir` (from `deps.server`), `timer: false`
and a silent `log`. `AdminApi`'s fetch calls `running.handle(new Request(url, init))`, so no port is opened.
`running.stop()` runs before any copy. The import uses `.torq/move/data` itself; the verification copy is made after
`stop()`: a copy of `torq.db` in a scratch folder with `objects/` symlinked to `.torq/move/data/objects`, so objects are
not duplicated, which is safe because the launches write only to the database. Its launch request is `{ appId, platform,
channel, installId: 'verify-<n>', binaryVersion` (the version of a `binaries` row with `signed_answers = 1` for that app
and platform)`, frameworkId, framework` (the release's)`, currentUpdateId: null, failedUpdateIds: [], events: [], nonce`
(22 random base64url characters)`, statementSeq` (the frozen row's)` }`, one for each app, platform and channel with a
release. Starting the server leaves `torq.db-wal`, `torq.db-shm` and `backups/` in that folder, and `export` removes all
three before it prints the copy commands.

**The dump** (`move-d1.ts`), the parts the spike may change marked (spike). Every run starts by removing
`.torq/move/dump.sql`, `.torq/move/data/torq.db`, `torq.db-wal`, `torq.db-shm` and `backups/` there (the objects stay),
so a rerun starts clean.

*   Export: in `.torq/server`, `wrangler d1 export DB --remote --output <cwd>/.torq/move/dump.sql` (the flag names are
    the spike's to confirm). The CLI refuses a nonzero exit or an empty file.
*   Load: `new Database('.torq/move/data/torq.db', { create: true })` from `bun:sqlite`; `PRAGMA foreign_keys = OFF`;
    `BEGIN`, `db.exec(dump)`, `COMMIT`, in one transaction, because the dump has no `BEGIN` of its own (spike); then
    `PRAGMA foreign_keys = ON`, `PRAGMA integrity_check` and `PRAGMA foreign_key_check` must be clean. A failure rolls
    back and leaves no `torq.db`. A dump with its own transaction or `PRAGMA` lines, or a `sqlite_stat*` table, is
    handled as the spike finds (spike).
*   `sqlite_sequence`: after the load, each row is set to D1's value, read with `SELECT name, seq FROM sqlite_sequence`
    through `d1Query` (an `UPDATE` where the row exists, an `INSERT` where it does not), so `releases.seq` and the other
    autoincrement counters continue (spike: the dump may already carry them).
*   `_cf_` tables: refused. A dump that creates a table named `_cf_*` stops the command, because the CLI does not know
    what it holds. D1's own `_cf_*` tables never reach the dump, so SQL (c) skips them when it lists D1's tables, and a
    test checks both.

**Objects** (`move-objects.ts`). It stages with the disk adapter's rules, mirrored because the adapter is not in
`bun.js`'s exports: a key is a path under `objects/`, with no empty or `.`-leading part, no `\`, not ending
`.meta.json`, at most 1024 characters (`packages/torq-server/src/adapters/r2-disk.ts`); a content type, when there is
one, goes in `<file>.meta.json` as `{"contentType": ...}`, and a stale sidecar is removed when there is none. By key
family, following the puts: `<sha256>` has none (`admin.ts:128`, `dash-assets.ts:131`); `maps/<id>/<sha256>` has
`application/gzip` (`dash-maps.ts:65-68`); `feedback/<uuid>` has the type from `S3File.stat()`, else `imageType(bytes)`
from PR M1, and the key is skipped with a warning when neither knows it. R2's `S3File.type` is empty, so the sidecars
are the CLI's to write. It hashes every `<sha256>` key and the last part of every `maps/` key against its bytes, and a
mismatch stops the command. A test writes the same keys through `createR2` (`r2-disk.ts:195`) and compares the two
folders.

**Files** (`move-files.ts`). Each has a `version` (now `1`) and a reader that refuses an unknown version, a missing
field or a wrong type, naming the file; `.torq/move/` is written with mode `0600`.

*   `sign-input.json`: `{ version, server, k1: { keyId, publicKey }, k2: { keyId, publicKey }, apps: [{ appId, seq,
    keyId, signerKeyId }] }`, where `seq`, `keyId` and `signerKeyId` are the app's stored statement.
*   `statements/<appId>.json` (in the main checkout's `.torq/move/`; `prepare` prints this path for each other app, and
    the operator copies the file `sign` wrote there): `{ version, appId, signerKeyId, releasePublicKeys: [...], k2: {
    seq, statement }, abort: { seq, statement } }`. `statement` is the object `putServerStatement` sends; `abort` names
    K1 and its `seq` is exactly `k2.seq + 1`, and the reader checks it.
*   `state.json`: `{ version, server, console, accountId, zoneId, preparedAt, movingSince, exportedAt, detachedAt,
    cutoverAt, dns: { server: { a, aaaa }, console: { a, aaaa } }, skippedApps }`. Timestamps are ISO strings or `null`;
    `dns` holds record ids; `abort` before the point of no return sets `movingSince` to `null`.

**Cutover's deletes and writes.** Step 4 of section 6 deletes the console Worker before the device Worker (the console
holds a service binding to the device Worker), with no TTY, so `wrangler delete` runs with `--force` (spike).
**Cutover's writes**, in this order, because `serverKeysFor` (`packages/torq-cli/src/commands/deploy-docker.ts:124-176`)
throws when `.torq/server-key.pub` exists and `.torq/docker/.env` has no key, or when the two differ. Step 4 of section
6 does this once Docker answers `target: docker`: copy `.torq/move/docker` to `.torq/docker`, dropping the `TORQ_CHECKS`
line; save K1's line to `.torq/move/k1-server-key.pub`; write `.torq/server-key.pub` as K2's; then rewrite `torq.json`.
It copies and does not call `runDockerDeploy`, which would write new keys and files. A later `torq deploy` on Docker
finds a matching key and keeps `TORQ_CONSOLE_URL` (below). `.torq/docker/.env` never holds `TORQ_CHECKS`;
`.torq/move/docker/.env`, the host's first file, holds `TORQ_CHECKS=0`, set with `setEnvValues`
(`packages/torq-cli/src/docker.ts:147`). To turn checks on, `cutover` prints `dockerCopyCommands()` for the clean folder
and `docker compose up -d`.

**`.env`.** `TORQ_CONSOLE_URL` joins `MANAGED` (`docker.ts:80-91`) and `EnvInput`/`envFile` (`:122`), so a later `torq
deploy` keeps it. `TORQ_CONSOLE_DOMAIN` is a new compose variable, also `MANAGED`: `composeYaml()` passes it to `caddy`
beside `TORQ_DOMAIN` (`:72`), and `caddyfile()` adds a second site `{$TORQ_CONSOLE_DOMAIN} { ... }` with the same body
only when given a console host; with none the output is unchanged. Both take an optional console host (`:49`, `:62`);
`deploy-docker.ts` reads it from the previous `.env` and passes it (`:65-66`), and keeps a stored `console` that differs
from `server` (`:81`).

**The `503 moving` message.** Mapped once, in `failure()` (`packages/torq-cli/src/api.ts:50-63`): the server's body `{
error: 'moving', message }` already becomes `HttpError(503, 'moving', ..., sentence)` with the message as the sentence,
so `api.ts` needs no new case; a test asserts it. `retryUpload` (`packages/torq-cli/src/upload-retry.ts:10-26`) retries
`HttpError` with status 500 or more, so it exempts code `moving`; `publish.ts` is not touched. `deploy.ts` also refuses
a Cloudflare deploy when health reports `target: docker`.

**`abort` after the point of no return**, in this order, each step skipped when its record in `state.json` is already
gone, so a failure at any step is fixed by running `abort` again: (1) delete the DNS records by their ids; (2) redeploy
both Workers without moving mode, with their routes, which recreates the Custom Domains; (3) wait for `/v1/health` at
the server address to report `target: cloudflare`, `moving: false`; (4) re-certify K1 with the abort statements (this
checkout's; other apps' from their `sign` files) through `AdminApi.putServerStatement`; (5) set `movingSince` and
`detachedAt` to `null`. If `.torq/move/` is lost, section 8's manual route applies.

**Tests** (`packages/torq-cli/test/move.test.ts`, `move-files.test.ts`, `move-objects.test.ts`, `args.test.ts`):

*   `test/cloud.ts` (Modify): the `Cloud` fake answers `wrangler d1 execute` from a map of SQL to rows, and `cloudFetch`
    answers the zone, Custom Domain and DNS calls from `domains` and `dns` records, so a test can fail any one.
    `test/helpers.ts` (Modify): `makeContext(cwd, env, stdin, secret)` takes `secret` as a string or an array consumed
    one prompt at a time, because the prompts are now several and ordered.
*   `prepare`: refuses a `workers.dev` host, a Docker target, an active ramp, a CLI and Workers version that differ, and
    a checkout with no `.torq/server/wrangler.jsonc`; a second run reuses K2; an app with no signed-answer binary is
    skipped; it prompts in the listed order and writes no token.
*   `sign`: with a rotated release key refuses, and with `--new-statement-key` signs; prints K2's key id; `abort.seq` is
    `k2.seq + 1`; refuses an unknown input `version`.
*   `export` (dump): the export args and output path; a rerun removes `torq.db`, the WAL files and `backups/` first; a
    load failure leaves no `torq.db`; `sqlite_sequence` matches D1's; a dump with a `_cf_` table is refused while D1's
    `_cf_` tables are ignored by (c); the verification copy shares `objects/` and the launch body is as above.
*   `export`: refuses when an app has a signed-answer binary and no statement file (the case of a build added after
    `prepare`), when `--new-statement-key` is needed and absent, when the dump's row counts differ, when a bundle object
    is missing or its hash differs, and on a `_cf_` table; the import refuses a wrong key and a `seq` that is too low;
    it removes the WAL files and `backups/`; a repeat after a stop works.
*   `cutover`: refuses without `exportedAt`, `torq.db` or `--host-checked`, and when the Workers no longer report
    moving; a failure after detaching resumes without detaching twice; records the DNS ids; writes in the order above
    and a later `runDeploy` on Docker finds a matching key; prints the clean-folder commands.
*   `prepare` refuses when `state.json` has `movingSince`; `abort` refuses once `cutoverAt` is set and points to the
    manual rollback in the docs.
*   `abort`: before the point of no return only redeploys; after it, every step, and a failure at step 2 then a second
    run finishes.
*   `deploy` on Docker keeps the console host; `torq publish` and a retry show the `moving` sentence and make one
    attempt.
*   Parser: each command's flags, a missing `sign` input, unknown flags.

### PR M3: End-to-end move fixture (`e2e/move`)

Modify: `e2e/run.ts`, `e2e/lib/server.ts`, `e2e/README.md` (if it lists the scenarios). No file is created. `e2e/run.ts`
gains a scenario function `moveScenario`, run with `--only=move` (parsed at `:58`; the existing `--only=stability` and
`--only=assets` branches are the model) and listed in the file's header comment. It replays the data path with the CLI's
own functions: two apps (one signed by `sign`), a ramp and queued events on the Workers target; moving mode through a
restart with `TORQ_MOVING=1`; a local D1 export with `wrangler d1 export --local`; staging; the statement import; and
the Docker entry started on the exported data with K2 and the same admin token. Devices get signed answers with no
`answer_rejected`, events arrive and `releases.seq` continues. Cloudflare API and DNS steps are covered by PR M2's unit
tests with fakes. A second case runs a `workers.dev` address and expects the refusal.

`e2e/lib/server.ts` needs these hooks:

*   `StartOptions` gains `dataDir` (`startDocker` hardcodes `join(dir, 'data')` at `:114` and removes `dir` first),
    `token` and `serverKeySecret`, so Docker can start on the exported data with the Workers' token and K2.
*   The Workers target exposes `persist` (its state directory, `:222`) and `device.jsonc`, so the scenario can export
    from it.
*   A restart-with-vars hook: `rotateServerKey` already rewrites `device.jsonc`'s vars and respawns, and `TORQ_MOVING`
    uses the same path.
*   `parseServerUrl` accepts https only, so the scenario gives the CLI functions the server's `https://` address and its
    fetch maps it to the local `http://` origin.

### Verification Plan

*     Every PR: `bun run typecheck`, `bun run lint`, `bun run test`, `bun run format:check`.
*     PR M1: `bun run --cwd packages/torq-server test:bun-target`, `size`, the Docker image build.
*     PR M2: `bun run --cwd packages/torq-cli test` and a `smoke:pack` run.
*     PR M3: `bun run e2e --only=move`, `bun run e2e` and `bun run e2e --target docker`.
*     Before release: one real move of a staging deployment with a phone on a signed-answer build; record
    `answer_rejected` counts, moving mode's length and the failed launches in the PR.
