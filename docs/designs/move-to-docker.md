# Moving a live Cloudflare deployment to Docker

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Draft
*   **Version:** r1
*   **Revision log:** r1 (2026-12-18): first draft, split out of [`notifications.md`](notifications.md) (r3) and
    written from a read of the CLI, server and device code and Cloudflare's current documents. The author asked for
    the draft without section gates; every Decision below is **proposed** until reviewed.
*   **Date:** 2026-12-18
*   **Amends:** [`dashboard.md`](dashboard.md), Non-Goals ("Moving a live app between Cloudflare and Docker without a
    new store build"), and [`torq.md`](torq.md), where it says the server address is fixed for a binary's life (the
    address stays; only what answers at it changes).
*   **Needs the owner's approval before it is Approved:**
    1.  Removing the dashboard.md Non-Goal above.
    2.  Loading a server key made on the operator's machine into the Cloudflare Worker (the shared-key step, M3).
        Today the CLI makes the Cloudflare key itself and never keeps the private half.
*   **Inputs:** `packages/torq-cli/src/commands/deploy.ts`, `deploy-docker.ts`, `keys.ts`, `config.ts`;
    `packages/torq-server/src/server-key.ts`, `launch.ts`, `admin.ts`, `bun.ts`, `ceremony.ts`,
    `adapters/migrate.ts`, `adapters/r2-disk.ts`; `packages/torq-native-core/ios/TorqVerify.swift`, `TorqStore.swift`,
    `js/launch.ts`; `apps/docs/content/docs/self-hosting-docker.mdx`; the Cloudflare documents in Additional
    Resources.

--------------------------------------------------------------------------------

## Overview

Torq deploys to Cloudflare by default. Notifications ([`notifications.md`](notifications.md)) run only on the Docker
server, so a team already on Cloudflare that wants them has to move. Today that means new store builds: the server
address is compiled into every binary, and `torq deploy --move-server` only lifts the CLI's refusal to change it.

This design moves a live deployment to Docker **at the same address**, with no store build, no lost releases, no lost
device data, and no period in which devices refuse updates. It adds one command, `torq move docker`, which runs in
resumable phases, and three small server changes.

### Terms

*   **Server address**: `server` in `torq.json`, compiled into each binary. A device accepts a signed launch answer only
    when the statement in it names this address.
*   **Statement**: `{ appId, key, seq, server, v: 1 }`, signed with the app's release key. It tells devices which server
    key signs answers. The server keeps one per app (`server_statements`, keyed by `app_id`).
*   **Server key**: the P-256 key that signs launch answers, in slot `A` or `B`.
*   **Custom domain server**: one whose address is the team's own host name, bound to the Worker as a Workers Custom
    Domain. **`workers.dev` server**: one whose address is `<name>.<account>.workers.dev`.
*   **Freeze**: the minutes in which the old server answers `503 moving` so nothing changes while the data is copied.
*   **Cut-over**: the moment the address starts reaching the Docker host.

## The Problem

*   The private server key cannot be read back out of Cloudflare (Worker secrets are write-only). Docker can't start
    with the key devices trust, and until a statement certifies a new key, every signed-answer binary rejects every
    answer and gets no updates.
*   `torq deploy` on Docker refuses a checkout that has `.torq/server-key.pub` and no key in `.env`, and refuses a
    domain that answers with a key (`deploy-docker.ts:135-147`). That refusal is right for its job, so the move needs
    its own path.
*   The data is in D1 and R2. `wrangler d1 export` blocks the database while it runs, and R2 has no bulk download in
    wrangler.
*   Passkeys are bound to the console's host name (`ceremony.ts:24-27`). On Cloudflare the console is at
    `console.<domain>`; the Docker server serves it at the server's own address, so every passkey would stop working.
*   A `workers.dev` host name belongs to Cloudflare and can never point at another host.

## Goals

1.  A team on a custom domain server moves to Docker with one command run in phases, and every installed binary keeps
    receiving signed updates throughout.
2.  Releases, rollouts, ramps, statements, tokens, members, passkeys, alerts, items, error groups, feedback and every
    object in R2 arrive intact. `releases.seq` and every other `AUTOINCREMENT` counter continue from where they were.
3.  Devices lose no events: launches during the freeze get `503`, which keeps their queued events for the next launch.
4.  No publish, ramp step or check runs twice, and none is lost silently.
5.  Each phase can be stopped and resumed, and everything before cut-over can be undone with one command.
6.  A `workers.dev` server can move too, with a pass-through Worker left at the old host name.

## Non-Goals

*   Moving from Docker back to Cloudflare. Rollback is limited to the window before `finish` (section 7).
*   Moving between two Docker hosts (copy the volume; `self-hosting-docker.mdx` covers backups).
*   Changing the server address. That still needs new store builds and `--move-server`.
*   Running both servers at once. One writes at a time.

## Open Questions

1.  After the CLI detaches a Custom Domain through the API, is the DNS record Cloudflare made removed, and can the
    team then add its own A/AAAA record for that host name? Wrangler's source answers part of it: it changes Custom
    Domains only when the config still has at least one, replacing the whole set, so removing a Worker's last Custom
    Domain from the config and redeploying leaves it attached. Cloudflare's API documents `DELETE` ("Detaches a domain
    from a Worker") but says nothing about DNS, and community reports describe orphaned read-only records (error 1043)
    after a Worker was deleted before its domain was detached. The spike answers it on a spare host name.
2.  How big a D1 database can `wrangler d1 export --remote` export within a reasonable freeze? The spike times a 1 GB
    database.

## Critical User Journeys (CUJs)

### CUJ 1: A custom domain server moves with no lost updates

*   **Given** `torq.example.com` on Cloudflare, two apps with signed answers, 40,000 devices and a ramp in progress.
*   **When** the owner runs `torq move docker prepare`, `copy`, `freeze`, `export`, copies the folder to the host,
    starts it, runs `verify`, then `cutover` and, a week later, `finish`.
*   **Then** devices get signed answers from Docker within a minute of cut-over, the ramp continues from its step, and
    `answer_rejected` stays at zero apart from launches that hit the TLS window (section 5).

### CUJ 2: A `workers.dev` server moves

*   **Given** `acme.acme-co.workers.dev`.
*   **When** the owner runs the same phases with `--proxy`.
*   **Then** the Worker at that host name becomes a pass-through to the Docker host, and devices notice nothing.

### CUJ 3: The owner stops before cut-over

*   **Given** a move frozen and exported, and a Docker host that will not start.
*   **When** the owner runs `torq move docker abort`.
*   **Then** the normal Workers are deployed again within a minute and devices launch as before; the shared server key
    stays (it is a normal rotation).

## Technical Plan (Architecture)

### Decisions

| ID | Topic | Decision | Rationale | Alternatives |
| --- | --- | --- | --- | --- |
| M1 | Scope | Custom domain servers move directly; `workers.dev` servers move with a pass-through Worker (`--proxy`). **proposed** | Most teams that ship apps use their own domain; a `workers.dev` address can never leave Cloudflare, and the only alternatives are new builds or a proxy. | Refuse `workers.dev` (inline: strands those teams) |
| M2 | Same address | The address does not change, and no redirect is used. **proposed** | Whether iOS keeps a POST body across a 308 is undocumented, and a server can hold only one statement per app, so it cannot vouch for two addresses. | A 308 from the old Worker to a new host (inline) |
| M3 | Server key | Shared key: the CLI makes the Docker key locally, loads it into the Cloudflare Worker's empty slot as a rotation, and certifies every app on Cloudflare. Both servers then hold the key every statement names. **proposed**, needs owner approval 2 | No unsigned window: the imported `server_statements` rows sign at once on Docker. | A new key on Docker, certified after cut-over (inline: devices get no updates until each app's repo certifies) |
| M4 | Where data is built | On the operator's machine: the CLI (Bun) exports D1, builds `torq.db` with `bun:sqlite`, and downloads R2 with `Bun.S3Client` and a read-only R2 token typed at the prompt and never stored. The result is a folder the operator copies into the volume. **proposed** | Matches `torq deploy` on Docker, which never logs in to the host; no new tool (rclone) is needed. | A server-side `/data/import/` at first start (inline: the host needs the R2 token) |
| M5 | Freeze | Deploy both Workers in a `moving` build: the device Worker answers `503 { error: 'moving' }` to `/v1/launch`, feedback and every admin write, and still serves bundles and assets; the console is read-only and its cron does nothing. **proposed** | A `503` keeps devices' events (`launch.ts:430-460`); a device mid-download still gets its bundle; nothing writes during the export. | Freeze by pausing CI only (inline: launches still write) |
| M6 | Console host | Docker serves the console at its old host name (`console.<domain>`, or the console's `workers.dev` name through the proxy) with a new `TORQ_CONSOLE_URL`; passkeys keep working. **proposed** | Every member would otherwise need `torq console recover` and new passkeys. | Console at the server address (inline: everyone re-enrolls) |
| M7 | DNS and TLS | DNS only (grey cloud), as the Docker docs set up; cut-over accepts a window of up to a few minutes in which launches fail as network errors until Caddy has its certificate. **proposed** | A failed launch is harmless (no update that time, events kept). Avoids tying the Docker host to Cloudflare's proxy. | Proxied with a Cloudflare Origin CA certificate (inline: no window, but Cloudflare stays in the path; offered as `--proxied`) |
| M8 | CLI shape | `torq move docker <prepare|copy|freeze|export|verify|cutover|finish|abort|status>`, state in `.torq/move/state.json`. **proposed** | Each phase can take minutes to hours and needs the operator in between (copying to the host). | One long interactive command (inline: can't resume) |
| M9 | Rollback window | Cloudflare resources stay, with the Workers in `moving` mode, until `finish` (the CLI refuses `finish` before 7 days unless `--now`). **proposed** | D1 Time Travel covers 30 days on paid plans; stray writes to the old Worker are refused, not lost silently. | Delete at cut-over (inline: no way back) |
| M10 | Versions | Every phase checks that the CLI, the deployed Workers' schema and the image tag are the same Torq version. **proposed** | The Docker server refuses a migration it does not know, and the import keeps `d1_migrations`. | Migrate during import (inline: two changes at once) |

### 1. Preconditions (`prepare`)

`prepare` changes nothing on the server until every check passes:

*   `torq.json` has `target: cloudflare`; the deployed Workers answer `/v1/health` with this CLI's version and schema.
*   The address is a custom domain, or `--proxy` was given for a `workers.dev` address.
*   `.torq/admin-token` works against the server.
*   The Cloudflare account is logged in (`wrangler whoami`), as `torq deploy` needs today.
*   A rollout pause is not required: ramps and checks stop during the freeze because the console's cron does nothing,
    and resume on Docker from their stored state (section 6).

Then it writes `.torq/move/docker/` (`compose.yaml`, `Caddyfile`, `.env`) the way `torq deploy` on Docker would, with:
the existing admin token; a new `TORQ_AUTH_SECRET` (it signs only a 5-minute session cache cookie, so members are asked
for their passkey once); `TORQ_CONSOLE_URL`; `RESEND_API_KEY` left empty with a printed reminder (Worker secrets can't
be read back).

**The shared key (M3).** `prepare` makes key K2 locally and writes it to `.env` slot `A`. It loads K2 into the Worker's
empty slot (`TORQ_SERVER_KEY_B` or `_A`, whichever is free) and makes it current, as `torq keys rotate-server` does
today, but with the supplied key (`rotateCloudflare` gains a `key` argument). It then runs `torq keys certify`, which
signs a new statement per app naming K2 with a higher `seq`. Devices accept it at their next launch
(`TorqStore.swift:588-606`). If an app's release key is not in this checkout, `prepare` stops and lists the apps: each
must be certified from the checkout that holds its key before the move continues.

### 2. Copying objects (`copy`)

Objects never change once written, so they are copied before the freeze and topped up after it.

*   The operator makes an R2 API token with Object Read on the bucket and pastes it at the prompt. The CLI lists the
    bucket through the S3 API at `https://<account>.r2.cloudflarestorage.com` with `Bun.S3Client` and downloads every
    key missing from `.torq/move/data/objects/`, 8 at a time, checking each bundle and asset's SHA-256 against its
    name. `list()` pages with `continuationToken`.
*   For `feedback/` and `maps/` keys it writes the `<file>.meta.json` sidecar from the GET response's `Content-Type`
    (`S3File.type` is empty for R2 objects), which `adapters/r2-disk.ts` reads; without it screenshots lose their
    type.
*   It is safe to run again: it fetches only missing keys. Egress from R2 is free; a list call (1,000 keys) is a Class
    A operation ($4.50 a million) and each GET a Class B operation ($0.36 a million).

### 3. Freezing and exporting (`freeze`, `export`)

1.  `freeze` deploys both Workers built with `TORQ_MOVING=1` (M5). From here, CI publishes fail with `503 moving`,
    which `torq publish` reports as "This server is moving to Docker; publish after cut-over".
2.  `export` runs `wrangler d1 export <db> --remote --output .torq/move/torq.sql`. It blocks the database; with the
    Workers frozen nothing waits on it except bundle answers, which come from R2.
3.  It builds `.torq/move/data/torq.db` with `bun:sqlite`: WAL mode, then the dump inside one transaction (the dump
    has no `BEGIN`/`COMMIT` of its own). The dump holds `d1_migrations` as an ordinary table (so the Docker migration
    runner sees the database as current), `sqlite_sequence` as a `DELETE` followed by its rows, and `sqlite_stat*` as
    `ANALYZE sqlite_schema;` followed by rows; D1 leaves out its `_cf_*` tables, and the import refuses one anyway as a
    guard. A virtual table would abort the export; Torq's migrations create none.
4.  It runs `PRAGMA integrity_check`, `PRAGMA foreign_key_check` and compares row counts per table with
    `SELECT count(*)` run through `wrangler d1 execute --remote`. Any difference stops the move.
5.  It runs `copy` once more for objects written since.
6.  It prints the copy commands:

    ```sh
    scp .torq/move/docker/compose.yaml .torq/move/docker/Caddyfile .torq/move/docker/.env user@host:torq/
    rsync -a .torq/move/data/ user@host:torq/data/
    ssh user@host 'cd torq && docker compose create torq && docker compose cp data/. torq:/data/ && docker compose up -d'
    ```

The freeze lasts from step 1 until `cutover` finishes: a few minutes for a small database plus the copy to the host.

### 4. Verifying before DNS moves (`verify`)

The container cannot get a certificate yet, so `verify` runs inside it: the image gains `verify-move.js`, run with
`docker compose exec torq bun verify-move.js`, which checks and prints:

*   the schema matches the image, and `d1_migrations` holds every migration;
*   for each app, the stored statement's key is one the server holds (no unsigned answers);
*   every bundle and asset a live release names exists in `/data/objects/`;
*   a launch request for each app and platform, made in-process, gets a signed answer that verifies with the app's
    statement.

The operator pastes its last line (a hash of the results) into `torq move docker verify`, which records it in the
state file; `cutover` refuses to run without it.

### 5. Cut-over (`cutover`)

1.  Detach the Workers Custom Domains for the server and console host names with the API
    (`DELETE /accounts/:account/workers/domains/records/:id`), before any Worker is deleted; redeploying without the
    routes does not detach a Worker's last one. Then check through the DNS API that the record Cloudflare made is gone
    (Open Question 1). The Advanced Certificate Cloudflare issued for the host stays; `finish` lists it for deletion.
2.  The CLI prints the DNS records to add in the Cloudflare dashboard (A/AAAA to the host, DNS only), and waits until
    `https://<server>/v1/health` answers from the Docker host (it reports `"target": "docker"`).
3.  Caddy obtains certificates once DNS points at the host. Until then launches fail as network errors: harmless.
    With `--proxied`, the operator installs a Cloudflare Origin CA certificate in the Caddyfile before step 1, the
    record is proxied, and there is no window.
4.  The CLI rewrites `torq.json` (`target: docker`, `console`), writes `.torq/docker/` from `.torq/move/docker/`, and
    tells the operator to commit `torq.json`.

**`--proxy` (`workers.dev`).** Step 1–2 are replaced: the Workers at the `workers.dev` names are redeployed as a
pass-through Worker that sends each request unchanged to the Docker origin (`fetch(new Request(origin + path,
request))`) with the client's address in `X-Torq-Client-IP` and a shared secret header; the Docker server trusts that
header only with the secret (a new `TORQ_PROXY_SECRET`), so rate limits still count devices, not Cloudflare. Signed
answers verify because the bytes are unchanged and the URL is not signed (`TorqVerify.swift:133-138`). The Docker
host then needs its own host name for the proxy to reach; devices never see it. That name must not be a proxied
record in a zone where the Worker has a route, or the proxy's `fetch()` comes back to the Worker itself.

### 6. What carries over and what resets

| State | After the move |
| --- | --- |
| Releases, rollouts, statements, members, passkeys, tokens, alert targets, items, error groups, feedback | Identical (same rows) |
| Ramps | Their stored step and dwell start time carry over; the freeze counts as dwell time, so a ramp may step at the first check after cut-over |
| Check lease, in-memory rate limits | Start fresh on Docker, as after any restart |
| Console sessions | Ask for a passkey once (new `TORQ_AUTH_SECRET`) |
| Email alerts | Off until `RESEND_API_KEY` is set in `.env` |
| `server_outdated` check | Not run on Docker (one process) |
| Bundle bandwidth | Carried by the Docker host (`self-hosting-docker.mdx`, "Bandwidth") |

### 7. Rollback and finishing

*   **Before cut-over:** `abort` deploys the normal Workers again. Nothing was written elsewhere; K2 stays current
    on Cloudflare (a normal rotation). The `.torq/move/` folder is kept for another try.
*   **After cut-over, before `finish`:** the old Workers stay in `moving` mode, so stray writes (a CI job with an old
    `torq.json`, a cached DNS answer) fail loudly instead of landing in D1. Going back means: freeze Docker, export
    `torq.db` with `.dump`, strip `BEGIN`/`COMMIT`, import into D1 (Time Travel first bookmarks the pre-import state),
    redeploy the normal Workers, restore the Custom Domains, and certify each app again on Cloudflare with a `seq`
    higher than Docker's (devices reject an older statement). The docs describe this as a manual procedure; the CLI
    does not automate it in v1.
*   **`finish`** (after 7 days, or `--now`): deletes the Workers (keeping the proxy with `--proxy`), and prints the
    commands to delete the D1 database and R2 bucket, which the owner runs after downloading a last D1 backup. It
    clears K1's slot nowhere (Docker never had it).

### Privacy and security

*   The R2 token is read-only, typed at the prompt, held in memory and never written.
*   `.torq/move/` holds the database (members' emails, tokens' hashes, error reports) and K2; it lives under `.torq/`,
    which git ignores, and `finish` deletes it after asking.
*   K2 exists on the operator's machine, which is already true of every Docker deployment's key (`.torq/docker/.env`).

### Sections of earlier designs this amends

*   dashboard.md, Non-Goals: the line on moving a live app is removed (owner approval 1).
*   torq.md, the server key on Cloudflare: "the CLI makes the key and keeps only the public half" gains "except during
    a move to Docker, when the CLI loads a key it made into an empty slot" (owner approval 2).

## Alternatives Considered

### Alternative A: Redirect from the old Worker to a new host

*   **Description:** Keep the Worker answering `308` to a new Docker host name.
*   **Reason for Rejection:** iOS's behaviour with a POST body across a `308` is undocumented, NitroUI's `fetch` is
    outside this repository, and one statement per app can't name two addresses.

### Alternative B: New key on Docker, certify after cut-over

*   **Description:** Docker starts with its own key; each app is certified after DNS moves.
*   **Reason for Rejection:** Signed-answer binaries get no updates between cut-over and each app's certify, which may
    happen in another repository days later.

### Alternative C: Server-side import from `/data/import/`

*   **Description:** The container imports a dump and fetches R2 itself on first start.
*   **Reason for Rejection:** The host would need the R2 token, and a failed import happens on a production host
    instead of the operator's machine. Kept as a fallback if databases prove too large to copy.

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| The D1 export takes long | A long freeze: no updates for new launches | Objects are pre-copied; the spike times a 1 GB export; the freeze only stops writes, so devices launch normally on what they have |
| Custom Domain removal leaves stale DNS | The address keeps reaching the Worker | Open Question 1; `cutover` waits until health answers from Docker before rewriting `torq.json` |
| A stray writer after cut-over | A publish lands nowhere | The old Workers stay in `moving` mode and answer `503 moving` until `finish` |
| Row counts or integrity differ | Data loss | `export` compares counts per table and stops; the freeze can be aborted |
| An app's release key is in another repository | Its statement can't be re-signed | `prepare` lists such apps and stops until they are certified |
| Rollback after cut-over is manual | Slow recovery | Documented procedure; Time Travel bookmark; 7-day window |
| TLS window at cut-over | A few minutes of failed launches | Harmless by design; `--proxied` removes it |

## Detailed Implementation Plan

### Spike (not merged)

On a spare host name and a throwaway Cloudflare account: deploy Torq with a Custom Domain, detach it with the API,
and record whether its DNS record goes away and whether an A/AAAA record can then be added for the host name (Open
Question 1). Time
`wrangler d1 export --remote` on a 1 GB database (Open Question 2). Load the dump with `bun:sqlite` and diff
`sqlite_sequence`.

### PR M1: Server pieces (`server/move-support`)

*   `src/bun.ts` (Modify): `TORQ_CONSOLE_URL` (optional): requests whose host is the console's are handled as
    requests for that origin, so `relyingParty` keeps the old host name; `TORQ_PROXY_SECRET` and `X-Torq-Client-IP`.
*   `src/moving.ts` (Create), the device and console Workers (Modify): `TORQ_MOVING=1` answers `503 moving` to
    launches, feedback and writes, and makes the cron a no-op.
*   `scripts/verify-move.ts` (Create), built into the image as `verify-move.js`.
*   Docs: `self-hosting-docker.mdx` (Modify): `TORQ_CONSOLE_URL`, `TORQ_PROXY_SECRET`.
*   Tests: the Bun target serves a passkey ceremony on the console host; a moving Worker keeps a device's events
    (e2e), and serves bundles.

### PR M2: The CLI (`cli/move-docker`)

*   `src/commands/move.ts` (Create), `src/args.ts` (Modify): the phases and `.torq/move/state.json`.
*   `src/commands/keys.ts` (Modify): `rotateCloudflare` takes a supplied key.
*   `src/commands/publish.ts` (Modify): the `503 moving` message.
*   Docs: `apps/docs/content/docs/move-to-docker.mdx` (Create), `cli-reference.mdx` (Modify).
*   Tests: each phase against fakes; resume after a kill in each phase; `abort` restores the Workers' config.

### PR M3: End-to-end move fixture (`e2e/move`)

*   `e2e/scenarios/move.ts` (Create): a Workers-target server with two apps, devices on a ramp and queued events;
    freeze; export with `wrangler d1 export --local`; build `torq.db`; start the Docker target on the same port; then
    devices get signed answers with no `answer_rejected`, their queued events arrive, the ramp continues, and
    `releases.seq` continues.

### Verification Plan

*   Every PR: `bun run typecheck`, `bun run lint`, `bun run test`, `bun run format:check`.
*   PR M1: `bun run --cwd packages/torq-server test:bun-target`, `size`, the Docker image build.
*   PR M3: `bun run e2e` and `bun run e2e --target docker`.
*   Before release: one real move of a staging deployment on a custom domain, and one with `--proxy`, with a phone on
    each running a signed-answer build; record `answer_rejected` counts and the freeze length in the PR.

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
*   Bun, `S3Client`: https://bun.sh/docs/api/s3
