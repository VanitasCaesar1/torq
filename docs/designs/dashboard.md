# Torq Console: dashboard, team access, health checks, feedback and a Docker target

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented.
*   **Date:** 2026-12-05
*   **Version:** v0.7. v0.6 was folded into v0.7 before it was reviewed, so there is no separate v0.6. v0.5 added
    the console's design and interaction rules (under The console), reviewed by two fresh-context reviewers and
    revised. v0.4 was revised after two rounds of design review and one re-audit. Round 1 covered zoom-out,
    comprehension, design,
    structure and style. Round 2 covered implementation readiness and codebase accuracy. The re-audit found no
    blockers; its eleven majors were fixed. The findings and how each was handled are in
    `.egm/goldfish_review_report.md`.
*   **Changes in v0.7:**
    *   **Two features.** Events on the charts (Terms, Data model, Console API, Charts), and the comparison with the
        previous release (Terms, Numbers, Charts, Release).
    *   **Missing screens specified.** One project, Feedback and its report detail, Announcements (list, form,
        publish, end), every Settings section (including the new Passkeys), claim, invite and recover details, the
        account menu, the switcher, the shortcuts overlay, the phone menu, Unpause and Re-enable, a real page while
        loading, offline and failed refresh, and 403. What stays out of version 1 is under Future Improvements.
    *   **Motion.** `--ease-fade` and three exit tokens, drag-to-dismiss numbers, reduced motion, skeleton-to-content
        without layout shift, and a clickable prototype of the Pause path (under Checking the design).
    *   **Decisions changed or added** (D20 to D23 in the Decisions table; the rest are in the sections they change):
        *   the wordmark replaces "the wheel" in the top bar (the favicon is still the logo's wheel);
        *   every member can read Settings → Deployment, and Settings lists only the sections a role can open;
        *   Settings → Passkeys and `GET /v1/dash/passkeys`;
        *   on a phone, Stop and Roll back sheets put Cancel in the ActionBar's box, `Stop release…` is never the
            ActionBar's own button, and the ActionBar ignores taps for 400 ms after its button changes;
        *   audit rows are readable by release (`audit_target`, `GET /v1/dash/audit?target=`), and alerts write
            `item.opened` and `item.resolved`;
        *   the danger (outline) button also covers `Erase install` and `Remove passkey`;
        *   notification targets can be switched off and re-scoped with `PATCH /v1/dash/alert-targets/:id`
            (`alert_target.updated`);
        *   dead claim, recover and invite links each say what to do next, `invite/options` returns
            `{ role, invitedBy }`, and names are 1 to 60 characters;
        *   PR 23 specifies the default announcement banner;
        *   the inbox mockup shows only items the server can raise;
        *   after the auth spike (PR 5), D3 chooses the built-in sign-in on `@simplewebauthn/server` 13.3.2 over
            Better Auth, and migration 0004 carries its four tables (results in `.egm/research/auth-spike.md`).

        These were accepted on the owner's behalf while the owner was away, and the owner reviews them in the design
        PR.
    *   **Design review fixes.** A fresh-context design review of v0.7 found 2 blockers, 14 majors and 9 nits. All are
        fixed here:
        *   migration 0006 parses;
        *   the `regression` check picks its baseline from the live set with `pickPrevious()`, and the console API
            reads `previousRelease()` with two index reads;
        *   the item lifecycle has a transition table, and item writes and their audit rows are race-safe;
        *   chart events keep the newest 200 and say when older ones are cut;
        *   on a phone the ActionBar's box holds the primary action or `Actions…`, never Stop, and guards every button
            change;
        *   the four tiles reserve their height, and the alert strip's height is reserved when the cache knows of an
            alert;
        *   minimum samples are 20 or more;
        *   the Roll back dialog's first option is "Stop the newest release" (the API field is `newest`);
        *   adding or removing a passkey needs a passkey check in the last 5 minutes (`reauth_at`,
            `reauth_required`), and a member can remove only their own passkeys;
        *   a switched-off target's unsent rows are closed;
        *   claim and recover have separate links and dead-link copy;
        *   settings change with `PATCH`, and `GET /v1/dash/members` has a shape;
        *   PR 8's tests can pass in PR 8, and PRs 8 and 12 ship their docs;
        *   the prototype no longer depends on the feel skill, and its Playwright is pinned;
        *   announcements page by `(time, id)`;
        *   nine wording fixes.
*   **Builds on:** `docs/designs/torq.md` v4.1. Nothing here weakens a device-side rule. Devices still verify the
    signature, SHA-256, bytecode version and framework id. An update that fails in its first 5 seconds is still
    rolled back and never retried. Rollout percentages still only go up. Signing still happens only on the developer's
    machine.
*   **Research:**
    *   `.egm/research/cloudflare-limits.md`: free-plan limits, checked 2026-12-04.
    *   `.egm/research/auth-library.md`: Better Auth and the alternatives.
    *   `.egm/research/release-consoles.md`: Capgo, Expo EAS Update, Shorebird, hot-updater, CodePush, Sentry,
        Crashlytics, and PanelUI Studio (Studio).

--------------------------------------------------------------------------------

## Overview

The Torq Console is a web app each developer runs next to their own Torq server. It lets a small team:

*   see each release's health;
*   raise, pause, stop and roll back rollouts without the terminal;
*   learn about a bad release while nobody is watching;
*   read feedback that app users send from inside the app;
*   publish short announcements to the app.

Team members sign in with passkeys and get one of three roles. Cloudflare stays the default host, and the free plan
stays usable. The same server code also runs from a Docker compose file.

## The Problem

*   **One shared key.** Every admin action uses one token, `TORQ_ADMIN_TOKEN`. Everyone who releases, and every CI
    job, holds the same all-powerful key, and nothing records who did what.
*   **Health only in a terminal.** Failure rates and adoption exist only as `torq insights` text. Someone has to think
    to run it.
*   **Nobody watching.** A release that starts failing at night is noticed when someone next runs `torq insights`.
    Until then, the rollout keeps reaching devices.
*   **"Pause" isn't a pause.** The site promises "pause it, resume it". Torq's only pause-like action (`--stop`) moves
    devices off a release. There is no way to hold a rollout so it stops spreading while devices keep what they have.
*   **No word from app users.** App users have no channel to report a broken screen. Teams have to bolt on a separate
    feedback service. Studio, the model for this, is a hosted product.
*   **Cloudflare only.** Teams that run their own servers can't use Torq.

## Goals

Each goal can be checked by the CUJ named.

1.  A member can see, for every app, platform and channel, the live release, its rollout, its adoption and its
    failure rate, with daily charts. (CUJ 2)
2.  A releaser can raise a rollout, pause and unpause it, stop and re-enable a release, and roll back, from a 375 px
    phone. Each confirmation states about how many devices are affected. The server enforces the same rules as the
    CLI. (CUJ 4)
3.  A failing release raises an inbox item and a Slack, Discord, webhook or email notification within 15 minutes,
    with no browser open. If the owner allows it, the rollout is also paused. (CUJ 5)
4.  Each member has their own sign-in and role. Every change is attributed in an audit log. CI uses its own revocable
    token. (CUJs 1, 3, 8, 9)
5.  An app user can send feedback with a screenshot from inside the app. The team can triage it and reply. The team
    can publish an announcement the app shows. (CUJs 6, 7)
6.  The same server runs on Docker with Bun, SQLite and a disk folder. (CUJ 10)
7.  The device path stays as fast and as cheap as today. The device Worker gains no runtime dependency, and app
    launches pay for at most one extra small read. (CUJ 2, the Cost section)

## Non-Goals

*   AI features.
*   A Torq-run hosted service, billing, or several teams on one deployment. One deployment is one team.
*   Per-device rows, a device list or device search. Torq keeps aggregate counts only. Amended by
    [notifications.md](notifications.md): on a Docker server with notifications on, Torq keeps a row per registered
    install, and the console's Notifications → Installs tab searches them by install or user (owner approval 2).
*   Lowering a rollout percentage.
*   Signing in the browser. The signing key never leaves the developer's machine.
*   Checks that stop a release or roll back on their own. The only automatic action is an opt-in pause.
*   Sign-in with GitHub, email links or passwords in the first version.
*   Postgres or S3 on Docker.

## Critical User Journeys (CUJs)

### CUJ 1: Set up the console on a new deployment

*   **Given** `torq init` and `torq deploy` have run,
*   **When** the developer runs `torq console claim`,
*   **Then**:
    *   they get a link that works once within 15 minutes;
    *   opening it asks for their name and a new passkey, and they become owner;
    *   the audit log shows `owner.claimed` by `admin-token`;
    *   running `torq console claim` again is refused.

### CUJ 2: Upgrade an existing deployment

*   **Given** a v4.1 server with releases and devices,
*   **When** the developer updates `torq-cli` and runs `torq deploy`,
*   **Then**:
    *   migrations apply while devices keep launching;
    *   a console Worker appears;
    *   `torq.json` gains the console URL;
    *   after claiming, the console's numbers equal `torq insights --json` for every channel;
    *   launch requests read no more rows than before, plus the announcement read (see Cost).

### CUJ 3: Invite a teammate

*   **Given** an owner,
*   **When** they create a releaser invite and paste the link into chat,
*   **Then**:
    *   the teammate opens it within 7 days, enters a name, adds a passkey, and sees every project;
    *   using the link again is refused;
    *   the audit log shows `member.invited` and `member.joined`.

### CUJ 4: Raise a rollout from a phone

*   **Given** a release rolling out to 10%, with a failure rate under 5% on 200 first launches,
*   **When** a releaser drags the slider to 50% on a 375 px screen,
*   **Then**:
    *   the confirmation says "Up to about N more devices can get this release on their next launch";
    *   confirming saves the change and logs it;
    *   the slider can't go below 10%.

### CUJ 5: A bad release is caught at night

*   **Given** auto-pause is on, and a release at 25% whose failure-rate lower bound passes 5% on at least 50 first
    launches,
*   **When** the next check runs,
*   **Then**:
    *   the release is paused;
    *   item #N opens;
    *   Slack gets one message: devices that have the release keep it, and no new device gets it;
    *   in the morning a releaser reads the item, stops the release after seeing the device count, and resolves the
        item;
    *   the audit log shows `check:failure_rate` paused it and the releaser stopped it.

### CUJ 6: An app user reports a bug

*   **Given** feedback is turned on for the app, and the app calls `Torq.sendFeedback({ message, screenshot: true })`,
*   **When** a user sends "checkout button does nothing",
*   **Then**:
    *   item #N appears in the inbox with the screenshot, binary version and update id;
    *   a notification goes to the targets that take reports;
    *   a member replies, and the app shows the reply through `useTorqFeedbackReplies()`.

### CUJ 7: Announce maintenance

*   **Given** a releaser,
*   **When** they publish an announcement for iOS production that ends tomorrow,
*   **Then** apps built with an SDK that has announcements show it after their next launch, and older apps are
    unaffected.

### CUJ 8: Publish from CI

*   **Given** an owner created a service token with the releaser role, labelled `github-actions`,
*   **When** CI runs `TORQ_TOKEN=torq_svc_… torq publish`,
*   **Then**:
    *   the release uploads, and the audit log shows the service token (its label shown);
    *   after the owner revokes the token, the next run fails with 401.

### CUJ 9: Recover after losing the owner

*   **Given** the only owner lost their passkey,
*   **When** someone with the admin token runs `torq console recover`,
*   **Then** they get a 15-minute owner link, and the audit log shows `owner.recovered`.

### CUJ 10: Run on Docker

*   **Given** a VPS with Docker and a DNS name pointing at it,
*   **When** the developer runs these commands:
    1.  `torq init --target docker --server-url https://torq.example.com`
    2.  `torq deploy`
    3.  copies `.torq/docker/` to the server
    4.  `docker compose up -d`
*   **Then** `/v1/health` answers over HTTPS, and CUJs 1-9 work the same way.

## Technical Plan

### Background: what exists today

Code references are to commit `f91b853`.

*   **Server.** One Worker (`packages/torq-server/src/index.ts`).
    *   **Public routes:** `/v1/health`, `/v1/launch` and `/v1/bundles/:sha256`.
    *   **Admin routes under `/v1/admin/`:** create and list releases, patch a release, rollback, binaries, insights.
        They all take one bearer token, compared in constant time (`auth.ts`).
    *   **Storage:** handlers use D1 (`env.DB`) and R2 (`env.BUNDLES`) directly (`env.ts`).
    *   **Build:** `Bun.build({ target: "browser" })` builds one `worker.js` with no runtime dependencies
        (`build.ts`).
    *   **Config:** `torq deploy` writes the Worker config (`deploy.ts` 132-138), with `compatibility_date`
        `2026-11-01`.
*   **Data:**
    *   `releases`: `seq`, `id`, app id, platform, channel, framework id, manifest, signature, SHA-256, size,
        `rollout_percent`, `enabled`, `message`, `created_at`.
    *   `binaries`: (app id, platform, framework id, binary version), with `first_seen` and `min_seq`.
    *   `stats(release_id, day, event, reason, count)`: daily counts keyed by the device's own date, with primary
        key `(release_id, day, event, reason)`. The embedded bundle counts under
        `embedded:<appId>:<platform>:<channel>`.
*   **Stop.** `PATCH enabled: false` (CLI `--stop`) removes a release from the server's choice. Devices running it or
    with it staged move to the next eligible release, or to the embedded bundle, on their next launch (torq.md,
    "Choosing the response"). `--resume` sets `enabled: true`.
*   **Health maths** lives only in the CLI (`packages/torq-cli/src/commands/insights.ts`, `summarize()`).
*   **Defects this design depends on fixing:**
    *   `torq deploy` from a second app repo with no `.torq/admin-token` makes a new token and overwrites the Worker
        secret (`deploy.ts` 151-157).
    *   A rollout raise reads the current value, then writes the new one (`admin.ts` 174-183), so two raises at once
        can end on the lower value.
    *   `readJson` never checks `Content-Type` (`http.ts` 24-30).
    *   Bundle responses carry no `nosniff` header (`bundles.ts`).

### Terms

Amended by [experiments.md](experiments.md): the previous release of an experiment arm skips the other arms of that experiment.

| Term | Meaning |
|------|---------|
| **Deployment** | One Torq server. On Cloudflare: two Workers sharing one D1 database and one R2 bucket. On Docker: one container. One deployment is one team. |
| **Device Worker** | The existing Worker, `<workerName>` (default `torq`). Devices and the v4.1 admin API call it. |
| **Console Worker** | The new Worker, `<workerName>-console`. It serves the console's files, sign-in, the console API and the checks. |
| **Project** | One app id that has at least one release. |
| **Channel** | As in torq.md: a release stream, such as `production`. |
| **Member** | A person who signs in to the console. |
| **App user** | A person using the developer's app. They never sign in. |
| **Role** | `viewer`, `releaser` or `owner`, for the whole deployment. |
| **Admin token** | The existing `TORQ_ADMIN_TOKEN`. It can do everything, and every change made with it is logged. |
| **Personal token** | `torq_pat_…`. It acts as its member, with the member's current role. |
| **Service token** | `torq_svc_…`. It belongs to no member, and carries the role `viewer` or `releaser`. |
| **Live** | The release is enabled, not paused, and offered to the devices in its rollout. |
| **Rolling out** | Live with a rollout under 100%. |
| **Staged** | Downloaded by a device but not yet applied (the torq.md meaning). It never describes a rollout. |
| **Pause / unpause** | New. A paused release is offered to no new device. Devices that already run it or have it staged keep it. Unpause makes it live again. |
| **Stop / re-enable** | Existing. A stopped release is offered to no one. Devices running or staging it move to the next eligible release or the embedded bundle on their next launch. Re-enable makes it live again. |
| **Active devices** | `active` events on one UTC day. These are device-days, not people. |
| **Item** | An entry in the inbox: a check result, a reminder, or a feedback report. |
| **Severity** | `alert`, `reminder` or `report`: what kind of item it is. |
| **Notification** | A message sent about an item to a target: Slack, Discord, a webhook, or email. |
| **Operator** | Whoever runs the Docker host. |
| **Embedded bundle, store build** | The JavaScript bundle inside the installed binary. The console calls it "Store build" in lists and charts. |
| **Binary** | One installed app build, known by its framework id and binary version (for example `2.3.0/41`). |
| **Adoption** | A release's share of active devices on its platform and channel, on the latest complete UTC day. |
| **Failure rate** | torq.md's definition (see Numbers the console shows), with its 95% Wilson interval. |
| **Event** | A change to a release, or an alert opening or resolving, read from the audit log and marked on charts. |
| **Previous release** | For a release: the newest enabled release with a lower `seq` on the same app, platform, channel and framework id, paused or not. The `regression` check's baseline. |

### Decisions

Amended by [experiments.md](experiments.md): D21's rule moves to `compareReleases` in torq-protocol, shared by the CLI, the console and the `regression` check.

Amended by [guarded-rollouts.md](guarded-rollouts.md): D11 allows ramps to raise and hold and a failure-rate alert to
pause; D12 gains `ramp_held` and `ramp_waiting`.

Amended by [error-reports.md](error-reports.md): D12's list of checks gains `new_error_group`.

| # | Decision | Choice | Reason | Alternatives |
|---|----------|--------|--------|--------------|
| D1 | Build order | Groundwork, then the read-only console, actions and team, checks and notifications, tokens, feedback and announcements, Docker | Each phase ships and passes its tests on its own. Docker comes last so it inherits every feature and the full test suite. Phases 6 and 7 don't depend on each other. | Separate design docs |
| D2 | Workers on Cloudflare | Two Workers bound to the same D1 and R2: the device Worker and the console Worker. The device Worker adds no runtime dependency, and its minified size grows by at most 12 KB. Protocol v2 later added 7 KB more for signed launch answers ([protocol-v2.md](protocol-v2.md)). | Every app launch runs the device Worker. Keeping the auth library, the console API and the checks out of it keeps launch start-up and CPU where they are. | One Worker |
| D3 | Sign-in implementation | The built-in sign-in described under Security, on `@simplewebauthn/server` 13.3.2, behind our own `/v1/auth/*` routes. The auth spike (PR 5, results in `.egm/research/auth-spike.md`) chose it over Better Auth 1.7.29. | Better Auth passed every pass mark locally, but its first request on a cold isolate cost 11 to 20 ms of CPU (the free plan allows 10), it writes passkey and session rows outside our batch with no transaction, it stores the session token as is rather than its hash, and it is 297 KiB gzipped. The built-in path is 87 KiB, keeps every write in one batch, stores only hashes, and does exactly what the Security section says. Oslo and Arctic were deprecated in 2026. | Better Auth 1.7 with `@better-auth/passkey`; Cloudflare Access |
| D4 | Sign-in method | Passkeys only (discoverable, user verification required). | No passwords, because hashing one costs about 120 ms of CPU against the free plan's 10 ms. No email is needed. GitHub sign-in is future work. | GitHub OAuth in v1 |
| D5 | Account creation | Accounts are created only from an owner claim link or an invite link. There is no sign-up page. | A public console URL must not let strangers in. | |
| D6 | First owner and recovery | `torq console claim` and `torq console recover` call the console with the admin token. The console returns a single-use link that expires in 15 minutes. Claim is refused once an owner with a passkey exists. | Only someone who already controls the deployment can take it over. It works the same on new and existing deployments. | |
| D7 | Roles | One role per member, for the whole deployment. | One role table. Per-project roles can be added later as an extra table. | |
| D8 | Admin token | Kept with full power. Every change it makes is logged as `admin-token`. `torq deploy --rotate-admin-token` replaces it. | Removing it would break every existing CLI and CI setup. | |
| D9 | CLI and CI credentials | Personal and service tokens are created in Settings and shown once. `torq login` stores a pasted personal token in `.torq/token`. The CLI tries `TORQ_TOKEN`, then `.torq/token`, then `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`. | Simple, and nothing in it can be phished. Tokens can be revoked one at a time. | Browser-approval CLI login |
| D10 | Pause and Stop | Add a real Pause: a `paused` column, honoured by the launch query. The console labels: "Pause rollout" / "Unpause rollout", and "Stop release" / "Re-enable release". CLI: new `--pause` / `--unpause`; `--stop` / `--resume` keep their meaning. Public copy changes "pause it, resume it" to "pause it, stop it". | Capgo's pause works this way. Stop moves devices off a release, so it keeps its own name and a device-count confirmation. | |
| D11 | Acting on device data | Checks send notifications. Two things happen without a person, and each needs a person to switch it on. (1) Auto-pause: pausing a release on a failure-rate alert, when the owner turns auto-pause on (off by default), at most once per item. (2) Ramps ([guarded-rollouts.md](guarded-rollouts.md)): for a release a releaser put on a ramp, raising its rollout to the ramp's next step when every gate passes, and pausing it when a step fails, at most once per hold. Nothing automatic lowers a percentage, stops a release, rolls back, or raises a release that has no ramp or past the steps a person wrote. | Anyone can post to `/v1/launch`. Forged failures can at worst hold a rollout. Forged healthy launches can carry a release that fails above the failure threshold along its ramp's schedule, never faster than its dwell: in simulation, on a mid-sized step flooded with ten forged launches for every real one, a release failing 10% against a 5% threshold moved on 69% of the time, one failing 15% 32%, and one failing 25% 2%. They can't carry a release that fails on every device, as long as its real launches arrive at no less than 15% of the rate expected when the ramp started: the failure cap counts only failures, is fixed before the ramp starts, and holds the step at the first check after its fifth failed launch. Someone who inflates the app's active devices before a ramp starts can raise that cap. Neither can move a device off an update. | Automatic stop or rollback; raising without a written ramp |
| D12 | Checks | `failure_rate`, `regression`, `no_healthy_launches`, `server_outdated`, `server_keys` (alerts) and `rollout_waiting` (reminder). `new_error_group` (report) comes with [error-reports.md](error-reports.md). `server_keys` came with protocol v2 ([protocol-v2.md](protocol-v2.md)). The ramp check ([guarded-rollouts.md](guarded-rollouts.md)) adds two item kinds, `ramp_held` (alert) and `ramp_waiting` (reminder), written by the actor `guard` and with no row in Settings → Checks. "Unknown framework id" is dropped. | A new framework id is normal after every store build, and `torq publish` already checks for one. | |
| D13 | Feedback | Studio's non-AI model: in-app reports with an optional screenshot, a numbered inbox with status, tags and an assignee, and replies the app can show. It is off per project until the owner turns it on. Limits are per install, per IP, and a daily cap for the whole deployment. Reports expire after a retention period. | The team gets feedback on its own server. The limits keep a flood of reports from using up the database's daily write allowance, which release actions also need. | |
| D14 | Announcements | Sent in the `/v1/launch` response (an extra field older SDKs ignore), at most 3. | No extra request per launch. Older apps keep working. | Separate endpoint |
| D15 | Docker storage | SQLite through a D1-shaped adapter over `bun:sqlite`, and an R2-shaped adapter over a folder. One process. | Handlers and migrations run unchanged. Postgres would break the `min_seq` ordering. | Postgres |
| D16 | Console stack | `packages/torq-dashboard`: Vite, React 19, TanStack Router, TanStack Query and uPlot. Built to static files and bundled into the CLI. | One build serves both targets. No server-side rendering is needed. | Next.js |
| D17 | Email | One backend: Resend's HTTP API, on both targets. Email is optional. | It needs only `fetch`, so it is the same code everywhere. | Cloudflare `send_email`, SMTP |
| D18 | Device-count preview | Computed in the browser from numbers the console API already returns, using the shared `metrics.ts`. | No extra route. The same maths as the CLI. | Server route |
| D19 | Console look and behaviour | shadcn/ui on Tailwind v4 and Radix, restyled to Torq's tokens (the default Tailwind palette removed). Inter for text, IBM Plex Mono for machine facts, Hedvig Letters Serif on quiet screens, all self-hosted. lucide-react icons. The rules are under The console, and the mockups show them. | The owner chose shadcn: accessible parts, a familiar codebase for contributors, and copied code we fully control. Inter has the best tabular figures of any font that can be bundled, and the console makes no third-party requests. | CSS Modules with hand-built components; the system font; Switzer from Fontshare |
| D20 | Events on charts | Changes to a release and its alerts are marked on the release's four charts and on the adoption chart, from the audit log. Alerts write `item.opened` and `item.resolved` audit rows, a release's audit rows carry its id as `target`, and `audit` gains the index `audit_target`. | The reader sees cause beside effect. The audit log already records every release change in the batch that makes it, so no new table and no new route are needed. | A separate events table; drawing events on the series |
| D21 | Comparison with the previous release | The release page sets the failure rate beside the previous release's: one reference line on the failure-rate chart and one sentence on the tile. It says a difference only when the two Wilson intervals don't overlap. The `regression` check uses the same function. | The page and the alert can never disagree, and a tool people act on at night under-claims. | A second daily series; a confidence interval for the difference |
| D22 | Notification targets | An owner can switch a target off and change which severities it takes, with `PATCH /v1/dash/alert-targets/:id` (`enabled`, `severities`). Name, URL and addresses can't be edited: delete the target and add it again. Audited as `alert_target.updated`. | `alert_targets.enabled` exists, and a noisy target can then be silenced without losing its settings. | No edit in version 1 |
| D23 | Who sees which Settings section | Every member reads Settings → Deployment and has Passkeys, Tokens and Audit. Owners also have Projects, Members, Notifications, Checks and Feedback. Settings lists only the sections a role can open. | The checks banner is shown to every member and links to Deployment. Five dead links in a viewer's Settings are noise, and the 403 panel still covers a pasted address. | Show every section with `aria-disabled` |

### Architecture

```text
                 Cloudflare (default)                                  Docker (opt-in)
 ┌───────────────────────────────────────────────────┐   ┌─────────────────────────────────────────┐
 │ device Worker   <workerName>.<acct>.workers.dev   │   │ caddy :443 (Let's Encrypt)              │
 │   /v1/health /v1/launch /v1/bundles/*             │   │  └─► torq :8787 (Bun, one process)      │
 │   /v1/feedback /v1/feedback/replies               │   │       every route in the table below,   │
 │   /v1/admin/* (v4.1 routes + pause; bearer only)  │   │       one origin                        │
 ├───────────────────────────────────────────────────┤   │       timer: runChecks every 15 min     │
 │ console Worker  <workerName>-console.<acct>...    │   │  /data/torq.db     (bun:sqlite, WAL)    │
 │   /* console files (Workers Static Assets)        │   │  /data/objects/    (bundles, screenshots)│
 │   /v1/auth/* /v1/dash/* (cookie or bearer)        │   │  /data/backups/    (before migrations)  │
 │   scheduled(): runChecks every 15 min             │   └─────────────────────────────────────────┘
 └─────────────────────┬─────────────────────────────┘
                       │ same bindings
          D1 <workerName>   R2 <workerName>-bundles
```

#### Routes

| Route | Cloudflare Worker | Credential |
|-------|-------------------|------------|
| `GET /v1/health` | both | none |
| `POST /v1/launch`, `GET /v1/bundles/:sha256` | device | none |
| `POST /v1/feedback`, `GET /v1/feedback/replies` | device | none / reply token |
| `/v1/admin/releases`, `/v1/admin/releases/:id`, `/v1/admin/rollback`, `/v1/admin/binaries`, `/v1/admin/insights` | device | admin, personal or service token (bearer) |
| `GET /v1/admin/server-statements`, `PUT /v1/admin/server-statements/:appId` | device | `GET`: admin, personal or service token (bearer). `PUT`: the admin token only (`server.certify`, see Permissions) |
| `POST /v1/auth/*` | console | none (they create sessions); the reauth routes need the session cookie |
| `/v1/dash/*` | console | session cookie, or a bearer token (admin, personal or service). Some routes take a session only (see Permissions). |
| `/*` (everything else) | console | none (static files) |

*   **Source layout.** `packages/torq-server/src/` keeps the shared handlers and gains three entry files:
    *   `device.ts`: today's `index.ts`, renamed. `index.ts` re-exports it, so tests and imports don't change.
    *   `console.ts`.
    *   `bun.ts`.
*   **Build outputs.** `build.ts` writes `dist/worker.js`, `dist/console.js` and `dist/bun.js`. A CI check holds
    `worker.js` to its size at `f91b853` plus 12 KB, plus 7 KB for protocol v2, minified (`scripts/size-check.ts`).
*   **Shared release rules.** Raise, pause, unpause, stop, re-enable and roll back are written once, in
    `src/releases.ts`. The device Worker's admin routes and the console's routes both call them.
*   **Health fields.**
    *   Both Workers' `/v1/health` return `{ ok, version, schema, protocol }`. `protocol` is the launch protocol
        version, 2 since protocol v2.
    *   The device Worker also returns the server key fields: `serverKey` (`<keyId>:<base64 SPKI>` or null),
        `serverKeySlot`, `previousServerKeyId`, `previousServerKeySlot`, and `serverKeyError` when a key setting does
        not parse. `ok` stays `true` either way. The console Worker on Cloudflare holds no keys and leaves them out. On
        Docker one process serves both, so its health has them. The same `healthBody` in `src/health.ts` builds every
        answer (`protocol-v2.md`, "Server").
    *   `schema` is a build-time constant, `__TORQ_SCHEMA__`: the highest migration number in the package.
        `build.ts` and `vitest.config.ts` inject it, as they do `__TORQ_VERSION__`.
    *   The CLI knows the schema of the server it carries from `dist/server/migrations`.
    *   The console also returns `checks: { lastOk, skipped }`.
    *   No URL of the other Worker is exposed.
*   **How the CLI finds the console.** `torq deploy` writes `"console": "<url>"` into `torq.json` next to `server`.
    `torq console open` and the console-only commands use it.
*   **`torq.json` fields.** `TorqConfig` in `packages/torq-cli/src/config.ts` gains `console?: string` (PR 6) and
    `target?: "cloudflare" | "docker"` (PR 27; missing means `cloudflare`). Today `readTorqConfig` and
    `writeTorqConfig` keep only four fields, so both functions must read, validate and write the new ones. A test
    checks that `deploy` keeps them.
*   **How the console reaches the device Worker.** `torq deploy` deploys the device Worker first, then the console
    Worker with a service binding, `DEVICE`, to it. A Worker can't fetch another Worker on its own zone by URL
    (error 1042), so the binding is required. `server_outdated` and `/v1/dash/me` call
    `env.DEVICE.fetch("https://device/v1/health")`. On Docker the check is skipped, because one process serves both.
    `/v1/dash/me` says which it is in `deployment.target`: `bun.ts` sets the `TORQ_TARGET` binding to `docker`, and
    Cloudflare has no such binding, so it reads `cloudflare`. The console reads the field, not a null `deviceWorker`,
    because a null `deviceWorker` on Cloudflare means the device Worker could not be reached. A response with no
    `target` (an older server) counts as Cloudflare.
*   **Static files.** The console Worker's `assets` block:
    *   sets `not_found_handling: "single-page-application"` and `run_worker_first: ["/v1/*"]`;
    *   is free of charge: static file requests don't count toward the daily request limit;
    *   sets the console's headers through `_headers`. Cloudflare doesn't apply `_headers` to responses from Worker
        code, so those set their own headers.
*   **Custom domains.**
    *   `torq deploy --domain torq.example.com` maps `torq.example.com` to the device Worker and
        `console.torq.example.com` to the console Worker. It needs the zone to be on Cloudflare.
    *   Set the domain before the first store build, because the server URL is compiled into the binary.
    *   Set it before inviting members too, because passkeys are bound to the console's host name.

### Security

#### Threat model

| Who | Wants | Can reach | Defence |
|-----|-------|-----------|---------|
| Anyone on the internet | Take over the console | The console URL, `/v1/auth/*` | No sign-up. Claim needs the admin token. Claim and invite links are single-use, hold 32 random bytes, expire, and are stored only as SHA-256 hashes. `/v1/auth/*` is rate-limited from its first release. |
| Anyone on the internet | Run their code on devices | `/v1/admin/*` | Unchanged: devices reject unsigned or mis-targeted bundles. Uploading needs a releaser credential. |
| Anyone on the internet | Fake health data | `/v1/launch` | Checks need a minimum sample and use a Wilson lower bound. The only automatic action is an opt-in pause. Notifications say device counts are not authenticated. |
| Anyone on the internet | Use up the free plan's daily database writes, which would block Stop and Pause for the day | `/v1/feedback` | Feedback is off until the owner turns it on for a project. Per-install and per-IP limits apply, plus a daily deployment cap on reports and screenshot bytes. Past the cap the request gets 429 and nothing is written. |
| A malicious web page | Act as a signed-in member (CSRF) | The member's browser | `SameSite=Strict` cookies, scoped to the console origin. Writes need JSON, an `X-Torq: 1` header, and an `Origin` equal to the console origin. Bearer requests never read cookies. |
| A feedback sender | Run script in the console (XSS) | Feedback text, screenshot, device fields | React renders text; there is no HTML rendering. Screenshots are served with their checked type, `nosniff` and `Content-Security-Policy: sandbox`. The console has a strict CSP. Text is escaped for each notification channel. |
| A viewer | Change releases | Console routes | A role check in every handler, from one permission table. Tests run every route against every role. |
| A stolen personal or service token | Publish, roll back, or create more credentials | `/v1/admin/*`, `/v1/dash/*` | Tokens are limited to their role. Credential and member management need a browser session. Every change is logged with the token id. Owners can revoke the token. |
| A leaked admin token | Everything | Everything | Every change is logged. `--rotate-admin-token`. The docs say to keep it out of CI once service tokens exist. |
| An older `torq-cli` in another repo | Redeploy an old device Worker that ignores pause and tokens | `torq deploy` | The console's `server_outdated` check reads the device Worker's `/v1/health` every run and raises an alert when its `schema` is missing or behind. |
| The Docker operator's network | Read traffic | The host | Caddy serves HTTPS only, with HSTS and a port-80 redirect. iOS blocks plain HTTP anyway. |
| A webhook URL on Docker | Reach internal services (SSRF) | The server's network | `https:` only. The host name is resolved, private, loopback, link-local and metadata addresses are refused, and the connection goes to the address that passed the check. |

#### Request rules

*   **`/v1/admin/*` (device Worker).**
    *   Requires `Authorization: Bearer` with the admin token or a personal or service token. It never reads cookies.
    *   A JSON body without `Content-Type: application/json` gets 415 `unsupported_media_type`.
    *   The check lives in `readJson(request, { requireJsonType: true })`. Only `/v1/admin/*`, `/v1/dash/*` and
        `/v1/auth/*` use that option. `/v1/launch` is unchanged, so devices and the e2e case that posts a launch with
        no content type keep working.
*   **`/v1/dash/*` (console Worker).**
    *   With an `Authorization` header, the request is a bearer request, as above, and cookies are ignored.
    *   Otherwise it needs the `__Host-torq_session` cookie (`Secure; HttpOnly; SameSite=Strict; Path=/`).
    *   Cookie requests that aren't GET must send `Content-Type: application/json`, `X-Torq: 1`, and an `Origin` equal
        to the console's own origin. A missing header or a different origin gets 403 `forbidden`; a content type that
        isn't JSON gets 415 `unsupported_media_type`.
    *   GET handlers change no release, member, item or setting.
*   **`/v1/auth/*`** must send `Content-Type: application/json`, `X-Torq: 1` and the console `Origin`. Only browsers
    call these routes.
*   **Console response headers** (set by `_headers` and by Worker code, and the same on Docker):
    *   `Content-Security-Policy: default-src 'self'; img-src 'self' blob: data:; connect-src 'self';
        frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
    *   `X-Content-Type-Options: nosniff`
    *   `Referrer-Policy: no-referrer`
    *   `Permissions-Policy: camera=(), microphone=(), geolocation=()`
*   **Bundles** gain `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment; filename="<sha256>.hbc"` and
    `Content-Security-Policy: sandbox`.
*   **Screenshots** are served with `Content-Type: image/jpeg` or `image/png`, `nosniff`,
    `Content-Security-Policy: sandbox` and `Cache-Control: private, max-age=300`.
*   **New error codes in `torq-protocol`:**
    *   `forbidden` (403)
    *   `unsupported_media_type` (415)
    *   `payload_too_large` (413)
    *   `rate_limited` (429)
    *   `conflict` (409, a lost race or a state that doesn't allow the action)
    *   `reauth_required` (403, a passkey change needs a passkey check in the last 5 minutes)
    *   `bad_gateway` (502, a test message to a notification target failed to send)
*   **Secrets.**
    *   Worker secrets: `TORQ_ADMIN_TOKEN` on both Workers, `TORQ_AUTH_SECRET` (32 random bytes, created once by
        `torq deploy`) and the optional `RESEND_API_KEY`, both on the console Worker.
    *   `wrangler secret list --format json` shows `deploy` whether a secret exists without reading it.
    *   `.torq/` stays git-ignored. It holds `admin-token` and, after `torq login`, `token`, both with mode 0600.
    *   Alert target secrets and webhook URLs are write-only: no GET returns them.
    *   Only a command that creates a token or link prints it, once. No secret is logged. Tests check CLI output for
        every other secret.

#### Permissions

Amended by [binary-registration.md](binary-registration.md): the two binary writes use `release.upload`.

Amended by [notifications.md](notifications.md): service tokens gain a third role, `notifier`, which holds only the
notification actions. A row's service roles become an explicit list, and the `notify.read`, `notify.send`,
`notify.workflows`, `notify.users` and `notify.admin` rows are added (section 9 of that design). Only a Docker
deployment that runs notifications can create a `notifier` token.

`packages/torq-server/src/permissions.ts` holds this table. Each handler names its row, and the tests walk the table.

| Action | Viewer | Releaser | Owner | Admin token | Service token | Session only |
|--------|:-:|:-:|:-:|:-:|:-:|:-:|
| Read projects, releases, charts, binaries, inbox, feedback, announcements, audit, deployment details | ✓ | ✓ | ✓ | ✓ | ✓ | |
| Raise, pause, unpause, stop, re-enable, roll back | | ✓ | ✓ | ✓ | releaser | |
| Upload a release (`torq publish`), register or unregister a store build (`release.upload`) | | ✓ | ✓ | ✓ | releaser | |
| Item state, tags, assignee; reply to feedback | | ✓ | ✓ | ✓ | releaser | |
| Publish and end announcements | | ✓ | ✓ | ✓ | releaser | |
| Turn feedback on or off; delete or export an app user's feedback | | | ✓ | ✓ | | |
| Members, invites, roles | | | ✓ | | | ✓ |
| Create or revoke personal tokens (own) | ✓ | ✓ | ✓ | | | ✓ |
| List, add or remove passkeys (own) | ✓ | ✓ | ✓ | | | ✓ |
| Service tokens, alert targets, check settings, auto-pause, retention | | | ✓ | | | ✓ |
| Claim or recover the owner | | | | ✓ | | |
| Certify a server key (`server.certify`, `PUT /v1/admin/server-statements/<appId>`) | | | | ✓ | | |

*   **Service tokens** have the role `viewer` or `releaser`, never `owner`.
*   **Personal tokens** act with their member's role at the time of the request. Checking one needs a single query
    that joins `tokens` to `members`, so a removed member's tokens stop working at once.
*   **A token can revoke itself.** The one exception to "Session only": `DELETE /v1/dash/tokens/self` with a
    personal or service token revokes that same token (audit `token.revoked`, the token as actor). `torq logout`
    uses it. It reaches no other token.
*   **The last owner** can't be removed or demoted. This is one conditional statement:
    `… WHERE user_id = ? AND (role <> 'owner' OR (SELECT COUNT(*) FROM members WHERE role = 'owner') > 1)`.
*   **Uploading isn't signing.** Devices still reject anything not signed with the app's key.
*   **`server.certify`** is a row of `TOKEN_ROWS` and of `TokenAction` only: the admin token alone holds it, and no role
    and no service token does. It is not a console `Action`, so `PERMISSIONS` and the permissions grid test do not
    change. A statement decides which key signs every launch answer of an app, so no member's token may upload one
    (protocol-v2.md).
*   **Passkey changes** (add, remove) also need a passkey assertion from the same member in the last 5 minutes (see
    Sign-in).

#### Sign-in

These routes are the contract, and the built-in sign-in (D3) implements them.

| Route | Body | Result |
|-------|------|--------|
| `POST /v1/auth/claim/options` | `{ token }` | WebAuthn registration options. 404 if the token is unknown, used or expired: the server can't tell which, and the console says so in one sentence. 409 if an owner with a passkey exists and the token is a claim, not a recovery. |
| `POST /v1/auth/claim/finish` | `{ token, name, credential }` | Verifies the passkey. Then, in one batch: creates the member (owner), stores the passkey, marks the token used, writes the audit row, and creates a session. Sets the cookie. `name` is 1 to 60 characters, else 400 `invalid_request`. |
| `POST /v1/auth/invite/options` | `{ token }` | As claim, for an invite, plus `{ role, invitedBy }`: the invite's role and the name of the member who made it. The invite card needs both ("Sam invited you as a releaser."). |
| `POST /v1/auth/invite/finish` | `{ token, name, credential }` | As claim, with the invite's role. |
| `POST /v1/auth/signin/options` | `{}` | WebAuthn authentication options with an empty `allowCredentials` (discoverable passkeys). |
| `POST /v1/auth/signin/finish` | `{ credential }` | Verifies the passkey, creates a session, sets the cookie. |
| `POST /v1/auth/signout` | `{}` | Ends the session and clears the cookie. |
| `POST /v1/auth/reauth/options` | `{}` | WebAuthn authentication options with `allowCredentials` listing the signed-in member's passkeys. Needs the session cookie. |
| `POST /v1/auth/reauth/finish` | `{ credential }` | Verifies the assertion, which must come from a passkey of the session's member. Sets the session's `reauth_at` to now. |
| `GET /v1/dash/passkeys` | — | `{ passkeys: [{ id, createdAt, lastUsedAt }] }` for the signed-in member, oldest first. `lastUsedAt` comes from `passkeys.last_used_at`. Session only. |
| `POST /v1/dash/passkeys/options`, `POST /v1/dash/passkeys/finish` | `{ credential }` | Adds another passkey to the signed-in member. |
| `DELETE /v1/dash/passkeys/:id` | — | Removes one of the signed-in member's passkeys (`WHERE id = ? AND user_id = ?`). Another member's id gets 404. A member's last passkey can't be removed. |

*   **Passkey changes need a recent passkey check.** `passkeys/options`, `passkeys/finish` and
    `DELETE /v1/dash/passkeys/:id` need a passkey assertion from the same member in the last 5 minutes
    (`POST /v1/auth/reauth/options` and `/finish`, which set the session's `reauth_at`). Otherwise 403
    `reauth_required`, and the console asks for the passkey first.
*   **Order of commits.** Nothing is committed until the passkey is verified. A cancelled passkey prompt leaves the
    link usable until it expires.
*   **Recovery.** `torq console recover` makes a recovery link. Using it adds an owner and removes any owner that
    has no passkey.
*   **Challenges** are single-use. They expire after 5 minutes and are tied to the claim or invite token hash when
    there is one, and for a reauth to the session.

**WebAuthn settings**

*   The relying party id is the console's host name: the `workers.dev` host, the custom domain, or the host of
    `TORQ_PUBLIC_URL` on Docker. The relying party name is `Torq <deployment name>`.
*   `residentKey: "required"` and `userVerification: "required"`.
*   `attestation: "none"`.
*   Algorithms: ES256 (-7) and RS256 (-257).
*   Timeout: 60 seconds.
*   The user handle is 16 random bytes. No email or username is used.
*   A member can have up to 10 passkeys.

**Sessions**

*   A session lasts 30 days. Its expiry is extended at most once a day, which is one write. When that write changes the
    row, the response sends the session cookie again with a fresh 30-day `Max-Age`, so the browser keeps the cookie as
    long as the row. No other response sets it.
*   A signed cache cookie, `__Host-torq_cache`, avoids a database read on most GET requests:
    *   it holds an HMAC-SHA256 under `TORQ_AUTH_SECRET` of the session hash, member id, role and an expiry 5 minutes
        ahead;
    *   writes always read the role fresh from `members`;
    *   so a removed member's GET requests stop within 5 minutes and their writes stop at once.
*   `reauth_at` is set by `reauth/finish`, and by `signin/finish`, `claim/finish` and `invite/finish`, which also
    verify a passkey. A passkey change reads it from the session row, never from the cache cookie, and needs it to be
    within 5 minutes.
*   No IP address or user agent is stored.

**The built-in sign-in** (D3) has four tables in migration 0004:

*   `users(id, name, created_at)`;
*   `passkeys(id TEXT PRIMARY KEY, user_id, public_key BLOB, sign_count, transports, created_at, last_used_at)`,
    where `id` is the credential id in base64url, with the index `passkeys_user`;
*   `sessions(id_hash TEXT PRIMARY KEY, user_id, expires_at, refreshed_at, reauth_at)`, with the index
    `sessions_user`;
*   `auth_challenges(id, kind, challenge, token_hash, user_id, expires_at)`. `kind` is `registration` or
    `authentication`, so a challenge can't be used for the other ceremony. `user_id` is the member id the finish step
    creates or checks.

`passkeys` and `sessions` reference `users (id) ON DELETE CASCADE`.

The session cookie holds 32 random bytes in base64url, and the table stores their SHA-256. Verification uses
`@simplewebauthn/server`. Challenges are kept in `auth_challenges` and expire after 5 minutes. The sign-in routes
delete expired rows each time they store a new challenge; the checks job doesn't touch this table.

#### Tokens and `torq login`

*   **Format.** `torq_pat_` or `torq_svc_` followed by 32 random bytes in base64url. Only the SHA-256 is stored, and
    the token is shown once when created.
*   **`torq login`:**
    1.  It opens `<console>/settings/tokens`.
    2.  The member creates a personal token there and pastes it into a hidden prompt (`--token-stdin` reads stdin
        instead).
    3.  The CLI checks it with `GET /v1/dash/me`.
    4.  It writes `.torq/token` with mode 0600.
*   **`torq logout`** revokes the token with `DELETE /v1/dash/tokens/self` and deletes the file.
*   **`last_used_at`** is written at most once an hour per token.
*   **Where the CLI picks its credential.** `readAdminToken` in `config.ts` becomes `readCredential`, which follows
    D9's order. It is used by `requireServer` and by `publish.ts`, which reads the token directly today. A new
    `readAdminTokenOnly` (env, then file) serves the commands that need the admin token: `torq deploy`,
    `torq console claim` and `torq console recover`.

#### Rate limits

Amended by [error-reports.md](error-reports.md): the frames limit on the device Worker.

| Route | Cloudflare (`ratelimits` binding; per location, approximate) | Docker (in-memory) |
|-------|-------------------------------------------------------------|--------------------|
| `POST /v1/launch` | None. The update answer is never refused. | None by default. `TORQ_LAUNCH_LIMIT` can turn on a per-IP limit (IPv6: per /64). |
| `POST /v1/launch` carrying error frames | 20 per 60 s per IP (IPv6: per /64), `ERRORS_IP_LIMIT`, namespace 1005. A limited request keeps its launch and its `stats`; only its error groups are dropped. | Same, in memory |
| `POST /v1/feedback` | 5 per 60 s per install id, and 10 per 60 s per IP (IPv6: per /64) | Same |
| `POST /v1/feedback` (in D1) | 50 per day per install id, and the deployment's daily cap (default 500 reports and 200 MB of screenshots) | Same |
| `GET /v1/feedback/replies` | 30 per 60 s per IP (IPv6: per /64) | Same |
| `POST /v1/auth/*` | 30 per 60 s per IP (IPv6: per /64) and route | Same |

*   A limited request gets 429 `rate_limited`.
*   The rate limit binding needs wrangler 4.36 or later. Torq pins 4.170.0.
*   **Bindings.** `wrangler-config.ts` generates them. The namespace ids are fixed numbers in that file.
    *   The console Worker gets `AUTH_LIMIT` in PR 7.
    *   The device Worker gets `FEEDBACK_INSTALL_LIMIT`, `FEEDBACK_IP_LIMIT` and `REPLIES_LIMIT` in PR 21, and
        `ERRORS_IP_LIMIT` (namespace 1005) with the error groups (error-reports.md).
*   On Docker, the client IP comes from `X-Forwarded-For` only when `TORQ_TRUST_PROXY=1`. The compose file sets it,
    and Caddy is the only peer. Otherwise the socket address is used.

#### Personal data

Amended by [error-reports.md](error-reports.md): what error reports store.

Amended by [notifications.md](notifications.md): on a Docker server with notifications on, the server also stores, per
registered install, a device token, an install secret hash, its SDK version, locale and time zone, the updates that
failed on it and, once identified, the team's user id; per user, the properties the team sends, preferences, inbox
messages and message history. Push payloads go to Apple and Google; webhook events go to the team's own URLs. Erasure
(notifications.md section 10) deletes a user's or an install's rows; copies made before migrations keep them until they
rotate out (owner approvals 1 and 2).

*   **Feedback** can hold an app user's words, an email address they choose to type, and a screenshot. It is stored
    only on the developer's server.
*   **Owner controls:**
    *   retention (default 180 days; the checks job deletes older reports);
    *   "Erase this install", which deletes its reports, messages, items, tags and screenshots;
    *   a JSON export of a report.
*   **Release data** is unchanged: aggregate counts, with no user ids, IP addresses or device models.
*   **Error groups** hold up to eight bytecode offsets per error, as numbers, with counts and days per release. No
    message, name, file name, install id or user data. The client IP is read by the rate limiter and not stored. An
    owner switches them off per project (`errorReports`) and clears a release's groups from its page.
*   **Members:** name, passkeys and sessions. No IP address and no user agent.
*   **The torq.md amendment** (PR 20) changes the Non-Functional Requirements line "No user ids, IP addresses or device
    models are stored" to apply to release data. It adds that feedback stores what the app user sends, including the
    device model. `apps/docs/content/docs/feedback.mdx` (PR 21) tells developers what to tell their app users.

#### The auth spike (PR 5)

Every row must pass. Otherwise D3 switches to the fallback.

| # | Measure | Pass mark |
|---|---------|-----------|
| 1 | Build `console.ts` with `Bun.build` (browser target, `node:*` external). Run it under workerd at compatibility date 2026-11-01, where Node compatibility is on by default. | It starts and serves every sign-in route. |
| 2 | Size of `console.js` | Under 1 MB gzipped. Recheck the free-plan size limit on Cloudflare's limits page. |
| 3 | CPU per request (`wrangler tail` `cpuTime`, p95 of 100 requests) | Session check from the cache cookie ≤ 2 ms. With a database read ≤ 4 ms. Passkey registration ≤ 8 ms. Passkey sign-in ≤ 8 ms. |
| 4 | Accounts only from claim or invite | A server-side hook creates them. Any other attempt is refused. |
| 5 | A user with no email address | Supported, or a placeholder `<id>@members.invalid` that is never shown or mailed. |
| 6 | Cookies | `__Host-torq_session` with `SameSite=Strict`. |
| 7 | IP address and user agent | Not stored: null, or the columns removed from the frozen schema. |
| 8 | Schema | `auth generate` SQL runs unchanged on D1 and on `bun:sqlite`. |
| 9 | Bun | On the spike branch, the same sign-in code runs under `Bun.serve` with a throwaway `bun:sqlite` database, and claim and sign-in pass. (The real adapters arrive in PR 25.) |

*   **Where it runs.** The CPU rows need a deployed Worker, because `wrangler tail` reads live requests. The spike
    deploys to a throwaway Worker on the owner's Cloudflare account, and deletes it afterwards.
*   **Result (5 Dec 2026).** Better Auth met every mark locally, the built-in path met the same tests, and D3 chose
    the built-in path for the reasons in its row. The deployed CPU rows were not measured, because they need the
    owner's Cloudflare account; PR 7 measures the built-in path's sign-in on a throwaway deployment before it merges.
*   **Compatibility flag.** The console Worker's generated config always sets `compatibility_flags:
    ["nodejs_compat"]` rather than relying on the compatibility date's default. The device Worker sets none.

The results go into `.egm/research/auth-spike.md`, and the D3 row is updated in the same PR.

### Data model

Amended by [binary-registration.md](binary-registration.md): the new `binaries` columns.

```sql
-- 0013_binary_registration.sql (binary registration, PR 2). Additive; `launched` defaults to 1, so every row an old
-- Worker writes reads as launched.
ALTER TABLE binaries ADD COLUMN launched INTEGER NOT NULL DEFAULT 1;
ALTER TABLE binaries ADD COLUMN registered_at TEXT;
ALTER TABLE binaries ADD COLUMN framework TEXT NOT NULL DEFAULT 'nitro-ui';
ALTER TABLE binaries ADD COLUMN engine TEXT;
ALTER TABLE binaries ADD COLUMN bytecode_version INTEGER;
ALTER TABLE binaries ADD COLUMN bundle_sha256 TEXT;
ALTER TABLE binaries ADD COLUMN registered_channel TEXT;
ALTER TABLE binaries ADD COLUMN registered_commit TEXT;
ALTER TABLE binaries ADD COLUMN registration_id TEXT;
```

Amended by [error-reports.md](error-reports.md): the error-report tables and settings.

Amended by [update-assets.md](update-assets.md): the `asset_objects` table (`0017_assets.sql`).

Amended by the inbox's severity lists: `0018_items_severity.sql` adds `CREATE INDEX items_state_severity ON items (state, severity)`.
The inbox asks for one state and one severity, newest first, 100 at a time; the rowid is the index's last key, so each
list reads about 100 rows however many items are open. It is additive; no Worker reads it by name.

Amended by the open-item reads: `0020_items_open_indexes.sql` adds `CREATE INDEX items_state_kind ON items (state, kind)` and
`CREATE INDEX items_notify ON items (state, severity, last_notified_at)`. Without them a check run read every open
feedback report 2 + T times (T alert targets on): the check items read filtered `kind <> 'feedback'` after seeking the
state, and the two notify statements filtered severity and `last_notified_at` after seeking it. With 2,000 open reports,
3 alerts and 2 targets that was 10,019 rows a run to find 3 items; it is now 22. `items_state_kind` also lets the
Feedback page's `kind=feedback&state=open` list walk the index newest first (100 rows and 201 for the tags, from 4,004
and 4,105). Both are additive; an older Worker keeps working, just reading more rows.

```sql
-- 0015_source_maps.sql (error reports, PR 2). Additive; the device Worker never reads it. No foreign key: a map is
-- uploaded before its release exists. The map is the R2 object `maps/<release id>/<sha256>`.
CREATE TABLE source_maps (
  release_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,        -- of the stored gzip bytes
  bytes INTEGER NOT NULL,      -- stored (gzip) size
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL    -- the member or token that uploaded it, named as the audit log names actors
);

-- 0017_assets.sql (update-assets.md, UA PR 2). Additive; the device Worker never reads it. One row per stored asset
-- object, a file or an asset list; the object is the R2 object whose key is its SHA-256, and the row is written only
-- after R2 holds it.
CREATE TABLE asset_objects (
  sha256 TEXT PRIMARY KEY,     -- 64 lowercase hex; also the R2 key
  size   INTEGER NOT NULL
) WITHOUT ROWID;

-- 0016_error_groups.sql (error reports, PR 6). Additive; an older Worker reads neither change.
ALTER TABLE project_settings ADD COLUMN error_reports INTEGER NOT NULL DEFAULT 1;   -- no row means on
CREATE TABLE error_groups (
  release_id TEXT NOT NULL,
  key TEXT NOT NULL,           -- the first 3 frames: '3217.3301.40'
  top INTEGER NOT NULL,        -- the first frame
  sample TEXT NOT NULL,        -- up to 8 frames of one error in the group, top first
  reports INTEGER NOT NULL,    -- launch requests that carried the key (at most 1 per request)
  failed INTEGER NOT NULL,     -- of those, requests where the key came with a failed event
  err INTEGER NOT NULL,        -- Space-Saving error bound: the true count is between reports - err and reports
  first_day TEXT NOT NULL,
  last_day TEXT NOT NULL,
  PRIMARY KEY (release_id, key)
);
```

*   **Error groups** hold at most 100 rows per release, and the primary key is their only index. The device Worker
    writes them (error-reports.md, "In the device Worker"). `usage` rows with the key `eg:<release id>` count the day's
    new or replaced groups per release, and the `settings` key `error_daily` (default 2,000, set in Settings →
    Feedback) caps their sum per UTC day.

*   **Launch budgets** (hardening-0.5.md, 3). Two triggers count each new `binaries` row and each new `embedded:` `stats`
    row in `usage`, under the keys `new:binaries` and `new:embedded` and SQLite's UTC date. The device Worker writes a
    new row only while the day's count is under the `settings` key `launch_new_binaries` (default 1,000, 1 to 100,000)
    or `launch_new_embedded_rows` (default 5,000, 1 to 1,000,000), both set in Settings → Feedback. An existing row is
    updated whatever the count.

*   **Additive only.** Migrations only add tables, columns or indexes. The running Workers keep serving while
    `wrangler d1 migrations apply` runs.
*   **No new index on `stats`.** Its primary key already serves every per-release query, and each index costs one
    more row written per insert.
*   **Defaults live in code.** Settings rows are not seeded, so a missing row means the default.

```sql
-- 0003_release_state.sql (PR 4)
ALTER TABLE releases ADD COLUMN updated_at TEXT;          -- rollout, pause, stop, enable, rollback; NULL = created_at
ALTER TABLE releases ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
CREATE INDEX releases_target_v2 ON releases (app_id, platform, channel, framework_id, enabled, paused, seq);

-- 0004_accounts.sql (PR 6). First: the built-in sign-in's users, passkeys, sessions (with reauth_at) and
-- auth_challenges, as listed under Security. Then:
CREATE TABLE members (user_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('viewer','releaser','owner')),
  created_at TEXT NOT NULL);
CREATE TABLE claims (token_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('owner','recover')),
  expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('viewer','releaser','owner')), created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL, used_at TEXT, used_by TEXT);
CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT, detail TEXT);          -- detail: JSON
CREATE INDEX audit_target ON audit (target, id);   -- a release's audit rows, for its page and its chart events
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- keys: name, retention_days (180), last_prune_day, email_from, feedback_daily_reports (500),
  --       feedback_daily_bytes (209715200), console_url (the console's origin, taken from the owner's request
  --       when a notification target is added or changed, because a cron run has no request to read it from)
CREATE TABLE project_settings (app_id TEXT PRIMARY KEY, name TEXT, feedback_enabled INTEGER NOT NULL DEFAULT 0);

-- 0005_checks.sql (PR 14)
CREATE TABLE lease (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE check_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
  ok INTEGER, error TEXT, opened INTEGER, resolved INTEGER, skipped INTEGER);
CREATE TABLE check_settings (kind TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, threshold REAL,
  min_sample INTEGER, auto_pause INTEGER NOT NULL DEFAULT 0);
CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL, number INTEGER NOT NULL,
  kind TEXT NOT NULL,     -- failure_rate, regression, no_healthy_launches, server_outdated, server_keys, rollout_waiting, new_error_group, feedback
  severity TEXT NOT NULL, -- alert, reminder, report
  fingerprint TEXT UNIQUE,-- '<kind>:<release_id>' for checks; NULL for feedback
  platform TEXT, channel TEXT, release_id TEXT,
  state TEXT NOT NULL DEFAULT 'open',   -- open, acknowledged, resolved
  title TEXT NOT NULL, detail TEXT,     -- detail: JSON numbers from the last run
  first_at TEXT NOT NULL, last_at TEXT NOT NULL,
  clean_runs INTEGER NOT NULL DEFAULT 0, quiet_until TEXT, last_notified_at TEXT, auto_paused_at TEXT,
  assignee TEXT, acted_by TEXT, acted_at TEXT,
  UNIQUE (app_id, number));
CREATE INDEX items_state ON items (state, last_at);
CREATE INDEX releases_enabled ON releases (enabled, seq);   -- the checks' live-set read
CREATE TABLE item_tags (item_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (item_id, tag));
-- 0023: the highest number each app has used. Raised by the `items_counter` trigger; never lowered.
CREATE TABLE item_counters (app_id TEXT PRIMARY KEY, last INTEGER NOT NULL) WITHOUT ROWID;

-- 0006_notifications.sql (PR 16)
CREATE TABLE alert_targets (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('slack','discord','webhook','email')),
  name TEXT NOT NULL, url TEXT, secret TEXT, addresses TEXT,
  severities TEXT NOT NULL DEFAULT 'alert',   -- comma-separated subset of: alert, report; PATCH changes it
  enabled INTEGER NOT NULL DEFAULT 1,         -- PATCH changes it
  created_by TEXT NOT NULL, last_error TEXT, last_error_at TEXT);
CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, target_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, sent_at TEXT, error TEXT);
CREATE INDEX outbox_due ON outbox (sent_at, next_at);

-- 0007_tokens.sql (PR 18)
CREATE TABLE tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('pat','svc')),
  user_id TEXT, role TEXT CHECK (role IN ('viewer','releaser')), label TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT,
  CHECK ((kind = 'pat' AND user_id IS NOT NULL AND role IS NULL) OR (kind = 'svc' AND user_id IS NULL AND role IS NOT NULL)));
CREATE INDEX tokens_user ON tokens (user_id);   -- a member's own tokens, for Settings → Tokens

-- 0008_feedback.sql (PR 21)
CREATE TABLE feedback (item_id INTEGER PRIMARY KEY, install_id TEXT NOT NULL, reply_token_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL, channel TEXT NOT NULL, binary_version TEXT NOT NULL, update_id TEXT,
  message TEXT NOT NULL, email TEXT, screen TEXT, locale TEXT, os TEXT, model TEXT,
  screenshot_key TEXT, screenshot_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX feedback_install ON feedback (install_id, created_at);
CREATE INDEX feedback_created ON feedback (created_at);
CREATE TABLE feedback_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL,
  author TEXT NOT NULL,     -- 'app-user' or 'user:<id>'
  body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX feedback_messages_item ON feedback_messages (item_id, id);
CREATE TABLE usage (day TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (day, key));

-- 0009_announcements.sql (PR 22)
CREATE TABLE announcements (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, platform TEXT, channel TEXT,
  min_binary_version TEXT, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
  starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,   -- '9999-12-31T00:00:00.000Z' when open-ended
  created_by TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX announcements_live ON announcements (app_id, ends_at);
```

*   **Projects** are `SELECT DISTINCT app_id FROM releases`. The `releases_target` index starts with `app_id`, so this
    reads one index entry per release. `project_settings` holds a display name and the feedback switch. A missing row
    means no name and feedback off.
*   **Item numbers** come from `item_counters (app_id PRIMARY KEY, last)`: the inserting statement takes
    `(SELECT COALESCE((SELECT last FROM item_counters WHERE app_id = ?), 0) + 1)`, and the `items_counter` trigger raises
    `last` to the number of every inserted item. A number is never reused, even after the item holding the highest one
    is deleted (the retention prune, "erase this install"), so an old `/inbox/<app>/<N>` link or `torq feedback reply N`
    can't reach someone else's report. SQLite runs one writer at a time, so two inserts shouldn't get the same number.
    The `UNIQUE` constraint rejects a duplicate if one occurs, and the insert is retried once. Migration `0023` seeds
    the table from `MAX(number)` per app. The cost is one more row written per item insert.
*   **Audit rows** are written in the same `batch` as the change they record.
*   **Audit targets.** A release's audit rows have the release id as `target`. So do the rows about an item that
    belongs to a release. `audit_target` serves both.

### Device Worker changes

#### Pause (PR 10)

Amended by [experiments.md](experiments.md): Resume is refused for a release that would go live in front of a running experiment, and rolling back to a point ends the experiments it would overshadow.

The launch query's first read uses `releases_target_v2` and adds `AND paused = 0`. The second read, which fetches
the device's own `currentUpdateId`, doesn't check `paused`. So a paused release stays the answer for devices that
already run it or have it staged. A newer live release still reaches everyone in its rollout, including devices on
the paused release. The decision table in torq.md is unchanged.

| State | `enabled` | `paused` | Who gets it |
|-------|-----------|----------|-------------|
| Live | 1 | 0 | Devices in its rollout, as today |
| Paused | 1 | 1 | Only devices already running it or with it staged |
| Stopped | 0 | either | No one. Its devices move on at their next launch. |

| Action | Allowed in | Effect |
|--------|-----------|--------|
| Raise rollout | Any | Sets the percentage, as in v4.1 (a stopped release can be raised too). It doesn't unpause. While paused, the new percentage applies after unpause. A lower value gets `rollout_decrease`. |
| Pause | Live, Paused | `paused = 1`. On a paused release it does nothing and returns 200. On a stopped release it gets 409 `conflict`. |
| Unpause | Any | `paused = 0`. It does nothing if not paused. |
| Stop | Any | `enabled = 0`. `paused` is kept but has no effect. It does nothing if already stopped. |
| Re-enable | Any | `enabled = 1`, `paused = 0`. It does nothing if live. |
| Roll back to t | Any | Stops every newer enabled release on the channel and platform. Makes t live (`enabled = 1`, `paused = 0`). One audit row for each release changed. |
| Roll back one (`newest`, console only) | — | Stops the newest enabled release, paused or not. |
| Auto-pause | Live | As Pause. At most once per item. |

*   **Idempotent.** Setting a state the release is already in returns 200 and writes nothing, as v4.1's `--resume`
    and `--stop` do today. The only new refusal is pausing a stopped release.
*   **The admin `PATCH` stays compatible.** It still accepts `rolloutPercent` and `enabled` in one body, and gains
    `paused`. The console's `PATCH` takes one field per request.
*   **Conditional writes.** A raise is one statement:

    ```sql
    UPDATE releases SET rollout_percent = ?, updated_at = ? WHERE id = ? AND rollout_percent < ?
    ```

    If no row changes, the release is read again. A missing release gets 404 `not_found`, as today. An equal
    value is a no-op: 200, nothing written. A higher current value gets `rollout_decrease`, as today.
*   **Combined admin bodies.** A `PATCH` with several fields is checked as a whole before anything is written. If
    any part is refused, nothing is written, as in v4.1. The statements then run in one batch: rollout, then
    `enabled`, then `paused`.
*   **Audit rows only for real changes.** Each audit row is written by `INSERT INTO audit … SELECT … FROM releases
    WHERE …`, with the same `WHERE` as the `UPDATE` that follows it in the same batch. Placed before the update, it
    reads the value being replaced (`release.rollout`'s `from` stays right when raises race), and a write that changes
    nothing matches no row and leaves no audit row. Publishing writes `release.created` (`{ percent }`) in the same
    batch as the insert.
*   **Rollback to t in one batch:**
    1.  `INSERT INTO audit … SELECT id, … FROM releases WHERE app_id = ? AND platform = ? AND channel = ? AND
        seq > ? AND enabled = 1`
    2.  The existing stop `UPDATE` (also setting `updated_at`).
    3.  `UPDATE releases SET enabled = 1, paused = 0, updated_at = ? WHERE id = ? AND (enabled = 0 OR paused = 1)`,
        and its audit row.
*   **v4.1 bodies keep their meaning.** A rollback body on `/v1/admin/rollback` with no `to` still stops every
    enabled release on the channel and platform, as the v4.1 CLI's `--embedded` expects. `newest` exists only on
    `/v1/dash/rollback`. Plain `torq rollback` keeps doing what it does today: list the releases, then `PATCH
    enabled: false` on the newest enabled one. So a new CLI against an old server can never stop everything by
    mistake.
*   **The CLI.** It adds `torq rollout <id> --pause` and `--unpause`. `torq releases` gains a state column: live,
    paused or stopped. The `--resume` help text changes to "re-enable a stopped release".
*   **Types.** `Release` in `torq-protocol/src/api.ts` gains `paused` and `updatedAt`. `PatchReleaseRequest` gains
    `paused`. `HealthResponse` gains `schema`. `ReleaseRow` and `toRelease` in `admin.ts` follow.
*   **Cost.** The first read names its index: `FROM releases INDEXED BY releases_target_v2`. The existing cost test
    bound in `launch.test.ts` (`rows_read` ≤ 23 for `queryCandidates`) must still hold with 5 paused releases added as
    the newest rows. An `EXPLAIN QUERY PLAN` assertion checks that the index is used.

#### Announcements in the launch response (PR 22)

`/v1/launch` adds `announcements?: Announcement[]`. The field is left out when there are none. The type is
`{ id, title, body, url?, endsAt? }`, and `endsAt` is left out when open-ended.

*   **The query** runs alongside the two existing reads:

    ```sql
    SELECT id, platform, channel, min_binary_version, title, body, url, starts_at, ends_at
    FROM announcements
    WHERE app_id = ? AND ends_at > ? AND starts_at <= ?
    ORDER BY starts_at DESC LIMIT 10
    ```

    It reads only current and future announcements.
*   **Matching** is done in code. An announcement matches when:
    *   its platform is null or equal;
    *   its channel is null or equal;
    *   its `min_binary_version` is null or not newer than the binary.

    The newest 3 that match are sent.
*   **Comparing binary versions.** A binary version is `<version>/<build>`, for example `2.3.0/41`.
    1.  Split each version on `/`.
    2.  Compare the version parts number by number on `.`, treating missing parts as 0.
    3.  If those are equal and both have a build, compare the builds as integers.
    4.  A `min_binary_version` without a build compares the version part only.
    5.  Anything that isn't digits and dots never matches.
*   **Validation when publishing:**
    *   title 1-80 characters, body 1-500;
    *   `url` is optional, `https:` only, at most 500 characters;
    *   the id is a UUID made by the server;
    *   ending an announcement sets `ends_at` to now.
*   **Older SDKs** ignore the field.
*   **Failures.** An error in the announcements read is caught, and the response simply leaves the field out. It can
    never turn a launch into a 500.

#### Feedback (PR 21)

**`POST /v1/feedback`** takes multipart with at most 1.6 MB in total:

*   `report`: JSON with these fields:
    *   `appId`, `platform`, `channel`, `installId`, `binaryVersion` and `currentUpdateId`, under torq.md's rules;
    *   `message`: 1-4,000 characters;
    *   optional: `email` (≤ 254), `screen` (≤ 128), `locale` (≤ 35), `os` (≤ 64), `model` (≤ 64).
*   `screenshot` (optional): a JPEG or PNG of at most 1.5 MB. Its first bytes must match its type.

| Result | Status |
|--------|--------|
| Stored | 200 `{ number, replyToken }` |
| Bad field or image | 400 `invalid_request` |
| Body over 1.6 MB, by `content-length` or counted while it is read (chunked) | 413 `payload_too_large` |
| The app has no releases, or feedback is off for it | 404 `not_found` |
| Any limit in Rate limits, including the daily cap | 429 `rate_limited` |

On success it writes, in one batch:

*   the item (`kind` = `feedback`, `severity` = `report`, `title` = the first line of the message, at most 80
    characters);
*   the `feedback` row and the first `feedback_messages` row;
*   the `usage` counters.

The screenshot goes to R2 under `feedback/<uuid>`. That key isn't a 64-character hex string, so the bundle route can
never serve it. The reply token is 32 random bytes, and only its SHA-256 is stored.

**`GET /v1/feedback/replies`** takes the header `X-Torq-Reply: <token>` and returns
`{ number, state, messages: [{ from: "team" | "you", body, at }] }` for that one report. The SDK calls it when the app
shows the feedback screen, and otherwise at most once an hour per open report, at launch.

### Console API

Amended by [experiments.md](experiments.md): the experiment and compare routes, and the `experiment.*` audit actions.

Amended by [binary-registration.md](binary-registration.md): `GET`, `POST` and `DELETE /v1/dash/binaries`.

Amended by [guarded-rollouts.md](guarded-rollouts.md): the four ramp routes, and `ramp` on the release reads.

Amended by [error-reports.md](error-reports.md): the error and source-map routes, the `errorDaily` setting and the audit
actions.

Amended by [update-assets.md](update-assets.md): the three `/v1/dash/assets` routes and the `assets.uploaded` audit
action.

All types live in `packages/torq-protocol/src/console.ts`.

*   **Lists** take `?before=<cursor>&limit=<n>`: default 50, maximum 100. The cursor is `seq` for releases and the
    numeric `id` for items and the audit log.
*   **Errors** use the existing `{ error, message }` shape.

| Method and path | Role | Response or body |
|-----------------|------|-------------------|
| `GET /v1/dash/me` | viewer | `{ member: { id, name, role }, deployment: { name, version, schema, target: 'cloudflare' \| 'docker' }, checks: { lastOk, skipped }, deviceWorker: { version, schema } \| null, thresholds: [{ kind, threshold }] }`. `thresholds` is empty until PR 14. |
| `GET /v1/dash/projects` | viewer | `{ projects: [{ appId, name, feedbackEnabled, errorReports, channels: [{ platform, channel, live: ReleaseSummary \| null, rollingOut: ReleaseSummary[], openItems, openAlerts }] }] }` |
| `GET /v1/dash/releases?appId&platform&channel` | viewer | `{ releases: [Release & { state, paused, updatedAt, summary: ReleaseSummary, openAlert }], activeOnDay: { day, total, embedded } }`. `openAlert` is the release's open alert, the same `{ number, openedAt, autoPausedAt }` as on the release page, or null. One read of the channel's open alerts serves the whole page. |
| `GET /v1/dash/channel-days?appId&platform&channel&days=14` | viewer | `{ days: [{ day, active: { [releaseId \| 'embedded']: n } }], events: AuditEntry[], eventsTruncated: bool }`, for the adoption chart. `days` is 1 to 90. |
| `GET /v1/dash/releases/:id?days=30` (1 to 90) | viewer | `{ release, openAlert, bytecodeVersion, sourceMap, summary, days: [{ day, downloaded, applied, active, failed, jsError, reasons: { [reason]: n }, rejectedReasons: { [reason]: n } }], events: AuditEntry[], eventsTruncated: bool, previous }` (`previous` is under Numbers). `openAlert` is `{ number, openedAt, autoPausedAt }` for the release's open alert (`openedAt` is when the item first opened, `autoPausedAt` when the failure-rate check paused the release for it, or null), or null. `sourceMap` is `{ bytes, sha256, uploadedAt, uploadedBy }` for the release's stored map, or null. `bytecodeVersion` is the Hermes bytecode version, read from the first 12 bytes of the release's stored bundle (the magic, then a little-endian uint32), or null when the bundle is missing or has no Hermes header. |
| `GET /v1/dash/binaries?appId&platform&channel` | viewer | `{ binaries: [{ frameworkId, binaryVersion, firstSeen: string \| null, getsNow: releaseId \| null, source: 'reported' \| 'registered', registeredAt, framework, engine, bytecodeVersion, bundleSha256, channel }] }`, ordered by `first_seen` newest first, at most 100. `firstSeen` is null while no device has launched the build (`source` is `registered`). `channel` is optional. With it, `getsNow` is the release a new install of that binary gets on the channel (the newest enabled, unpaused release for its framework id above its `min_seq`); a build not launched yet and registered for another channel has none. Without it, `getsNow` is null on every row. With `group=framework` the response is `{ frameworks: [{ frameworkId, firstSeen, registeredAt, source, versions: [{ binaryVersion, firstSeen, registeredAt, channel, commit }], signedAnswers }] }` instead, one entry per framework id, with no row limit and `versions` sorted by `binaryVersion`, then `channel`. A build registered for several channels has one `versions` entry per channel. |
| `POST /v1/dash/binaries` | releaser | `RegisterBinaryRequest`: `{ appId, platform, frameworkId, binaryVersion, framework, engine, bytecodeVersion, bundleSha256, signedAnswers, channel, commit }`. Returns `{ binary, minSeq, alreadyRegistered, floorSet, floorAt, sameVersion }`: 201 for a new registration, 200 with `alreadyRegistered` when the same build and bundle are registered already. 409 `binary_conflict` for another embedded bundle on the same channel, or for a later channel whose signed answers, Hermes bytecode version or framework differ from the build's; 400 `invalid_request` for a bad field. Audit action `binary.registered`. |
| `DELETE /v1/dash/binaries?appId&platform&frameworkId&binaryVersion` | releaser | Removes a registered build no device has launched (`{ ok: true }`). 409 `binary_reported` when devices have launched it, 404 when there is no such row. Audit action `binary.unregistered`. |
| `PUT /v1/dash/releases/:id/source-map?sha256=<hex>[&replace=1]` | releaser | The gzip bytes of the release's composed source map, `content-type: application/gzip`, with a `content-length` and at most 25 MiB; `:id` is a UUID and the release need not exist yet. R2 (or the folder adapter) checks the body against `sha256` while it stores it at `maps/<id>/<sha256>`. Returns `{ sourceMap: { bytes, sha256, uploadedAt, uploadedBy } }`. 409 `conflict` when a map is stored and `replace=1` is absent (the stored map stays; the write itself refuses, so two uploads that run together leave one), 400 `hash_mismatch` (nothing is stored), 400 `invalid_request` (no `content-length`, an `:id` that is not a UUID, a `sha256` that is not 64 hex characters), 413 `payload_too_large`. Audit action `release.source_map`. |
| `POST /v1/dash/assets/missing` | releaser | `{ sha256: string[] }`, 1 to 10,001 distinct 64-hex hashes. Returns `{ missing }`, the hashes with no `asset_objects` row, in request order. 400 `invalid_request` for more than 10,001 values, a duplicate or a malformed hash. |
| `PUT /v1/dash/assets/:sha256` | releaser | One asset file's bytes, with a `content-length` and at most 25 MiB. R2 (or the folder adapter) checks them against `:sha256` while it stores them under that key. 201 `{ sha256, size, stored: true }`; 200 `{ sha256, size, stored: false }` when already stored, answered without reading the body. 400 `invalid_request`, 400 `hash_mismatch` (nothing is stored), 413 `payload_too_large`, 500 `internal`. |
| `PUT /v1/dash/assets/:sha256?kind=list` | releaser | An asset list of at most 2 MiB, whose SHA-256 is `:sha256`. As above, plus 400 `invalid_request` naming the first rule the list breaks (`asset list is invalid: <rule>`), and 409 `{ error: 'conflict', message, missing }` when a shipped file is not stored. A new list writes one `assets.uploaded` audit row. |
| `GET /v1/dash/releases/:id/source-map` | viewer | The gzip bytes, with `content-type: application/gzip`, `content-disposition: attachment`, `content-security-policy: sandbox`, `x-content-type-options: nosniff`, `cache-control: private, max-age=0` and `etag: "<sha256>"`. 404 when the release has no map or does not exist. |
| `GET /v1/dash/releases/:id/errors` | viewer | `{ groups: ErrorGroup[], sourceMap: SourceMapInfo \| null }`, where `ErrorGroup` is `{ key: number[], top, sample: number[], reports, failed, err, firstDay, lastDay }`, most reports first. 404 for an unknown release. |
| `DELETE /v1/dash/releases/:id/errors` | owner | `{ cleared: n }`. Deletes the release's groups and today's `eg:` counter for it, so new groups can form at once. Audit action `release.errors_cleared`. |
| `PATCH /v1/dash/releases/:id` | releaser | `{ rolloutPercent? }`, `{ paused: bool }` or `{ enabled: bool }` (one per request). Returns the release. |
| `POST /v1/dash/rollback` | releaser | `{ appId, platform, channel, to: id }`, `{ …, newest: true }` or `{ …, embedded: true }` |
| `PUT /v1/dash/releases/:id/ramp` | releaser | `{ steps, dwellMinutes?, minSample?, replace? }`. Starts a ramp, or edits the release's active one. Returns `{ release, ramp, replaced, warnings }`. 409 `ramp_active` when another release has a current ramp on the framework id and `replace` is not set, `experiment_arm` for a running arm, `conflict` for a stopped release or a held ramp. A ramp whose release was stopped, or is held and live, is ended first, as the next check would. See guarded-rollouts.md section 5. |
| `DELETE /v1/dash/releases/:id/ramp` | releaser | Cancels the current ramp; the release keeps its percent and state. Returns `{ ramp }`. |
| `POST /v1/dash/releases/:id/ramp/resume` | releaser | A held ramp: unpauses the release, makes the ramp active, places it, starts the step again and resolves its `ramp_held` item. Returns `{ release, ramp }`. |
| `GET /v1/dash/ramps?appId&platform&channel[&frameworkId][&releases=<id,…>]` | viewer | `{ current: Ramp[], ramps: Ramp[] }`: the channel's current ramps, and the ramps of the listed releases (at most 100). |
| `GET /v1/dash/items?state&kind&severity&appId&assignee&before&limit` | viewer | `{ items: Item[], nextBefore?: number }`. `nextBefore` is the last item's id, sent when the page is full, so a client pages with `before` until a short page. The CLI does this up to 5,000 items. Each item carries its `tags`, sorted, so a list row can show its first two. They come from one more read in the same batch, whatever the page size. |
| `GET /v1/dash/items/:appId/:number` | viewer | `{ item, feedback?, messages?, tags }` (`item.tags` is the same list as `tags`) |
| `POST /v1/dash/items/:appId/:number` | releaser | `{ state?, assignee?, addTags?, removeTags? }` |
| `POST /v1/dash/items/:appId/:number/messages` | releaser | `{ body }` (1-4,000 characters) |
| `GET /v1/dash/items/:appId/:number/screenshot` | viewer | The image |
| `PUT /v1/dash/projects/:appId` | owner | `{ name?, feedbackEnabled?, errorReports? }` (`errorReports` switches an app's error groups off and on; an app with no row is on) |
| `DELETE /v1/dash/feedback?appId&installId` | owner | `{ erased: n }` |
| `GET /v1/dash/feedback/:appId/:number/export` | owner | The report, its messages and a screenshot URL, as JSON |
| `GET /v1/dash/announcements?appId&show=current\|ended&before=`, `GET /v1/dash/announcements/:id` | viewer | `{ announcements: Announcement[] }` and one announcement. `current` (`ends_at` after now: showing and scheduled) is ordered `starts_at DESC, id`, and `ended` is ordered `ends_at DESC, id`. The cursor is the last row's `(time, id)` in base64url. Each has the `announcements` columns in camelCase plus `createdByName`; `endsAt` is null when open-ended. The console works out Showing and Scheduled from `startsAt`. |
| `POST /v1/dash/announcements`, `POST /v1/dash/announcements/:id/end` | releaser | The fields under "Validation when publishing"; end |
| `GET /v1/dash/members`, `PATCH`/`DELETE /v1/dash/members/:id` | owner, session | `GET` returns `{ members: [{ id, name, role, passkeys, lastSeenAt }] }`. `passkeys` is a count, and `lastSeenAt` is the member's newest session refresh. `PATCH` takes `{ role }`. |
| `GET`/`POST /v1/dash/invites`, `DELETE /v1/dash/invites/:id` | owner, session | `POST { role }` returns `{ id, url, expiresAt }`, and the `url` is shown once |
| `GET`/`POST /v1/dash/alert-targets`, `PATCH`/`DELETE /v1/dash/alert-targets/:id`, `POST /v1/dash/alert-targets/:id/test`, `POST /v1/dash/alert-targets/:id/resend` | owner, session | `POST` returns the webhook secret once. Each target has `undelivered`, a count (see Alerts → Delivery). `PATCH` takes `{ enabled?, severities? }` (`severities` is a non-empty subset of `alert` and `report`), returns the target, and writes `alert_target.updated`. Nothing else about a target can be edited. A `PATCH` that changes nothing returns 200 and writes no audit row. `resend` is Send again: it takes no body (an empty object is fine, any field is refused), answers `{ queued: n }`, 404 for no such target and 409 `conflict` ("switch the target on first") for one that is off, and writes `alert_target.resent`. It sends nothing itself. |
| `GET`/`PUT /v1/dash/check-settings` | owner, session | `[{ kind, enabled, threshold, minSample, autoPause }]` |
| `GET`/`PATCH /v1/dash/settings` | owner, session | `GET` returns `{ name, retentionDays, emailFrom, feedbackDailyReports, feedbackDailyBytes, errorDaily, launchNewBinaries, launchNewEmbeddedRows }` (`errorDaily`: new or replaced error groups a UTC day for the deployment, 2,000 by default, 0 to 50,000, 0 stops new groups; `launchNewBinaries`: new builds a launch may record a UTC day, 1,000 by default, 1 to 100,000; `launchNewEmbeddedRows`: new embedded count rows a launch may add a UTC day, 5,000 by default, 1 to 1,000,000). `PATCH` takes any subset of those keys and writes `settings.changed` with the changed keys. |
| `GET`/`POST`/`DELETE /v1/dash/tokens` | session (own personal tokens); owner (service tokens) | `POST { kind, label, role? }` returns `{ token }` once |
| `GET /v1/dash/audit?target=<release id>` | viewer | `{ entries: AuditEntry[] }`, where `AuditEntry` is `{ id, at, actor, actorName, action, target, channel, detail }`. `channel` is `ios/production` when `target` is a release and null otherwise. `target` is optional, and so is `action` (one action name, such as `ramp.ended`, for the newest rows of that kind). |
| `POST /v1/dash/claim`, `POST /v1/dash/recover` | admin token | `{ url }` |
| `POST /v1/dash/checks/run?dryRun=1` | releaser | What the run would open, update, resolve, pause and send |

**Audit actions**

*   **Releases:** `release.created`, `release.rollout`, `release.paused`, `release.unpaused`, `release.stopped`,
    `release.enabled`, `release.rollback`.
*   **Items and feedback:** `item.opened`, `item.resolved`, `item.updated`, `item.reply`, `feedback.erased`,
    `project.updated`. `item.opened` is written when an alert opens, and when a resolved alert reopens (by a check,
    or by a member's Undo or `state: open`). `item.resolved` is written when an alert resolves, by a check or by a
    member. Their `detail` is `{ appId, number, kind }`, plus `reopened: true` on a reopen. A member's Resolve of an
    alert writes `item.resolved`, not `item.updated`. A check's reopen of an acknowledged alert after `quiet_until`
    writes nothing. Reminders and feedback reports write neither `item.opened` nor `item.resolved`: for them every
    member change is an `item.updated` row. Item lifecycle has the full table. An `item.updated` row's `detail` is
    `{ appId, number, kind }` plus one part of the change: `state` (`acknowledged`, `resolved` or `open`), `assignee`
    (a member id, or `null` when cleared) with `assigneeName` when assigning, or `addTags` and `removeTags`. The name is
    written at the time, so the log still reads when the member is gone. Older rows have no `assigneeName`.
*   **Source maps:** `release.source_map`, written in the batch that stores a map. `target` is the release id and
    `detail` is `{ bytes, sha256, replacedSha256 }`; `replacedSha256` is null for a first upload.
*   **Update assets:** `assets.uploaded`, written in the batch that stores a new asset list. `target` is the list's
    SHA-256 and `detail` is `{ files, bytes }`: the distinct shipped files and their total bytes. A repeat upload of a
    stored list writes none, and neither does a file upload.
*   **Error groups:** `release.errors_cleared`, written in the batch that clears a release's groups. `target` is the
    release id and `detail` is `{ cleared }`. `project.updated` carries `errorReports` when the switch changes.
*   **Ramps:** `ramp.started`, `ramp.edited`, `ramp.resumed`, `ramp.ended`, and the ramp check's `ramp.moved`, `ramp.held`
    and `ramp.done` (guarded-rollouts.md, section 7). A ramp's raise is a `release.rollout` row with `ramp: { step, of }`.
*   **Announcements:** `announcement.created`, `announcement.ended`.
*   **Members:** `member.invited`, `member.invite_revoked`, `member.joined`, `member.role`, `member.removed`,
    `owner.claimed`, `owner.recovered`, `passkey.added`, `passkey.removed`. `member.role`'s `detail` is
    `{ from, to, name }` and `member.removed`'s is `{ name, role }`; the name is the member's at the time.
*   **Tokens:** `token.created`, `token.revoked`.
*   **Server keys:** `server_statement.upload`, written by `PUT /v1/admin/server-statements/:appId` in the same batch
    as the statement. `target` is the app id and `detail` is `{ seq, keyId }`.
*   **Settings:** `settings.changed`, `alert_target.changed` (a target added or deleted), `alert_target.updated` (a
    target switched on or off, or its severities changed; `detail` is `{ name, enabled?, severities? }`),
    `alert_target.resent` (Send again queued messages; `target` is the target id and `detail` is `{ name, count }`,
    written only when `count` is at least 1), `check_settings.changed`.

Only changes are logged. Reads aren't, including reads made with the admin token.

*   **Events.** `events` holds the audit rows inside the requested days whose action is `release.rollout`,
    `release.paused`, `release.unpaused`, `release.stopped`, `release.enabled`, `release.rollback`, `item.opened`
    or `item.resolved`: the newest 200 (`ORDER BY id DESC LIMIT 200`), returned oldest first. When more exist, the
    response sets `eventsTruncated: true`, and the table view says "Older events not shown." For a release, they are
    the rows whose `target` is its id. For a channel the query is `WHERE target IN (SELECT id FROM releases WHERE
    app_id = ? AND platform = ? AND channel = ?) AND at >= ? AND action IN (…)`. Rows read grow with each release's
    audit history, which is small.
*   **Details.** `release.rollout` stores `{ from, to }`. `release.paused`, `release.unpaused` and
    `release.enabled` store `{ percent }`. `release.rollback` stores `{ to, effect }`, where `to` is a release id
    or `embedded` and `effect` is `stopped` or `enabled`.
*   **Cost.** One query per release page and one per channel page. Launches are untouched.

The actor is `user:<id>`, `admin-token`, `pat:<token id>`, `svc:<token id>` or `check:<kind>`. The console shows names
and labels from `detail` and the member list.

### Numbers the console shows

#### Shared maths (`packages/torq-protocol/src/metrics.ts`, PR 3)

*   **Moved from the CLI, unchanged:** `summarize()`, `ReleaseSummary`, `latestCompleteDay()`,
    `NOT_MARKED_WARNING` and the not-run reasons. `torq insights` text and `--json` output stay byte-for-byte the
    same, which snapshot tests check.
*   **New exports.** They are separate from `ReleaseSummary`, so `--json` doesn't change:
    *   `activeOnDay(rows, day)`: per release id, its `active` count on that day;
    *   `wilson(f, n)`.
*   **The console's window.** `summary` in `GET /v1/dash/releases` and `/v1/dash/projects` covers the last 14 UTC
    days, as `torq insights` does by default. The console and `torq insights --days 14 --json` must give equal
    numbers. `GET /v1/dash/projects` reads only the `stats` rows its response uses, by release id and day, so the primary
    key serves it and the read grows with the number of releases, not with the rows a release keeps getting. A
    channel's shown releases are its live release (the newest enabled one) and its enabled, unpaused releases under 100%.
    The read takes: each shown release's rows in the 14 days; every other release's `active` rows on the latest complete
    day, and the channel's `embedded:` id's, which are the adoption denominator; and the embedded id's `hook_not_run`
    rows in the 14 days, which feed the not-marked warning. A stopped or superseded release keeps getting `active`
    rows while a device runs it, and its other rows are never shown, so they are not read. The response is
    byte-identical to the one built from every release's rows. On a database of 6,000 releases and 1.35M rows the read
    returns 3,840 rows, not 113,160, and the handler takes about half the time on Bun. It has two binds (the first day and the latest complete day), well under D1's 100.
*   **Failure rate** (torq.md's definition): failed, not counting `incompatible`, ÷ (applied + failed, not counting
    `incompatible`).
*   **Wilson score interval** at 95% (z = 1.96) for f failures in n:

    ```text
    centre = (f/n + z²/(2n)) / (1 + z²/n)
    half   = z · sqrt( (f/n)(1 − f/n)/n + z²/(4n²) ) / (1 + z²/n)
    lower  = centre − half;   upper = centre + half;   null when n = 0
    ```

*   **Adoption:** a release's `active` on the latest complete UTC day ÷ all `active` on that day for the platform and
    channel, embedded included.
*   **Comparison with the previous release.** `GET /v1/dash/releases/:id` returns
    `previous: { id, state, summary: ReleaseSummary } | null`, where `summary` covers the same 14 UTC days. The
    console compares the two failure rates only as far as their samples allow:
    *   under 20 first launches on either side, it shows no difference;
    *   when the two Wilson intervals overlap, it says "No clear difference";
    *   otherwise it shows the difference of the two rates in percentage points, to one decimal.

    This is the `regression` check's rule, so the page and the alert agree.
    *   **Which release is previous.** See Terms. `pickPrevious(release, candidates)` in `src/releases.ts` is a pure
        function. Among `candidates` with the same app id, platform, channel and framework id, `enabled = 1` and a
        lower `seq`, it returns the one with the highest `seq`, or null. The console API's
        `previousRelease(db, release)` reads two index entries on `releases_target_v2`,
        `SELECT MAX(seq) … AND enabled = 1 AND paused = 0 AND seq < ?` and the same with `paused = 1`, then the higher
        row by `seq`, and sums its 14 days of `stats` by primary key. No migration. The `regression` check calls
        `pickPrevious()` on its live set and makes no extra query. A release whose previous release isn't in the live
        set is not checked for regression and counts in `check_runs.skipped`.

        | Case | Result |
        |------|--------|
        | The first release on this framework id | No previous release. No line and no sentence. Nothing says "first": absence is enough. |
        | The release just before it was stopped | It is skipped. A stopped release is usually a bad one, and a bad baseline flatters. The next older enabled release is used. |
        | The previous release is paused | It is used. |
        | This release is itself stopped or paused | The comparison still shows. After a rollback it is the evidence. |
        | The only older releases are on another framework id | No previous release. Another binary is not a fair comparison. |
        | The store build | Never a baseline. It has no failure rate. |

    *   **What the console shows.** Both rates are the ones shown everywhere: f ÷ n over the last 14 UTC days, with the
        Wilson interval, so the previous release's rate on this page equals its rate in the channel table.

        | Condition | Tile's fourth line | Chart line |
        |-----------|--------------------|-----------|
        | No previous release | none | none |
        | This release has n < 20, or no count yet | none (the tile already says "Small sample" or "No count yet") | drawn, if the previous release has n ≥ 20 |
        | The previous release has n < 20 | "Too few launches on `01JF8K3P…` to compare" | none |
        | Both n ≥ 20, intervals overlap | "No clear difference from `01JF8K3P…`" | drawn |
        | This lower bound > previous upper bound | "**5.7** points higher than `01JF8K3P…`" | drawn |
        | This upper bound < previous lower bound | "**1.2** points lower than `01JF8K3P…`" | drawn |

    *   The difference is the two unrounded rates subtracted, to one decimal, in percentage points. Under 0.05
        points the line reads "less than 0.1 points higher" (or lower).
    *   "Higher" and "lower" replace a sign: "+5.7" can be read as good news, "higher" can't.
    *   Non-overlapping 95% intervals is a strict test, stricter than a 5% significance test. That is on purpose: it is
        the `regression` check's rule, and a tool people act on at night should under-claim. A confidence interval for
        the difference itself was left out: a second kind of interval on one tile is more to explain than it is worth.
    *   The page needs 20 first launches on each side. The check needs its own minimum sample (50 by default, never
        under 20: Settings → Checks refuses less), so the page can state a difference before the alert fires, and
        never the other way round.
    *   **A caveat.** A mature baseline's recent first launches come mostly from fresh installs, a different population
        from people updating. Read the comparison with that in mind.

#### Device-count estimates in confirmations (D18)

`A(r)` is release r's `active` count on the latest complete UTC day. That is about the number of devices running r.
`C` is the sum of `A` over the platform and channel, embedded included. Both come from
`GET /v1/dash/releases` (`summary` and `activeOnDay`).

| Action | Text shown | N |
|--------|-----------|---|
| Raise r from p% to q% | "Up to about N more devices can get this release on their next launch." | ⌈C × (q − p) / 100⌉. This is an upper bound: the server also leaves out devices on other framework ids, devices on older binaries (`min_seq`) and devices that rolled r back. |
| Pause r | "About N devices keep it. No new device gets it." | A(r) |
| Unpause r at p% | "Up to about N more devices can get this release on their next launch." | max(0, ⌈C × p / 100⌉ − A(r)), an upper bound for the same reasons as Raise |
| Re-enable r at p% | "Up to about N devices can get this release again on their next launch." | ⌈C × p / 100⌉, an upper bound |
| Stop r | "About N devices move off it on their next launch, to `<s>` where they are in its rollout, otherwise to the bundle in the store build." | A(r). s is the newest older live release on the same framework id, if any. |
| Roll back to t | "About N devices move to t, or to an older release or the store build where they are outside t's rollout." | Σ A(r) over enabled r newer than t |
| Roll back to the store build | "About N devices go back to the bundle in the store build." | Σ A(r) over every enabled r |

*   Every confirmation with a count ends with: "Based on active devices on `<day>` (UTC). Devices send counts late,
    so recent days change." N is rounded to two significant figures above 1,000 ("about 2,300").
*   **No count yet.** A release published after `<day>` has no A(r). Wherever N would use it, the sentence with the
    number is replaced by "This release is newer than `<day>` (UTC), so there is no count yet.", and the "Based on"
    line is left out.
*   **Type-to-confirm.** A Stop or rollback asks the member to type the platform and channel (`ios/production`)
    when N is over 1,000, over half of C, or not known.

### Background checks

Amended by [guarded-rollouts.md](guarded-rollouts.md): the ramp check, and `ramp_held` and `ramp_waiting` items.

Amended by [error-reports.md](error-reports.md): the `new_error_group` check, severity `report`.

`runChecks(env, now, { dryRun })` in `packages/torq-server/src/checks/` runs:

*   on Cloudflare, from one cron trigger on the console Worker, `*/15 * * * *` (96 runs a day, 1 of the account's 5
    free cron triggers);
*   on Docker, from a 15-minute timer.

#### Fitting Cloudflare's free plan

Amended by [guarded-rollouts.md](guarded-rollouts.md): the ramps read and the query counts.

The free plan allows 10 ms of CPU, 50 database queries and 50 subrequests per invocation, cron included.

| Step | Queries | Notes |
|------|---------|-------|
| Take the lease | 1 | `INSERT INTO lease VALUES ('checks', ?, ?) ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE lease.expires_at < ?`. The holder is a random UUID and the lease lasts 5 minutes. If no row changed, stop. |
| Start the run | 1 | Insert into `check_runs` |
| Read settings | 1 | `SELECT kind, enabled, threshold, min_sample, auto_pause FROM check_settings` (`checks/settings.ts`). |
| Read the live set | 1 | `SELECT … FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT 101`: the cap plus one, so a run knows whether older releases were left out. Age doesn't matter, so the long-lived release a regression is compared with is included. |
| Read the stats | 1 | `WITH live AS (SELECT id, seq FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT 100) SELECT s.release_id, live.seq, s.event, CASE WHEN s.reason = 'incompatible' THEN s.reason ELSE '' END AS reason, SUM(s.count) FROM live JOIN stats s ON s.release_id = live.id WHERE s.day >= ? AND s.day <= ? AND s.event IN ('downloaded', 'applied', 'failed') GROUP BY s.release_id, s.event, <the same CASE> ORDER BY live.seq DESC LIMIT 3000`. The window is the last 14 UTC days, ending today, so a row dated in the future is never read. Reading the releases in a CTE avoids D1's 100-parameter limit. The checks use three events, and of a reason only whether a failure is `incompatible`, so every other reason folds into one bucket: a release costs at most 4 rows, whatever devices send, and 100 releases never reach the cap (the cap stays as a guard). The rows come newest release first, so a read cut short holds whole releases and then part of one. If the read returns 3000 rows, it may have been cut short: the last release in it may be missing rows, so the run drops that release and every older one, and judges the rest. A newer release with no rows in the read had no events, and is judged as having none. The run is not a failed one: it opens, updates and resolves items and sends alerts for the releases it judged, and ends `check_runs.ok` = 1. The skipped releases count in `check_runs.skipped`, and `check_runs.error` says "Skipped 3 releases: too many stats rows to read at once". A skipped release's items are left as they are (no clean run), and so is the `regression` item of a judged release whose previous release was skipped. A release is never judged on part of its rows. If the newest release's own rows fill the read (3000 or more rows, which the fold makes unreachable), nothing can be judged: the run writes nothing, sends nothing and ends as a failed run (`check_runs.ok` = 0, `error` starting `stats_truncated`). |
| Read the releases past the cap | 0 or 1 | Only when more than 100 releases are enabled: `SELECT id FROM releases WHERE enabled = 1 ORDER BY seq DESC LIMIT -1 OFFSET 100`, the ids left out. Their number is the count left out, and their items are left as they are (`checks/run.ts`). |
| Read check items | 1 | Open and acknowledged items, plus each resolved item that a finding is about (`ITEMS_SQL`, `checks/run.ts`). |
| Count enabled releases | 0 or 1 | Only when more than 100 releases are enabled: `SELECT COUNT(*) FROM releases WHERE enabled = 1`, for the number left out (`checks/run.ts`). |
| Read check items | 1 | Open and acknowledged items of every kind but `feedback`, plus each resolved item that a finding is about (`ITEMS_SQL`, `checks/run.ts`). The first part is two range seeks on `items_state_kind`, for the kinds before and after `feedback`, so no report is read; with 2,000 open reports the read costs 11 rows. |
| Read the ramps | 1 | `RAMPS_SQL` (`checks/ramp.ts`): every current ramp, through `ramps_current`, with its release, whether a newer release at 100% has overtaken it, the two step sums, its comparison release (the rule of `previousRelease`, as correlated subqueries on `releases_target_v2`) and that release's 14-day counts, the newest stop row since the step started, and for a held ramp the newest unpause row. One read however many ramps there are (at most one per app, platform, channel and framework id). Its writes join the results batch below. |
| Check the device Worker | 0 + 1 service call | `env.DEVICE.fetch("https://device/v1/health")` |
| Read the server key state | 1 | The apps that have binaries with signed answers and at least one release, each with the key id its statement names (a left join on `server_statements`). On Docker there is no service call: the check asks the same health function in-process. |
| Write the results | 1 | One `batch`: item writes (each conditional on the state read, see Item lifecycle), auto-pause updates, audit rows (for each auto-pause, and `item.opened` or `item.resolved` for each alert that opened, resolved or reopened from resolved), `clean_runs`, then the ramp check's writes (raises, pauses, ramp rows and their audit rows, each conditional on the ramp's `op`), then the ramp items' writes, then the outbox rows. A failed batch is tried once more, which is one more query. |
| Pick items to notify | 0 | Statements in the write batch below (`notifyStatements`, `checks/notify.ts`), with no read of their own. Each finds the items that need a message with three seeks on `items_notify` (an alert never sent, an alert sent 24 hours ago or more, a report never sent), so the open reports that were already sent are not read: 8 and 3 rows with 2,000 open reports. |
| Send | 1 + at most 20 fetches | Due outbox rows from targets with `enabled = 1`: alerts first, then reminders and reports, oldest first within each, so a queue of reports cannot hold an alert back. Unsent rows of a target that is off, or of a severity it no longer takes, are closed in the Finish batch (`sent_at` = now, `error = 'target_off'`). |
| Finish | 1 | One `batch`: outbox results and the `check_runs` row (`ok`, counts, `skipped`) |
| Prune feedback | 1 on most runs, at most 3 on a UTC day's first run; + 1 R2 call | Reads `settings` on every run. On the first run of a UTC day (`settings.last_prune_day`) it also reads up to 200 expired reports and writes them in one batch, with one bulk R2 `delete(keys)`. |

A steady run makes 12 queries: the lease, the run's row, the settings, the live set, the stats, the signed apps, the ramps, the check items, the write batch, the send read and the finish batch, plus the prune's settings read. A UTC day's first run that prunes makes 14. With more than 100 enabled releases it makes one `COUNT(*)` more, 15. A failed write batch is tried again, so the most is 16 queries, and 22 subrequests (the device Worker, up to 20 sends and the R2 delete). The live set's read gains one column, `ramped`, whether the release has a current ramp, so the ramp check adds no other query.

*   **CPU.** The CPU goes mostly to reading about 800 grouped rows. PR 14 measures it with
    `wrangler dev --test-scheduled` and `wrangler tail`, and lowers the caps until the p95 is under 7 ms.
*   **Skipped releases.** If more than 100 releases are enabled, the oldest are skipped, and their open and
    acknowledged items are left as they are: no clean run, so a skipped release's alert is never resolved by a run that
    did not judge it. A release whose previous release isn't among the newest 100 is skipped for the `regression` check
    only, and its `regression` item is left as it is. A stopped release is not skipped: it is never checked, and its
    items resolve as usual. A run whose stats read reached its
    3,000-row cap also skips the releases it did not read in full (see "Read the stats"), and a judged release whose
    previous release is among them is skipped for `regression` only. Each skipped release counts once in
    `check_runs.skipped`, and the console shows "N releases not checked".

#### The checks

Amended by [experiments.md](experiments.md): `regression` skips arms of the same experiment, and `rollout_waiting` skips running arms.

Amended by [guarded-rollouts.md](guarded-rollouts.md): `rollout_waiting` skips ramped releases, and the ramp check has a
row.

| Kind | Raises an item when | Defaults | Severity |
|------|---------------------|----------|----------|
| `failure_rate` | Wilson lower bound of the release's failure rate in the window > threshold, with n ≥ min sample | threshold 5%, n ≥ 50 | alert. With auto-pause on, a live release is also paused, once per item. |
| `regression` | This release's lower bound > the upper bound of its baseline, both with n ≥ min sample. The baseline is the previous release (see Terms), picked from the live set by `pickPrevious()` in `src/releases.ts`, with no extra query. A release whose previous release isn't in the live set isn't checked. | n ≥ 50 | alert |
| `no_healthy_launches` | Live for ≥ 6 h (from `updated_at`, or `created_at` if it is NULL), ≥ 20 downloads in the window, 0 `applied` | 6 h, 20 | alert |
| `server_outdated` | The device Worker's `/v1/health` (through `DEVICE`) has no `schema`, or a `schema` below the console's. A failed fetch records `check_runs.error` and raises nothing. Skipped on Docker. | — | alert. One item per deployment, with `app_id` `*` and the fingerprint `server_outdated:*`. |
| `server_keys` | An app has binaries with `signed_answers = 1` and at least one release, and it has no row in `server_statements`, or its statement names a key id that the device Worker's `/v1/health` does not report as the current or previous server key. A failed health fetch leaves open items as they are. On Docker it asks the in-process health function. | — | alert. One item per app, with the fingerprint `server_keys:<app id>` and no release, platform or channel.Its `detail` is `{ reason }`, `no_statement` or `key_missing`. The inbox detail reads "The app has no statement on the server." or "The app’s statement names a key the server does not hold.", then "Run torq keys certify." Notifications carry one line: "The app has no statement on the server. Run torq keys certify." or "The app's statement names a server key this server does not hold. Run torq keys certify." |
| `rollout_waiting` | Rolling out (live, under 100%), unchanged for longer than the threshold, failure rate below the `failure_rate` threshold with n ≥ min sample. A release with a current ramp is skipped: its ramp raises it, and `ramp_waiting` covers a ramp that stopped moving. | threshold 24 (hours) | reminder |
| `new_error_group` | Amended by [error-reports.md](error-reports.md) (E18): a release in the live set with at least the minimum sample of `applied` events has an `error_groups` row first seen yesterday or today whose `reports - err` reaches the threshold. One more read, at most 100 rows per release. Fingerprint `new_error_group:<release id>`. | threshold 20 (reports), n ≥ 50 `applied` | report. Never pauses and never holds a ramp. |
| `ramp_held` | The ramp check held a ramp (see [guarded-rollouts.md](guarded-rollouts.md), sections 3 and 6): the failure cap or the Wilson lower bound failed on the step, and the release was paused. True while the ramp stays held. Fingerprint `ramp_held:<release id>`. Not a Settings → Checks row. | — | alert, by `guard`; sent when it opens and every 24 hours while open |
| `ramp_waiting` | An active ramp is still on its step 24 hours after the step's dwell ended, whatever it waits on. Fingerprint `ramp_waiting:<release id>`. Not a Settings → Checks row. | — | reminder, by `guard` |

*   **Health of the job itself.** If no run has finished `ok` for 60 minutes, the console shows a banner and
    `/v1/health` shows `checks.lastOk`. That condition is never an item and sends no notification.
*   **Settings.** `check_settings` rows override the defaults. Owners edit them in Settings → Checks.

#### Item lifecycle

Amended by [guarded-rollouts.md](guarded-rollouts.md): the `ramp_held` and `ramp_waiting` kinds and the actor `guard`.

```text
          condition true                    member: Acknowledge                quiet_until passes and
 (none) ─────────────────► open ─────────────────────────────► acknowledged ──── condition still true ───► open
                            │  ▲                                    │
         two clean runs     │  │ condition true after quiet_until   │ two clean runs, or member: Resolve
         or member: Resolve ▼  │                                    ▼
                          resolved ◄────────────────────────────────┘
```

*   **Fingerprint.** The fingerprint is `<kind>:<release_id>`, so a check result updates its existing row and never
    adds another.
*   **Acknowledge** sets `quiet_until` to now + 24 h.
*   **Resolving manually** also sets `quiet_until` to now + 24 h. After that, a true condition reopens the item.
*   **Clean runs.** A run where the condition is false adds 1 to `clean_runs`. A true run resets it to 0. Two in a
    row resolve the item.
*   **Reopening by a check** keeps the row and its number, sets `first_at` to now, and clears `last_notified_at`.
*   **Ramp items.** `ramp_held` and `ramp_waiting` come from the ramp check, not from `check:<kind>`: their rows name the
    actor `guard`. A ramp finding also carries a condition on the `ramps` row (the `op` and state the run's own ramp
    statement writes), which joins the `WHERE` of its open, reopen, wake and touch, so a hold that did not happen
    (a person cancelled, resumed or edited the ramp between the read and the write) opens no item and sends nothing.
    The ramp check judges every current ramp at every run, so a run that held other releases back at the stats row cap
    still counts a clean run for these items.
*   **Auto-pause** sets `auto_paused_at`. While that is set, the item never pauses the release again, even if a
    releaser unpauses it.
*   **Audit.** Alerts write `item.opened` and `item.resolved`, with the item's release id as `target` (none for
    `server_outdated`). Reminders and reports write neither: for them a member's change writes `item.updated` and a
    check's change writes nothing.

    | Transition | By | Audit row |
    |---|---|---|
    | none → open | check | `item.opened` |
    | resolved → open | check, or member (Undo or `state: open`) | `item.opened`, `reopened: true` |
    | acknowledged → open after `quiet_until` | check | none |
    | open or acknowledged → resolved | check (two clean runs) or member | `item.resolved` |
    | open → acknowledged | member | `item.updated` |

    Every item state write is `UPDATE items … WHERE id = ? AND state = ?` with the state the writer read. Its audit
    row is `INSERT INTO audit … SELECT …, json_object('appId', app_id, 'number', number, 'kind', kind) FROM items
    WHERE id = ? AND state = ?`, with the update's own `WHERE`, placed just before the update in the same batch (as
    for releases, under "Audit rows only for real changes"), so a lost race writes nothing. A new item is the one
    exception: its `item.opened` row follows the insert and finds the row by its fingerprint and the `acted_by` and
    `acted_at` the insert set. A member's reopen clears `quiet_until`, keeps `first_at`, and doesn't notify.

#### Alerts

Amended by [labels-check-reports.md](labels-check-reports.md): alert and notification text and webhook items carry the release label.

Amended by [notifications.md](notifications.md): this section was "Notifications". The team messages it describes
(Slack, Discord, webhook and email) are renamed Alerts, and their behaviour does not change. "Notifications" now names
push and the inbox. A broken push credential opens a check item of kind `push_credential`, which check runs leave open
and the alert outbox sends.

*   **When a notification goes out:**
    *   an alert, when it opens or a check reopens it (a member's reopen doesn't notify), and again every 24 h while
        it is open and not acknowledged;
    *   a report (feedback), once when it arrives;
    *   a reminder, never. Reminders show in the inbox only.
*   **Targets** receive the severities they list. A target that is switched off gets no new outbox rows. At the next
    run, the send step closes its unsent rows with `sent_at = now` and `error = 'target_off'`, and does the same to
    unsent rows whose severity the target no longer takes. The send query reads only targets with `enabled = 1`. A
    `PATCH` that changes nothing returns 200 and writes no audit row.
*   **Delivery.** The run that notices the item creates the outbox rows. A failed send is retried on later runs, at
    least 15, 30, 60 and 120 minutes after the first try. After the 4th failure, the target gets `last_error` and the
    console shows it. The next successful send clears it.
*   **Send again.** After the 5th failure the row is given up on: `sent_at` and `error` are set and it is never sent
    again by itself. An owner can send such messages again.
    *   **Undelivered message.** An outbox row `o` of the target where `o.sent_at` is within the last 7 days,
        `o.error` is set and is not `target_off` or `item_gone`, the item still exists and the target still takes its
        severity, and no later row exists for the same item and target (`o2.id > o.id`, sent or not). The last rule
        keeps a message that was retried, notified again 24 h later or already sent again from counting twice.
    *   **The count.** `GET /v1/dash/alert-targets` gives each target `undelivered`, 0 when there are none. It is one
        grouped query beside the list read, and it needs no migration: `outbox_due (sent_at, next_at)` serves the
        range.
    *   **`POST …/resend`** needs the target on. In one batch it inserts one new outbox row (`next_at = now`) for each
        undelivered message, newest first, at most 50, and, only when it inserted at least one, writes
        `alert_target.resent`. The audit row and the new rows read the same messages, so two requests at once queue
        each message once and write one audit row: once the new rows exist, the old ones have a later row and no longer
        count. More than 50 are sent by using it again.
    *   **New rows, not reset ones.** The email path sends Resend `Idempotency-Key: torq-<target>-<outbox id>`, and
        Resend drops a repeat of a key for 24 hours. A new row has a new id, so its key is new.
    *   **Nothing is sent in the request.** The rows go out with the next run, through the normal send step (20 a run)
        and retry schedule. The message is built then, so it carries the item's current state.
*   **Payload:** the webhook body is `{ "type": "torq.item", "deployment": name, "sentAt": iso, "item": {…} }`, where
    `item` has:
    *   `appId`, `number`, `kind`, `severity`, `state`, `title`;
    *   `platform`, `channel`, `releaseId`;
    *   `label`: the release's label (`13` for `v13`), or null when the item names no release;
    *   `url`: `<console URL>/inbox/<appId>/<number>`;
    *   `pauseUrl`: `url` plus `?confirm=pause`, only on an alert about a release that is rolling out. It opens the
        Pause confirmation and changes nothing by itself;
    *   `firstAt`, `lastAt`;
    *   `detail` (the numbers).
*   **Signing:** webhooks carry `X-Torq-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` under the
    target's secret. The server generates the secret and shows it once.
*   **Slack:** text `*[Torq] <title>*`, then a line with app, platform and channel (and ` · v13` when the item names a release), then a line of numbers, then
    `<url|Open alert>`, and `<pauseUrl|Pause rollout>` when there is one. Device-supplied text is escaped: `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`. A device-written title also has a zero-width space after the `:` of `://` and after each dot between two letters or digits, so it can't make a link.
*   **Discord:** the same lines, sent with `allowed_mentions: { parse: [] }`. Device-supplied text has a backslash in front of each markdown character (`\ * _ ~ | ` [ ] ( ) < > # -`) and of the `:` in `://`, so it can't format, mask a link or make a bare link. A device-written title also has a zero-width space after each dot between two letters or digits, so a bare domain doesn't link.
*   **Email:**
    *   plain text through Resend, using `RESEND_API_KEY` and `settings.email_from`;
    *   sent to up to 5 addresses on the target;
    *   the subject is `[Torq] <title>`, and a device-written title has its links broken as in Slack.

### The console

#### Overview

A rough map of the main screens. The exact design is in the subsections below and in the mockups
(`docs/designs/dashboard-mockups/`).

```text
┌ TORQ / All projects ⌄ ────────────────────────── Inbox 8 · Feedback · Announcements · Settings · CC ┐
│ ⚠ Checks haven't run since 10:42.                                                                   │
└─────────────────────────────────────────────────────────────────────────────────────────────────────┘
 Projects
 Channel           Release    State               Adoption       Failure rate          Alert
┌ my-app ───────────────────────────────────────────────────────────────────────────── 3 channels ┐
│ ios/production    01JF8K3P…  ✓ Live               82.0%          0.4% (0.3–0.6)        0 open  │
│▌ios/beta          01JG8Q2M…  ◔ Rolling out 10%    No count yet   6.1% (4.3–8.5)        ⚠ Alert │
│ android/production 01JF8K9T… ⏸ Paused at 25%      21.0%          1.0% (0.6–1.6)        0 open  │
└─────────────────────────────────────────────────────────────────────────────────────────────────┘

┌ TORQ / my-app ⌄ / ios/production ───────────────────────────────────────────────────── … ┐
 ios/production                                                                [ Roll back… ]
 Release               Published  State               Adoption      Failure rate      Alert    Message
 01JG8Q2M…             6 days ago ◔ Rolling out 10%   7.1%          6.1% (4.3–8.5)    ⚠ Alert  Fix checkout
 01JF8K3P…             24 Nov     ✓ Live              74.9%         0.4% (0.3–0.6)             New onboarding
 Store build 2.3.0/41  —          ▣ Embedded          10.9%         —
 Binaries   3f9c4b1a… 2.3.0/41, first seen 12 Nov → gets 01JG8Q2M… at 10%, otherwise 01JF8K3P…

┌ TORQ / my-app ⌄ / ios/production / 01JG8Q2M… ───────────────────────────────────────── … ┐
 Release 01JG8Q2M…  ◔ Rolling out 10%                   [ Stop release… ] [■ Pause rollout… ] [ … ]
 Published 6 days ago by svc:github-actions
 ⚠ Alert #12: failure rate above threshold                                   Open · 14 min. ›
 Rollout 10% ▬▭▭▭   Adoption 7.1%   Failure rate 6.1% (4.3–8.5)   Active devices 412
 Activity                                                     7 days [14 days] 30 days  90 days
 Downloads ▁▂▅█   Healthy first launches ▁▂▄▇   Active devices ▁▃▆█   Failure rate ▁▂▅▇ ┄ 5%
 Failure reasons  js_error ██████████ 22 · 71%  │ Audit  Rollout 5% → 10%  Sam  1 hr. ago
                  not_marked ████     9 · 29%   │        Rollout 1% → 5%   Sam  2 days ago

┌ Raise rollout ───────────────────────────────────────────────────────────────┐
│ 01JG8Q2M… · ios/production                                                   │
│ Current 10% ●────────────── 50%              [ 25% ] [■50% ] [ 100% ]        │
│ ⚠ Alert #12 is open: failure rate 6.1% (4.3–8.5).                            │
│ Up to about 2,300 more devices can get this release on their next launch.   │
│ Based on active devices on 3 Dec (UTC). Devices send counts late, so recent │
│ days change.                                                                │
│                                              [ Cancel ]  [■ Raise to 50% ]  │
└─────────────────────────────────────────────────────────────────────────────┘
```

`■` marks the one filled button, and `TORQ` is the wordmark.

*   **Inbox.**
    *   Filters: open, assigned to me, alerts, reports (feedback), reminders.
    *   Each row shows the number, title, project, age, tags and assignee.
    *   The detail pane shows the numbers, a link to the release, and Acknowledge, Resolve, Assign… and Tag…. An
        alert about a release also shows the release's badge and its actions, as the Release actions table
        allows. That makes Pause the second tap from a notification.
    *   Feedback adds the screenshot, the device fields, the message thread and a reply box.
*   **Feedback.** The inbox filtered to reports. Owners also get "Erase this install" and "Export".
*   **Announcements.** A list and a form: title, body, link, platform, channel, minimum binary version, start and
    end. A preview shows the SDK's default banner.
*   **Settings.** Amended by [notifications.md](notifications.md): the Notifications section is renamed Alerts
    (`/settings/notifications` redirects to `/settings/alerts`); push and the inbox are a separate top-bar page. A member
    sees only the sections their role can open (D23):
    *   Projects (name, feedback on/off): owner
    *   Members and invites: owner
    *   Notifications (targets, with Send test, on/off and what each sends): owner
    *   Checks (thresholds, minimum samples, auto-pause): owner. Auto-pause carries the note "Keeps devices on the
        update. It only keeps new devices from getting it."
    *   Feedback limits and retention: owner
    *   Passkeys: every member, their own
    *   Tokens: everyone sees their own personal tokens; owners also see service tokens
    *   Audit log: every member
    *   Deployment: every member. Versions and schema of both Workers, console URL, last successful check run
*   **Sign in, Claim, Invite, Recover.** Each is a single card. Claim, recover and invite ask for a name, then for a
    passkey.

#### Design principles

The console is a tool. People open it when a release is going out or when something is wrong, sometimes on a phone.
Five rules decide what isn't covered below:

1.  **The numbers come first.** Data gets the contrast and the space. Rules, borders and labels stay faint.
2.  **Every change that reaches devices shows its effect first.** Its dialog's title says what will happen, its
    target line names the release, the platform and the channel, and its body states the D18 estimate.
3.  **Colour means state.** Everything else is navy-tinted neutrals and one Torq blue. Red, amber and green mark
    state, always with an icon and a word. Two other uses are allowed: the confirm button inside a Stop or Roll back
    dialog, and the failure-rate threshold line. On pages, Stop and Roll back are plain secondary buttons. Chart series use only cool hues, so they never look like a state.
4.  **The same words everywhere.** The console uses the Terms table, the CLI's names, and the docs' names. A label
    that isn't in the Terms table needs a reason in its PR. D10 deliberately differs from the CLI in one label:
    "Re-enable release" for `--resume`.
5.  **From a notification to paused in two taps.** An alert notification carries a Pause link. It opens the item
    with the Pause confirmation already open, and one tap confirms. A test checks this at 375 px.

#### Art direction

The console is the landing page's drafting sheet turned into an instrument. It uses navy ink on cool paper,
hairline rules, and one blue. Every neutral is tinted navy, never grey. Torq blue is scarce. It is used for:

*   the one filled button on a screen;
*   links, focus and selection;
*   "Rolling out";
*   the newest release in charts.

Five signature details carry the brand into the tool. They appear only where listed:

1.  **The rule and the spark.** From 1,328 px, the 1,280 px content column has hairline rules down both sides. A 3 px
    blue spark sits where they cross the top bar's bottom rule, with the landing page's 9 px gap. The spark appears
    at those two crossings and at the four corners of the sign-in card, never inside tables, panels or dialogs.
2.  **The 12° lean.** The logo leans 12°. The token `--tq-lean: 12deg` is used twice, and nowhere else:
    *   **Trail separators** in the top bar: a 1 × 14 px rule rotated 12°.
    *   **The hatch:** `repeating-linear-gradient(102deg, …)`, a 1 px line every 6 px in `--tq-hatch`. It always means
        "fixed, or not final yet". It marks the locked part of the rollout slider, the "Still arriving" days in
        charts, and skeleton blocks.
3.  **The logo.** The top bar's mark is the real Torq wordmark (`apps/docs/public/logo.svg`, generated by
    `apps/docs/scripts/logo.py`), 20 px high, in `currentColor` with its blue details, at every width. The favicon is
    `apps/docs/app/icon.svg`. No simplified or redrawn mark is used anywhere. The
    rollout ring in badges is its plain cousin: a ring that fills clockwise from 12 o'clock.
4.  **Mono for machine facts.** IBM Plex Mono is for ids, hashes, versions, `ios/production`, commands, key hints and
    the host name. It is never used for labels, or for numbers in tables.
5.  **Serif on quiet screens only.** Hedvig Letters Serif 28/32 appears on sign-in, claim, invite, the 404 page and
    full-page empty states. It never appears in the shell, tables, dialogs or stats.

The landing page's dither appears once: a static, pre-rendered strip 160 px high (at most 3 KB) at the foot of the
sign-in, claim and invite pages. Nothing in the console is uppercase.

#### Tokens

`packages/torq-dashboard/src/styles/tokens.css` defines every token as a CSS custom property, for light and dark.
Tailwind v4 reads them through `@theme`, which starts with `--color-*: initial`. That means Tailwind's default
palette (`text-red-500`, `bg-zinc-100`) doesn't exist in the console. shadcn's variables alias the Torq tokens. Note
that shadcn's `--accent` means "hover surface", so the brand blue is `--primary`. `scripts/tokens-ts.ts` generates
`src/motion.generated.ts` from `tokens.css`: the toast lengths, the skeleton delay, the tap guard and the sheet-drag
numbers TypeScript needs. No other file has a timing literal, and none has a colour or curve literal.

**Fonts.**

*   **Text: Inter 4.1** (SIL OFL), self-hosted static cuts. It has the best tabular figures and case-sensitive forms
    of any font that can be bundled, and its proportions sit beside the landing page's Switzer without a visible
    seam. Geist was rejected because it is shadcn's default face. Switzer can't be bundled (Fontshare's licence),
    and the console makes no third-party requests, because it may run offline on Docker.
*   **Mono: IBM Plex Mono** 400 and 500, the brand's code face.
*   **Display: Hedvig Letters Serif** 400, loaded only by the quiet screens.
*   Every file is noted in `THIRD_PARTY_NOTICES.md`.

| File | Weights | Subset | Ceiling (woff2) |
|------|---------|--------|-----------------|
| Inter | 400, 500, 600 (three files, `opsz` pinned to 14, no italic) | U+0020–007E, 00A0–00FF, 2009, 2013, 2014, 2018, 2019, 201C, 201D, 2022, 2026, 2190–2193, 2212, 2248, 2264, 2265, 2318, 2325, 21E7, 23CE. Keeps `kern`, `tnum`, `case`, `calt`, `zero`, `cv05`, `ccmp`. | 24 KB each |
| IBM Plex Mono | 400, 500 | U+0020–007E, 2026, 2192 | 15 KB each |
| Hedvig Letters Serif | 400 | U+0020–007E, 2019, 2026 | 22 KB |

*   **Loading.**
    *   Only Inter 400 and 500 are preloaded. Fonts use `font-display: swap`.
    *   The fallback is "Inter Fallback": `local('Arial')` with metric overrides taken from the Inter files, so the
        swap moves nothing.
    *   `font-synthesis: none`.
*   **Features.**
    *   Everywhere: `font-feature-settings: 'calt' 1, 'cv05' 1`. `cv05` gives lowercase l a tail, so `Il1` are
        distinct.
    *   The `.num` class (tables, stats, axes, badges, the slider, counts and times) adds `'tnum' 1, 'case' 1`.
        `case` lifts brackets, the en dash and the colon to figure height, so `(4.3–8.5)` sits level.
    *   Mono uses `'zero' 1` (slashed zero) and `font-variant-ligatures: none`.
*   **Rendering.** `-webkit-font-smoothing: antialiased`. `text-rendering: optimizeLegibility` on headings only.

**Type scale.** These are the only sizes and weights. Nothing is uppercase. Inputs are 16 px under
`(pointer: coarse)`, so iOS never zooms in.

| Role | Font | Size / line height | Weight | Tracking |
|------|------|--------------------|--------|----------|
| Display (quiet screens) | Hedvig | 28 / 32 | 400 | −0.02em |
| Page title | Inter | 20 / 28 | 600 | −0.017em |
| Section and dialog title | Inter | 16 / 24 | 600 | −0.011em |
| Body, form fields | Inter | 14 / 20 | 400 | −0.006em |
| Button, 32 px | Inter | 13 / 20 | 500 | −0.003em |
| Button, 44 px (touch) | Inter | 15 / 20 | 500 | −0.009em |
| Table cell | Inter `.num` | 13 / 20 | 400 | 0 |
| Table header, label, badge, secondary text | Inter | 12 / 16 | 500 (secondary 400) | 0 |
| Micro (axis, kbd, footnote) | Inter `.num` | 11 / 16 | 400 (kbd 500) | +0.005em |
| Stat number | Inter `.num` | 28 / 32 | 500 | −0.022em |
| Mono in body | Plex Mono | 13 / 20 | 400 | −0.01em |
| Mono in tables and badges | Plex Mono | 12 / 20 | 400 | −0.01em |

**Colour.** Ratios are WCAG contrast against the background each colour is used on. `scripts/contrast.ts` recomputes
every pair from `tokens.css` and fails below 4.5:1 for text and 3:1 for icons, lines, control borders and focus
rings.

| Token | Light | Dark | shadcn variable |
|-------|-------|------|-----------------|
| Page | `#f5f7fb` | `#0b1020` | `--background` |
| Surface (panels, tables) | `#fbfcfe` | `#111829` | `--card` |
| Raised (menus, dialogs, toasts) | `#ffffff` | `#161f35` | `--popover` |
| Strip (inline code, skeletons, the active settings item) | `#eaeef6` | `#141c30` | `--muted`, `--secondary` |
| Track (meter, bar list, slider, switch off, toggle group) | `#e3e8f1` | `#222c46` | `--tq-track` |
| Hover (rows, ghost buttons, menu items) | `#f2f5fa` | `#18213a` | `--accent` |
| Hover on raised (menu items, rows inside dialogs and sheets) | `#f2f5fa` | `#212b47` | `--tq-hover-raised` |
| Selected row | `#eef2fe` | `#18243e` | `--tq-selected` |
| Rule | `#dce2ec` | `#1f2840` | `--border` |
| Rule strong (raised layers, axis baseline, kbd) | `#c5cddb` | `#2b3654` | `--tq-rule-strong` |
| Control border | `#808a9f` (3.4:1) | `#66718f` (3.4:1 on raised) | `--input` |
| Text | `#0b1020` | `#eef2fa` | `--foreground` and the other `*-foreground` |
| Text muted | `#5d6679` (5.6:1) | `#9aa3b8` (7.0:1) | `--muted-foreground` |
| Text subtle (placeholder, interval, axis), on surface and raised only | `#6b7489` (4.6:1) | `#7f89a1` (5.1:1, 4.7:1 on raised) | `--tq-subtle` |
| Text disabled | `#a3abbb` | `#56617f` | `--tq-disabled` |
| Accent | `#1d5cff` (4.9:1) | `#5b8cff` (6.0:1) | `--primary`, `--ring`, `--chart-1` |
| Accent hover / pressed | `#174fe6` / `#1443c9` | `#7aa2ff` / `#4f7ff0` | `--tq-primary-hover`, `--tq-primary-pressed` |
| On accent | `#ffffff` (5.2:1) | `#0b1020` (6.0:1) | `--primary-foreground` |
| Link | `#1d5cff` | `#6f9bff` (6.6:1) | `--tq-link` |
| Danger solid (only inside a confirm dialog) | `#c9302c`, white text (5.3:1) | `#d13438`, white text (4.9:1) | `--destructive` |
| Selection | `rgb(29 92 255 / 0.22)` | `rgb(91 140 255 / 0.32)` | `::selection` |
| Scrim | `rgb(11 16 32 / 0.32)` | `rgb(4 6 12 / 0.60)` | `--tq-scrim` |
| Chart grid | `#e6ebf3` | `#1a2238` | `--tq-chart-grid` |
| Chart axis text | `#6b7489` | `#7f89a1` | `--tq-chart-axis` |
| Hatch line | `rgb(29 92 255 / 0.24)` | `rgb(91 140 255 / 0.30)` | `--tq-hatch` (the landing page's `--slant`) |

In dark, Strip is darker than Raised. Inside dialogs, sheets and menus, Track takes its place (inline code, chips,
disabled buttons, the slider), option rows use Rule strong, and dark skeletons use Track at 50%.

`scripts/check-tokens.ts` checks that the brand values equal the docs', in both themes. It reads `:root` and `.dark`
in `apps/docs/app/global.css`, and `.site` and `.dark .site` in `apps/docs/components/site/site.module.css`:

| Console | `global.css` | `site.module.css` |
|---------|--------------|-------------------|
| `--background` | `--color-fd-background` | `--bg` |
| `--card` | `--color-fd-card` | `--card` |
| `--muted` | `--color-fd-muted` | `--strip` |
| `--border` | `--color-fd-border` | `--rule` |
| `--foreground` | `--color-fd-foreground` | `--fg` |
| `--muted-foreground` | `--color-fd-muted-foreground` | `--muted` |
| `--primary` | `--color-fd-primary` | `--accent` |
| `--primary-foreground` | `--color-fd-primary-foreground` | `--spark-fg` |
| `--tq-hatch` | — | `--slant` |
| `--tq-series-store` | — | `--tok-dim` |

**State colours.** These are used only for state. The good and warning fills are deeper than earlier drafts
(`#0aac23` and `#fbb315` looked neon beside navy). A badge or banner uses the tint, the border, and the text colour;
icons use the icon colour.

| State | Fill | Tint, light / dark | Border, light / dark | Text, light / dark | Icon, light / dark |
|-------|------|--------------------|----------------------|--------------------|--------------------|
| Good | `#1f9d55` | `#e1f1ea` / `#143031` | `#b5dec8` / `#174d3b` | `#0d6e33` (5.5:1) / `#4cc38a` (6.3:1) | `#178a48` / `#4cc38a` |
| Warning | `#f5a70a` | `#faeed7` / `#352f24` | `#f8d690` / `#634b1e` | `#8a5200` (5.6:1) / `#f0b44c` (7.2:1) | `#b86e00` / `#f0b44c` |
| Critical | `#dc3c3d` | `#f8e9eb` / `#361e2d` | `#f2c2c4` / `#662731` | `#b42318` (5.6:1) / `#ff6b6b` (5.5:1) | `#dc3c3d` / `#ff6b6b` |
| Info (accent) | `#1d5cff` | `#e5ecfe` / `#1d2b4b` | `#bdcffe` / `#2c4276` | `#1846c4` (6.6:1) / `#6f9bff` (5.2:1) | `#1d5cff` / `#6f9bff` |
| Neutral | `#5d6679` | `#ebedf1` / `#242b3d` | `#dce2ec` / `#373f51` | `#5d6679` (4.9:1) / `#9aa3b8` (5.6:1) | as text |

The threshold line is `#dc3c3d` in light (4.3:1 on surface) and `#e5484d` in dark (4.5:1).

**Space, radius, depth.**

*   **Spacing:** 4, 8, 12, 16, 20, 24, 32, 40, 48, 64. Inside a control, 2, 6, 10 and 14 are also allowed.
*   **Radii:** `--radius: 10px`.

    | Radius | Used for |
    |--------|----------|
    | 4 | Badges, kbd, chips, bar ends, inline code, menu items |
    | 6 | Buttons, inputs |
    | 8 | Tooltips, toasts, menus |
    | 10 | Panels, tables, popovers |
    | 14 | Dialogs, the top corners of sheets |

    An inner corner is the outer radius minus the padding between them, and at least 2 px. `corner-shape: squircle`
    applies where the browser supports it.
*   **Borders** are 1 px. The only 2 px lines are the focus outline, the active-tab underline and the selected-row
    marker.
*   **Elevation.** Panels have a rule and no shadow. Only floating layers cast one. Hover colour changes have no
    transition.

| Layer | Light | Dark |
|-------|-------|------|
| Page, panel | 1 px rule, no shadow | 1 px rule, no shadow |
| Menu, popover, tooltip, toast | `0 0 0 1px rgb(11 16 32 / .06), 0 2px 4px -1px rgb(11 16 32 / .06), 0 8px 24px -4px rgb(11 16 32 / .12)` | `0 0 0 1px #2b3654, inset 0 1px 0 rgb(238 242 250 / .04), 0 8px 24px -4px rgb(0 0 0 / .50)` |
| Dialog, sheet | `0 0 0 1px rgb(11 16 32 / .06), 0 8px 16px -4px rgb(11 16 32 / .08), 0 24px 56px -8px rgb(11 16 32 / .20)` | `0 0 0 1px #2b3654, inset 0 1px 0 rgb(238 242 250 / .05), 0 24px 56px -8px rgb(0 0 0 / .60)` |
| Sticky table header, once scrolled | `0 1px 0 #dce2ec, 0 4px 8px -4px rgb(11 16 32 / .08)` | `0 1px 0 #1f2840, 0 4px 8px -4px rgb(0 0 0 / .40)` |

Scrims have no blur. The top bar alone is 82% page colour with `backdrop-filter: blur(12px)`, as on the landing page.

*   **Icons:** `lucide-react`, imported one icon at a time, with `absoluteStrokeWidth` and `currentColor`. They are
    16 px at stroke 1.5, 12 px in badges at stroke 1.75, and 20 px in empty states at stroke 1.5. An icon appears
    only when it is the control itself (with an `aria-label`), when it marks state, or when it sits in a menu of
    actions.

#### State badges

A badge is 22 px high, with padding 0 8 0 6, radius 4, and a 1 px border. Its text is 12/16 500, its icon 12 px, and
the gap between them 4 px. Colours come from the state table. It has no hover and never wraps. The badge column in a
table has a fixed width, so rows don't shift when a state changes. When states overlap, the badge shows the first that
applies: stopped, then paused, then rolling out, then live.

| State | Badge | Icon | Colour |
|-------|-------|------|--------|
| Stopped | `Stopped` | square | neutral |
| Paused | `Paused at 25%` (the stored percentage) | pause | warning |
| Live under 100% | `Rolling out 10%` | rollout ring | info |
| Live at 100% | `Live` | circle-check | good |
| The embedded bundle | `Embedded` | box | neutral |
| Item: alert | `Alert` | triangle-alert | critical |
| Item: reminder | `Reminder` | clock | neutral |
| Item: report | `Report` | message-square | info |

*   **The rollout ring** is 12 px: a 1.5 px track in the state's border colour, and an arc in its icon colour,
    clockwise from 12 o'clock, with butt caps. Percentages in badges use `.num`.
*   **An item's state** (Open, Acknowledged, Resolved) is plain text: `--foreground` for Open, `--muted-foreground`
    for the others.

#### Release actions by state

Amended by [guarded-rollouts.md](guarded-rollouts.md): the ramp rows; stopping, rolling back and unpausing a held
release end the ramp.

The release page, the sticky phone action bar and an alert item show only the actions the state allows. A button
that doesn't apply is hidden. A button the member's role can't use is shown but disabled (see Roles). Every label
that opens a dialog ends in "…".

| State | Actions, in order (the primary is last, on the right) | Primary (filled) |
|-------|--------------------------------------------------------|------------------|
| Rolling out, no open alert | Stop release…, Pause rollout…, Raise rollout… | none |
| Rolling out, with an open alert | Stop release…, Pause rollout… (Raise rollout… moves into the `…` menu: raising beside an alert is the wrong invitation) | Pause rollout… |
| Live at 100% | Stop release… | none |
| Paused under 100% | Stop release…, Raise rollout…, Unpause rollout… | Unpause rollout…, unless an alert is open; then none |
| Paused at 100% | Stop release…, Unpause rollout… (there is nothing to raise to) | Unpause rollout…, unless an alert is open; then none |
| Stopped | Re-enable release… | none |
| On a ramp (active), live, no open alert | Stop release…, Pause rollout…, Edit ramp… (menu: Raise rollout…, Cancel ramp…) | none |
| On a ramp (active), live, open alert | Stop release…, Edit ramp…, Pause rollout… (menu: Raise rollout…, Cancel ramp…) | Pause rollout… |
| On a ramp (active), paused | Stop release…, Raise rollout…, Unpause rollout… (menu: Edit ramp…, Cancel ramp…) | Unpause rollout…, unless an alert is open; then none |
| On a ramp (held) | Stop release…, Resume ramp… (menu: Unpause rollout… with the hint "This ends the ramp.", Cancel ramp…) | none |

A release with no ramp, under 100%, that is not stopped or an arm, has "Set up ramp…" in the `…` menu. A ramp that ends
at the next check (its release stopped, or held and live) offers no ramp actions, and "Set up ramp…" again.

A `…` icon button after them holds "Roll back…" (when the channel has another enabled release) and "Copy release id".
Stop release… and Roll back… are secondary buttons on pages. Red appears only on the confirm button inside their
dialogs, so a healthy page is never loudest in red.

#### Ramp dialogs

Added by [guarded-rollouts.md](guarded-rollouts.md), section 9; the strings are in `copy.ramp`. Four dialogs, the first
three on the dialog/sheet layer of the other actions:

*   **Set up ramp / Replace ramp** (`ramp-setup`). A Steps field with plan chips, a dwell field with preset chips and a
    custom hours input, an Advanced toggle for Minimum launches, the caps block (the failure cap at the end of each dwell
    for each step, from `rampCap`), warning callouts from `rampForecast`, placement from `placeRamp` with the raise's
    estimate, and, when another release has a current ramp on the framework id, a warning and the button
    "Replace ramp". It validates with `parseSteps` and `parseDwell`, as the CLI does.
*   **Edit ramp** (`ramp-edit`). The same dialog opened on the ramp's values; "Save ramp" waits for a change.
*   **Cancel ramp** (`ramp-cancel`). Says the release stays at its percent and keeps its state. Its cancel button reads
    "Keep ramp".
*   **Resume ramp** (`ramp-resume`). States the hold, and that the release is unpaused and the step starts again.

Raise, Pause, Stop, Unpause and Roll back carry a line about the ramp when the release is on one. The Release page's
"Ramp" Panel sits before Activity (see guarded-rollouts.md, section 9, for its states).

#### Components

The console uses **shadcn/ui** (style `new-york`, CSS variables on) on Tailwind v4 and Radix. The components are
copied into `src/components/ui/` and restyled to the tokens, so they look like Torq and not like shadcn.

*   **Removed from every copied file:**
    *   `shadow-xs`;
    *   `ring-[3px]` and `ring-ring/50`;
    *   `transition-all`;
    *   `dark:bg-input/30`;
    *   `rounded-full` on badges;
    *   `opacity-70` on close buttons;
    *   every `uppercase` and `tracking-wide`.
*   **Animation.** `tw-animate-css` is deleted. The keyframes live in `tokens.css`.
*   **Focus.** Focus is `outline: 2px solid var(--ring); outline-offset: 2px` everywhere. In tables and menus it is
    inset (`-2px`).
*   **Added:** `button`, `button-group`, `badge`, `dialog`, `alert-dialog`, `sheet`, `dropdown-menu`, `popover`,
    `tooltip`, `slider`, `tabs`, `toggle-group`, `native-select`, `input`, `input-group`, `textarea`, `field`,
    `label`, `switch`, `checkbox`, `radio-group`, `table`, `skeleton`, `sonner`, `separator`, `alert`,
    `kbd`, `spinner`, `empty`.
*   **Never added:**

    | Component | Used instead |
    |-----------|--------------|
    | `chart` (Recharts) | uPlot |
    | `sidebar`, `navigation-menu` | the top bar |
    | `card` | Panel |
    | `command`, `form` (react-hook-form) | — |
    | `select` | `native-select` |
    | `drawer` (vaul) | `sheet side="bottom"` with the 60-line drag handle |
    | `avatar` | Initials |
    | `calendar` | `datetime-local` |
    | `progress` | RolloutMeter |
    | `scroll-area`, `carousel`, `accordion`, `hover-card` | — |
*   **Our own components:** Panel (surface, 1 px rule, radius 10, no shadow), Stat, Sparkline, Chart, BarList,
    RolloutMeter, StateBadge, Num, RelTime, Mono, Initials, CommandChip, EventLane (the marks above a chart and their
    count chip), and the sticky ActionBar. Each has an example
    on the `/_kit` route, which only the dev build has (`import.meta.env.DEV`).

| Component | Torq style |
|-----------|------------|
| Button | 32 px high, and 44 px under `(pointer: coarse)`. Padding 0 12, or 0 12 0 10 with an icon (the icon side is 2 px tighter). Gap 6, radius 6. An icon-only button is 32 × 32. |
| Button: primary | Accent fill. Hover and pressed use their tokens. Pressed sinks to 0.97. |
| Button: secondary | Surface fill, 1 px rule-strong border, text in `--foreground`. Hover uses the hover token. |
| Button: ghost | No border, muted text. Hover uses the hover token and foreground text. |
| Button: danger | Surface fill, 1 px critical border, critical text. Hover uses the critical tint. Only for removing a person or a credential, or erasing an install's reports: `Remove Sam…`, `Revoke token…`, `Remove passkey` and `Erase install`, inside their dialogs. Never for Stop or Roll back. Filled red stays only on the confirm button of Stop and Roll back. |
| Button: danger-solid | `--destructive`. Only inside a confirm dialog. |
| Button: disabled | Strip fill (the track token inside dialogs and sheets), disabled text, no border, `cursor: not-allowed`. It stays focusable with `aria-disabled` and keeps its tooltip. |
| Button: in flight | Keeps its width. A 14 px spinner replaces the icon. The label becomes the -ing form ("Pausing…"), with `aria-busy`. |
| Input, textarea, native select | 32 px high (44 coarse), padding 0 10, radius 6, raised fill, 1 px control border. Hover: the border is `--foreground` at 40%. Focus: an accent border plus the outline. Invalid: a critical border, and a 12/16 critical message 6 px below with a 12 px icon. Disabled: strip fill. Placeholder in subtle. `caret-color: var(--primary)`. The native select has a 12 px `chevron-down` in muted, 8 px from the right, with `appearance: none`. |
| Field and label | The label is 12/16 500, 6 px above the control. Help text is 12/16 muted, 6 px below. Fields are 20 px apart. There are no asterisks: optional fields say "(optional)" in muted. A form whose fields are checked on blur keeps focus in the field when its Save button is pressed with a mouse, so the field's message can't push the button from under the pointer; Save checks every field and focuses the first wrong one. |
| Dialog, alert dialog | 480 px wide, or 560 for Raise, Stop and Roll back. Radius 14, padding 24, raised fill, the dialog shadow. The title is 16/24 600. The target line sits 4 px below it in mono 13/20 muted: `01JG8Q2M… · ios/production`. The dot is set in Inter with 6 px on each side. The body starts 16 px below. The footer is 24 px below, right-aligned, gap 8, confirm on the right. The close button is a 28 × 28 ghost at 12/12 from the top right. |
| Sheet (bottom, under 640 px) | Top radius 14. The handle is 36 × 4, radius 2, rule-strong, inside a 24 px hit area. Padding 20 16, and the bottom is `max(16px, env(safe-area-inset-bottom))`. Buttons are full width, 48 px high and stacked, with the confirm button at the bottom, where the action bar's button was. Stop and Roll back are the exception (see Stop release): there `Cancel` takes the bottom place. Max height 85dvh. |
| Dropdown menu, popover | Radius 8, padding 4, the menu shadow, min width 200. Items are 32 px high (44 coarse), padding 0 8, radius 4, 13/20. Highlight uses the hover token. Destructive items use critical text. Shortcut hints are `kbd` on the right. A separator is a 1 px rule with a 4 px margin. There are no group labels in capitals. They grow from their trigger (`transform-origin` from Radix). |
| Tooltip | Dark in both themes: `#0b1020` fill in light; in dark, an `#eef2fa` fill with `#0b1020` text. 12/16, padding 4 8, radius 6, no arrow, offset 6. A 400 ms delay, then 0 ms while another is open. Never on touch. |
| Tabs | Underline style. Tabs are 36 px high, 13/20 500. Inactive tabs are muted; the active one is foreground with a 2 px accent underline on the 1 px rule. Gap 20. No pill background. |
| Toggle group (ranges, filters) | One strip-filled track, 28 px high, radius 6, padding 2. Items are 24 px high, padding 0 10, 12/16 500, radius 4. The active item has a raised fill and a 1 px rule. |
| Switch | A 32 × 18 track with a 14 px thumb, over 100 ms. Off: control-border fill. On: accent. |
| Checkbox, radio | 16 px, 1 px control border, radius 4 (radios are round). Checked: accent fill with a 12 px check at stroke 2. |
| Skeleton | Strip fill with the hatch at 50%, radius 4, no shimmer. |
| Alert (banner) | A full-width row under the top bar, 40 px high, with the state's tint, a 1 px bottom border in the state's border colour, 13/20 text, a 16 px icon, and its link on the right |
| Kbd | 18 px high, min width 18, padding 0 4, radius 4, 1 px rule-strong, strip fill, 11/16 500. `⌘` on Apple platforms, `Ctrl` elsewhere. |
| Trail (in the top bar) | 13/20 500. Links are muted and turn foreground on hover. The current page is foreground. Separators are the 12° rule in rule-strong, with 8 px on each side. |
| Initials | A 28 px circle (24 in tables, 20 in the inbox), 11/16 600. Its fill is one of five navy-to-blue tints, picked by a hash of the name. Never a state hue, and never a remote avatar. |
| CommandChip | Inline code with a copy button: strip fill, radius 4, padding 1 5, 0.86em mono. The button shows a check for 1.2 s after copying, as well as the toast. |

#### Shell and navigation

*   **Top bar.** 48 px high and sticky at `env(safe-area-inset-top)`, with a 1 px bottom rule and the blurred page
    fill. The column inside is 1,280 px wide with padding 0 24, or 0 16 under 640 px. Five sections don't need a
    sidebar, and a bar survives the phone.
    *   **Left:** the wordmark (20 px high, a link to `/`, `aria-label="Projects"`), a 12° separator, and the project
        switcher.
    *   **The switcher** is a ghost button (13/20 500) showing the project name, a 12 px `chevrons-up-down`, at most
        200 px wide with an ellipsis. Its menu is 260 px wide, with "All projects" first. Each row shows a project's
        name, and a critical badge with its open alert count when that is above zero. A filter field appears above the
        list only when there are more than 8 projects.
        *   **Rows** are 32 px high (44 coarse). The current choice has a 12 px `check` on the right. A project with
            open alerts has its critical count badge there too, and the check sits left of the badge.
        *   **Long lists.** The list scrolls past 320 px. The filter field is 32 px high, sticky at the top of the
            menu, with the placeholder "Find a project".
        *   **Choosing** a project goes to `/p/:appId`. Choosing "All projects" goes to `/`. On the inbox, Feedback
            and Announcements, choosing instead filters the page in place (`?appId=`).
    *   **Right:** text links in 13/20 500 muted, each in a 48 px high hit area, 20 px apart: `Inbox`, `Feedback`,
        `Announcements`, `Settings`. The active link is foreground, with a 2 px accent line on the bar's bottom rule.
        Each link appears in the PR that ships its screen.
    *   **The Inbox count** is an 18 px badge (radius 4, 11/16 600) counting the items `Open` shows (open and
        acknowledged). It is critical-tinted when an open item is an
        alert, otherwise neutral. It is hidden at 0 and shows "99+" above 99.
    *   **The account menu** opens from a 28 px Initials button. It shows the member's name and role (12/16 muted),
        a Theme toggle group (Light, Dark, System), "Keyboard shortcuts" with `?`, a switch to turn shortcuts off,
        "Passkeys", "Tokens" and "Sign out". Each item appears in the PR that ships its screen.
        *   **Size.** 240 px wide, opening below the Initials button, right-aligned, 8 px offset.
        *   **Order.** The header, padding 8 8 4: the name in 13/20 500, then the role in 12/16 muted ("Owner"). A
            separator. The Theme toggle group, three equal items in a row padded 4 8. A separator. Items, 32 px each,
            with a 16 px icon on the left: "Keyboard shortcuts" (`keyboard`, with Kbd `?` on the right), "Shortcuts"
            (a Switch on the right; the row toggles it and the menu stays open), "Passkeys" (`key-round`) and "Tokens"
            (`terminal`). A separator, then "Sign out" (`log-out`). Sign out clears the console and goes to the sign-in card only
            once the request has succeeded, or answered 401 (already signed out). Any other failure keeps the member
            signed in and shows the error toast "Couldn’t sign out. Try again."
        *   **On touch,** the two shortcut rows are left out.
    *   **Under 640 px:** the wordmark, the switcher (at most 140 px), an Inbox icon button (44 × 44, with the count at
        its top right) and a menu button (44 × 44). The menu is a full-height sheet from the right with 48 px rows.
        *   **The sheet.** `100dvh` high, `min(320px, 100vw - 56px)` wide, raised fill, the sheet shadow, square
            corners. The scrim covers the rest, and tapping it closes the sheet.
        *   **Header,** 56 px high, padding 0 4 0 16, below the top safe area: 28 px Initials, then the name (13/20
            500) over the role (12/16 muted), and a 44 × 44 close button on the right (`aria-label="Close menu"`).
        *   **Rows,** 48 px high, padding 0 16, 15/20 500, in this order: "Projects", "Inbox" (with the count badge
            on the right), "Feedback", "Announcements", "Settings". The current page is foreground with a 2 px accent
            line on its left edge. The others are muted.
        *   A separator, then a "Theme" row: the label on the left, and the Light, Dark and System toggle group on the
            right, 36 px high. A separator, then "Passkeys", "Tokens" and "Sign out".
        *   **Foot,** pinned above the bottom safe area, padding 16: the console's host in mono 12/20 subtle.
        *   **Behaviour.** Focus moves to the close button. Escape, the scrim, the close button and choosing a row
            close it. It has no drag: only a bottom sheet drags (see Motion).
*   **The trail** lives in the top bar after the switcher: `TORQ / my-app ⌄ / ios/production / 01JG8Q2M…`, with 12°
    separators, the id in mono, and each part a link. There is no breadcrumb row. On pages that span projects (`/`,
    `/inbox`, `/settings`) the switcher reads "All projects". Under 640 px the trail is hidden and the page starts
    with a back link, such as `‹ ios/production`, 44 px high and 16 px below the top bar.
*   **Page header.** It sits 24 px below the top bar, with the title on the left and the actions on the right.
    Content starts 24 px below. Pages end with 64 px of padding.
*   **Checks banner.** It sits directly under the top bar, in the warning tint (from PR 14). It shows
    when `checks.lastOk` is null or over 60 minutes old: "Checks haven't run since 10:42", or "Checks haven't run
    yet". It links to Settings → Deployment, which every member can read. While the console is offline, this banner
    is replaced by the offline banner (see Empty, error, 404, loading).
*   **Every view has a URL**, so links in notifications, chat and the CLI open the same view. Filters, the date range
    and the selected tab live in the query string. Back and Forward work, Back restores the scroll position, and a new
    route starts at the top.

| Path | View | PR |
|------|------|----|
| `/` | Projects | 8 |
| `/p/:appId` | One project | 8 |
| `/p/:appId/:platform/:channel` | One channel: releases, binaries, adoption | 8 |
| `/r/:releaseId` | One release | 8 |
| `/inbox`, `/inbox/:appId/:number` | Inbox, and one item (numbers are unique only within an app). `?confirm=pause` opens the Pause confirmation for the item's release; it only opens the dialog and changes nothing. | 15 |
| `/feedback`, `/feedback/:appId/:number` | Inbox filtered to reports, and one report with the Feedback list beside it. The Feedback list links each row to the second form. `/inbox/:appId/:number` opens the same report with the inbox beside it. | 24 |
| `/announcements`, `/announcements/new`, `/announcements/:id` | Announcements: the list, the form, and one announcement | 22 |
| `/settings/:section` | `deployment` (8), `members` (13), `passkeys` (13), `notifications` (16), `checks` (15), `projects` and `feedback` (21), `tokens` (19), `audit` (12) | as listed |
| `/sign-in`, `/claim/:token`, `/recover/:token`, `/invite/:token` | The quiet screens. `torq console recover` prints a `/recover/:token` link. Claim and recover both call `claim/options`. | 8, 13 |

*   **Sign-in returns you** to the URL you asked for, query included. Only a path that starts with `/` and not `//`
    is accepted. A member who is already signed in and opens `/sign-in` is sent on to that URL, or to Projects, at
    once.
*   **Keyboard** (PR 15).
    *   `?` opens the shortcuts overlay (below).
    *   `g` then `i` opens the inbox, and `g` then `p` opens the projects. The second key must come within 1 s.
    *   In the inbox list, `j` and `k` move, `Enter` opens, `a` acknowledges and `r` resolves. These work only while
        the list has focus.
    *   The global shortcuts can be turned off in the account menu (WCAG 2.1.4). None fires while focus is in a text
        field. None reaches devices, and a unit test over the shortcut map checks that.
*   **The shortcuts overlay.** A dialog, 480 px wide, titled "Keyboard shortcuts", with no target line.
    *   Two groups, 16 px apart, each under a 12/16 500 muted label: "Anywhere" and "In the inbox list".
    *   Rows are 32 px high: the description in 13/20 on the left, the keys on the right as Kbd, 4 px apart. A
        sequence has "then" between its keys in 12/16 subtle.

        | Group | Description | Keys |
        |-------|-------------|------|
        | Anywhere | "Show this list" | `?` |
        | Anywhere | "Open the inbox" | `g` then `i` |
        | Anywhere | "Open projects" | `g` then `p` |
        | Anywhere | "Focus the newest toast" | `Alt` `T` |
        | Anywhere | "Undo, while a toast offers it" | `⌘` `Z` (`Ctrl` `Z` elsewhere) |
        | Anywhere | "Close a dialog or a menu" | `Esc` |
        | In the inbox list | "Move down, move up" | `j` `k` |
        | In the inbox list | "Open the item" | `Enter` |
        | In the inbox list | "Acknowledge" | `a` |
        | In the inbox list | "Resolve" | `r` |

    *   **Footer,** 24 px below, left-aligned: a Switch labelled "Single-key shortcuts", and to its right in 12/16
        muted, "No shortcut changes a release."
    *   With shortcuts off, `?` is off too. The account menu still opens the list.
    *   **Phone:** not offered. Touch has no keyboard, and no entry leads to it.

#### Screens

Amended by [experiments.md](experiments.md): the Experiment and Compare screens, the channel page's experiment row, and the Roll back dialog during an experiment.

Amended by [binary-registration.md](binary-registration.md): the Binaries table states.

Amended by [error-reports.md](error-reports.md): the Release errors section, Inbox detail, Settings, Feedback and Checks
screens.

**Projects (`/`).**

*   **Title:** "Projects". There is one Panel per project, 16 px apart.
*   **Panel header:** 44 px high, padding 0 16. The project name (14/20 600) links to the project, with "3 channels" on
    the right in 12/16 muted.
*   **Column header:** 32 px high, no fill, a 1 px bottom rule, 12/16 500 muted. It appears once, above the first
    panel, aligned to the panels' grid.
*   **Rows:** 44 px high, with a 1 px rule between them. The whole row is a real `<a>`, so middle-click and Cmd-click
    work. Hover uses the hover token. The grid is `minmax(180px,1.4fr) minmax(104px,1fr) minmax(168px,1fr) 96px 168px 96px`, so spare width spreads
    over the text columns, with a
    16 px column gap. The columns are:
    1.  `ios/production` (mono 13/20 500);
    2.  the newest enabled release's id (mono 12);
    3.  the state badge;
    4.  adoption, right-aligned;
    5.  the failure rate with its interval;
    6.  an Alert badge, or "0 open" in subtle. The badge is plain text: the whole row is already one link to the
        channel, and a link inside a link is not valid HTML.
*   **An open alert** adds a 2 px critical line on the row's left edge, inside the panel.
*   **A channel with no enabled release** shows only its name and, in place of the other columns, "No enabled
    release" in 12/16 muted. The row still links to the channel.
*   **Under 640 px** each row is a two-line card. The first line is the channel and the badge. The second is
    `01JG8Q2M… · 82.0% adoption · 0.4% failures` in 12/16 muted: the one dot-string allowed, because it is the row's
    data.

**One project (`/p/:appId`).**

*   **Title:** the project's name, 20/28 600. When `project_settings.name` is set, the app id follows on the same
    line, 12 px to the right, in mono 13/20 muted. The switcher shows the same name.
*   **Body:** the Projects page's column header and exactly one Panel, without the panel header (the title carries
    the name). Rows, grid, the open-alert line and the phone cards are the Projects page's, unchanged.
*   **Right of the title:** "3 channels" in 12/16 muted. No button. Owners rename a project in Settings → Projects.
*   **Loading, error:** as Projects.
*   **Phone:** the back link is `‹ Projects`.

**Channel (`/p/:appId/:platform/:channel`).**

Amended by [labels-check-reports.md](labels-check-reports.md): the channel table and the activity list show each release's label beside its id.

*   **Title:** `ios/production` in mono 20/28 500, written exactly as the CLI and type-to-confirm write it. The action is `Roll back…` (secondary).
*   **Order:** the release table, then the binaries, then the adoption chart. The table comes first because the
    actions live there.
*   **Release table.** The default sort is newest first. Sortable headers show a 12 px chevron on hover and when
    sorted. The Store build row is always last: its Release cell reads "Store build" with `2.3.0/41` in mono muted.

    | Column | Width | Content |
    |--------|-------|---------|
    | Release | 184 | Mono id; wide enough for "Store build 2.3.0/41" |
    | Published | 104 | Relative time |
    | State | 168 | Badge |
    | Adoption | 96 | Right-aligned |
    | Failure rate | 176 | Rate and interval (see Numbers) |
    | Alert | 88 | Alert badge linking to the item, or empty |
    | Message | rest | Muted, one line, ellipsis, full text in a tooltip |

*   **Experiments** (amended by experiments.md).
    *   **Running row.** While an experiment runs, a Panel above the release table, 48 px high, one for each running
        experiment (one per framework id): a flask icon, "Experiment checkout" (14/20 500), the experiment badge
        (info tint, the rollout ring at its percent, "Running"), "20%" and the arms in mono 12 muted, `v21 50% / v22 50%`,
        with dots between and a chevron on the right. The whole row is a link to `/x/:experimentId`. The row loads with
        the table, so the table never moves.
    *   **Arm tag.** Every release row of an arm carries a neutral badge "Arm of checkout" (flask icon) linking to the
        experiment: first in the Message cell on desktop, under the first line of the card on a phone (a plain badge
        there, since the card is a link already). It stays after the experiment ends.
    *   **Past experiments.** Under the table, a ghost disclosure button "Past experiments 2" (`aria-expanded`). Opened,
        it shows a Panel of rows linking to each experiment: name in mono, "3 Dec to 5 Dec", and the outcome on the right
        ("Winner v22" or "No winner"). Left out when there are none.
    *   **Start experiment…** (secondary, left of `Roll back…`; under the title on a phone, full width). Releasers and
        owners; a viewer sees it disabled with a tooltip. Hidden on a channel with no releases, where the empty state's
        `torq publish` is the one action. Its dialog, like the release actions' dialogs, loads after the page, when the
        page goes idle, to keep the channel and release pages under the 250 KB budget.
    *   **Start dialog.** 560 px, "Start experiment", target line `ios/production`. A list of the channel's stopped
        releases that no device has run (`everRun` false) and that are in no experiment, oldest first, 8 px apart: each row
        has a checkbox, the id and label in mono and the message in muted. A picked row shows a weight field (64 px, right
        aligned, `%`). At most three can be picked. Weights are an even split (the remainder on the first), reset
        whenever the picks change; a line under the list says "Weights add up to 100." or, in critical text, how far
        off they are. Below: "Percent of devices" (default 100) and "Name" (mono, `[a-z0-9-]`, 1 to 40, starts with a
        letter or digit), each with help and an inline error. `Start experiment` stays disabled until two or three
        arms are picked, the weights add up to 100, the percent is 1 to 100 and the name is valid. With nothing to pick
        the body says "No release to start with" and `torq publish --stopped`. When the server returns a warning (a store
        build first seen between the arms), the dialog stays open as "Experiment started" with the warning in a warning
        tint and one button, `Done`; Escape and a click outside do nothing. Without a warning a toast says "Started
        experiment checkout." A 409 `conflict` (the device Worker is older) closes the dialog with the server's message
        in a toast and fetches everything again; `experiment_running` and the other refusals stay in the dialog.
*   **Binaries.** A table with Framework id (mono), Version (`2.3.0/41`, mono), First seen, and Gets. Gets reads
    `01JG8Q2M… at 10%, otherwise 01JF8K3P…`, and the ids are links.
    Amended by [binary-registration.md](binary-registration.md): a build registered before any device launched it has
    a row too. Its First seen cell reads "Not launched yet", with a muted second line "Registered 11 Dec". A row that is
    registered and launched shows the first launch time and a muted "Registered", whose tooltip has the full date. Gets
    names the release the build's devices get on their first launch, or "The store build" when there is none; a row not
    launched yet and registered for another channel reads "Not registered for this channel (first registered for beta)" instead. Under 640 px the cards show the
    same states. The Store build row of the release table reads only rows a device has launched.
*   **Adoption by release.** A Panel with 16 px padding and a 280 px plot (200 under 640 px). The 7, 14, 30 and 90 day
    toggle sits at its top right, with a "Show as table" ghost button beside it.

**Experiment (`/x/:experimentId`).**

Added by [experiments.md](experiments.md).

*   **Header.** "Experiment" in Inter, the name in mono (20/28), then the experiment badge. Actions while it runs:
    `Raise…` and `End experiment…` (secondary), in the header from 640 px and under the title on a phone. An ended
    experiment has none. The back link is the channel.
*   **Summary Panel.** "Share of devices in the experiment", the percent in 28/32 with a RolloutMeter, then 12/16
    muted lines: "Devices outside the experiment run v20." (the store build when there is no release), or for an ended one
    "Ended with v22 as the winner." / "Ended with no winner."; and the days it covers, "5 Dec to 8 Dec (UTC)", with a
    note when the experiment ran longer than 90 days.
*   **Arms.** One Panel, a table with a column for each arm: the id as a link with its label, "50% of the experiment",
    and a Paused or Stopped badge or, after the end, a Winner badge. Rows: Launches; Failure rate with its 95% interval
    (`3 of 11` under 20 launches); JavaScript errors per 1,000 active device-days (`—` with no active devices); Not
    marked healthy. The first column is 260 px (34% on a phone).
*   **Verdicts.** Under the Panel, 14/20 lines: the split check's words first (uneven, or why it did not run, in muted;
    nothing when it ran and was even or the experiment ended), then one verdict line for each later arm against the
    first. An uneven split replaces the verdicts. The texts are in experiments.md, Comparison.
*   **Activity.** Downloads, Launches and Failure rate, one line for each arm in the series colours, with the arms'
    names as keys and the table view, two columns from 1024 px. No range toggle: the window is the experiment's.
*   **Raise dialog.** 480 px, "Raise experiment", one "Percent" field with "Now 20%. An experiment only goes up."; a
    value that is not a whole number above the current one, up to 100, shows "Enter a whole number above 20, up to 100."
    and keeps `Raise to 50%` disabled.
*   **End dialog.** 560 px, a radio group of the arms and "No winner", nothing chosen at first. A paused or stopped arm
    is disabled with its reason ("v22 is paused. Unpause it from its Release page to pick it."). Under the list a
    sentence says what happens: "v22 takes over v21's devices and stays at 20%. Raise it from its Release page." or "Both
    arms are stopped. Their devices go back to v20."; the button names the choice (`End with v22 as winner`, `End with
    no winner`). Both confirm buttons are primary.
*   **Loading and errors.** Skeletons for the summary, the Panel and the charts, revealed top down. A load error is a
    PanelError; an unknown id is the 404. A 409 `conflict` shows the server's message in a toast, closes the dialog and
    fetches the experiment again.

**Release (`/r/:releaseId`).**

Amended by [labels-check-reports.md](labels-check-reports.md): the release page shows the label beside the id, and the confirm dialogs name it ("Roll back to v12?").

Amended by [react-native.md](react-native.md): the Release page details gain the Framework row.

*   **Header.**
    *   The title is "Release" in Inter followed by the id in mono (20/28). The state badge sits 12 px to its right. An arm of an experiment has the "Arm of checkout" tag after it, and no `Raise rollout…` while the experiment runs: its percent is the experiment's.
    *   Below it, in 13/20 muted: "Published 2 hr. ago by svc:github-actions".
    *   The actions follow the Release actions table, 8 px apart.
    *   Size, key and framework id go in a Details list at the foot of the page, not in a dot-string.
*   **Alert strip.** When an alert is open, a critical-tinted row, 44 px high, that is one link to the item. It has
    the triangle icon and "Alert #12: failure rate above threshold", with "Open · 14 min." in muted and a chevron on
    the right. The age counts from the item's `openedAt` (its `first_at`, as the inbox's "Opened 14 min. ago" does), reads like any other relative time without
    the "ago" ("just now", "3 hr.", a date after a week), and refreshes every minute. It stays on a phone: the title
    gives way and truncates.
*   **Stat tiles.** Four in a row, 16 px apart. They go two by two under 1,024 px, with 12 px padding under 640 px.
    Each is a Panel with 16 px padding and a min height of 116, from the first frame and with the skeleton included:
    *   the label at the top in 12/16 500 muted;
    *   8 px below, the number in 28/32 500 `.num`, with its unit ("%") at the same size in 400 muted;
    *   4 px below, one fact in 12/16 muted.

    There is no icon, delta arrow or sparkline: the charts sit directly below. The Failure rate tile can carry a
    fourth line, in words, comparing it with the previous release: "**5.7** points higher than `01JF8K3P…`",
    "**1.2** points lower than `01JF8K3P…`", "No clear difference from `01JF8K3P…`" or "Too few launches on
    `01JF8K3P…` to compare". It is 12/16 muted with the number in foreground 500 `.num`, and it never takes a state
    colour. It shows nothing, and keeps its space, when there is no previous release, and when this release has a
    small sample or no count yet (see Numbers the console shows for the rules).
    *   The line sits 4 px under "95% interval 4.3–8.5". The id is a mono 12 link to that release. No arrow, no icon
        and no colour: a real regression already shows as the Alert badge on the tile.
    *   The four tiles have a minimum height of 116 px from the first frame, skeleton included. The fourth line's
        space stays empty when there is no comparison, so the line arriving moves nothing. Under 640 px the line can
        wrap to two lines, so the minimum there is 132 px.
    *   Under 640 px the line wraps to two lines with `text-wrap: balance`.
    *   `aria-label` on the line: "5.7 points higher than release 01JF8K3P, which is at 0.4%, 22 of 5,512."

    A tile whose release has an open alert shows the Alert badge at its top right. The number stays in foreground and
    never turns red.

    | Tile | Number | Third line |
    |------|--------|-----------|
    | Rollout | "10%" | The RolloutMeter |
    | Adoption | "82.0%" | "of active devices, 3 Dec" |
    | Failure rate | "6.1%" | "95% interval 4.3–8.5" |
    | Active devices | "3,870" | "on 3 Dec (UTC)" |

    With no count yet, the number is "—" in subtle at weight 400, and the third line is "No count yet". With a small sample, the
    number is "3 of 11" and the third line "Small sample".
*   **RolloutMeter.** A 6 px bar, radius 3, with the track token and an accent fill. A paused release uses the warning
    fill, and a stopped one the neutral. It has 1 px ticks at 25, 50 and 75 in the surface colour.
*   **Charts.** A two-by-two grid from 1,024 px, 16 px apart, under the section title "Activity" (16/24 600), with
    the range toggle on the same line at the right. Each
    chart is a Panel with 16 px padding and a 180 px plot. The titles are 13/20 500: "Downloads", "Healthy first
    launches", "Active devices" and "Failure rate". A chart header never repeats a number a tile already shows.
*   **Failure reasons.** A Panel holding a bar list. From 1,024 px it sits beside Audit in a two-column grid; below
    that, the two stack. Rows are 28 px high:
    *   the reason in mono 12, left-aligned in 160 px;
    *   a bar 8 px high, radius 4, in the Older releases neutral (not blue: blue is scarce), on the track token, in a
        column at most 480 px wide;
    *   the count and its share right-aligned in 13 `.num`: `22 · 71%`.

    Empty: "No failures in this range."
*   **Rejected answers.** Shown only when the range has `answer_rejected` events (protocol v2): a section titled
    "Rejected answers" under Failure reasons, with the same bar list and its own shares, from the days'
    `rejectedReasons`. The rows name the reason: "Not signed", "Server key not vouched for", "Older server key
    statement", "Signature did not match". Its counts never join the failure rate.
*   **Audit.** Rows 36 px high: "Rollout 5% → 10%", "Sam" in muted, and the time right-aligned. It shows the
    newest five rows from `GET /v1/dash/audit?target=<id>`. "View all" links to Settings → Audit with the same
    filter.
*   **Errors** (error-reports.md, PR 8). Under Failure reasons and Audit, above Details, a section titled "Errors"
    with `Symbolicate a stack…` (secondary, from 640 px; under 640 px it is in the section's menu) and a `…` menu
    with `Clear groups…` (owners; off with a reason for everyone else, and with no groups). A Panel of rows, most
    reports first, each 56 px high: the top frame's source position in mono 13 500 (`src/cart.ts:7:37`, or
    `bytecode 3217` without a map or for an offset the map doesn't know), and under it, in 12/16 muted, "214 reports
    · ended the update on 41 devices · 9–11 Dec". The middle part shows only when `failed` is above 0, and the count
    reads "at most 214 reports" when `err` is above 0. A row is a disclosure: it shows the sample as one frame a
    line, symbolicated, with `Copy`. With no map, one line at the top of the Panel says "v13 has no source map, so
    frames show bytecode offsets. Store one with `torq source-map upload`." Under the Panel: "1,920 errors in all.
    Groups count launches, at most one per launch and error." (the days' `jsError` sum). The map loads after the
    groups, so its arrival changes the rows' text and never their height. A map that can't be read gets a line and
    `Try again`, and the rows keep their offsets. `Clear groups…` is a confirm: "Clears 37 groups of v13. Counts in
    Failure reasons stay." with `Clear groups`; the rows go once the server has answered. The section is a lazy
    chunk: the release route is near the 250 KB budget.
    *   **Loading:** three skeleton rows of the row's height, through the Region's 200 ms rule.
    *   **Empty** (the kind "first use": it fills when devices report): the title stays; the one Empty component with
        a faint preview of two rows built from the row, the headline "No errors from v13", the sentence "Errors that
        devices report while running v13 appear here, grouped by where they were thrown." and `Symbolicate a
        stack…`. Never shown while loading or on an error.
*   **Details.** A definition list: Size, Signing key, Framework ("NitroUI" or "React Native", from the manifest's `framework`; a manifest without one reads "NitroUI"), Framework id, "Bytecode version" (Hermes), "Source map", Message.
*   **Loading.** Failure reasons, Rejected answers, Audit and Details are one lazy chunk, loaded when the page goes
    idle, like Ramp and Errors: the release route is near the 250 KB budget. Their headings show at once, and each
    panel's place is held at its usual height until the chunk arrives. A chunk that fails to load shows the section's
    "Couldn't load" line with Try again.
    Every term fits on one line at 375 px. "Source map" is the stored map's gzip size (`48 KB`), or "None" in muted
    text, from `sourceMap` in `GET /v1/dash/releases/:id`.
*   **Symbolicate a stack…** (error-reports.md, PR 5). An item in the `…` menu, before **Roll back…** and **Copy
    release id**, for every role and while offline (the dialog says why a map can't load). It opens a dialog (a sheet
    under 640 px) titled "Symbolicate a stack", with the release's id and channel under the title. A "Stack" text area
    (mono, 6 rows, help "Paste a stack from a device. It stays in this browser; only the source map is downloaded.")
    and, under it, the result in a mono block with "3 of 10 frames have a source position." The result is the stack
    with each bytecode frame replaced as `torq symbolicate` replaces it. `Copy` (the confirm button, off until there is
    a result) copies it; `Done` closes. States: loading ("Loading the source map…"); a text with no bytecode frames
    ("No bytecode frames in this text. A frame ends in (address at main.hbc:1:3217)."); no map (headline "No source
    map", "Frames show bytecode offsets until one is stored. Store it with `torq source-map upload`"); a failed
    download (the critical row "Couldn't load the source map." and the server's sentence, with **Try again**); a body
    that isn't a map ("Couldn't read the source map."). The map is downloaded when the dialog opens, once per release
    while the page is open, and its code loads only then.
*   **On a phone** the actions move to the sticky ActionBar.
    *   The bar is 64 px high plus the safe area, with a raised fill, a 1 px top rule and 10 16 padding.
    *   It holds the state's primary action at 48 px, 8 px above the safe area, and a `…` button for the rest. When
        the state has no primary, the 48 px box holds `Actions…`, which opens a sheet listing the allowed actions.
        `Stop release…` is never the bar's own button. A sheet opened from it puts its confirm button in exactly the
        same box (Stop and Roll back put `Cancel` there).
    *   It shows only when the header's actions have scrolled out of view, or when the viewport is under 640 px.
    *   Under 640 px the header shows no action buttons at all; the `…` lives only in the bar.
    *   **A guard.** Whenever the bar's button changes its label or action, for any reason (this member's change, a
        refetch, the toast's `Unpause…`), the bar ignores taps for `--tap-guard` (400 ms) from the frame the new label
        is painted. Ignored taps show no press and aren't queued. After Pause on a release with an open alert, the
        button changes from `Pause rollout…` to `Actions…`, and a quick second tap meant for Pause opens nothing.

**Compare (`/compare/:a/:b`).** Two releases of one channel, counted over the same UTC days
(experiments.md, section 5). `Compare…` is a link at the right of the Release page's "Published" line, shown when
the release has a previous release; it opens this screen with that release and the tile's 14 days.
*   **Header.** "Compare" and the two names (`v22 · v21`, or the short ids) in the title; under 640 px a back link
    to the channel. A line "Counted over 22 Nov to 5 Dec (UTC)." at the left, and the range toggle (7, 14, 30, 90
    days, `?days=`, default 14) at the right. The toggle asks the server for that many days.
*   **Table.** One Panel with a row-label column and a column per release, 40% and 30% each (34% on a phone). A
    column header holds the release id (a link) and its label, a native select of the channel's releases (the other
    side's choice is disabled) and the state badge. Rows: Launches, Failures, Failure rate (the rate, and "95%
    interval 4.3–8.5" under it; "3 of 11" and "Small sample" under 20 launches; "—" with none), JavaScript errors per
    1,000 active device-days ("—" when no device was active), Not marked healthy.
*   **Verdict.** A 14/20 sentence under the Panel, `role="status"`: "v22 fails more often than v21: 5.7 points
    higher." / "…less often than…: 1.2 points lower." / "No clear difference between v22 and v21." / "Too few
    launches on v21 to compare (12 of 20)." It never changes colour. Two muted lines follow: "A rollout compares
    people updating with people installing." and "JavaScript errors count events, not devices, so they get no
    verdict."
*   **Activity.** Under the section title, two chart Panels (Failure rate, Healthy first launches) with a line per
    release (series 1 and 2, keyed in the header, a table view as on the Release page), no events lane.
*   **States.** The table's skeleton while loading; a Panel error with `Try again`; a 404 for an unknown release; "Can’t
    compare these releases" with a way back when the two are on different channels (400). Changing a side or the range
    keeps the page and replaces the URL.

**Inbox.**

*   **From 1,024 px:** a split inside one Panel, `calc(100dvh - 188px)` high (48 top bar, 24, 28 title,
    24, and 64 at the end), so the page itself never scrolls. The list is 400 px wide, with a 1 px
    rule on its right, and the detail takes the rest. Each side scrolls on its own, with
    `overscroll-behavior: contain` and `scrollbar-gutter: stable`. While the detail has more below the fold, a
    32 px fade from the card colour sits at its bottom edge, so a report whose device fields run under the fold says
    that it goes on. It takes no room and goes once the end is reached.
*   **List header:** 44 px high, with a filter toggle group: `Open`, `Mine`, `Alerts`, `Reports`, `Reminders`.
    `Open` shows every item not yet resolved, acknowledged ones included.
*   **Rows** are 64 px high, with 10 16 padding.
    *   Line 1: a 12 px severity icon in its icon colour, the title (13/20 500, one line, ellipsis), and the age on the
        right (12/16 subtle, `.num`).
    *   Line 2: `#12` in mono 12 muted, the project (an item with `app_id` `*` shows "Deployment"), up to two tags
        (neutral badges, 18 px high), and the assignee's
        Initials (20 px) on the right.
    *   Open rows have a 600 title. Acknowledged rows have a 500 title in foreground. Resolved rows are muted.
    *   The selected row has the selected fill and a 2 px accent line on its left. The first row is selected on load,
        so the detail pane is never empty.
*   **Detail.**
    *   **Header,** with 20 24 padding: the severity badge and `#12`; the title in 16/24 600; and one line in 12/16
        muted, "Opened 14 min. ago · Unassigned". The item's state ("Open", "Acknowledged" or "Resolved") is plain text
        beside `#12`. Its actions, on the right, are `Acknowledge` and `Resolve` (secondary) and a `…` menu with
        "Assign…" and "Tag…". A resolved item has `Reopen` in place of `Acknowledge` and `Resolve`.
    *   **Release block,** on alerts only: an inset Panel with 16 px padding. It holds the release id (a link), its
        badge, two inline stats ("Failure rate 6.1% (4.3–8.5)" and "Threshold 5%"), and the actions the state
        allows, with `Pause rollout…` as the primary.
    *   **Top errors** (error-reports.md, PR 8), on a `failure_rate`, `regression` or `new_error_group` item that has a
        release: under the numbers, a Panel of the release's first 3 groups with the Errors section's rows, each a
        link to the release. It reads the same route and shows nothing for a release with no groups. Its heading is
        12/16 500 and one level under the item's title.
    *   **Numbers:** a two-column definition list that doesn't repeat the release block: Failed launches, Window
        ("Last 14 days"), Above threshold since, Channel and Project. Terms are 12/16 muted in 140 px; values
        are 13/20. The inset release block has radius 6.
    *   **Reports** add the screenshot, the device fields, the message thread and a reply box with `Send reply`, as
        specified under Feedback. The screenshot is at most 320 px wide (240 px beside the thread), radius 8, with a
        1 px rule and its aspect ratio reserved, and it opens a lightbox.
*   **Under 1,024 px** the list and the detail are two routes, and the detail has a back link.
*   **An alert on a 375 × 667 phone,** top to bottom:
    1.  the top bar;
    2.  `‹ Inbox`;
    3.  the Alert badge and `#12`;
    4.  the title, at most two balanced lines;
    5.  the release block, with "6.1%" as a 28/32 stat and "(4.3–8.5) · threshold 5%" in 12/16 muted;
    6.  the numbers;
    7.  `Acknowledge` and `Resolve` as two equal 44 px buttons.

    The ActionBar holds `Pause rollout…`. The rate and the Pause button are both visible without scrolling.

**Feedback (`/feedback`) and the report detail.** The report detail is shared with the inbox
(`/inbox/:appId/:number` for a report, and `/feedback/:appId/:number` from the Feedback list), so it is specified once,
here. Both ship in PR 24.

*   **Page.**
    *   **Title:** "Feedback". The top bar's `Feedback` link is active.
    *   **Layout:** the inbox's split Panel, same sizes. Under 1,024 px the list and the report are two routes.
    *   **List header:** 44 px high, with a toggle group: `Open`, `Mine`, `Resolved`. The choice lives in `?show=`. It
        maps to `GET /v1/dash/items?kind=feedback` with `state` or `assignee`.
    *   **Rows:** the inbox row, 64 px. Line 1 has the Report icon, the title (the first line of the message) and the
        age. Line 2 has `#9` in mono 12 muted, the project, the platform as a neutral tag, up to one more tag, and
        the assignee's Initials. No screenshot icon: an icon would not mark state.
    *   **Empty states** (these join the table under Empty, error, 404, loading).
*   **Report detail** (from 1,024 px, inside the detail pane; padding 20 24).
    1.  **Header.** As the inbox: the Report badge and `#9`; the title in 16/24 600; then "Opened 2 hr. ago ·
        Assigned to Sam" in 12/16 muted, with the item's state as text beside `#9`. On the right: `Acknowledge`,
        `Resolve` (secondary), or `Reopen` once resolved, and a `…` menu.
    2.  **The `…` menu:** "Assign…", "Tag…". Owners get a separator, then "Export report" and "Erase this install…"
        (critical text).
    3.  **Body grid,** 24 px below the header: two columns, `minmax(0, 1fr)` and 240 px, 32 px apart.
    4.  **Left column: the thread.**
        *   Each message is a block, 20 px apart. No bubbles and no fills.
        *   Line 1, 12/16: the author in 500 foreground, then the time in subtle, 8 px apart. The author is "App
            user", or the member's name with 20 px Initials before it.
        *   Line 2, 4 px below: the body in 14/20, `white-space: pre-wrap`, at most 68ch, `text-wrap: pretty`.
        *   A team reply is indented 12 px behind a 2 px rule-strong line on its left. That is the only difference.
    5.  **Reply box,** 24 px below the last message.
        *   Label "Reply" (12/16 500). A textarea, 80 px high, growing to 240 px, then scrolling.
        *   Help, 6 px below, 12/16 muted: "The app user reads this in the app. Nothing is emailed."
        *   From 3,800 characters a count appears at the right of the help line, in `.num`: "3,812 of 4,000".
        *   Button `Send reply` (primary, the screen's one filled button), 12 px below, left-aligned. It is
            `aria-disabled` while the textarea is empty. `Cmd/Ctrl+Enter` sends.
        *   A reply reaches another person and can't be unsent, so it waits for the server: the button reads
            "Sending…", then the message joins the thread and the textarea clears. No toast.
        *   On failure the text stays, and a critical-tinted row sits above the button: "Couldn't send. <API
            message>".
        *   A viewer sees the textarea disabled, with the tooltip "Releasers and owners can reply."
    6.  **Right column.**
        *   **Screenshot.** At most 240 px wide here (320 px is the cap everywhere) and at most 360 px high. The box
            keeps the image's aspect ratio, so a portrait phone shot is about 166 × 360. Radius 8, a 1 px rule, the
            strip fill until loaded. It is a button, `aria-label="Open screenshot"`.
        *   **Lightbox.** A dialog with no chrome: the scrim, the image at most `calc(100dvw - 48px)` by
            `calc(100dvh - 96px)`, radius 8, and a 28 × 28 ghost close button at 12/12 from the top right of the
            viewport, on a raised 28 px circle. Escape, a click outside and the button close it. It enters like a
            dialog.
        *   **Device fields,** 20 px below: a one-column definition list. Terms are 12/16 muted; values are 13/20,
            2 px below their term; pairs are 12 px apart.

            | Term | Value |
            |------|-------|
            | Channel | `ios/production` (mono) |
            | Binary | `2.3.0/41` (mono) |
            | Release | the update id as a mono link, or "Store build" |
            | Screen | text, or "—" |
            | Device | `model`, then `os`, joined by " · " |
            | Locale | `en-GB` (mono) |
            | Email | a `mailto:` link when it is a plain address (the local part encoded, so no `?` or `&` adds headers), plain text when it is not, or "—" |
            | Install | eight characters and "…" in mono, with the copy button |

*   **Under 1,024 px,** one column in this order: back link, badge and number, title, the first message, the
    screenshot (at most 320 × 360), the device fields as a two-column list (terms in 140 px), the rest of the thread,
    the reply box, then `Acknowledge` and `Resolve` as two equal 44 px buttons. A report has no ActionBar.
*   **Erase this install** (owner). A dialog, 480 px; a sheet on a phone.
    *   **Title:** "Erase this install?" **Target line:** `7c2e91aa… · my-app`.
    *   **Body:** "Deletes every report this install sent to my-app, with its messages, tags and screenshots. This
        can't be undone."
    *   **Buttons:** `Cancel` (focused first) and `Erase install` in the danger style (critical border and text, not
        filled).
    *   **In flight:** "Erasing…". **Afterwards:** back to the list, and a plain toast, "Erased 3 reports." (from
        `{ erased }`). **On failure:** the dialog stays, with "Couldn't erase. <API message>" and `Try again`.
*   **Export report** downloads `torq-report-<appId>-<number>.json`. The browser's download is the feedback, so there
    is no toast. A failure shows an error toast: "Couldn't export #9. <API message>".
*   **Not a separate layout.** Feedback is the inbox's split with other filters.

**Announcements (`/announcements`).** The API has create and end, and no edit. So version 1 has no edit screen.
`Duplicate…` covers a correction: end the old one and publish a copy.

*   **List.**
    *   **Title:** "Announcements". **Action:** `New announcement…` (primary). A viewer sees it disabled, with the
        tooltip "Releasers and owners can publish announcements."
    *   **Filter,** on the title's line, left of the action: a toggle group, `Current` and `Ended`, in `?show=`.
        `Current` holds showing and scheduled announcements.
    *   **Table** (rows 40 px, 44 coarse). Order: newest start first, so scheduled announcements lead and showing
        ones follow. Under `Ended`: newest end first.

        | Column | Width | Content |
        |--------|-------|---------|
        | Announcement | rest | The title in 13/20 500, a link to `/announcements/:id`. One line, ellipsis. |
        | Project | 144 | The project's name |
        | Shown on | 184 | `ios/production` in mono; or `ios` in mono and ", every channel"; or "Every platform", then `production` in mono; or "Everywhere" |
        | From binary | 104 | `2.3.0` in mono, or "—" |
        | Shows | 176 | "3 Dec → 6 Dec" in `.num`, or "From 3 Dec". The arrow is the 12 px `arrow-right`. |
        | State | 96 | Plain text, as an item's state: "Showing" or "Scheduled" in foreground, "Ended" in muted |
        | | 44 | A `…` menu: "Duplicate…", and "End announcement…" unless ended |

    *   **No badge and no colour for the state.** "Live" stays a release word.
    *   **Under 640 px** each row is a two-line card: the title and the state; then `ios/production · 3 Dec → 6 Dec`
        in 12/16 muted.
    *   **Load more:** a page is the next 50 rows of each project that has more. While any does, a secondary `Load
        more` button, centered below the table, reads the next page ("Loading…" while it runs).
    *   **Empty:** "No announcements" with `New announcement…`. Under `Ended`: "No items match", `Clear filters`.
*   **New announcement (`/announcements/new`).** A page, not a dialog: it has eight fields and a preview.
    *   **Title:** "New announcement". The trail and the phone back link read `Announcements`.
    *   **Layout:** a 480 px form, then 48 px, then a 320 px preview column, sticky at 72 px. Under 1,024 px the
        preview follows the Body field's group, full width.
    *   **Fields,** 20 px apart, in this order:

        | Label | Control | Help or rule |
        |-------|---------|--------------|
        | "Project" | Native select. Preselected from the switcher. Hidden when there is one project. | — |
        | "Title" | Input | 1 to 80 characters. A count appears from 70: "74 of 80". Error: "Enter a title." |
        | "Body" | Textarea, 96 px | 1 to 500 characters. A count appears from 450. Error: "Enter the text to show." |
        | "Link (optional)" | Input, `inputmode="url"`, placeholder `https://` | Error: "Use a link that starts with https://." |
        | "Platform" | Native select: "Every platform", `ios`, `android` | — |
        | "Channel" | Native select: "Every channel", then the project's channels | — |
        | "From binary version (optional)" | Input in mono 13 | Help: "Older binaries don't get it. For example 2.3.0 or 2.3.0/41." Error: "Use digits and dots, such as 2.3.0 or 2.3.0/41." |
        | "Starts" | `datetime-local`, defaulting to now | Help: "Your local time." |
        | "Ends (optional)" | `datetime-local` | Help: "Leave empty to show it until you end it." Errors: "Choose a time after the start." and, for an end already past, "Choose a time in the future." |

        Platform and Channel share a row from 640 px (two equal columns, 12 px apart), and so do Starts and Ends.
    *   **A viewer** who opens the page by its address gets the 403 panel, "Releasers and owners can publish
        announcements.", in place of the form.
    *   **The limit row.** When three announcements that are showing now already reach the devices the draft would
        (the same project, and a platform and channel that are equal or empty on either side; scheduled and ended
        announcements don't count), an info-tinted row sits above the buttons: "3 announcements already show on
        `ios/production`. Devices get the newest 3, so the oldest stops showing." It is computed in the browser from the
        list.
    *   **Buttons,** 24 px below: `Cancel` (ghost) and `Publish…` (primary). Under 640 px they are full width, 44 px,
        stacked, with `Publish…` last.
    *   **Preview.** A Panel with 16 px padding.
        *   Label "Preview" (12/16 500 muted) with a `Light` / `Dark` toggle group at the right. The toggle changes
            only the preview.
        *   Below, a 288 × 180 stage with the strip fill and the hatch at 50% (it stands for the app, which is "not
            final"), radius 6. The banner sits at its top, inset 8 px.
        *   The banner is the SDK's default banner, drawn from the values PR 23 ships in `nitro-ui-torq/banner-style`
            (see Announcements under Device SDK changes), in the system font (`system-ui`) and the console's current
            theme.
        *   Caption, 8 px below, 12/16 muted: "The SDK's default banner. An app can draw its own."
        *   Empty fields show their placeholders in subtle: "Title", "Body".
*   **Publish** (a dialog, 480 px; a sheet on a phone), because the change reaches devices.
    *   **Title:** "Publish announcement?" **Target line:** `my-app · ios/production` (or `my-app · everywhere`).
    *   **Body** (14/20): "Apps on `ios/production` show it after their next launch, from 5 Dec, 14:00 until 6
        Dec, 14:00." Open-ended: "…from 5 Dec, 14:00 until you end it." With a minimum binary version set, the body
        ends with "Binaries older than 2.3.0 don't get it."
    *   **Footnote** (12/16 muted): "Apps built with an older SDK ignore it."
    *   **Buttons:** `Cancel` (focused first, as in Stop, Roll back, Unpause and Re-enable) and `Publish
        announcement` (primary). In flight: "Publishing…".
    *   **Afterwards:** the list, and the toast "Announcement published."
    *   **On failure:** the dialog stays, with "Couldn't publish. <API message>" and `Try again`.
*   **End** (a dialog, 480 px).
    *   **Title:** "End announcement?" **Target line:** `my-app · ios/production`.
    *   **Body:** "“Maintenance on Saturday” stops showing after each app's next launch."
    *   **Buttons:** `Cancel` and `End announcement` (primary: ending is the safe move, so it is blue). Toast:
        "Announcement ended."
*   **One announcement (`/announcements/:id`).** Read-only. The title is the announcement's title, with the state as
    plain text beside it in 13/20 muted. The left column is a definition list of the form's fields plus "Published
    by" and "Published"; the right column is the preview. Actions: `Duplicate…` (secondary) and `End announcement…`
    (secondary), following the list's rules. `Duplicate…` opens the form filled with the announcement's values and
    a start of now.

**Settings.**

*   **Layout:** a 200 px section list, sticky at 64 px, with items 32 px high, 13/20, radius 6. The active item has
    the strip fill and is foreground 500. Content is at most 720 px wide and starts 48 px to the right. Under 640 px
    the list becomes a native select that is also the page title: 20/28 600 with a chevron, borderless, with the
    control border on hover and focus, and the section's action on the same line at the right. The section's own
    title is then visually hidden, so the name appears once.
*   **Section list order:** Projects, Members, Notifications, Checks, Feedback, Passkeys, Tokens, Audit, Deployment
    (D23).
*   **What a non-owner sees.** The list shows only the sections their role can open: Passkeys, Tokens, Audit and
    Deployment. `/settings` goes to the first section in the member's list. An owner-only address shows the 403 panel
    (see Empty, error, 404, loading). This rule is about whole sections. A control inside a section still follows the
    Roles rule.
*   **Each section** has a title, at most one primary action, and tables or a 480 px form. A form's `Save changes`
    button stays disabled until something changes.
*   **Members**, as the example.
    *   The action is `Invite member…`.
    *   The table has Member (24 px Initials and the name in 13/20 500), Role (for owners a borderless native select: text and
        chevron, with the control border on hover and focus; text for others), Passkeys (a count), Last seen, and a `…` menu ("Remove Sam…").
    *   The Invites section below lists the role, who created it, "Expires in 6 days" and `Revoke`. It has no
        `Copy link`: the server keeps only each link's SHA-256, so a link can be copied only in the dialog that
        creates it. A lost link is revoked and made again. An invite lasts 7 days.
    *   The invite dialog has a role radio group, each option with one line on what the role can do, and the button
        `Create invite link`. Afterwards it shows the link in a read-only field with `Copy link`, and "Works once.
        Expires in 7 days.", using the server's real expiry.
*   **Projects** (owner; PR 21). No primary action.
    *   **Table:** Project (the name in 13/20 500; when a name is set, the app id below it in mono 12 muted, and the
        row is 56 px), Channels (a count, right-aligned, 96 px), Feedback (a Switch, 96 px), Error reports (a Switch,
        120 px), and a `…` menu ("Rename…").
    *   **Rename** (dialog, 480 px). Title "Rename project", target line the app id in mono. Field "Name
        (optional)", help "Shown in the console only. The app id stays `my-app`." Buttons `Cancel` and `Save name`.
        Toast "Renamed to Field app."
    *   **The Feedback switch** affects other people, so both directions confirm, and the switch moves only after
        the server answers.
        *   On: title "Turn on feedback for my-app?" Body: "App users can send reports, with a screenshot, from
            inside the app. Reports are kept for 180 days." Footnote: "Tell your app users what you collect." with
            the link `What to tell app users` (the docs page). Button `Turn on feedback`. Toast "Feedback on for
            my-app."
        *   Off: title "Turn off feedback for my-app?" Body: "New reports are refused. The reports you have stay
            until they expire." Button `Turn off feedback`. Toast "Feedback off for my-app."
    *   **The Error reports switch** (error-reports.md, PR 8) confirms in both directions too, and moves after the
        server answers. On: title "Turn on error reports for my-app?" Body: "Devices send where errors were thrown,
        as numbers, with no messages or user data." Button `Turn on error reports`. Toast "Error reports on for
        my-app." Off: title "Turn off error reports for my-app?" Body: "New errors are not grouped. The groups you
        have stay until you clear them." Button `Turn off error reports`. Toast "Error reports off for my-app."
    *   **Phone:** each row is a card: the name and the `…` menu on line 1, "3 channels" in 12/16 muted on line 2,
        then a labelled row for each switch.
*   **Notifications** (owner; PR 16).
    *   **Action:** `Add target…` (primary).
    *   **Table:** On (a Switch, 64 px), Target (the name, 13/20 500), Kind ("Slack", "Discord", "Webhook",
        "Email"; 104 px), Sends ("Alerts" or "Alerts and reports"; 144 px), Last delivery (rest), then `Send test`
        (secondary, 28 px) and a `…` menu ("Send again", "Change what it sends…", "Delete target"). A target that is off shows its
        name, kind and what it sends in muted.
    *   **Last delivery.** Empty when nothing has failed. When `last_error` is set: a 12 px critical triangle and
        "Failing. Last error 10:42: <last_error>" in 13/20, one line, ellipsis, full text in a tooltip. The time is
        `last_error_at`, with the date when it isn't today: "Last error 4 Dec, 10:42". There is no count: the server sets `last_error` when one message fails its 4th try, again on
        its 5th and last, and clears it at the next send that works, so "Failing" is true while it is shown.
    *   **Not delivered.** When `undelivered` is above 0, the cell adds muted text after the last error, or alone when
        there is no `last_error`: "3 not delivered" ("1 not delivered"), the number in `.num`, on the same 13/20
        line. The error keeps the ellipsis and the count stays whole. Tooltip and screen reader text: "3 messages in
        the last 7 days were not delivered." ("1 message in the last 7 days was not delivered.").
    *   **No URL is shown anywhere.** URLs are write-only.
    *   **Send again** (first item of the `…` menu). On only when `undelivered` is above 0 and the target is on. A
        target that is off shows it disabled with the hint "Switch the target on first". It asks nothing, because it
        only queues copies. The toast reads "3 messages queued for #releases. They go out within 15 minutes." ("1
        message queued for #releases. It goes out within 15 minutes."). Over 20, a run's limit, the second sentence
        is "They go out 20 at a time, every 15 minutes." It reads "Nothing to send again for #releases." when
        `queued` is 0. An error toast reads "Couldn't queue the messages. <API message>". The targets are read
        again after it, so the count shows what is left.
    *   **The On switch** applies at once and saves in the background. If saving fails, the switch goes back and an
        error toast reads "Couldn't update #releases. <API message>". It has no success toast: the switch is the
        feedback. A switched-off target stays in the table and gets nothing until it is switched on (D22).
    *   **Change what it sends** (dialog, 480 px). Title "What #releases sends". The two "Sends" checkboxes of the Add
        dialog. Buttons `Cancel` and `Save`. Toast "Target updated."
    *   **Name, URL and addresses can't be edited.** To change them, delete the target and add it again.
    *   **Under the table,** 12/16 muted: "Reminders show in the inbox only."
    *   **Send test:** the button reads "Sending…". Toast "Test sent to #releases." An error toast reads "Couldn't send
        the test. <API message>". It works on a switched-off target too.
    *   **Delete target:** the rule under Dialogs and changes. The row leaves at once with the toast "Target
        deleted." and `Undo`.
    *   **Add target** (dialog, 480 px).
        *   Title "Add target".
        *   A toggle group, full width, four equal items: `Slack`, `Discord`, `Webhook`, `Email`.
        *   Fields: "Name"; then "Webhook URL" (Slack, Discord, Webhook; `inputmode="url"`; error "Use a link that
            starts with https://.") or "Addresses" (Email; help "Up to 5, separated by commas."; error "Enter 1 to 5
            email addresses.").
        *   "Sends": two checkboxes, "Alerts" (checked) and "Feedback reports". Error when both are off: "Choose at
            least one."
        *   Email only, as help under Addresses: "Email needs a Resend key." with the CommandChip
            `torq console email`.
        *   Buttons `Cancel` and `Add target`.
        *   **After a Webhook is added,** the dialog changes to title "Target added", a read-only mono field with the
            secret and `Copy secret`, and "Shown once. Use it to check the `X-Torq-Signature` header." The one
            button is `Done`. Escape and a click outside don't close this state.
        *   **After an email, Slack or Discord target is added** (nothing is shown once), the dialog closes and the
            toast says "Target added."
    *   **Email sender,** below the table under the section title "Email": a 480 px form with "From address", help
        "Verified in Resend. Leave empty to turn email off.", and `Save changes` (PR 17).
    *   **Empty** (joins the empty-state table): title "No targets yet", line "Until you add one, alerts only show
        in the inbox.", button `Add target…`.
    *   **Phone:** each row is a card: the name and the switch on line 1; kind and what it sends on line 2 in 12/16
        muted; the last error and "3 not delivered", when there are any, wrap below it; `Send test` and the `…`
        (with the same items) on the last line.
*   **Checks** (owner; PR 15). One Panel, 720 px wide, with one row per check. Each row has 16 px padding and a 1 px
    rule below it.
    *   Left: a Switch, then 12 px, then the name (13/20 500) and one line below it (12/16 muted).
    *   Right: its inputs, each 128 px wide (the widest label, "Minimum downloads", needs about 118 px) with a
        12/16 500 label above that doesn't wrap, bottoms aligned, 12 px apart. Numbers are right-aligned
        `.num`. A unit sits inside the input group on the right, in muted.
    *   A switched-off row keeps its inputs, disabled.

    | Name | Line | Inputs (default) |
    |------|------|------------------|
    | "Failure rate" | "Alerts when the lower bound of a release's failure rate passes the threshold." | "Threshold" (5, unit "%"), "Minimum launches" (50) |
    | "Regression" | "Alerts when a release fails more often than the release before it." | "Minimum launches" (50) |
    | "No healthy launches" | "Alerts when a release is downloaded but never starts cleanly." | "After" (6, unit "hr."), "Minimum downloads" (20) |
    | "Server outdated" | "Alerts when the device Worker is older than the console." On Docker: "Not used on Docker: one process serves both." | none |
    | "Server keys" | "Alerts when the server cannot sign launch answers for an app that needs them." | none |
    | "Rollout waiting" | "Reminds you when a healthy rollout hasn't changed for this long." | "After" (24, unit "hr.") |

    *   **Auto-pause,** a second Panel 16 px below, same row layout: a Switch, the name "Auto-pause", and three lines
        in 12/16 muted:
        1.  "Pauses a rollout when its failure-rate alert opens, at most once per alert."
        2.  "Keeps devices on the update. It only keeps new devices from getting it."
        3.  "Device counts aren't signed, so a forged spike can pause a rollout. It can't move a device off an
            update."
    *   **`Save changes`** (primary) sits 24 px below, left-aligned. Toast "Check settings saved."
    *   **Validation,** on blur: "Enter a percentage from 0.1 to 99.9." and "Enter a whole number, 1 or more." The
        server keeps the threshold as a fraction below 1, and a 100% threshold could never fire. Minimum launches for
        Failure rate and Regression, and Minimum downloads for No healthy launches, are whole numbers, 20 or more
        ("Enter a whole number, 20 or more.").
        `PUT /v1/dash/check-settings` refuses less with 400 `invalid_request`.
    *   **Under 640 px** each row stacks: the switch and name, the line, then the inputs in a row, each `1fr`.
    *   **Not in version 1:** a "run the checks now" preview. `torq checks run --dry-run` covers it.
*   **Feedback** (owner; PR 21). A 480 px form.

    | Label | Control | Help |
    |-------|---------|------|
    | "Keep reports for" | Input, unit "days" (180) | "Older reports and their screenshots are deleted once a day." |
    | "Reports a day" | Input (500) | "For the whole deployment. Past this, new reports are refused until the next day (UTC)." |
    | "Screenshots a day" | Input, unit "MB" (200) | "Past this, reports with a screenshot are refused until the next day (UTC)." |
    | "New error groups per day" | Input (2,000) | "For the whole deployment. Past this, devices add no new groups until the next day (UTC). 0 stops new groups." |

    *   Above the form, 13/20 muted: "Turn feedback on or off for each project in" and the link `Projects`.
    *   `Save changes`. Toast "Feedback settings saved." Error: "Enter a whole number, 1 or more." For the error
        groups budget, which takes 0 to 50,000: "Enter a whole number, 0 to 50,000."
    *   **Not in version 1:** today's usage against the limits. `GET /v1/dash/settings` doesn't return it.
*   **Passkeys** (every member; PR 13).
    *   **Action:** `Add a passkey` (primary). While waiting: "Waiting for your passkey…". At 10 passkeys it is
        disabled, with the tooltip "A member can have up to 10 passkeys."
    *   **List:** a Panel with 56 px rows, from `GET /v1/dash/passkeys`, oldest first. Line 1 "Passkey added 12 Nov."
        (13/20 500). Line 2, 12/16 muted: "Last used 2 hr. ago", left out when `lastUsedAt` is null. On the right,
        `Remove` (ghost).
    *   **Remove** opens a dialog: "Remove this passkey?", body "You can't sign in with it afterwards.", buttons
        `Cancel` and `Remove passkey` (danger style). Toast "Passkey removed."
    *   **After Add** the list gains the new passkey and a toast says "Passkey added."
    *   **The last passkey:** `Remove` is `aria-disabled`, with the tooltip "You can't remove your only passkey."
    *   **Passkey check.** Add and Remove need a passkey check in the last 5 minutes. When the member hasn't had one,
        the console asks for the passkey first (the button reads "Waiting for your passkey…"), then goes on. A 403
        `reauth_required` starts the same check.
    *   **Errors,** inline above the list in the critical tint: "Adding the passkey was cancelled. Try again." for
        Add, and "Passkey sign-in was cancelled. Try again." for the check.
*   **Tokens** (every member; PR 19).
    *   **Personal tokens.** The section's action is `Create token…` (primary). Table: Label (13/20 500), Created (104
        px), Last used ("2 hr. ago" or "Never"; 104 px), and a `…` menu ("Revoke token…", critical text).
    *   **Service tokens** (owners only), under their own section title 32 px below, with `Create service token…`
        (secondary) on the title's line. Table: Label (`svc:github-actions` in mono 12), Role ("Releaser"), Created
        by, Last used, and the `…` menu.
    *   **Create personal token** (dialog, 480 px). Title "Create personal token". Field "Label", help "For example,
        the machine it lives on." Error "Enter a label." Buttons `Cancel` and `Create token`.
    *   **Create service token.** Adds a "Role" radio group in the invite dialog's style: "Viewer" with "Can read
        everything.", and "Releaser" with "Can publish, raise, pause, stop and roll back."
    *   **Afterwards** the dialog changes to title "Token created", the token in a read-only mono field with
        `Copy token`, and one line in 12/16 muted:
        *   personal: "Shown once. Paste it into `torq login`, or set it as `TORQ_TOKEN`."
        *   service: "Shown once. Set it as `TORQ_TOKEN` in CI."

        The one button is `Done`. Escape and a click outside don't close this state.
    *   **Revoke** (dialog). Title "Revoke token?" Target line `laptop · personal token` or `svc:github-actions ·
        service token`. Body: "Anything that uses it gets a 401 on its next request. This can't be undone." Buttons
        `Cancel` (focused first) and `Revoke token` (danger style). Toast "Token revoked."
    *   **Empty:** "No tokens yet" with `Create token…`.
    *   **Phone:** each row is a card: the label and the `…` on line 1; "Created 12 Nov · last used 2 hr. ago" on
        line 2.
*   **Audit** (every member; PR 12). No action. **Table** (rows 40 px), newest first:

    | Column | Width | Content |
    |--------|-------|---------|
    | When | 104 | Relative time, with the full time in a tooltip |
    | Who | 200 | A member: 24 px Initials and the name. A token: `svc:github-actions` or `pat:laptop` in mono 12. Otherwise `admin-token` in mono 12, or the check's name ("Failure-rate check"). |
    | What | rest | The sentence from the table below |
    | On | 224 | A release id (mono link) and `ios/production` (mono muted), or a name, or "—" |

    *   **The sentences.** The release page's Audit panel and the chart events use the same strings.

        | Action | Sentence |
        |--------|----------|
        | `release.created` | "Release published" |
        | `release.rollout` | "Rollout 5% → 10%" |
        | `release.paused` | "Paused at 10%" |
        | `release.unpaused` | "Unpaused at 10%" |
        | `release.stopped` | "Stopped" |
        | `release.enabled` | "Re-enabled at 10%" |
        | `release.rollback` | "Rolled back to 01JF8K3P…" or "Rolled back to the store build"; on the target, "Made live by a rollback" |
        | `item.opened` | "Alert #12 opened" or "Alert #12 reopened" |
        | `item.resolved` | "Alert #12 resolved" |
        | `item.updated` | "Acknowledged #12", "Assigned #12 to Sam", "Unassigned #12", "Tagged #12 checkout", "Untagged #12 checkout", "Resolved #9" (a report or reminder), "Reopened #9". Several tags read "Tagged #12 billing and urgent"; a row that added and removed tags reads "Tagged #12 ios and untagged billing". A row from before the assignee's name was kept reads "Assigned #12". |
        | `item.reply` | "Replied to #9" |
        | `feedback.erased` | "Erased an install's reports (3)" |
        | `project.updated` | "Renamed the project to Field app", "Turned feedback on", "Turned feedback off" |
        | `announcement.created`, `.ended` | "Published an announcement", "Ended an announcement" |
        | `member.invited`, `.invite_revoked`, `.joined` | "Invited a releaser", "Revoked an invite", "Joined as a releaser" |
        | `member.role`, `.removed` | "Made Sam an owner", "Removed Sam". A `member.role` row from before the name was kept reads "Made a member an owner". |
        | `owner.claimed`, `.recovered` | "Claimed the deployment", "Recovered the deployment" |
        | `passkey.added`, `.removed` | "Added a passkey", "Removed a passkey" |
        | `token.created`, `.revoked` | "Created the token laptop", "Revoked the token laptop" |
        | `binary.registered`, `.unregistered` | "Registered store build 2.4.0/45", "Unregistered store build 2.4.0/45". A row with no version reads "Registered a store build", "Unregistered a store build". |
        | `server_statement.upload` | "Certified a server key" |
        | `settings.changed`, `check_settings.changed` | "Changed settings", "Changed check settings" |
        | `alert_target.changed` | "Added the target #releases" or "Deleted the target #releases" |
        | `alert_target.resent` | "Sent 3 messages to #releases again", "Sent 1 message to #releases again" |
        | `alert_target.updated` | "Turned off the target #releases", "Turned on the target #releases", "Changed what #releases sends". A row that did both reads "Turned off the target #releases and changed what it sends". |

    *   **Filter.** There is one: `?target=<release id>`, reached from a release's "View all". It shows as a chip above
        the table: "Release `01JG8Q2M…`" with a 12 px `x` (`aria-label="Clear filter"`). The API is
        `GET /v1/dash/audit?target=`.
    *   **More rows:** a `Load older` button (secondary), centred, 16 px below the table. It uses the `before` cursor.
    *   **Phone:** each row is a card: the sentence in 13/20 500 and the time on line 1; who and the target on line 2
        in 12/16 muted.
*   **Deployment** (every member reads it; PR 8). A Panel with a definition list, as the release page's Details:

    | Term | Value |
    |------|-------|
    | Name | The deployment's name. From PR 13, owners get a `Rename…` ghost button at the right of the row. |
    | Console | The host in mono, with the copy button |
    | Console version | `0.5.0` in mono, then "schema 9" in muted |
    | Device Worker version | `0.5.0` in mono, then "schema 9" in muted. On Docker: "Same process as the console". |
    | Last successful check run | "10:42 (14 min. ago)", or "Never" |
    | Releases not checked | Shown only when `skipped` is above 0: "12. Checks cover the newest 100 enabled releases, and a regression check needs a release's previous release among them. A run that finds too many stats rows to read at once skips the oldest releases too." |

    *   **On a phone** each row stacks: the term in 12/16 muted above its value, 12 px between rows.
    *   **States.** Each is a 12 px state icon before the value, never a tinted row:
        *   the device Worker is behind: a critical triangle, the value, and below it in 12/16 muted "Behind the
            console. Run" and the CommandChip `torq deploy`;
        *   checks are over 60 minutes late: a warning triangle before the time.
    *   **Rename** (dialog; owner, PR 13): field "Name", help "Shown in the console and in notifications.",
        `Save name`. It calls `PATCH /v1/dash/settings`. The page reads only `GET /v1/dash/me`, which is viewer-level,
        so every member can open it.

**Sign-in, claim and invite.**

*   **The page** uses the page fill. Column rules run its full height, 400 px apart, and are the card's sides. Hairlines
    cross the page at the card's top and bottom, and the rules run down into the dither strip at the foot. The dither
    is one non-repeating 1,280 px strip, at most 30% accent, with no solid base; in dark it uses `#2c4276` and
    `#5b8cff` at half the density.
*   **The card** is 400 px wide, with the surface fill, no radius and no border of its own, and 32 px padding. Its top
    is at 22vh. A spark sits at each of the four crossings. Under 640 px there are no rules and no sparks, and the card is a Panel: 1 px rule, radius 10, 16 px side
    margins.
*   **Inside the card,** top to bottom:
    1.  the full logo, 24 px high;
    2.  24 px below, the heading in Hedvig 28/32;
    3.  8 px below, the host in mono 13 muted;
    4.  24 px below, the button, 44 px high and full width.

| Card | Heading | Body and fields | Button | Foot (12/16 muted) |
|------|---------|-----------------|--------|--------------------|
| Sign in | "Sign in" | — | `Sign in with a passkey` | "No account? Ask an owner for an invite link." |
| Claim | "Claim this deployment" | "Your name" | `Create a passkey` | "This link works once and expires 15 minutes after it was made." |
| Invite | "Join this deployment" | "Sam invited you as a releaser.", then "Your name" | `Create a passkey` | — |
| Recover | "Recover this deployment" | "You become an owner. Owners without a passkey are removed.", then "Your name" | `Create a passkey` | "This link works once and expires 15 minutes after it was made." |

*   **Vertical rhythm inside the card:** the logo; 24; the heading; 8; the host; 24; the invite sentence (14/20),
    where there is one; 16; the field; 24; the button; 16; the foot.
*   **"Your name".** The label (12/16 500), then an input 44 px high at every pointer type, so it matches the button.
    `autocomplete="name"`, `autocapitalize="words"`, focused on load, at most 60 characters. The button stays
    enabled. Pressing it with an empty name shows "Enter your name." under the field and moves focus there.
*   **Errors** appear inline above the button, in the critical tint:
    *   "Passkey sign-in was cancelled. Try again."
    *   "This browser doesn't support passkeys."
*   **A dead link.** The page checks the token on load (`…/options`). The server answers 404 for an unknown, used or
    expired token and can't say which, so one sentence covers all three. The card keeps its heading and host. The
    field and button are replaced by the critical-tinted row and one secondary button, `Go to sign in` (44 px, full
    width).
    *   Claim: "This link has expired or was already used. Run `torq console claim` again."
    *   Recover: "This link has expired or was already used. Run `torq console recover` again."
    *   Invite: "This invite has expired or was already used. Ask an owner for a new one."
    *   A claim when an owner exists (409): "This deployment already has an owner. Sign in, or run
        `torq console recover` if the owner lost their passkey."
*   **Already signed in** on an invite link: the body reads "You're signed in as Chakra.", and the button is
    `Go to projects`.
*   **While waiting,** the button reads "Waiting for your passkey…".
*   **Afterwards.** The page goes to `/`, with a plain toast: "You own this deployment." or "Joined as a releaser."
*   **Phone:** the Panel rule above. The card's top is at 48 px, so the field and the button stay above the keyboard.

**Empty, error, 404, loading.**

*   **Empty inside a Panel:** centred, with 48 24 padding. A 20 px icon in subtle, a title in 14/20 600, one line in
    13/20 muted (at most 44ch), and a CommandChip or a button where one applies.

| Place | Title | Line |
|-------|-------|------|
| Projects | "No projects yet" | "A project appears when its first release is published." `torq publish` |
| Channel | "No releases yet" | "Publish one from your project folder." `torq publish` |
| Inbox, Open | "Nothing open" | "Alerts, reminders and feedback reports appear here." |
| Any filter | "No items match" | `Clear filters` |
| Inbox, an item that doesn't exist | "No such item" | "The link may be old, or it may belong to another deployment." |
| Channel, binaries | "No binaries seen yet" | "A build appears when you register it with torq binaries register, or when it first launches." |
| Settings → Audit | "Nothing logged yet" | "Changes to releases, members and settings appear here." |
| Settings → Audit, filtered to a release | "Nothing logged for this release" | "Changes to it appear here." |
| Chart | "No data in this range" | — |
| Tokens | "No tokens yet" | `Create token…` |
| Announcements | "No announcements" | `New announcement…` |
| Announcements, `Ended` with none | "No items match" | `Clear filters` |
| Feedback, off for every project (owner) | "Feedback is off" | "Turn it on for a project, then call `Torq.sendFeedback()` in the app." and the button `Open project settings` (secondary) |
| Feedback, off for every project (others) | "Feedback is off" | "An owner can turn it on in Settings." |
| Feedback, on, no reports | "No reports yet" | "Reports appear when app users send feedback from the app." |
| Feedback, `Resolved` with none | "No items match" | `Clear filters` |
| Notifications | "No targets yet" | "Until you add one, alerts only show in the inbox." and `Add target…` |

*   **An error inside a Panel** has the same layout with a critical triangle: "Couldn't load releases.", the API's
    `message` in muted, and `Try again` (secondary).
*   **A failed refresh** keeps the data and adds one inline row per page, not per panel.
    *   A Panel 40 px high, padding 0 8 0 16, with "Couldn't refresh. Showing data from 10:42." in 13/20 and `Retry`
        (secondary, 28 px) on the right. No icon and no tint: the data on screen is still good.
    *   It sits between the page header and the first panel, with the usual 16 px after it. On the inbox it sits above
        the split Panel, and the Panel's height loses the same 56 px.
    *   If the member has scrolled past that point, the scroll position moves by the row's height plus 16 px (56 px,
        or 72 px on a phone) at the same moment, so nothing under their pointer moves.
    *   `Retry` reads "Retrying…" in flight. On success the row leaves and the scroll position is corrected the same
        way.
    *   It is announced once through the live region. A second failed refresh updates nothing but the time.
    *   **Phone:** the same row. The text wraps to two lines (56 px) and `Retry` is 44 px.
*   **Offline:** the neutral banner (Alert, banner), 40 px high, with a 16 px `wifi-off` icon: "You're offline.
    Showing data from 10:42." It has no link and `role="status"`.
    *   It sits directly under the top bar. While it shows, it replaces the checks banner: the console can't know the
        checks' state, and one banner is enough.
    *   Every control that writes is `aria-disabled`, with the tooltip "You're offline." Reading, navigation to
        cached views, theme and the menus keep working.
    *   A dialog that was already open keeps its confirm button. A press fails in the dialog's own way: "Couldn't
        pause. You're offline." and `Try again`.
    *   When the connection returns, the banner leaves, the queries refetch, and nothing is announced.
    *   The time is the oldest fetch time among the data on screen.
*   **403:** an empty-state Panel in the Settings content column, with the section list (or the phone's select) still
    in place: a 20 px `lock` icon in subtle, the title "Your role can't open this." and the line "Owners can." No
    button: the section list is the way out. It only happens in Settings, for an owner-only address a viewer or
    releaser opened.
*   **404, full page:** "Nothing at this address" in Hedvig 28/32, the requested path in mono 13 muted below it, then
    "The link may be old, or it may belong to
    another deployment." in 14/20 muted, then `Go to projects` (primary).
*   **Skeletons** copy the final layout's boxes.
    *   Table rows have 12 px bars at 40%, 60% and 30% widths, five rows deep.
    *   Stat tiles have a 28 px block.
    *   Charts have their plot rectangle with the hatch, and no fake line.
    *   They appear after 200 ms, have `aria-busy` on the region, and crossfade to content over 180 ms.
*   **A real page while loading.** The rules above stand: strip fill with the hatch at 50%, radius 4, no shimmer. A
    real page adds these:
    1.  **Static words are never skeletons.** Titles, labels, column headers, the range toggle and anything the URL
        already holds render at once. On the release page that means "Release" and the id (from the URL), the trail,
        the four tile labels, "Activity", the toggle, the four chart titles, "Failure reasons", "Audit", "Details"
        and the Details terms.
    2.  **One box per value,** at the value's final size and place:

        | Region | Skeleton |
        |--------|----------|
        | State badge | 22 × 120, radius 4 |
        | "Published…" line | a 12 px bar, 240 px wide, centred in the 20 px line |
        | Header actions | nothing. They are right-aligned, so their arrival moves nothing. |
        | Alert strip | a 44 px block whenever the cached release has an `openAlert` (a field on the release response) (the member came from the inbox, Projects or the channel table). With nothing cached it isn't reserved: the strip then arrives with the top region. |
        | Each tile | a 28 × 72 block centred in the 32 px number line, and a 12 px bar, 120 px wide, in the fact line. The tile keeps its 116 px minimum. |
        | Each chart | the 16 px event lane left empty, then the plot rectangle (180 px high, between the 40 px y gutter and the right edge) with the hatch. No axis text and no fake line. |
        | Failure reasons | two 28 px rows with 12 px bars at 40% and 30% |
        | Audit | three 36 px rows with 12 px bars at 40%, 60% and 30% |
        | Details values | 12 px bars, 96 px wide |
        | Phone ActionBar | the bar itself, with a 48 px strip-filled block where the button will be |

    3.  **Regions reveal from the top down.** A region doesn't swap to content before every region above it has, so
        content that is already painted is never pushed. The release page has three regions: the top (header, alert
        strip and tiles, which wait for the release and its open items together), the charts, and the rest.
    4.  **Inbox:** five 64 px rows, each with a 12 px bar at 60% on line 1 and at 30% on line 2. The detail pane shows
        a 22 × 64 badge block, a 16 px bar at 50%, a 12 px bar at 30%, and then nothing until the item loads.
    5.  The swap itself is under Motion (Loading to loaded).

#### Numbers

*   **Formats.** Strings are English. Numbers and dates follow the browser's locale through `Intl`. Measured rates
    (adoption, failure rate) have one decimal. Rollout percentages are whole numbers, as stored. An empty value is "—"
    in subtle. Text uses the minus sign (U+2212), the en dash (U+2013) and the ellipsis (U+2026), and a non-breaking
    space between a number and its unit or word ("14 days").
*   **Tables.**
    *   Numbers and their headers are right-aligned. Text, ids, badges and times are left-aligned.
    *   Every number that can change sits in a `.num` element with a reserved `min-width` in `ch`.
    *   There are no zebra stripes.
    *   The header has no fill: a 1 px bottom rule and 12/16 500 muted text. It is sticky below the top bar and gains
        its shadow once the body scrolls under it (a sentinel and an
        `IntersectionObserver`).
    *   Rows are 40 px high, or 44 under coarse pointers, with cells padded 0 12 (16 at the ends). There is no rule
        after the last row.
    *   The table's radius is 10, with overflow clipped.
*   **Failure rate: `6.1% (4.3–8.5)`.**
    *   The rate is foreground 400. The 95% Wilson interval is the same size in subtle, using `case`, with an en dash,
        no spaces, and no repeated %. That is f/n, then `lower`–`upper` from the shared maths, the numbers the checks
        use.
    *   In tables the cell is a two-column grid (`6ch`, then `11ch`, 6 px apart). Rates are right-aligned so they line
        up, and intervals are left-aligned so they share an edge.
    *   `aria-label` and `title` read "6.1%, 95% interval 4.3 to 8.5, 31 of 508".
    *   Adoption has no interval, because it isn't a sample.
*   **Small samples.** When n < 20, the cell shows the counts, `3 of 11`, across both columns, in foreground, with
    "Small sample" in its label. An early failure is the signal people need most.
*   **Over the threshold.** A rate whose release has an open `failure_rate` item shows the Alert badge beside it.
*   **New releases.** A release published after the estimate day (D18) has no adoption or device count yet. Its cells
    read "No count yet", and its dialogs say "This release is newer than 3 Dec (UTC), so there is no count yet."
*   **Times.** Times under 7 days old are relative: `Intl.RelativeTimeFormat('en', { style: 'short' })`, such as
    "2 hr. ago", re-rendered every minute. Older times show a date ("3 Dec"), with the year when it isn't this year.
    A tooltip and `<time datetime>` give the full time, local and UTC.
*   **Ids.**
    *   Ids show eight characters and "…" in mono. In tables the id is a link in foreground.
    *   A 12 px copy button appears on row hover and on focus, and always on touch. It copies the full id; clicking
        the id itself navigates.
    *   It is on the release id in the channel table, in each Projects row and in Settings → Audit, and on the
        framework id in the Binaries table. It is reachable by keyboard while hidden, and its label names the id
        ("Copy release id 01JG8Q2M…"). Copying shows a check for 1.2 s and the "Copied" toast, as every copy
        button does. A Projects row is one link, and a button can't sit inside a link, so the button is a sibling
        laid over the release column on the row's own grid.
    *   `user-select: all`.
*   **No animated counting.** A changed number changes in place.

#### Charts

*   **Library.** uPlot (D16), wrapped by one `Chart` component that applies every rule here, so no screen styles a
    chart itself.
    *   The console doesn't import `uPlot.min.css`, which has its own colours.
    *   `Chart` reads the tokens with `getComputedStyle`, since a canvas can't read CSS variables. It redraws when the
        theme, `devicePixelRatio` or size changes (`ResizeObserver`), and when `(forced-colors: active)` matches. In
        forced-colours mode every series is drawn in `CanvasText`, each with its own dash pattern.
*   **Axes and time.**
    *   One y-axis per chart, starting at 0. Two measures go in two charts that share the x-axis and the crosshair.
    *   Days are UTC. Ranges are 7, 14, 30 and 90 days, kept in the URL. A page opens on 14, to match
        `torq insights`, and so does the server when `days` is missing; it accepts up to 90.
*   **Marks.**
    *   Lines are 1.5 px with round joins. A single series has an 8% area fill; several series have none.
    *   The last point has a 3 px dot with a 2 px surface ring.
    *   There are at most four horizontal gridlines, 1 px in the chart-grid colour, plus a 1 px baseline in
        rule-strong. There is no frame and no tick marks.
*   **Labels.** Axis labels are 11/16 Inter `.num` in the axis colour.
    *   The y labels are right-aligned in a 40 px gutter.
    *   The x labels read "28 Nov", at most six of them, in equal steps counted back from the newest day, which is
        always labelled (14 days: every third day; 7 days: every other day, which also labels the first). Equal gaps
        matter more than labelling the oldest day: 14, 30 and 90 days have 13, 29 and 89 gaps, which no count splits
        evenly. "UTC" appears once, at the right end of the x-axis.
*   **Crosshair and tooltip.**
    *   The crosshair is a 1 px vertical line in rule-strong, with a 3.5 px dot on each series and a 2 px surface ring.
        It is synced across the four release charts. The nearest point within 24 px is picked, and on touch a tap
        pins it.
    *   The tooltip is raised, with the menu shadow, radius 8, padding 8 10 and a min width of 160. It sits 12 px from
        the pointer, flips at the edges, and doesn't animate.
    *   Its contents: the date in 12/16 muted ("Tue 2 Dec (UTC)"); a row per series with an 8 px swatch (radius 2), the
        label in 12/16, and the value right-aligned in 13/20 500 `.num`; and "n = 1,204" in subtle.
*   **Still arriving.** Today and yesterday (UTC) are drawn dashed 4-3 over a hatched band of full plot height,
    labelled "Still arriving" in 11/16 muted at its top left. When the band is narrower than the label, the label
    moves to the list below the plot as a hatch swatch, "Still arriving" and the dates.
*   **Events.** Changes to a release, and its alerts, are marked on the day they happened, on the four release
    charts and on Adoption by release. They come from `events` in the chart's own response.
    *   **The lane.** A 16 px lane sits above the plot and is always reserved, so a range with no events has the same
        height. The plot keeps its 180 px (280 and 200 on the adoption chart). Each mark is a 12 px glyph in the
        lane, centred on its UTC day, with its centre 10 px above the top gridline. A 1 px guide in the chart-grid
        colour runs from 2 px under the glyph to the baseline, and turns rule-strong while its mark is hovered or
        focused. Nothing is drawn on a series: no glyph, dot or label sits on the data or inside the plot.
    *   **Glyphs** are the state badges' icons in their icon colours (12 px, stroke 1.75), so they are state icons and
        add no colour. "Release published" is not marked, and neither are reminders or reports.

        | Event | Audit action | Glyph | Colour |
        |-------|--------------|-------|--------|
        | Rollout raised | `release.rollout` | the rollout ring, filled to the new percentage | info |
        | Paused | `release.paused` | `pause` | warning icon |
        | Unpaused | `release.unpaused` | `play` | info icon |
        | Stopped | `release.stopped` | `square` | neutral |
        | Re-enabled | `release.enabled` | `play` | info icon |
        | Rolled back | `release.rollback` | `undo-2` | neutral |
        | Alert opened or reopened | `item.opened` | `triangle-alert` | critical icon |
        | Alert resolved | `item.resolved` | `check` | neutral |

    *   **The day, not the minute.** The data is daily, so a mark sits on its day's point, and the tooltip gives the
        time. A mark on the first or last day keeps its guide on the day and shifts its glyph inward, so it stays
        inside the panel's padding.
    *   **Clusters.** Marks closer than 16 px (24 px on touch) merge into one count chip. At 7 and 14 days that means
        the same day. At 30 and 90 days it can span neighbouring days. The chip is in the Kbd style: 16 px high, min
        width 16, padding 0 4, radius 4, 1 px rule-strong, strip fill, the count in 11/16 500 `.num`. A chip that
        holds an alert opening shows a 12 px critical triangle before its count, 2 px apart, so a cluster never hides
        an alert. It has one guide, on the day of its newest event.
    *   **Tooltip.** There is one tooltip, the chart tooltip, and it gains an events part. The day's tooltip reads: the
        date; the series rows; "n = 1,204" where the value is a rate; then, when the day has events, a 1 px rule with
        6 px above and below, and one row per event. Hovering or focusing a mark moves the crosshair to its day on all
        four charts and shows that day's tooltip, so a mark and its day never show two tooltips.
        *   An event row: the 12 px glyph; the sentence in 12/16 foreground; the time on the right in 12/16 subtle
            `.num` ("14:32", UTC, as the date line says). Under the sentence, in 12/16 muted, who did it: a member's
            name, a token in mono 12, or the check's name ("Failure-rate check"). Rows are 6 px apart.
        *   The sentences are the audit log's (see Settings → Audit): "Rollout 5% → 10%", "Paused at 10%", "Stopped",
            "Rolled back to 01JF8K3P…", "Alert #12 opened" and the rest. On the adoption chart each row starts with
            the release id in mono 12 muted.
        *   At most five event rows show. A sixth line reads "and 3 more" in 12/16 muted. The release's audit log
            (`View all`) has them all. On the adoption chart, Settings → Audit does.
        *   A chip that spans days shows events only: the date line reads "1–3 Dec (UTC)", and each row's time reads
            "2 Dec, 14:32".
        *   The tooltip grows to at most 280 px wide. It keeps the placement rules above, and doesn't animate.
    *   **Keyboard and screen readers.** The marks are real DOM buttons over the canvas, not drawn on it. A lane is
        one tab stop. Left and Right move between its marks, Home and End jump to the ends, and Escape hides the
        tooltip and keeps focus. An alert's mark is a link to its item (`/inbox/:appId/:number`), and Enter opens it.
        Other marks do nothing on Enter. Each mark's `aria-label` is the full sentence: "Rollout 5% to 10%, Sam,
        Wednesday 2 December, 14:32 UTC". A chip reads "3 events, 5 December", and its tooltip is linked with
        `aria-describedby`. On the release page only the first chart's lane (Downloads) is in the tab order. The
        other three lanes show the same marks again, so they are `aria-hidden` and pointer-only.
    *   **Touch.** A mark is not a 44 px target, and doesn't need to be: a tap anywhere in the chart pins the nearest
        day, and a tap in the lane picks the nearest marked day within 22 px before the nearest day. The pinned
        tooltip carries the events part and is at most `calc(100vw - 64px)` wide. Under 640 px the adoption chart's
        list below the plot is unchanged, and events stay in the tooltip.
    *   **Table view.** "Show as table" has an Events column with the sentences, joined by "; ". When
        `eventsTruncated` is true, a caption under the table reads "Older events not shown."
    *   **Forced colours:** glyphs use `CanvasText`, and the guide is a dotted `CanvasText` line.
*   **The failure-rate chart.**
    *   The line is the rate. The Wilson interval is a band in the series colour at 10%.
    *   From PR 15, the threshold is a 1 px line dashed 2-3 in the critical fill. Its label sits in the chart header,
        right-aligned, in 11/16 critical text after a 12 px dashed swatch: "Alert when the lower bound passes 5%". The
        line itself carries no text, so nothing sits on the hatch or the band.
    *   The previous release's failure rate is a 1 px solid line in the Older releases neutral, across the last 14
        days of the plot, under the series. It is a level (its rate over the last 14 days), not a daily series, because
        its daily samples are too small to draw. On a longer range the older days have no line. Its label sits in the chart header, left of the threshold's: a 12 px solid swatch and
        "Previous release 01JF8K3P 0.4%", linking to that release. It is drawn when the previous release has at least
        20 first launches.
        *   The line sits under the series and the band, over the grid. Solid neutral can't be mistaken for the dashed
            red threshold, the dashed "Still arriving" days or the blue series.
        *   The label is 11/16 muted, 16 px from the threshold's key. As on the adoption chart's labels, the id is
            eight characters in Inter with no ellipsis. The whole key is a link.
        *   Its tooltip (hover and focus): "0.4%, 95% interval 0.3 to 0.6, 22 of 5,512, last 14 days". The day tooltip
            is unchanged: the level is not a daily value.
        *   Under 640 px the two keys stack under the chart title, left-aligned, 4 px apart.
        *   Forced colours: a solid `CanvasText` line; the threshold stays dashed.
        *   Table view: a caption under the table: "Previous release 01JF8K3P: 0.4% (0.3–0.6), 22 of 5,512, last 14
            days."
    *   The y maximum is the largest of twice the threshold, 1.2 times the highest rate, the highest upper bound, and
        1.2 times the previous release's rate, capped at four times the threshold. The threshold is the `failure_rate` threshold from `/v1/dash/me`, or 5% while
        `thresholds` is empty. A band above the cap is clipped at
        the top gridline, and the tooltip still states the true bound. A previous-release line above the cap isn't
        drawn, and the key still states the rate.
    *   The crosshair and its dots show on all four release charts at once. The tooltip shows only on the chart under
        the pointer, 12 px to the right of the crosshair (to the left when it would leave the plot), clear of the
        points. "n = 1,204" appears only where the value is a rate.
    *   The last day sits on the plot's right edge, and the "Still arriving" band ends there.
    *   Every member can read the thresholds, through `GET /v1/dash/me` (`thresholds`).
*   **Adoption by release** (on the channel page) is the one chart with several series. It comes from
    `GET /v1/dash/channel-days`, and its events come from the same response.
    *   The three newest releases by `seq` are coloured: slot 1 is the newest. A release keeps its slot whatever range
        is shown.
    *   All older releases add up into "Older releases", a solid neutral line. The embedded bundle is "Store build", a
        dashed 4-3 neutral line.
    *   Each line is labelled at its right end, in 12/16 500 in the series colour, with the latest complete day's value
        (the same number as the table, for example "01JG8Q2M 7.1%"), in a 120 px gutter. Labels are at least 16 px
        apart, moved with a 1 px leader when needed. No legend box. Under 640 px the labels become a list below the
        plot: line swatch, name, value.

| Series | Light | Dark |
|--------|-------|------|
| Slot 1 (newest) | `#1d5cff` | `#5b8cff` |
| Slot 2 | `#0d9298` (teal, hue 200) | `#40b1b7` |
| Slot 3 | `#763584` (plum, hue 320) | `#8b5d96` |
| Older releases (solid) | `#5d6679` | `#9aa3b8` |
| Store build (dashed) | `#8a93a6` | `#737d93` |

The three slots use cool hues only (200° to 330°), so no series looks like a state colour. They were checked with the
dataviz palette validator against the panel surfaces, across every pair rather than only neighbours, because lines
cross:

| Theme | Worst colour-blind ΔE | Worst normal-vision ΔE | Contrast against the surface |
|-------|-----------------------|------------------------|------------------------------|
| Light | 15.7 | 23.0 | every slot ≥ 3:1 |
| Dark | 15.0 | 16.7 | every slot ≥ 3:1 |

The two neutral lines are told apart by their dash and their labels. `scripts/palette.ts` (PR 8) recomputes these
numbers. It simulates the three kinds of colour blindness (Machado 2009), measures the OKLab distance × 100, and fails
below 8 for colour blindness or below 15 for normal vision.

*   **Accessibility.** A chart is `role="img"` with an `aria-label` that summarises it, such as "Failure rate, 14 days,
    latest 6.1%". Each chart has a "Show as table" toggle.

#### Dialogs and changes

Amended by [guarded-rollouts.md](guarded-rollouts.md): the Raise, Unpause, Pause, Stop and Roll back dialogs carry ramp
notes.

Changes that reach devices are confirmed and wait for the server. Inbox changes apply at once and revert if saving
fails. Removing an invite or a notification target can be undone. Changes that affect other people are confirmed.

**Raise rollout.**

*   **Title:** "Raise rollout". **Target line:** `01JG8Q2M… · ios/production`.
*   **The value row.** "50%" in 28/32 500 `.num` on the left. On the right, preset buttons for `25%`, `50%` and `100%`
    (secondary, 28 px high, 12/16 500, 6 px apart). A preset at or below the current value is disabled.
*   **The slider,** 16 px below:
    *   **Track:** 6 px high, radius 3, the track token.
    *   **The locked part,** from 0 to the current value: the track token with the hatch. A 1 × 12 px tick in rule-strong
        marks the current value, with "Current 10%" below it in 11/16 muted.
    *   **The range** from the current value to the choice is accent.
    *   **The thumb** is 20 px, raised fill, 1 px rule-strong, with the menu shadow. Its hit area is 44 px, it has
        `touch-action: none`, and it sinks to 0.97 when pressed.
    *   **Keys:** arrows move 1%, and Page Up and Page Down move 10%.
    *   **Screen readers:** `aria-valuetext`, such as "50%, about 2,300 more devices".
    *   It can't go below the current value, because rollouts only go up. There is no floating tooltip: the large
        value is the readout.
*   **The presets** show the one equal to the value as selected (`aria-pressed`, the selected fill).
*   **An open alert** adds a critical-tinted row above the estimate: "Alert #12 is open: failure rate 6.1% (4.3–8.5)."
*   **The estimate,** 20 px below, in 14/20: "Up to about **2,300** more devices can get this release on their next
    launch." The number is 600. Below it, in 12/16 muted: "Based on active devices on 3 Dec (UTC). Devices send counts
    late, so recent days change." The footer follows 24 px below.
*   **A paused release** gets an info-tinted row: "Takes effect when you unpause."
*   **Footer:** `Cancel` and `Raise to 50%`. The primary is disabled while the value equals the current one. It has a
    fixed width that fits "Raise to 100%", so it never jumps.

**Pause rollout.** An alert dialog on desktop, and a bottom sheet under 640 px.

*   **Title:** "Pause rollout at 10%?" **Target line:** `01JG8Q2M… · ios/production`.
*   **Body** (14/20): "About **412** devices keep it. No new device gets it."
*   **Footnote** (12/16 muted): "Based on active devices on 3 Dec (UTC). Devices send counts late, so recent days
    change."
*   **No count yet:** "This release is newer than 3 Dec (UTC), so there is no count yet. No new device gets it."
*   **Buttons:** `Cancel` and `Pause rollout`. The confirm is blue, not red, and has no warning icon: Pause is the safe
    move.

It stays the fastest action:

1.  **It opens complete.** N is computed in the browser (D18), so there is no skeleton, no typing and no checkbox.
2.  **Focus starts on `Pause rollout`,** so Enter confirms. Stop and Roll back start on Cancel.
3.  **The confirm button doesn't move.** On a phone, `Pause rollout…` sits in the ActionBar. The sheet's confirm
    button is 48 px high, full width, at the bottom above the safe area, where the ActionBar's button was. The second
    tap needs no travel. Cancel is a ghost button above it. Unpause and Raise keep their confirm in the box too. Only
    Stop and Roll back differ (see Stop release).
4.  **The notification link.** Alert notifications carry two links:
    *   "Open alert" goes to `/inbox/:appId/:number`;
    *   "Pause rollout" goes to `/inbox/:appId/:number?confirm=pause`, which opens the item with the confirmation
        already showing.

    Sign-in returns to the same URL. From the notification, it is one tap on the link and one on the button.
5.  **While in flight** the button reads "Pausing…" with a spinner. The sheet can't be dismissed, and it closes when the
    server answers.
6.  **Afterwards** the badge changes, and an 8 s toast says "Paused at 10%." with `Unpause…`.
7.  **On failure** the sheet stays open. A critical row above the buttons says "Couldn't pause. <API message>", and the
    button reads `Try again`.

The confirmation departs from native-feel rule 8 (undo instead of confirm) by the owner's decision.

**Unpause and Re-enable.** Titled "Unpause rollout at 25%?" or "Re-enable release?", with the target line, the D18
estimate, and a primary button naming the action. Both are alert dialogs, 480 px, and bottom sheets under 640 px.

*   **Focus starts on `Cancel`.** Both make more devices get a release. Pause stays the only dialog that starts on
    its confirm button. The confirm button is blue. No typing is asked for.
*   **Unpause rollout.**
    *   **Title:** "Unpause rollout at 10%?" **Target line:** `01JG8Q2M… · ios/production`.
    *   **An open alert** adds the Raise dialog's critical-tinted row above the estimate: "Alert #12 is open: failure
        rate 6.1% (4.3–8.5)."
    *   **Auto-paused** (the open item has `auto_paused_at`) adds one line under that row, 12/16 muted: "The
        failure-rate check paused this 14 min. ago. It won't pause it again." The time is the relative one the console
        uses elsewhere: "just now", "14 min. ago" or "yesterday". After a week it is a date, and a date can't follow
        "this", so the line reads "paused this release on 3 Dec".
    *   **Body** (14/20): "Up to about **169** more devices can get this release on their next launch." Then the
        D18 footnote.
    *   **When N is 0:** "Every device in its rollout already has it. New devices can get it again."
    *   **No count yet:** "This release is newer than 3 Dec (UTC), so there is no count yet. New devices can get it
        again."
    *   **Buttons:** `Cancel` and `Unpause rollout`. In flight: "Unpausing…".
    *   **Afterwards:** the badge changes, and a plain 4 s toast says "Unpaused at 10%." It offers no `Pause…`: the
        page already has the button.
    *   **On failure:** "Couldn't unpause. <API message>" and `Try again`.
    *   **From the toast.** `Unpause…` on the "Paused at 10%." toast closes the toast and opens this dialog.
*   **Re-enable release.**
    *   **Title:** "Re-enable release?" **Target line** as above.
    *   **A line above the body,** 13/20 muted, always: "It goes live at 10%." When the release was paused before it
        was stopped: "It goes live at 10%. Re-enabling also unpauses it."
    *   **Body:** "Up to about **581** devices can get this release again on their next launch." Then the footnote.
    *   **A newer live release exists:** one more line, 12/16 muted: "Devices in `01JH2V7C…`'s rollout get that one
        instead."
    *   **Buttons:** `Cancel` and `Re-enable release`. In flight: "Re-enabling…". Toast: "Re-enabled at 10%."

**Stop release.** 560 px wide.

*   **Title:** "Stop release?", with the target line.
*   **Body:** "About **3,870** devices move off it on their next launch, to `01JF8K3P…` where they are in its rollout,
    otherwise to the bundle in the store build." Then the D18 footnote.
*   **Type-to-confirm,** when N is over 1,000, over half of C, or not known (D18):
    *   The label reads "Type `ios/production` to confirm".
    *   The input is mono 13, with no placeholder, and with `autocapitalize`, `autocorrect` and `spellcheck` off.
        Paste is allowed.
    *   The match is exact after trimming. A 12 px good check appears inside the input on the right when it matches.
    *   Until then, the confirm button is `aria-disabled` with the tooltip "Type ios/production first."
*   **Footer:** `Cancel` (focused first) and `Stop release` (danger-solid). Toast: "Stopped."
*   **On a phone,** the sheet puts `Cancel` at the bottom, in the box where the ActionBar's button was, and
    `Stop release` (the red button) above it. `Stop release…` opens from the `Actions…` sheet or the `…` menu, never
    from the bar's own button, and a stray tap in the bar's box lands on Cancel, not on a red confirm. The ActionBar
    also ignores taps for `--tap-guard` after its button changes (see Release).

**Roll back.** 560 px wide.

*   **Title:** "Roll back". **Target line:** `ios/production · now 01JG8Q2M…`.
*   **Options:** a radio group of three rows. Each row is at least 56 px high (the first has two sub-lines), with a 1 px rule and radius 6, 8 px apart. A
    selected row has an accent border and the selected fill.
*   **Each row** shows a label in 14/20 500 and its N in 12/16 muted:
    *   "Stop the newest release (`01JG8Q2M…`)", with its N (the Stop estimate for that release) and the line
        "Devices on it move to the next release their binary can run.";
    *   "A specific release", which reveals a native select of the enabled releases older than the newest;
    *   "Store build".
*   **Nothing is selected at first.** The button stays disabled until a choice is made, then names it: "Stop
    01JG8Q2M…" (the newest release), "Roll back to 01JF8K3P…" (the chosen release) or "Roll back to the store
    build".
*   Type-to-confirm works as for Stop.
*   **Afterwards,** a toast names what happened: "Stopped 01JG8Q2M….", "Rolled back to 01JF8K3P…." or "Rolled back to
    the store build."
*   On a phone the sheet is laid out as Stop's: `Cancel` in the ActionBar's box, the red confirm above it.
*   **During an experiment** (amended by experiments.md). When the newest enabled release is an arm of a running
    experiment, the first option reads "Stop experiment checkout (v21, v22)" with its N and the line "Stops v21 and v22
    and ends experiment checkout. Their devices go back to v20."; its button is `Stop experiment checkout`, it needs
    typing under the same rule, and it sends End with no winner and `rollback: true` for the experiment, not a `PATCH`.
    "A specific release" and "Store build" add the line "Also ends experiment checkout." for the running experiments
    they will end (an arm newer than the target, or the target's framework id; every one for the store build). The
    toast names what the server's `endedExperiments` reports: "Rolled back to v20. Ended experiment checkout."

**On a phone** every dialog is a sheet. Its buttons stack full width, 12 px apart, with the button that sits in the
ActionBar's box at the bottom. Once a sheet's input has text, only Cancel closes it: dragging, Escape and a
click outside do nothing. The buttons stay above the on-screen keyboard by following `visualViewport`.

| Action | Behaviour |
|--------|-----------|
| Raise, Pause, Unpause, Stop, Re-enable, Roll back | Confirmed as above. Nothing changes on screen until the server answers. A 409 shows the server's message in a toast and reloads the release. |
| Acknowledge, resolve, assign, tag an item | Applies at once and saves in the background. If saving fails, the item reverts and an error toast says what didn't save. Resolve's toast offers Undo (reopen). |
| Revoke an invite; delete a notification target | Leaves the list at once, with an Undo toast. The request is sent when the toast closes, when another undo toast replaces it, when the member leaves the page, or when the page is hidden. If it fails, the row comes back with an error toast. |
| Revoke a token; remove a member; change a role; remove a passkey; erase an install | A dialog with a specific button ("Revoke token", "Remove Sam", "Remove passkey", "Erase install"), because these affect other people or can't be undone |
| Turn feedback on or off for a project; publish an announcement | A dialog that says who is affected, then waits for the server |
| Switch a notification target on or off | Applies at once and saves in the background. If saving fails, the switch goes back and an error toast says what didn't save. |

*   **Forms** check a field when focus leaves it. The message is linked with `aria-describedby`. The submit button
    shows progress in place and can't be pressed twice.
*   **Roles.** A control the member's role can't use stays visible with `aria-disabled`, and its tooltip says why: for
    example, "Releasers and owners can pause a rollout." A 403 says the same. Whole Settings sections are different:
    the list shows only the ones a role can open (Passkeys, Tokens, Audit and Deployment for everyone), and an
    owner-only address shows the 403 panel (D23).

#### Toasts

*   **Library:** shadcn's `sonner`, unstyled, with our classes.
*   **Position.** Bottom left on desktop, 24 px from the edges. Bottom centre on a phone, 12 px above the ActionBar or
    the safe area.
*   **Size and look.** 356 px wide (`calc(100vw - 32px)` on a phone), at least 44 px high, padding 10 12, radius 8,
    raised fill, the menu shadow. Text is 13/20. The action is a ghost button on the right, in link colour, 500.
*   **Kinds.**
    *   A plain toast has no icon, is `role="status"`, and stays 4 s.
    *   A toast with an action (Undo, Unpause) stays 8 s, and is never replaced by one without an action.
    *   An error toast has a 16 px critical triangle and a close button, is `role="alert"`, and stays until dismissed.
    *   All of them stay while hovered or focused.
*   **Stacking.** At most three show, 8 px apart, newest at the bottom, expanded rather than fanned.
*   **Keys.** `Alt+T` focuses the newest toast, and `Cmd/Ctrl+Z` triggers its Undo.
*   **Motion.** Toasts enter with translateY(8 px) and a fade over 180 ms, and leave over 126 ms.
*   **Copy:** "Copied", "Paused at 10%.", "Raised to 50%.", "Resolved #12." with `Undo`, "Invite revoked." with `Undo`,
    "Stopped.", "Rolled back to 01JF8K3P….", "Passkey added." and "Target added.".

#### Motion

*   **Feel: crisp**, as for a tool people use under pressure.
    *   **Durations:** `--dur-fast` 100 ms (press, toggles), `--dur-base` 180 ms (menus, popovers, toasts) and
        `--dur-slow` 260 ms (dialogs, sheets). Exits take 70, 126 and 182 ms.
    *   **Curves:** `--ease-enter` is `cubic-bezier(0.22, 1, 0.36, 1)`, `--ease-exit` is `cubic-bezier(0.4, 0, 1, 1)`
        and `--ease-fade` is `cubic-bezier(0, 0, 0.58, 1)`. There are no springs or overshoot. Whatever answers a tap
        uses `--ease-enter`. `--ease-exit` is only for the thing that leaves. `--ease-fade` is for plain fades:
        crossfades, scrims, and everything under reduced motion. The one exception is a scrim that was following a
        dragged sheet: it finishes on the sheet's own curve, so it doesn't lag the sheet.
    *   **Exit tokens:** `--dur-fast-exit` 70 ms, `--dur-base-exit` 126 ms and `--dur-slow-exit` 182 ms.
    *   **What animates:** only `transform` and `opacity`, as CSS keyframe animations. Radix keeps an element mounted
        for its exit only when the exit is an `animation`.
*   **Press.** Buttons sink to 0.97 over `--dur-fast` and return over `--dur-base`. Rows and cards tint instead.
    Hover effects apply only with `(hover: hover) and (pointer: fine)`.
*   **Dialogs** grow from 0.96 while fading in. **Menus and popovers** grow from 0.95 out of their trigger. Exits are
    animated. Escape and a click outside close them. Focus moves in on open and back to the opener on close, and the
    page behind doesn't scroll.
*   **Sheets.** A bottom sheet rises from the edge with no fade. Only a vertical drag that starts on the handle
    moves it. It follows the finger 1:1, and the scrim fades with it. It closes on a release faster than
    0.5 px/ms, or past 30% of its height; then it leaves with `--ease-enter` over at most 182 ms and never under
    80 ms, shortened so it doesn't start slower than the finger, down to that floor. Otherwise it returns over
    `--dur-base`. Dragged upward it resists, and
    moves at most 16 px. It doesn't drag while an action is in flight. The phone menu is a sheet from the right
    and has no drag.
*   **Page changes.** Tabs, filters, ranges and routes crossfade over `--dur-base` with `--ease-fade`, through the
    View Transitions API where the browser has it. The top bar doesn't take part. Under 1,024 px, opening an
    inbox item also moves the new page in by 16 px from the right, and going back from the left. Navigating from
    the keyboard is instant, and so is a Back the browser already animated. No list staggers in, and no data
    waits for an animation.
*   **Reduced motion.** Everything that moves becomes a fade, in over `--dur-base` and out over 126 ms, with
    `--ease-fade`. Press feedback becomes a tint. A dragged sheet still follows the finger, then fades out or
    returns at once. The spinner keeps turning.
*   **Loading to loaded.** A skeleton and its content share one grid cell and crossfade over `--dur-base`; only
    opacity changes. Regions swap from the top of the page down, so painted content is never pushed. Content that
    arrives within the 200 ms skeleton delay appears with no fade.
*   **After a change.** When a dialog or sheet closes on success, the new state shows in place in the same frame,
    and the toast enters as the exit ends. If the button that opened it no longer exists, focus moves to the
    page's heading.
*   **Themes.** Changing the theme doesn't animate: transitions are switched off for one frame.

**Motion tokens.** The tone is crisp: the console is used under pressure, sometimes at night on a phone, and its
hero move is "two taps to paused". Motion's only jobs are to answer the finger at once and to show where a thing came
from. Short durations, no springs, no overshoot, and nothing moves unless someone caused it. All are CSS custom
properties in `tokens.css`. `src/motion.generated.ts` (made by `scripts/tokens-ts.ts`) carries the ones TypeScript
needs.

```css
:root {
  /* Durations */
  --dur-fast: 100ms;        /* press, toggles */
  --dur-base: 180ms;        /* menus, popovers, toasts, crossfades */
  --dur-slow: 260ms;        /* dialogs, sheets */
  --dur-spin: 700ms;        /* the spinner, linear */

  /* Exits: 70% of the enter */
  --dur-fast-exit: 70ms;
  --dur-base-exit: 126ms;
  --dur-slow-exit: 182ms;

  /* Curves */
  --ease-enter: cubic-bezier(0.22, 1, 0.36, 1);   /* fast start, soft landing */
  --ease-exit: cubic-bezier(0.4, 0, 1, 1);        /* for things that leave */
  --ease-fade: cubic-bezier(0, 0, 0.58, 1);       /* plain fades */

  /* Amounts */
  --press-scale: 0.97;
  --dialog-from: 0.96;
  --menu-from: 0.95;
  --toast-rise: 8px;
  --page-shift: 16px;

  /* Sheet drag (read by JS) */
  --sheet-dismiss-distance: 0.3;   /* share of the sheet's height */
  --sheet-dismiss-speed: 0.5;      /* px per ms */
  --sheet-overdrag: 16px;          /* the most it follows an upward drag */

  /* Timers (read by JS) */
  --skeleton-delay: 200ms;
  --toast-life: 4000ms;
  --toast-life-action: 8000ms;
  --tap-guard: 400ms;
}
```

*   **The rule about ease-in.** Whatever answers a tap starts fast: it uses `--ease-enter`. That covers the press, the
    dialog or sheet that opens, the toast that arrives and the page that comes in. `--ease-exit` accelerates, so it
    is used only on the thing that is leaving, which is never the answer. `ease-in`, `ease` and `linear` appear
    nowhere except the spinner.
*   **Each move:**

    | Move | Enter | Exit |
    |------|-------|------|
    | **Press** (buttons, the slider thumb) | `scale(var(--press-scale))` over `--dur-fast`, `--ease-enter`, on pointer down | back to 1 over `--dur-base`, `--ease-enter` |
    | **Press** (rows, cards, menu items) | the hover or selected tint, at once | at once |
    | **Dialog** | opacity 0 → 1 and scale `--dialog-from` → 1, `--dur-slow`, `--ease-enter`. The scrim fades in over `--dur-slow`, `--ease-fade`. | opacity → 0 and scale → `--dialog-from`, `--dur-slow-exit`, `--ease-exit`. The scrim fades over the same time. |
    | **Bottom sheet** | `translateY(100%)` → 0, `--dur-slow`, `--ease-enter`. No fade: it is a solid thing arriving. The scrim fades in. | → `translateY(100%)`, `--dur-slow-exit`, `--ease-exit` |
    | **Phone menu sheet** (right) | `translateX(100%)` → 0, `--dur-slow`, `--ease-enter` | → `translateX(100%)`, `--dur-slow-exit`, `--ease-exit` |
    | **Menu, popover** | opacity and scale `--menu-from` → 1 from the trigger's corner, `--dur-base`, `--ease-enter` | opacity → 0 only, `--dur-base-exit`, `--ease-exit` |
    | **Toast** | opacity 0 → 1 and `translateY(var(--toast-rise))` → 0, `--dur-base`, `--ease-enter` | opacity → 0 and `translateY(var(--toast-rise))`, `--dur-base-exit`, `--ease-exit`. The toasts above it close the gap over `--dur-base`, `--ease-enter`. |
    | **Tabs, filters, ranges** | a crossfade over `--dur-base`, `--ease-fade` | — |
    | **Page change** | the old content fades out over `--dur-base-exit`; the new fades in over `--dur-base`, `--ease-fade`. The top bar is its own layer and doesn't fade. | — |
    | **Drill-in under 1,024 px** (inbox list → item, and back) | as a page change, and the new content also moves in from `translateX(var(--page-shift))`, `--ease-enter`. Going back, from the negative. | — |
    | **Tooltips, chart tooltips, the crosshair, hover colours, numbers, badges, the theme** | no motion | no motion |

*   **Page changes, the details.** They use the View Transitions API where the browser has it, and are instant
    elsewhere. Navigating from the keyboard is instant. A Back or Forward that the browser already animated (the iOS
    edge swipe; `hasUAVisualTransition` on the event) gets no second animation. No transition waits for data: the
    new page comes in with its skeletons or its cached content.
*   **Drag to dismiss, on the bottom sheet.** The rule above stands: only a vertical drag that starts on the handle
    moves the sheet, and it closes on a release faster than 0.5 px/ms or past 30% of its height. The rest:
    *   **Following.** While dragging, the sheet's `translateY` equals the finger's travel, 1:1, with no transition.
        The scrim's opacity is 1 minus the share dragged.
    *   **Upward.** Past its resting place the sheet resists: it moves `16 × (1 − 1 / (1 + d / 48))` px for an upward
        drag of d px, so never more than 16 px. The sheet's fill extends 16 px below the screen so no gap shows.
    *   **Letting go, to close:** only while the finger isn't moving up (a release past 30% while moving upward
        stays). `translateY` goes to 100% with `--ease-enter`, over `--dur-slow-exit` or
        `4.5 × remaining ÷ speed` ms, whichever is shorter, and never under 80 ms. At that floor it can start slower
        than the finger. Above it, `--ease-enter` starts at 4.5 times its average speed, so the sheet doesn't start
        slower than the finger was moving. There is no spring.
    *   **Letting go, to stay:** back to 0 over `--dur-base`, `--ease-enter`.
    *   **When it doesn't drag.** While an action is in flight, and once the sheet's input has text, the handle is
        drawn in the track colour and a drag does nothing.
    *   **Pointer rules:** `touch-action: none` on the handle's 24 px hit area, pointer capture on down, and a drag is
        cancelled by `pointercancel`.
*   **Reduced motion, the details.** With `prefers-reduced-motion: reduce`:
    *   Everything that travels or scales becomes a fade: in over `--dur-base` with `--ease-fade`, out over
        `--dur-base-exit`. That covers dialogs, both sheets, menus, toasts, page changes and the drill-in.
    *   Press feedback becomes a tint (the pressed token on primary buttons, the hover token elsewhere). Nothing
        scales.
    *   A dragged sheet still follows the finger, because that is the finger's own movement. On release it doesn't
        travel: it fades out where it is, or returns to rest at once.
    *   Toasts above a leaving toast move to their new place at once. The skeleton swap keeps its fade.
    *   The spinner keeps turning. It is the only sign that a request is in flight, and it is 14 px.
    *   An open dialog's keyframes animate `opacity` and not `transform` (the test under Checking the design).
*   **Skeleton to content without layout shift.**
    1.  **Reserve first.** Every region has its final size before data arrives: tiles 116 px minimum, plots 180 px,
        table rows 40 or 44 px, the badge column's fixed width, `.num` cells with their `min-width` in `ch`, a
        screenshot's aspect ratio. Fonts swap onto metric-matched fallbacks ("Inter Fallback").
    2.  **One cell, two layers.** A region is a grid with one cell. The skeleton and the content both sit in it
        (`grid-area: 1 / 1`). The skeleton is `aria-hidden`, and the region has `aria-busy` until the swap.
    3.  **The swap.** When the data arrives, the content is mounted at opacity 0 and the two layers crossfade over
        `--dur-base` with `--ease-fade`: the skeleton to 0, the content to 1. Only opacity changes. Then the
        skeleton is removed.
    4.  **Under 200 ms, no skeleton.** If the data arrives before `--skeleton-delay`, the content appears at once,
        with no fade. Cached data always appears at once.
    5.  **Top down.** A region swaps only after every region above it has, so painted content is never pushed. Where a
        region's height depends on data (the alert strip), it belongs to the first region and arrives in the same
        frame as everything around it. Regions below the top region show their skeletons only after the top region has
        swapped.
    6.  **Nothing waits.** There is no minimum time on screen for a skeleton, and no stagger.
    7.  **After the first load** nothing uses skeletons. A refresh changes numbers in place. A button in flight keeps
        its width: its `min-width` is the wider of its two labels ("Pause rollout", "Pausing…"), measured once.

#### Words on screen

Amended by [binary-registration.md](binary-registration.md): the empty-state line and the two audit sentences.

*   **Style.** Sentence case everywhere. Verbs on buttons. No exclamation marks, no "Oops", no eyebrow labels, no
    decorative icons or badges, and no subtitle that repeats its heading.
*   **Dots** (` · `) join at most three facts about one thing, such as a target line or "Opened 14 min. ago ·
    Unassigned". They never replace a table or a list.
*   **Empty states** say what's missing and the command that fills it.
*   **Errors** say what happened and what to do, using the API's own `message`. A lost session goes back to sign-in
    and returns afterwards.
*   **Strings** live in `src/copy.ts`, to review against the Terms table and to translate later. v1 is English only.

#### Layout and devices

*   **Breakpoints:** 640 px and 1,024 px. Content is at most 1,280 px wide, with 16 px side margins on a phone and 24 px
    on wider screens.
*   **Under 640 px:** tables become cards, dialogs become sheets, and the top bar folds into a menu. The inbox list and
    an item are two screens.
*   **From 1,024 px:** the inbox splits, and a release shows its charts two to a row.
*   **Zoom.** The console reflows at 320 CSS px (400% zoom) without sideways scrolling, except inside tables and
    charts, which scroll in their own box.
*   **Touch.** "Touch" means `(pointer: coarse)`. There, targets are at least 44 px, controls are 44 px high, and inputs
    use 16 px text.

#### Accessibility

*   **Target:** WCAG 2.2 AA.
*   **Structure.** Landmarks, and a "Skip to content" link that is first in the tab order. It appears on focus at
    8/8 px as a primary button.
*   **Focus.** The 2 px focus ring shows only with `:focus-visible`, so a mouse click never leaves one. On the primary
    button it gets a 2 px gap in the page colour (`box-shadow: 0 0 0 2px var(--background)`), so blue never touches
    blue.
*   **Keyboard.** Every action works from the keyboard. Disabled controls stay in the tab order with their reason.
*   **Screen readers.** Toasts and refresh errors are announced through live regions. Each page sets its `<title>`
    (for example "01JG8Q2M… · ios/production · Torq", with the release id cut to 8 characters) and moves focus to its heading on navigation.
*   **Contrast and colour modes.**
    *   No text is greyed out with `opacity`. Disabled and muted are colour tokens, so their contrast is known.
    *   `prefers-contrast: more`: rules use the control-border colour, subtle text becomes muted, and badge borders
        take the text colour.
    *   `forced-colors: active`: badges keep their icons and borders, focus uses `Highlight`, the hatch becomes a
        dashed `CanvasText` border, and meters use `forced-color-adjust: none` with system colours.

#### Platform details

Each of these is checked in review:

1.  `color-scheme` is set to the active theme, so native selects, scrollbars and date inputs match it.
2.  `<meta name="theme-color">` is `#f5f7fb` or `#0b1020`, and updates when the theme changes.
3.  Scrollbars:
    *   `scrollbar-width: thin`, with `scrollbar-color` set to rule-strong on a transparent track;
    *   `scrollbar-gutter: stable` on the page and in the inbox panes.
4.  Selection uses its token. White text stays readable on a pressed primary button.
5.  Icons sit on the optical centre of their text: `vertical-align: -0.125em` inline, and translateY(0.5 px) beside
    13 px button text.
6.  Tap highlight and double-tap zoom are off:
    *   `-webkit-tap-highlight-color: transparent`, because press feedback is our own;
    *   `touch-action: manipulation` on controls.
7.  Overscroll is contained:
    *   `overscroll-behavior-y: none` on `body`;
    *   `contain` on sheets, menus and inbox panes.
8.  Safe areas and viewport height:
    *   `viewport-fit=cover`;
    *   the top bar, ActionBar, sheets and toasts pad with `env(safe-area-inset-*)`;
    *   heights use `dvh`, never `vh`.
9.  Links are underlined on hover only, with a 3 px offset and a 1 px thickness.
10. Truncated text always has the full value in a `title` or a tooltip.
11. Under `prefers-reduced-transparency` the top bar's blur becomes a solid fill.
12. Print:
    *   it hides the top bar, actions and toasts, and prints on white;
    *   chart table views are shown, and links print their URL;
    *   pages are A4 with 16 mm margins.
13. The document title leads with the open count while an alert is open: "(3) Inbox · Torq".
14. The favicon:
    *   there are two versions, the wheel, and the wheel with a 6 px critical dot at its top right (on a 16 px icon);
    *   they swap while any alert is open: the open inbox count has an alert in it, as the document title's does;
    *   both are SVG, with a 32 px PNG fallback each (`icon.svg`, `icon-alert.svg`, `icon-32.png`, `icon-alert-32.png`);
    *   `icon.svg` is the docs site's favicon unchanged, and `icon-alert.svg` is that file with one `<circle>` added in
        `--tq-crit-fill`. `scripts/favicon.ts` writes both, and `bun run test` fails when they are out of date. The PNGs
        are drawn from the SVGs by `scripts/favicon.ts --png`, never by hand.
15. The theme is applied before the first paint, so the page never flashes the wrong theme:
    *   an inline script applies it;
    *   a Vite plugin hashes that script into the CSP in `_headers`, and the Docker server sends the same header.
16. Feedback screenshots:
    *   they reserve their aspect ratio and show the strip fill until loaded;
    *   they load with `loading="lazy"` and `decoding="async"`.

#### Performance

*   **JavaScript.** The first screen loads at most 250 KB of gzipped JavaScript.
    *   `scripts/budget.ts` reads `dist/.vite/manifest.json`. For each of `/sign-in`, `/` and `/r/:releaseId`, it adds
        the gzip (level 9) size of the entry chunk and every static import, recursively, without dynamic imports.
    *   Charts, Settings, the inbox and the quiet-screen fonts load on demand.
    *   A rough count: React about 60 KB, TanStack Router 30, TanStack Query 13, the Radix packages behind the shadcn
        components 55 to 65, sonner 10, and uPlot 20 (50 minified).
    *   If PR 8 measures over budget, `sonner` is replaced by an in-house live region first.
*   **Fonts.** Ceilings of 124 KB in all and 72 KB for the preloaded files, also checked by `budget.ts`.
*   **Data.** Query data stays fresh for 30 s, so moving between views doesn't refetch.

#### Checking the design

*   **Mockups.** PR 1 carries static mockups of the key screens in `docs/designs/dashboard-mockups/`, light and dark,
    at 1,280 px and 375 px. They follow this section and are the visual reference for PRs 8, 12, 13, 15, 16, 21, 22
    and 24. Where a mockup and this text disagree, this text wins, and the mockup is fixed in the same PR.
    *   **Pages the mockups gain.** Each is a file `build.mjs` generates and `screens.json` lists:

        | Page | Shows |
        |------|-------|
        | `project` | One project |
        | `feedback`, `feedback-off`, `erase` | Feedback with a report open (split), Feedback off for every project, and the Erase dialog |
        | `announcements`, `announcement-new`, `announcement-publish` | The list, the form with its preview, and the Publish dialog |
        | `settings-projects`, `settings-notifications`, `settings-checks`, `settings-feedback`, `settings-passkeys`, `settings-tokens`, `settings-token-created`, `settings-audit`, `settings-deployment`, `settings-403` | Every Settings section, the token-created dialog, and the 403 panel |
        | `claim`, `invite`, `invite-expired` | The quiet cards, including a recovery link and a dead link |
        | `account-menu`, `switcher`, `shortcuts`, `phone-menu` | The account menu open on the release page, the switcher open, the shortcuts overlay, and the phone menu (375 px only) |
        | `unpause`, `reenable` | Each on its release page (paused, stopped) at 1,280 px and as a sheet at 375 px |
        | `release-loading`, `inbox-loading` | A real page while loading, both themes, both widths |
        | `release-offline`, `release-stale` | Offline, and a failed refresh |
        | `release-event` | The 5 Dec tooltip with its events |

    *   **Chart events and the comparison.** `chart()` in `build.mjs` takes `events: [{ i, kind, … }]` and draws the
        lane. The release page shows a ring on 3 Dec (1% → 5%) and a chip on 5 Dec ("⚠ 2": 5% → 10%, and Alert #12
        opened). After the prototype's Pause, the chip reads 3. The failure tile shows "**5.7** points higher than
        `01JF8K3P…`", and the failure chart the line at 0.4% with its key (mock numbers: 22 of 5,512). The kit gains
        the eight glyphs, the chip, and the three comparison sentences.
    *   **Only items the server can raise.** The inbox mockup doesn't show a service token that expires (tokens have no
        expiry) or "Checks haven't run" as an item (late checks are a banner, never an item). It shows a
        `rollout_waiting` reminder ("Rollout at 25% unchanged for 2 days on `android/production`") and a
        `server_outdated` alert ("Device Worker is behind the console").
    *   **The clickable prototype.** `docs/designs/dashboard-mockups/prototype.html`, built by `build.mjs` from the same
        functions as the static pages, so the shell, the badges and the charts can't drift. `proto.css` holds the
        keyframes and states, using tokens only. `proto.js` is plain JavaScript with no dependency: a small state
        object, hash routes and the handlers. The drag code is written in `proto.js` from the numbers under Motion. It works
        at 375 px and 1,280 px, in both themes (`?theme=dark`), and is checked in WebKit through Playwright (no
        Chrome). Playwright is pinned in `docs/designs/dashboard-mockups/package.json`, a dev-only manifest for the
        mockup tools. Review switches, as query parameters: `latency=600` (ms before a "server" answer; default 500),
        `fail=pause` (the first Pause fails once) and `cold=1` (skip the cache, so the release page shows its
        skeletons).
        *   **Screens** (hash routes):

            | # | Route | Screen |
            |---|-------|--------|
            | S1 | `#/inbox` | The inbox with `Open` chosen. At 1,280 px: the split, #12 selected. At 375 px: the list. |
            | S2 | `#/inbox/my-app/12` | Alert #12. At 375 px a screen of its own, with `Pause rollout…` in the ActionBar. At 1,280 px it is S1 with #12 selected. |
            | S3 | `#/r/01JG8Q2M` | The release, rolling out at 10%, alert open |
            | S3p | the same | The release, paused: the badge "Paused at 10%", the warning meter, and the actions `Stop release…`, `Raise rollout…`, `Unpause rollout…`, none filled (an alert is open) |
            | L | the same | S3's skeleton, for `cold=1` or the first visit with `latency` over 200 |
            | D1 | over S2 or S3 | Pause: a dialog at 1,280 px, a sheet at 375 px |
            | D2 | over S2 or S3p | Unpause: a dialog at 1,280 px, a sheet at 375 px |

        *   **The path,** and the motion on each step:

            | # | The member does | What happens | Motion |
            |---|-----------------|--------------|--------|
            | T1 | Opens the prototype | S1 | none |
            | T2 | 1,280 px: clicks a row. 375 px: taps row #12. | 1,280 px: the row takes the selected fill at once, and the detail pane swaps. 375 px: S2. | 1,280 px: the pane crossfades. 375 px: the drill-in. Row press is a tint. |
            | T3 | Chooses the release id in the release block | S3 (or L, then S3) | page change; then the skeleton swap if L showed |
            | T4 | Presses `Pause rollout…` (the header at 1,280 px, the ActionBar at 375 px, or S2's release block) | D1 opens, complete, focus on `Pause rollout`. At 375 px the sheet's confirm lands on the ActionBar button's box. | press; dialog or sheet enter |
            | T5 | (375 px) drags the handle a little and lets go | The sheet returns | drag, then "to stay" |
            | T6 | (375 px) flicks the handle down, or drags past 30%; or presses `Cancel`, Escape or the scrim | D1 closes, and focus returns to the opener | drag "to close", or the exit |
            | T7 | Presses `Pause rollout` | The button reads "Pausing…" with the spinner and keeps its width. The sheet can't be dragged or dismissed. | press; the spinner |
            | T8 | (the answer arrives) | The badge, the meter and the actions change in place, in one frame. D1 leaves. When its exit ends, the toast "Paused at 10%." enters with `Unpause…`. Focus moves to the page's `h1`, because the opener is gone. On the charts, today's chip counts one more. At 375 px the ActionBar's button changes from `Pause rollout…` to `Actions…` and ignores taps for `--tap-guard`. | dialog or sheet exit, then toast enter. The state change itself doesn't animate. |
            | T8f | (with `fail=pause`) | D1 stays. A critical row says "Couldn't pause. The server answered with 503." The button reads `Try again`. | none: the row appears in place |
            | T9 | Waits 8 s, or hovers the toast | The toast leaves after 8 s; it stays while hovered or focused | toast exit |
            | T10 | Presses `Unpause…` on the toast (or `Unpause rollout…` on the page) | The toast leaves at once, and D2 opens, focus on `Cancel` | toast exit and dialog or sheet enter, together |
            | T11 | Presses `Unpause rollout` | "Unpausing…", then the badge returns to "Rolling out 10%", the actions return to S3's, D2 leaves, and the toast "Unpaused at 10%." shows for 4 s | as T7 and T8 |
            | T12 | Goes back (`‹ Inbox`, the trail, or the browser) | S2 or S1, showing the release's current state in the release block | page change, or the drill-in reversed |

        *   **State** is one object, `{ paused: boolean }`, plus what is open. Every screen draws from it, so pausing
            from S2 and then opening S3 shows S3p.
        *   **Also live,** because they cost nothing and are on the path: the theme (through the URL), the tooltips on
            disabled buttons, the toast's `Alt+T`, Escape, focus trapping in D1 and D2, and the `…` menus opening and
            closing (their items do nothing).
        *   **Inert,** keeping their look: Raise, Stop, Roll back, Acknowledge, Resolve, Assign and Tag; the range
            toggle and the chart crosshair; the project switcher's choices; sign-in; every other screen. The gallery
            (`index.html`) lists what is live.
        *   **Checks.** `proto-check.mjs`, beside `shoot.mjs`, runs WebKit only at 375 px and 1,280 px, both themes,
            with and without `reducedMotion`. It walks T1 to T12 and fails unless:
            *   every running animation changes only `transform` and `opacity` (`getAnimations()`), and under reduced
                motion only `opacity`;
            *   each enter and exit has its token's duration, and each exit is 70% of its enter, within 1 ms, except a
                drag-to-close, which lasts `max(80, min(182, 4.5 × remaining ÷ speed))` ms;
            *   at 375 px, the sheet's confirm button box equals the ActionBar button's box, within 1 px, for D1 and
                D2;
            *   every element marked `data-stable` has the same box before and after the skeleton swap;
            *   after T8 focus is on the `h1`, and after T6 it is on the opener;
            *   a tap on the ActionBar within `--tap-guard` of its button changing (T8, T11) does nothing and shows no
                press;
            *   the toast lasts 8 s with its action and 4 s without.
*   **Stable screens.**
    *   **Seed data.** `tests/fixtures/seed.ts` writes fixed releases, stats, binaries, items and members through
        `wrangler d1 execute --local`.
    *   **A fixed clock.** The console Worker honours `x-torq-now` only when `TORQ_DEV=1` and the host is `localhost`.
        `page.clock.setFixedTime` sets the browser to the same instant.
    *   **Playwright settings:** `locale: 'en-GB'`, `timezoneId: 'UTC'`, `animations: 'disabled'` for screenshots,
        and `maxDiffPixelRatio: 0.01`. The 375 px project sets `hasTouch` and `isMobile`.
    *   **One rendering environment.** The `console` and `console-e2e` CI jobs run in
        `mcr.microsoft.com/playwright:v<pinned>-noble`. `bun run --cwd packages/torq-dashboard test:e2e:update` runs
        the same image locally, so baselines made on a Mac match CI. Baselines are committed with the PR that changes
        them.
*   **`tests/screens.ts`** lists every screen as route × state × viewport, including dialogs, sheets, and empty and
    error states. Each console PR adds its own. The screenshot and axe tests iterate over it.

| Check | How | PR |
|-------|-----|----|
| Tokens match the docs | `scripts/check-tokens.ts` with the mapping above, in `bun run test` | 8 |
| Contrast | `scripts/contrast.ts` recomputes every pair in the colour tables, in `bun run test` | 8 |
| Chart colours | `scripts/palette.ts`, in `bun run test` | 8 |
| Style rules | `scripts/lint-css.ts` in `bun run test`:<br>• It reads `src/**/*.css` with PostCSS. Outside `tokens.css` it rejects any colour literal (hex, `rgb()`, `hsl()`, `oklch()`, `color-mix()`, named colours), any duration, and any timing function except `var(--ease-enter)`, `var(--ease-exit)` and `var(--ease-fade)`, and `linear` on the spinner.<br>• It rejects transitions and keyframes on anything except `transform` and `opacity`, and `font-weight` other than 400, 500 and 600.<br>• It reads `src/**/*.{ts,tsx}` and rejects arbitrary Tailwind colour classes (`bg-[#…]`), `uppercase`, `tracking-wide`, `transition-all`, `shadow-xs` and `ring-[3px]`, plus colour literals, and numeric timings in every file except the generated `src/motion.generated.ts`. | 8 |
| Layout and themes | Screenshots in WebKit at 375 px and 1,280 px, light and dark, for each entry in `tests/screens.ts` | 8 onward |
| Reflow | At 320 px width, `scrollWidth <= clientWidth` on each screen | 8 onward |
| Reduced motion | With `reducedMotion: 'reduce'`, open each dialog and read `getAnimations()`: its keyframes animate `opacity` and not `transform` | 8 |
| Prototype motion | `proto-check.mjs` in the mockups folder walks the prototype's path (see Mockups) | 1 |
| Two taps to paused | At 375 px, open `/inbox/:appId/:number?confirm=pause` for a seeded alert, tap `Pause rollout`, and check that the release is paused | 15 |
| Chart events | A unit test maps every event action to a glyph and a sentence. A browser test pauses a seeded release and finds a pause mark on today in all four charts; with the keyboard, it reaches the mark and reads its tooltip. | 12, 15 |
| Comparison | Unit tests for each row of the comparison table, on fixed counts, and one that the page's previous release equals the `regression` check's baseline for the same seed. | 7, 8 |
| ActionBar guard | At 375 px, a tap on the ActionBar within `--tap-guard` of its button changing its label or action (after a Pause, a refetch, the toast's `Unpause…`) does nothing and shows no press. A state with no primary action shows `Actions…`, and `Stop release…` is never the bar's own button. In Stop and Roll back sheets, the box where the ActionBar's button was holds `Cancel`. | 12 |
| Loading without shift | Every element marked `data-stable` has the same box before and after the skeleton swap. | 8 |
| Accessibility | axe in Chromium on each entry in `tests/screens.ts`, both themes, after animations finish; fails on serious or critical | 8 onward |
| Shortcuts | A unit test over the shortcut map: no binding calls a release action | 15 |
| Agency review | Before merge, each console PR's screenshots are reviewed against the rubric below, and the PR description records the result | every console PR |
| Copy | The PR description lists new strings, checked against the Terms table and Words on screen | every console PR |

**Review rubric** for screenshots and mockups:

1.  **Squint test.** At 25% zoom, the numbers and the one primary action are the darkest things on the screen, and
    the rules nearly vanish.
2.  **Blue budget.** Count the blue per screen. At most one filled button, plus links, the active tab, "Rolling out"
    and slot 1.
3.  **Colour means state.** Every red, amber or green pixel belongs to a state badge, a state icon, the threshold line
    or the confirm button of a Stop or Roll back dialog. No chart series or reference line is warm, except the
    threshold.
4.  **Not shadcn's defaults.** No pill badges, no 3 px soft focus rings, no `shadow-xs` on inputs, no zinc greys, no
    black primary button, no card header or footer bands.
5.  **Brand, sparingly.** The sparks, the 12° separators, the hatch, the wordmark and the mono appear where specified
    and nowhere else. The serif appears only on quiet screens.
6.  **Alignment.**
    *   Numeric columns share a right edge, rates line up on the decimal, and intervals share a left edge.
    *   Icons sit on the text's centre.
    *   Every gap is on the 4 px scale (measure ten at random).
7.  **Type.**
    *   Only the scale's sizes and the weights 400, 500 and 600 appear.
    *   Nothing is uppercase.
    *   Figures are tabular wherever they stack.
8.  **Radii.** Only 4, 6, 8, 10 and 14 appear, and nested corners are concentric.
9.  **Depth.** Panels have no shadow, and only menus, dialogs and toasts float. Dark mode separates layers by fill and
    the 1 px ring.
10. **Dark is its own design.** No pure black, no glowing blue, and the tints are readable on the raised layer.
11. **The phone alert screen.** At 375 × 667:
    *   the failure rate and `Pause rollout…` are both visible without scrolling;
    *   the sheet's confirm button lands where the ActionBar's button was (for Pause, Unpause and Raise; in Stop and
        Roll back sheets `Cancel` lands there);
    *   every target is at least 44 px;
    *   `Stop release…` is never the ActionBar's own button.
12. **Dialogs tell the truth.** Title, target line, estimate and footnote are all present. The button names the
    action and the value. Pause is blue and calm. Stop is red and asks for typing when required.
13. **Charts.**
    *   no frame;
    *   at most four gridlines;
    *   direct labels;
    *   the hatched "Still arriving" band;
    *   a labelled threshold;
    *   a tooltip with n;
    *   nothing encoded twice;
    *   event marks sit in the lane, never on a line;
    *   a cluster that holds an alert shows the triangle;
    *   a comparison stated only as far as the samples allow, in words, with no arrow.
14. **Every state exists.** Empty, error, loading, disabled, invalid, hover, pressed and focus are each drawn with the
    tokens. Skeletons match the final layout.
15. **Words.** Sentence case, verbs on buttons, the Terms table's vocabulary, no subtitle that repeats its heading, and
    dot-strings only as Words on screen allows.

### CLI changes

| Command | Change | PR |
|---------|--------|----|
| `torq deploy` | Keeps an existing admin token (checked with `secret list`). Adds `--rotate-admin-token`. | 2 |
| `torq deploy` | Deploys both Workers and writes `console` to `torq.json`. Creates `TORQ_AUTH_SECRET` once. Refuses a downgrade unless `--force` is given: the `schema` from `/v1/health` must not be higher than the schema of the server the CLI carries. Adds `--domain`. | 6 |
| `torq deploy` (Docker) | When `torq.json` has `"target": "docker"`, writes `.torq/docker/` and deploys nothing (see Docker). `--rotate-admin-token` works here too. `--domain` is refused: on Docker the domain is the host of `server` in `torq.json`. | 27 |
| `torq console claim`, `recover`, `open` | New | 7 |
| `torq console email` | New. Reads a Resend API key from stdin and stores it as the console secret `RESEND_API_KEY`. It is never passed as an argument. | 17 |
| `torq rollout <id> --pause` / `--unpause` | New flags | 10 |
| `torq rollback` | Unchanged | — |
| `torq inbox [--state <s>] [--app <id>] [--json]`, `torq inbox ack <n> [--app <id>]`, `torq inbox resolve <n> [--app <id>]` | New. Calls the console with the bearer token. An item's number counts per app, so `ack` and `resolve` take the app from `--app`, or else from `torq.json`. | 15 |
| `torq checks run --dry-run` | New | 14 |
| `torq login [--token-stdin]`, `torq logout` | New | 19 |
| `torq feedback list [--app <id>] [--state <s>] [--json]`, `show <n> [--app <id>] [--json]`, `export <n> [--app <id>]`, `erase --install <id> [--app <id>]` | New. `--app` defaults to the `appId` in `torq.json`. | 21 |
| `torq announce create --title <t> --body <b> [--url <u>] [--platform ios\|android] [--channel <c>] [--min-binary <v>] [--starts <iso>] [--ends <iso>] [--app <id>]`, `list [--ended] [--app <id>] [--json]`, `end <id>` | New. `--app` defaults to the `appId` in `torq.json`. | 22 |
| `torq init --target docker --server-url <url>` | New. Writes `"target": "docker"` and `server` to `torq.json`. The default target is `"cloudflare"`. | 27 |

*   **Docs.** Each command's PR updates `apps/docs/content/docs/cli-reference.mdx`.
*   **Subcommands.** `CommandSpec` in `packages/torq-cli/src/args.ts` takes one exact positional count and has no
    subcommands. PR 7 adds an optional `subcommands: Record<string, CommandSpec>` map. `torq console`, `inbox`,
    `feedback`, `announce` and `checks` use it. Each subcommand has its own options and positional
    count, and `torq help <command>` lists them.

### Device SDK changes (`nitro-ui-torq`)

#### Announcements (PR 23)

*   `useTorqAnnouncements(): { items: Announcement[]; dismiss(id: string): void }`.
*   Items come from the last launch response and are stored with the update state.
*   Dismissed ids are stored on the device and dropped once their announcement is no longer sent.
*   The SDK shows nothing by itself. `<TorqAnnouncementBanner />` is optional.
*   **The default banner's look** is set by PR 23 as plain values in `packages/nitro-ui-torq/src/banner-style.ts`,
    exported as `nitro-ui-torq/banner-style`. That file is the source of truth, and the console's preview imports it,
    so the two can't drift. In short:
    *   A card that fills the width the app gives it: radius 14 with continuous corners, a 1 pt border, no shadow, no
        motion and no safe-area handling. 14 pt padding on the left and 12 pt above and below the text.
    *   The title is 15/20 semibold (2 lines), the body 13/18 (4 lines) and the link's host 13/18 medium (1 line). Text
        past those lines ends in an ellipsis.
    *   A 44 × 44 close button at the top right, with a 22 pt "×".
    *   Light and dark colours. Every text colour reaches 4.5:1 on the card.
    *   It shows the newest announcement only. Dismissing it reveals the next.

    Until the console's Announcements screens import these values, the preview is a plain card in the system font:
    the title in 600, the body, the link's host and a close button.

#### Feedback (PR 24)

*   `Torq.sendFeedback({ message, email?, screen?, screenshot?: boolean }): Promise<{ number }>`.
*   **Screenshots.**
    *   iOS draws the key window with `UIGraphicsImageRenderer`. Android uses `PixelCopy` on the window.
    *   The image is scaled to at most 1,600 px on its long edge and encoded as JPEG, keeping it under 1.5 MB.
*   **Unsent reports** wait in a queue and retry on later launches, like events. `TorqProvider` (JavaScript) builds
    the multipart body from `getQueuedFeedback()` and `readQueuedScreenshot()`, posts it, and on 200 calls
    `dropQueuedFeedback()`.
*   **`useTorqFeedbackReplies()`** lists replies to this install's reports, using the stored reply tokens.
*   **`<TorqFeedbackSheet />`** is optional: a text field, a screenshot switch and Send.

#### Native interface additions (`packages/nitro-ui-torq/src/Torq.nitro.ts`)

```ts
/** Announcements from the last launch response, minus dismissed ones, as JSON. */
static getAnnouncements(): string
static setAnnouncements(json: string): void            // written by TorqProvider after each launch
static dismissAnnouncement(id: string): void
/** Writes a JPEG of the key window (iOS) or the activity window (Android); returns its path, or "" on failure. */
static captureScreenshot(maxEdge: number, quality: number): string
/** Queues a report: JSON fields plus an optional screenshot path. Returns the queue id. */
static queueFeedback(reportJson: string, screenshotPath: string): string
/** Queued reports as JSON, oldest first; and removal after a 200. */
static getQueuedFeedback(): string
static dropQueuedFeedback(id: string, number: number, replyToken: string): void
/** The queued screenshot's bytes, or an empty buffer when there is none. */
static readQueuedScreenshot(id: string): ArrayBuffer
/** Sent reports as JSON: number, reply token, last seen reply count. */
static getSentFeedback(): string
```

*   **Where things are stored.** New `state.json` fields:
    *   `announcements`: at most 3;
    *   `dismissedAnnouncements`: at most 50 ids;
    *   `feedbackQueue`: at most 5 reports, the oldest dropped with its screenshot;
    *   `sentFeedback`: at most 20, the oldest dropped.

    Screenshots wait in `<torq dir>/feedback/<queue id>.jpg` and are deleted after upload.
*   **Generated code.** Both PRs regenerate `nitrogen/generated` (`bun run specs`) and commit the result.
    `scripts/pack.ts` `MUST_HAVE` stays valid.

### Docker

Amended by [notifications.md](notifications.md): Docker is the only target that runs notifications (push, workflows and
the inbox): the engine, the senders and the inbox socket run in the same process, and the Cloudflare Workers contain no
notification code.

#### Server

*   **`packages/torq-server/src/bun.ts`:**
    *   runs `Bun.serve` on `PORT` (8787);
    *   serves every route in the Routes table on one origin, `TORQ_PUBLIC_URL`, which is also the passkey relying
        party and the `Origin` check;
    *   serves the console's files from `/app/console`, with the SPA fallback and the console headers;
    *   runs `runChecks` every 15 minutes;
    *   applies migrations at start;
    *   sets the `TORQ_TARGET` binding to `docker`, which `GET /v1/dash/me` reports as `deployment.target`.
*   **`src/adapters/d1-sqlite.ts`** implements the part of `D1Database` the server uses, over `bun:sqlite` with WAL:
    *   `prepare(sql).bind(...)`, with `.first<T>(column?)`, `.all<T>()` and `.run()`;
    *   `.all<T>()` returns `{ results, meta: { rows_read: 0, rows_written, changes } }`;
    *   `.run()` and each `batch()` result return `meta.changes` and `meta.last_row_id`, which `admin.ts` reads;
    *   `batch()` runs as one transaction and rolls back if any statement throws;
    *   tests that check `rows_read` run on Cloudflare only.
*   **`src/adapters/r2-disk.ts`** implements `get`, `head`, `put` and `delete(key | keys[])` over `/data/objects/`:
    *   `put` writes a temporary file, fsyncs it, then renames it;
    *   `get` returns `{ body: ReadableStream, size }`.
*   **Migrations at start:**
    1.  Read the applied migrations from a table shaped like D1's `d1_migrations`.
    2.  Refuse to start if the database has a migration the image doesn't know. This check comes first and touches
        nothing, not even a backup.
    3.  Stop here if no migration is pending.
    4.  Back up with `VACUUM INTO '/data/backups/torq-<schema>-<timestamp>.db'`, keeping the last 5. A new database
        has nothing to lose, so it gets no backup.
    5.  Apply the pending migrations in one transaction.
*   **One replica.** The lease keeps checks from running twice. The docs say to run one replica.
*   **Webhooks:**
    *   `https:` only;
    *   the host is resolved with `Bun.dns.lookup`;
    *   private, loopback, link-local and metadata ranges are refused;
    *   the request goes to the checked address, with the original `Host` and TLS server name.

#### Packaging

`packages/torq-server/Dockerfile` is built with `packages/torq-server/` as the context. Before that,
`bun run build` must run in `packages/torq-server`. That build runs the dashboard's build itself, then builds `bun.js`
and copies `packages/torq-dashboard/dist` into `dist/console/`.

```dockerfile
FROM oven/bun:1.4.0-slim@sha256:e0ee68d16ccb9927bf02aa7dd8fd4bf3369ee6d46da04faa72b05ce8bfd135f6
WORKDIR /app
COPY dist/bun.js ./bun.js
COPY dist/console/ ./console/
COPY migrations/ ./migrations/
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV TORQ_DATA=/data PORT=8787
VOLUME /data
EXPOSE 8787
HEALTHCHECK CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/v1/health').then(r => process.exit(r.ok ? 0 : 1))"]
CMD ["bun", "bun.js"]
```

`torq deploy` with `"target": "docker"` writes `.torq/docker/`, which is git-ignored with the rest of `.torq/`:

*   **`compose.yaml`** (below). `TORQ_VERSION` is the CLI's version.
*   **`Caddyfile`**:

    ```text
    {$TORQ_DOMAIN} {
      encode zstd gzip
      reverse_proxy torq:8787
      header Strict-Transport-Security "max-age=31536000"
    }
    ```

*   **`.env`** (mode 0600), holding:
    *   `TORQ_VERSION`, the CLI's version;
    *   `TORQ_DOMAIN` and `TORQ_PUBLIC_URL`, from `torq.json`'s `server`;
    *   `TORQ_ADMIN_TOKEN`: the `TORQ_ADMIN_TOKEN` environment variable if set, else `.torq/admin-token`, else the
        value in the old `.env` (which is then saved to `.torq/admin-token`). With none of the three, a new token is
        created in `.torq/admin-token`, unless a Torq server already answers `/v1/health` at the `server` URL. That
        server has a token other checkouts use, so `deploy` stops and says to copy `.torq/admin-token` from the repo
        that deployed it, or to run with `--rotate-admin-token`. `--rotate-admin-token` makes a new token, writes it to
        `.torq/admin-token` and `.env`, and the server keeps the old one until the folder is copied over and
        `docker compose up -d` runs;
    *   `TORQ_AUTH_SECRET` and `TORQ_TRUST_PROXY=1`;
    *   an empty `RESEND_API_KEY`.

It then prints the commands to copy the folder and run `docker compose up -d`. `torq.json`'s `console` is set to the
same URL as `server`.

```yaml
services:
  torq:
    image: ghcr.io/vanitascaesar1/torq-server:${TORQ_VERSION}
    env_file: .env
    volumes: [torq-data:/data]
    restart: unless-stopped
  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    environment: { TORQ_DOMAIN: "${TORQ_DOMAIN}" }
    volumes: [./Caddyfile:/etc/caddy/Caddyfile:ro, caddy-data:/data]
    restart: unless-stopped
volumes: { torq-data: {}, caddy-data: {} }
```

Caddy gets only `TORQ_DOMAIN`, filled in from `.env` by compose, never the admin token or the auth secret.

#### Operator docs (`self-hosting-docker.mdx`)

*   **Bandwidth.** A 1 MB bundle sent to 25,000 devices is about 25 GB per release per platform. Bundles never change,
    so a CDN can cache `/v1/bundles/*`.
*   **Backups.** `docker compose exec torq bun -e "new (require('bun:sqlite').Database)('/data/torq.db').exec(\"VACUUM
    INTO '/data/backups/manual.db'\")"`, or Litestream.
*   **Run one replica.**
*   **Set the domain** before the first store build.
*   **Upgrading.** Change `TORQ_VERSION` and run `docker compose up -d`. Migrations back up first, when any are pending on an existing database.

### Cost on Cloudflare's free plan

| Daily budget (free plan) | Devices today (torq.md) | Added by this design | Result |
|--------------------------|-------------------------|----------------------|--------|
| Worker requests: 100,000 | 4 per device on a release day | API about 1,500 for a team of five. Cron 96. Feedback and replies: 1 each. Static files: 0. | The ceiling drops from about 25,000 to about 24,600 daily active devices. |
| D1 rows read: 5,000,000 | About 66 per device | About 1-4 per launch for announcements (current ones only). Checks about 1,000,000 (about 10,200 rows a run × 96, measured; see below). Console about 50,000. | At 25,000 devices, under 45% of the budget |
| D1 rows written: 100,000 | 3 per device on a release day | Checks under 1,000. Sessions and audit under 500. Feedback about 8 per report, capped at 500 reports, so at most 4,000. | Feedback can't take more than 4% of the budget |
| Cron triggers: 5 per account | — | 1 | |
| CPU: 10 ms per invocation | — | Checks: p95 under 7 ms, measured in PR 14. Sign-in: the spike's pass marks. | |

The checks figure is measured, not estimated. `test/cloudflare-only/open-items-cost.test.ts` and an audit probe run one
steady-state check run on D1's `meta.rows_read` in the Workers test runtime, summed over all 157 statements, with 100
enabled releases, 14 days of stats and one alert target: 10,176 rows with no open reports and 10,177
with 2,000 (10,366 before `0020`). The stats read alone is 8,899: D1 counts the rows of the `GROUP BY` temporary b-tree
as well as the `stats` rows it scans, so the "8 grouped rows a release" of the estimate was about 11 times too low. At 96
runs a day that is about 980,000 rows, a fifth of the 5,000,000 budget, before any device launches. An earlier version of
this table said about 80,000.

*   **Running out.** When the account runs out of daily requests, every Worker route returns 429 until 00:00 UTC:
    launches, the console API, Stop and Pause, and the cron. Devices keep what they have.
*   **The paid plan.** The self-hosting page recommends Workers Paid ($5 a month) above about 15,000 daily active
    devices, which leaves room on release days.
*   **Where to watch usage.** The Cloudflare dashboard shows it.

### Upgrading existing deployments

1.  The developer updates `torq-cli` and runs `torq deploy`.
2.  `deploy` reads the device Worker's `/v1/health`. If its `schema` is higher than the schema of the server the CLI
    carries, it stops unless `--force` is given. A v4.1 server reports no `schema`, which counts as 2. With no
    `server` in `torq.json` (a first deploy) the check is skipped. If the request fails or isn't 2xx, `deploy`
    stops with a message that names `--force`. The request uses `ctx.fetch`, so `deploy.test.ts` can fake it.
3.  It applies migrations 0003 onward. They only add things, so the running v4.1 Worker keeps working.
4.  It deploys the device Worker, then the console Worker (the first time, with its assets, cron and bindings).
    It creates `TORQ_AUTH_SECRET` if missing, and writes `console` to `torq.json`.
5.  It prints the console URL and "If no one owns the console yet, run `torq console claim` to set the owner." The
    line is the same on every deploy, because no read-only route tells the CLI whether an owner exists: `members` is
    for owner sessions only, and asking `POST /v1/dash/claim` would mint a live owner link. A Docker deploy prints it
    after the start commands ("Once it is running, ..."), because the server is not up yet.

*   **Store builds don't change**, because the device Worker's URL doesn't change.
*   **An older `torq-cli` in another repo** can still redeploy the old device Worker. The console's `server_outdated`
    check raises an alert within 15 minutes. The docs say to update the CLI in every repo that deploys this server.

## Alternatives Considered

### Alternative A: Cloudflare Access in front of a console path

*   **Pros:** No auth code in Torq. Cloudflare handles identity, including SSO.
*   **Cons:**
    *   No Docker equivalent without oauth2-proxy or Authelia.
    *   No roles inside Torq.
    *   Needs a Cloudflare Zero Trust setup on top of the Worker.
*   **Reason for rejection:** The console needs its own roles and must behave the same on both targets. The docs say
    Access can still sit in front of the console Worker as an extra layer.

### Alternative B: A local `torq dashboard` served by the CLI

*   **Pros:** Cheap and private. Needs no accounts.
*   **Cons:** No background checks or notifications, no team, no phone access.
*   **Reason for rejection:** It misses Goals 3 and 4. `torq inbox` covers terminal users.

### Alternative C: One Worker for devices and the console

*   **Pros:** One deploy and one URL.
*   **Cons:** Every app launch would load the auth library and the console code.
*   **Reason for rejection:** Goal 7 (D2).

### Alternative D: A device list with search (Capgo)

*   **Pros:** Lets a team look up one user's device.
*   **Cons:** Needs a row per device, which is against torq.md's privacy rule. On the free plan it also costs about a
    write per device per day.
*   **Reason for rejection:** Privacy and cost.

### Alternative E: Postgres on Docker

*   **Pros:** Familiar to operators. Allows several replicas.
*   **Cons:** It needs a second SQL dialect and schema. Its sequences can commit out of order, which breaks the
    `min_seq` rule.
*   **Reason for rejection:** No concrete need yet (D15).

### Alternative F: Lowering rollout percentages (Capgo)

*   **Pros:** Takes a rollout back from some devices.
*   **Cons:** It breaks the rule that a device's membership only grows.
*   **Reason for rejection:** It would weaken a rule that protects users. Pause covers the need.

### Alternative G: Automatic stop or rollback by checks

*   **Pros:** Faster reaction.
*   **Cons:** Device events aren't authenticated, so a forged spike would move real devices off an update.
*   **Reason for rejection:** Not until events are signed. Auto-pause is the safe part (D11).

### Alternative H: GitHub sign-in in the first version

*   **Pros:** Familiar, and needs no passkey hardware.
*   **Cons:**
    *   One more secret pair per deployment.
    *   Account linking to build.
    *   The OAuth callback needs a `Lax` state cookie and a GET that writes.
    *   About 100 more lines in the fallback.
*   **Reason for rejection:** Passkeys cover every member, and Torq needs no email. Moved to Future Improvements.

### Alternative I: Browser-approval `torq login` (device code)

*   **Pros:** Nothing to copy and paste.
*   **Cons:**
    *   An attacker can start a request and phish a member into approving it.
    *   It needs a table, three routes, polling, and rate-limit exceptions.
*   **Reason for rejection:** Pasting a token made in Settings is simpler and can't be phished (D9).

### Alternative J: A separate announcements endpoint

*   **Pros:** Can be cached at the edge.
*   **Cons:** One more request per launch, which counts against the free plan's daily requests.
*   **Reason for rejection:** Piggybacking on `/v1/launch` costs one small read and no extra request (D14).

### Alternative K: A server-rendered console (Next.js)

*   **Pros:** The same framework as the docs site.
*   **Cons:**
    *   Server rendering needs its own runtime on both targets.
    *   Requests that aren't static files count toward the free plan's daily limit.
*   **Reason for rejection:** A static single-page app serves both targets from free static hosting (D16).

### Alternative L: Cloudflare `send_email` and SMTP for email

*   **Pros:** No third-party account on Cloudflare. SMTP is standard for Docker.
*   **Cons:**
    *   `send_email` is in beta, and on the free plan it only reaches verified addresses.
    *   SMTP needs a dependency on Docker.
    *   Three backends to test.
*   **Reason for rejection:** One backend, Resend over `fetch`, works on both targets (D17).

### Alternative M: Separate design documents for each area

*   **Pros:** Smaller approvals.
*   **Cons:** The areas share the security model, the Workers split, the inbox and the migrations. Split documents
    would repeat or drift from those.
*   **Reason for rejection:** The owner asked for one plan. It is approved as a whole in PR 1, and each phase starts
    by rereading its sections (see the Detailed Implementation Plan).

### Alternative N: A server route for device-count estimates

*   **Pros:** One place computes them.
*   **Cons:** One more route and more tests, for arithmetic on numbers the client already has.
*   **Reason for rejection:** D18.

### Alternative O: CSS Modules and hand-built components, in the system font

*   **Pros:** No Tailwind, so one source of style. Slightly less JavaScript.
*   **Cons:**
    *   Every component, state and accessibility detail has to be built and tested by hand.
    *   The system font has weaker tabular figures and looks different on every platform.
*   **Reason for rejection:** D19. The owner chose shadcn and a bundled font. Removing Tailwind's default palette and
    linting for shadcn's defaults keeps one source of style.

## Risks & Mitigations

Amended by [guarded-rollouts.md](guarded-rollouts.md): two rows on ramps.

| Risk | Impact | Likelihood | Mitigation |
|------|--------|-----------|------------|
| The built-in sign-in costs more CPU than measured locally | Sign-in fails on the free plan | Low | PR 7 measures sign-in on a throwaway deployment with `wrangler tail` before it merges. The spike measured it at about 2.5 times less CPU than Better Auth. |
| Checks exceed 10 ms of CPU on the free plan | Checks fail; the banner shows | Medium | Row caps, grouped queries, measured in PR 14. 30 s on the paid plan. |
| Forged events cause a pause or hold a ramp | A rollout stops spreading | Low (needs auto-pause on, or a ramp) | Off by default, minimum sample, once per item. Devices keep their update. |
| Forged healthy launches push a ramp on | A release failing above the threshold reaches its last step on its own schedule (simulated: 69% of mid steps at twice the threshold under a 10× flood) | Low (needs a ramp, the app id and the release id) | The dwell (time can't be forged), the 1-hour floor, the failure cap fixed before the ramp starts, the regression gate. See guarded-rollouts.md. |
| A feedback flood | Free-plan writes used up, blocking Stop and Pause for the day | Medium | Off by default, per-install and per-IP limits, a daily cap (at most 4% of writes). |
| The daily request limit runs out on a release day | Console, Stop and checks get 429 until 00:00 UTC | Medium above 20,000 devices | Documented. Paid plan recommended above about 15,000 daily active devices. |
| An older CLI redeploys the device Worker | Pause and tokens stop working | Medium | The `server_outdated` alert within 15 minutes. Docs. |
| Members lose passkeys when the console domain changes | Members can't sign in | Medium | `deploy --domain` and the docs say to set the domain first. `recover` exists. |
| Admin token leak | Full control of releases | Low | Changes are logged. Rotation. CI moves to service tokens. |
| Docker: two replicas, or no backups | Duplicate notifications; data loss | Medium | The lease, backups before every migration, docs. |
| The two targets drift | Bugs on one target only | Medium | One handler codebase, and one test suite run on both in CI. |
| Screenshot tests flake or need constant updates | Console PRs blocked by noise | Medium | Seeded data, a fixed clock, a pinned Playwright container for CI and for local updates, a 1% pixel tolerance. A flaky screen is fixed or taken out of `tests/screens.ts` in its PR, never retried until green. |
| Security threats (see the Threat model) | — | — | The defences listed there. |

## Non-Functional Requirements

*   **Device path.** No new runtime dependency on the device Worker, and at most 12 KB more minified code (19 KB
    since protocol v2). A launch does at most one extra read of 1-10 rows. A console or checks outage never affects
    launches.
*   **Privacy.** Release data stays aggregate. Member records hold no IP address and no user agent. Feedback is kept
    only for its retention period and can be erased per install.
*   **Security.** See Security. Every change is in the audit log.
*   **Cost.** See Cost. The free plan stays usable up to about 15,000 daily active devices with the console on.
*   **Accessibility.** WCAG AA contrast, keyboard access, and a table for every chart.

## Future Improvements

*   GitHub sign-in, and email sign-in links.
*   Per-project roles.
*   Signed device events, which would allow automatic stop and rollback.
*   Creating Linear or GitHub issues from an item.
*   A command palette (Cmd-K) to jump to any project, release or item.
*   Translations of the console, starting from `src/copy.ts`.
*   `torq export` and `torq import` between targets.
*   Postgres and S3 on Docker.
*   Scheduled rollouts, such as "raise 10% a day while healthy".
*   Crash-free-session charts, once SDKs report how sessions end.

**Left out of version 1 (screens).** Each has one reason:

| Screen | Why |
|--------|-----|
| Editing an announcement | The API has create and end only. `Duplicate…` covers a correction. |
| Editing a notification target's name, URL or addresses | `PATCH` changes only `enabled` and `severities` (D22). To change the rest, delete the target and add it again. |
| Usage against the feedback limits | `GET /v1/dash/settings` doesn't return the `usage` counters. |
| A "run checks now" preview | The CLI has it (`torq checks run --dry-run`), and a second surface for a dry run isn't needed to ship. |
| The shortcuts overlay on touch | Touch has no keyboard. |
| Naming passkeys | Not needed for version 1. |
| A separate "Feedback" layout | Feedback is the inbox's split with other filters, as the Feedback screen says. |

--------------------------------------------------------------------------------

## Detailed Implementation Plan

*   **One change per PR.** Each PR does one thing and is green on its own.
*   **Sizes** are in working days for one developer, including tests and docs: S = 1-2, M = 3-5, L = 6-10.
*   **Docs.** Each PR updates the pages under `apps/docs/content/docs` that its change touches, as AGENTS.md requires.
    *   Every new CLI command updates `cli-reference.mdx`.
    *   A new page also gets an entry in `apps/docs/content/docs/meta.json`.
    *   The docs site publishes on every merge to `main`, so a page about a feature lands in the PR that ships the
        feature.
*   **Approval.** The owner approves this plan as a whole in PR 1. Each later phase starts by rereading its sections
    of this document. Anything that changed is amended in the phase's first PR.

### Test and CI setup the plan adds

| What | Where | Added in |
|------|-------|----------|
| Migration upgrade tests | A second D1 binding, `DB_UPGRADE`, in `packages/torq-server/wrangler.test.jsonc`. `test/migrations.test.ts` applies the migrations up to N−1, inserts rows shaped like the previous version, applies N, and checks defaults and queries. Each later migration adds a case. | PR 4 |
| Second Worker in unit tests | `vitest.config.ts` gains a second project for `src/console.ts` with its own `wrangler.console.test.jsonc`. It shares the D1 and R2 bindings and adds `TORQ_AUTH_SECRET`, the `DEVICE` service binding and the `ratelimits` bindings. `define` gains `__TORQ_SCHEMA__`. | PR 6 |
| Outbound fetches in unit tests | The console project's Miniflare config binds `DEVICE` to an auxiliary worker running the device Worker, and sends every other outbound `fetch` to `test/sink-worker.ts` through `outboundService`. The sink records each request so tests can read Slack, Discord, webhook and Resend payloads. For `server_outdated`, a test calls `runChecks` with a copy of `env` whose `DEVICE` is a second auxiliary worker, `test/old-health-worker.ts`. | PR 14, PR 16 |
| Scheduled runs in unit tests | `createScheduledController()` from `cloudflare:test`, passed to the console Worker's `scheduled()` | PR 14 |
| WebAuthn in unit tests | `packages/torq-server/test/webauthn.ts`: a software authenticator (ES256 over WebCrypto, `none` attestation) that answers registration and sign-in options | PR 7 |
| Two Workers in the e2e harness | `e2e/lib/server.ts` `startServer()` runs one `wrangler dev -c router.jsonc -c device.jsonc -c console.jsonc` on `http://localhost:<port>`. Only the first config is served over HTTP, so the first is a test-only router (`e2e/lib/router-worker.ts`): it forwards `/v1/dash/*`, `/v1/auth/*` and anything that isn't `/v1/*` to the console through a service binding, and everything else to the device Worker. The device and console configs come from `wrangler-config.ts` with the same local `database_id` and bucket. It returns `{ url, consoleUrl, token }`, where both URLs are that origin. `scripts/pack-smoke.ts` uses the same function and must still pass. | PR 6 |
| Browser tests | `packages/torq-dashboard/tests/` with Playwright, run by `bun run --cwd packages/torq-dashboard test:e2e` (not part of `bun run test`). The console is served by the e2e harness at `http://localhost:<port>`. `localhost` is a secure context for WebAuthn, and the relying party id is `localhost`. The local console config sets the variable `TORQ_DEV=1`. Only when that is set and the request's host is `localhost` does the session cookie drop `Secure` and the `__Host-` prefix (`torq_session`), so WebKit stores it over plain HTTP. `wrangler-config.ts` never sets `TORQ_DEV` for a deploy, and a unit test checks that. | PR 8 |
| Passkey flows in browsers | Chromium, with Playwright's virtual authenticator (only Chromium has one). Covers claim, sign-in and invite. | PR 8, PR 13 |
| Layout in WebKit | WebKit at 375 px and 1,280 px, light and dark, for each entry in `tests/screens.ts`. `tests/fixtures/seed.ts` writes a member, a session (the test sets the cookie), releases, stats, binaries and items through `wrangler d1 execute --local`. The clock is fixed with `x-torq-now` and `page.clock` (see Checking the design rules). | PR 8 |
| `worker.js` size check | `packages/torq-server/scripts/size-check.ts` compares the minified `dist/worker.js` with `BASELINE_BYTES + 12 * 1024`. `BASELINE_BYTES` is measured at `f91b853` in PR 6 and written into the script. | PR 6 |
| Console size budget | `packages/torq-dashboard/scripts/budget.ts`: the first screen's gzipped JavaScript must be at most 250 KB | PR 8 |
| Bun-only tests | `packages/torq-server/test-bun/`, run by `bun test test-bun`. The server's `test` script becomes `vitest run && bun test test-bun`, and `vitest.config.ts` excludes `test-bun`. | PR 25 |
| One suite on two targets | `packages/torq-server/test/target.ts` exports `call(path, init)`, `consoleCall(path, init)`, `env`, `reset()` and `runScheduled()`. Every direct `cloudflare:*` import in the tests moves behind it. On Cloudflare (vitest pool) it wraps `cloudflare:workers` and `cloudflare:test`. On Bun the suite runs with `bun test`: `TORQ_TEST_TARGET=bun bun test test --preload ./test/bun-preload.ts`, where the preload maps `test/target.ts` to a Bun version that starts `bun.ts` in-process on a temporary folder and applies the migrations through the SQLite adapter. The Cloudflare-only tests (cost and `rows_read`, rate limit bindings, `_headers`) live in `test/cloudflare-only/`, which the Bun run skips. The `bun-target` CI job runs that command. | PR 26 |
| CI | `.github/workflows/ci.yml` gains these jobs, each in the PR that adds what it runs: `e2e` (`bun run e2e`, PR 6), the size check in `linux` (PR 6), `console` (in the container `mcr.microsoft.com/playwright:v<pinned>-noble`, with the Playwright package pinned to the same version: `test:e2e` and the budget, PR 8), `bun-target` (PR 26), and `docker` (PR 27). | as listed |

**UI checklist for console PRs**, written as a section of `packages/torq-dashboard/README.md` in PR 8:

*   the rules under The console hold for every screen the PR touches: state badges, numbers, charts, the
    wait/confirm/undo table, words on screen, layout and accessibility;
*   `check-tokens.ts`, `lint-css.ts`, the screenshot tests and axe pass;
*   skeletons appear after 200 ms and match the final layout;
*   focus returns to the opener, and Escape closes every dialog, sheet and menu;
*   the screen works at 375 px and at 400% zoom, in light and dark, and with reduced motion;
*   every new string is in `src/copy.ts` and uses the Terms table's words.

### Phase 0: Approval

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 1 | **Design: Torq Console** | S | This file, and the static mockups in `docs/designs/dashboard-mockups/` (HTML, with screenshots as lossless WebP in `shots/`, light and dark, 1,280 px and 375 px), including the pages listed under Checking the design, and the clickable prototype of the Pause path with its `proto-check.mjs` (Playwright is pinned in the mockups folder's dev-only `package.json`). `torq.md` amendments: (a) the Non-Goal "A hosted Torq service, accounts, billing, or multiple tenants on one deployment" becomes "A hosted Torq service, billing, or several teams on one deployment; member accounts live only on the developer's own server"; (b) "Deploy targets other than Cloudflare" moves out of Non-Goals, and "Docker deploy target" out of Future Improvements, each with a link here; (c) "Automatic server-side rollback when a release's failure rate passes a threshold" in Future Improvements gains "an opt-in automatic pause is in dashboard.md"; (d) in the Detailed Implementation Plan, "`torq-protocol` and `torq-server` have no runtime dependencies" becomes "`torq-protocol` and the device Worker have no runtime dependencies; the console Worker may depend on the auth library"; (e) Overview links here. | Review only; `proto-check.mjs` passes |

### Phase 1: Groundwork (no visible change)

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 2 | **CLI: deploy keeps an existing admin token** | S | In `runDeploy`, after `wrangler deploy` and before `secret put`, run `secret list --format json`. A "Worker not found" error counts as no secrets. Read the token as `readAdminToken` does (env, then file). If no token was found but the secret exists, stop with "Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token". `--rotate-admin-token` writes a new file and secret. Issue drafted first. Docs: `cli-reference.mdx`; `self-hosting-and-costs.mdx` (step 7 and "Rotate the admin token"). | `deploy.test.ts`: the expected wrangler call list gains `secret list`; first deploy with no file and no secret creates the token; refused when the secret exists and no token is found; `TORQ_ADMIN_TOKEN` env is used; `--rotate-admin-token` replaces both |
| 3 | **Protocol: shared health maths** | M | `torq-protocol/src/metrics.ts`: the moved code, plus `activeOnDay` and `wilson`. `insights.ts` imports it. | Snapshots of `torq insights` text and `--json` on fixed rows, taken before the move and unchanged after; `wilson` against published values |
| 4 | **Server: safer admin writes and bundle headers** | S | Migration 0003. The conditional raise (Device Worker changes, Pause). `updated_at` set by every PATCH and rollback. `readJson(request, { requireJsonType: true })` on admin routes, giving 415. Bundle headers. New error codes. `paused` is added but nothing reads it yet. `admin()` and `call()` in `test/helpers.ts` add `content-type: application/json` only when the body is a string and no content type is set, so `postRelease()`'s multipart upload is untouched; `test/admin.test.ts` and the PATCH calls in `test/launch.test.ts` (lines 43 and 53) go through them. Docs: `rollouts-and-rollbacks.mdx`. | 20 raises with random values sent at once (`Promise.all`): the final percent equals the largest value sent, and every refused request got `rollout_decrease`; in sequence: raise to 50%, then 30% gets `rollout_decrease`, then 50% again is a no-op; unknown id 404; admin JSON without content type 415; launch without content type still 400 as before (`e2e/run.ts` unchanged); bundle header values; `migrations.test.ts` 0003 over v4.1 rows |
| 5 | **Spike: auth library** | S | The Auth spike section, on a throwaway Worker. Results in `.egm/research/auth-spike.md`, D3 updated. The spike code stays on its branch. | The pass marks |
| 6 | **Server and CLI: two Workers** | M | `src/device.ts` (today's `index.ts`, re-exported by it) and `src/console.ts`, which serves `/v1/health` and the files in its assets folder: a placeholder `index.html` until PR 8, and no cron until PR 14. `torq-server/build.ts` outputs `worker.js` and `console.js` and injects `__TORQ_SCHEMA__`. `packages/torq-cli/src/wrangler-config.ts` generates both configs: assets, `nodejs_compat` on the console only, shared D1 and R2, the `DEVICE` service binding, and for `--domain` a `routes` entry with `custom_domain: true` per Worker. It replaces the copies in `deploy.ts`, `deploy.test.ts` and `e2e/lib/server.ts`; e2e imports it by relative path. The CLI build copies `console.js` and the assets into `dist/server/`. `DeployDeps.server` gains `consoleFile` and `assetsDir`, and `findServerFiles()` finds them. `scripts/pack.ts` `MUST_HAVE` lists them. Deploy writes `.torq/server/` (device) and `.torq/console/` (console), creates `TORQ_AUTH_SECRET` once, writes `console` to `torq.json` (and, with `--domain`, sets `server` to the custom domain and prints the config blocks with it), and refuses a downgrade. Migration 0004, including the `audit_target` index. `TorqConfig` gains `console`. Docs: `self-hosting-and-costs.mdx` (two Workers, `--domain`), `cli-reference.mdx`. | `wrangler-config` unit tests; `deploy.test.ts`: both Workers deployed in order, `console` kept in `torq.json`, downgrade refused when the deployed `schema` is higher than the CLI's; skipped on a first deploy; an unreachable server stops with the `--force` hint; `migrations.test.ts` 0004, including that `audit_target` exists and is used by `WHERE target = ? ORDER BY id`, and that `sessions` has `reauth_at`; `bun run e2e` and `bun run smoke:pack` pass with two Workers; size check |

### Phase 2: Read-only console

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 7 | **Server: sign-in, claim and the read API** | L | D3's implementation. Sign-in routes for claim, recover, sign-in, sign-out and reauth (invites and extra passkeys come in PR 13). Sessions and the cache cookie. Request rules. `permissions.ts`. The read routes, including `/v1/dash/channel-days`, and `/v1/dash/me`, `/v1/dash/claim` and `/v1/dash/recover`. `GET /v1/dash/audit?target=`, and the `events` field on `/v1/dash/releases/:id` and `/v1/dash/channel-days` (empty until PR 11 and PR 14 write rows). `src/releases.ts`, created here with `pickPrevious()` and `previousRelease()` (PR 11 adds the write rules to it), and `previous` on `/v1/dash/releases/:id`. `name` is 1 to 60 characters on claim. The `x-torq-now` clock override, honoured only when `TORQ_DEV=1` and the host is `localhost`. The `AUTH_LIMIT` binding. `readCredential` and `readAdminTokenOnly` in `config.ts`; `publish.ts` uses `readCredential`. Subcommands in `args.ts`. CLI: `torq console claim`, `recover`, `open`. Docs: `cli-reference.mdx`. | Each request rule broken once gives 403 or 415; claim is single-use, expires, and commits only after the passkey verifies; claim refused when an owner with a passkey exists; recover replaces a passkey-less owner; each read route × each role; `days` over 90 refused; `audit?target=` returns only that release's rows, newest first, and uses `audit_target`; `events` holds only the eight actions, the newest 200 returned oldest first, with `eventsTruncated` when more exist, and a channel's events come only from its releases; `previous` for each row of the previous-release case table (first on a framework id, a stopped release skipped, a paused one used, another framework id, no baseline for the store build), and `pickPrevious()` and `previousRelease()` pick the same release over a seeded channel with paused and stopped releases; a name over 60 characters is refused; `x-torq-now` ignored without `TORQ_DEV`; no secret in CLI output |
| 8 | **Console: projects, channels, releases, charts** | L | `packages/torq-dashboard` (with a root `tsconfig.json` reference, and built before the server, which copies it): sign-in, claim, projects, channel, release and binaries screens, `_headers`. `packages/torq-server/build.ts` runs `bun run --cwd ../torq-dashboard build` before copying, so `scripts/pack.ts`, `e2e/lib/server.ts` `buildPackages()` and the root `build` script all get the console without changes of their own. `scripts/pack.ts` `MUST_HAVE` gains `package/dist/server/console/index.html`. The design foundation from The console: Tailwind v4 and shadcn/ui (the components listed under Components, restyled), the self-hosted Inter, Plex Mono and Hedvig files, `tokens.css`, `scripts/tokens-ts.ts` with the generated `src/motion.generated.ts`, the scripts `check-tokens.ts`, `contrast.ts`, `palette.ts`, `lint-css.ts` and `budget.ts`, our own components and the `/_kit` route, the theme script with the Vite plugin that writes its CSP hash, `src/copy.ts`, and every package at a pinned version. Settings → Deployment, readable by every member and read-only (no Rename until PR 13), and the Settings layout that lists only the sections a role can open, with the 403 panel. The project page (`/p/:appId`). The account menu, the switcher's rows, and the phone menu sheet. The Failure rate tile's comparison line and the previous-release line on the failure-rate chart, with its key, tooltip and table caption. The loading rules (one box per value, regions that reveal from the top down), offline, and failed-refresh. The motion tokens, including `--ease-fade` and the exit tokens, and the lint rule that allows them. The screens match the mockups. `tests/screens.ts`, `tests/fixtures/seed.ts`, the Playwright config and `test:e2e:update`. `retouche-dev` (MIT, version pinned in the PR) is added as a development dependency with a `retouche.config.ts` that lists the console's own components: during `bun run dev` it marks call sites that override the design system's text styles and corners that don't nest. It never runs in CI or production. The UI checklist. Docs: a first `console.mdx` (sign-in, claim, reading a release, the comparison), with its `meta.json` entry. PR 9 extends it. | Browser tests: Chromium passkey claim and sign-in; WebKit screenshots at 375 px and 1,280 px in both themes for sign-in, claim, projects, channel, release and Settings → Deployment, with their empty and error states; 320 px reflow; reduced motion; axe; a new release reads "No count yet"; numbers equal `torq insights --days 14 --json`; each row of the comparison table on fixed counts, and the y maximum with and without the previous-release line; a viewer sees Deployment only (each later PR adds its section to this test); from PR 13, `/settings/members` shows a viewer the 403 panel; `data-stable` boxes don't move at the skeleton swap, and the four tiles are at least 116 px high in the skeleton with and without a comparison line; offline disables writes with the tooltip; budget |
| 9 | **Docs: the console** | M | Extends `console.mdx` (PR 8 wrote its first version). `self-hosting-and-costs.mdx`: the cost table; line 6 ("there are no accounts, billing or tenants") becomes "there is no billing and no tenants; member accounts live only on your server". `apps/docs/components/site/landing-page.tsx` line 111 ("No accounts, no Torq servers and no telemetry to us") becomes "No Torq servers and no telemetry to us; accounts live on your server". README to match. | Docs build |

### Phase 3: Actions, Pause, team

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 10 | **Server and protocol: Pause** | M | Device Worker changes, Pause: the launch query with `INDEXED BY releases_target_v2`, the admin `PATCH` field `paused`, the types, `torq rollout --pause` and `--unpause`, the state column in `torq releases`, and the `--resume` help text. Updates torq.md "Choosing the response" and "Admin endpoints", and the copy "pause it, resume it" (`apps/docs/components/site/landing-page.tsx` line 40, README) to "pause it, stop it". Docs: `rollouts-and-rollbacks.mdx`, `cli-reference.mdx`. | Each row of the state and action tables; a paused release is kept by devices running or staging it, and not offered to a new device; a newer release still reaches them; the existing cost bound (≤ 23) with 5 paused releases; `EXPLAIN QUERY PLAN` uses the index; e2e case |
| 11 | **Server: write actions and audit** | M | `src/releases.ts` with the shared rules. Console write routes, including rollback with `to`, `newest` and `embedded`. The admin routes keep their v4.1 bodies. Audit rows written only for real changes, in the same batch, with the release id as `target` and the `detail` each sentence needs (`release.created` `{ percent }`; `release.rollout` `{ from, to }`; `release.paused`, `release.unpaused` and `release.enabled` `{ percent }`; `release.rollback` `{ to, effect }`). The write rules join `pickPrevious()` and `previousRelease()` in `src/releases.ts`. torq.md "Admin endpoints" notes the audit log. Docs: `rollouts-and-rollbacks.mdx`. | Each action × credential writes its audit row, with `target` equal to the release id and the `detail` fields above, and a no-op writes none; a rollback writes `effect: stopped` rows for each release it stops and an `effect: enabled` row for the target; rollback to a paused t makes it live; `newest` stops only the newest enabled release, paused or not; v4.1 rollback body with no `to` still stops everything; the v4.1 CLI's calls against the new server; the new CLI's plain `torq rollback` against a v4.1 server stops only the newest release |
| 12 | **Console: actions and audit** | M | Raise slider with its presets, Pause and Unpause, Stop and Re-enable, the Roll back dialog, the estimates (D18) including "No count yet", type-to-confirm, the Release actions table, toasts with Undo and Unpause, the Unpause and Re-enable dialogs in full, `Cancel` in the ActionBar's box for Stop and Roll back sheets the `Actions…` box for states with no primary action, and the 400 ms ActionBar guard on every button change, the release page's Audit panel, Settings → Audit with its `?target=` chip, and chart events for release actions (the lane, glyphs, chips, the events part of the tooltip, keyboard, the Events column of the table view). Docs: `console.mdx` (actions, the audit log, chart events). | Browser tests: each action; a refused decrease; the slider can't go below the current value, with the keyboard or by dragging; Pause shows its toast and Unpause works from it; type-to-confirm appears above the threshold and for a release with no count; Roll back stays disabled until a target is chosen; a sheet with typed input doesn't close on Escape or a flick; a paused release's Raise dialog says it takes effect on unpause; a 409 reloads the release; Unpause opens on `Cancel` and shows the open-alert and auto-pause lines; a tap on the ActionBar within 400 ms of its button changing (after Pause, a refetch, or the toast's `Unpause…`) does nothing and shows no press; a state with no primary shows `Actions…`, and `Stop release…` is never the bar's own button; pausing a seeded release adds a pause mark on today in all four charts, reachable and readable with the keyboard; screenshots and axe for each dialog and sheet |
| 13 | **Team: invites, roles, members, passkeys** | M | Invite routes (options and finish, with `{ role, invitedBy }` from options) and screens, including the dead-link and already-signed-in states, role changes, the last-owner guard, and adding and removing passkeys. `GET /v1/dash/passkeys` and Settings → Passkeys, with the account menu's Passkeys item. The passkey check on add and remove (`reauth_at`, `reauth_required`), using the reauth routes PR 7 ships. `GET /v1/dash/members` with its `passkeys` count and `lastSeenAt`. `PATCH /v1/dash/settings` (`name`), and Rename on Settings → Deployment. Docs: `console.mdx`. | Invite single-use and expiry; in sequence: two owners, one demotes the other, then the last owner's demotion is refused; the last passkey can't be removed; `GET /v1/dash/passkeys` lists only the caller's passkeys; `invite/options` returns `role` and `invitedBy`; Chromium invite flow; an expired and a used invite show the same sentence; adding or removing a passkey without a passkey check in the last 5 minutes gets 403 `reauth_required`, and works after `reauth/finish`; a reauth credential from another member is refused; `DELETE /v1/dash/passkeys/:id` with another member's passkey id gets 404 and removes nothing; `PATCH /v1/dash/settings` changes only the keys sent and writes `settings.changed` with them; `GET /v1/dash/members` returns `passkeys` and `lastSeenAt`; a viewer's `/settings/members` shows the 403 panel |

### Phase 4: Checks, inbox, notifications

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 14 | **Server: checks and inbox** | L | Migration 0005. `checks/` (the six kinds, the lease, `check_runs`, auto-pause, the lifecycle) without the notification steps, which come in PR 16. `scheduled()` and the cron in `wrangler-config.ts`. `/v1/dash/checks/run`. `torq checks run --dry-run`. `thresholds` in `/v1/dash/me`. `item.opened` and `item.resolved` audit rows, written in the "Write the results" batch and by a member's Resolve or reopen of an alert (the transition table under Item lifecycle), with every item state write conditional on the state read, and the release id as `target`. The `regression` check calls `pickPrevious()` on the live set, with no extra query. The checks banner in the console. A seed script, `packages/torq-server/scripts/seed-checks.ts`, with 100 enabled releases × 14 days of stats. CPU is measured on a throwaway deployment with `wrangler tail`; if p95 is over 7 ms, the release cap drops first (100 → 50) and then the stats row cap (3,000 → 1,500). The result is recorded in `.egm/research/checks-cpu.md`. Docs: new `checks-and-notifications.mdx`, `cli-reference.mdx`. | Each kind's trigger and quiet case; minimum sample; late events; a baseline older than 30 days; auto-pause once, and not again after unpause; in sequence: a lease held, then a second run stops at once; each lifecycle transition in the table, and the audit row it writes (`reopened: true` on a reopen, none for a reopen after `quiet_until`); two writers racing on one item leave one audit row; a member's reopen keeps `first_at` and sends nothing; a member's Resolve of an alert writes `item.resolved` and of a report writes `item.updated`; `server_outdated` against `old-health-worker.ts`; the `regression` baseline equals the page's `previous` for the same seed; a release whose previous release isn't in the live set raises no regression and counts in `skipped`; query count at most 11 on a steady run (`console-checks.test.ts`) and at most 14 on a UTC day's first run (`console-checks-seed.test.ts`); the ramp check's read raises those to 12 and 15 |
| 15 | **Console and CLI: inbox and check settings** | M | Inbox screens (filters, acknowledge, resolve, assign, tags; updates at once with revert on failure; Undo on resolve; the shortcuts and their off switch; split view from 1,024 px; an alert's release actions). The threshold line on the failure-rate chart. Alert events on the charts (`item.opened`, `item.resolved`), with the mark linking to its item. The shortcuts overlay. Settings → Checks. `torq inbox`. Docs: `console.mdx`, `cli-reference.mdx`. | Browser tests: a forced 500 (`page.route`) reverts an action and shows an error toast; Undo reopens a resolved item and writes `item.opened` with `reopened: true`; `PUT /v1/dash/check-settings` with minimum launches under 20 gets 400 `invalid_request`, and the field says "Enter a whole number, 20 or more."; shortcuts don't fire in a text field and stop when turned off; the split view appears at 1,024 px; the inbox refetches every 5 minutes only while visible; two taps to Pause at 375 px; an alert mark and a chip that holds one show the critical triangle; `?` opens the overlay, and "Single-key shortcuts" off turns `?` off; screenshots and axe for the inbox screens. The shortcut map unit test. CLI tests |
| 16 | **Notifications: Slack, Discord, webhooks** | M | Migration 0006. Targets, the pick-and-send steps in `runChecks`, the outbox and retries, escaping, signing, Send test. `PATCH /v1/dash/alert-targets/:id` (`enabled`, `severities`; owner, session; audit `alert_target.updated`; a `PATCH` that changes nothing returns 200 and writes no audit row). The send step closes the unsent rows of a switched-off target. Settings → Notifications, with the On switch and "Change what it sends…". Docs: `checks-and-notifications.mdx`. | Payloads read from the sink worker; escaping cases (`<!channel>`, `@everyone`, backticks, `<http://x\|y>`, Discord's `[text](url)` and bare `https://`); signature verification; retry timing and `last_error`; `PATCH` is owner-and-session only, refuses an empty `severities` and unknown fields, and writes `alert_target.updated`; a switched-off target gets no new outbox rows, its unsent rows are closed with `error = 'target_off'` at the next run, and so are unsent rows of a severity it no longer takes; a `PATCH` that changes nothing returns 200 and writes no audit row; `migrations.test.ts` 0006 applies, and `alert_targets` has `created_by`, `last_error` and `last_error_at`; query count at most 13 and subrequests at most 22 |
| 17 | **Notifications: email** | S | The Resend target. `torq console email` (key from stdin). `settings.email_from`, and the "Email" sender form in Settings → Notifications. Docs: `checks-and-notifications.mdx`, `cli-reference.mdx`. | The sink worker receives the Resend call; address limit |

### Phase 5: Tokens

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 18 | **Server: personal and service tokens** | M | Migration 0007. The token check on both Workers (joined with `members`). Role limits. Session-only routes. Audit actors `pat:` and `svc:`. | A token beyond its role gets 403; revoked gets 401; a removed member's token gets 401; tokens can't reach session-only routes; `last_used_at` written at most hourly |
| 19 | **CLI and console: `torq login` and Settings → Tokens** | S | `torq login` and `logout`. D9's credential order in `readCredential`. The tokens screen. Docs: `publishing.mdx` (CI with a service token), `cli-reference.mdx`. | `.torq/token` is mode 0600; the credential order with `torq publish`; a bad token is rejected at login |

### Phase 6: Feedback and announcements

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 20 | **Design: feedback amendment to torq.md** | S | `torq.md` gains a Feedback section pointing here. The Non-Goal "Torq counts errors; it does not collect them" becomes "Torq counts errors; it does not collect crash reports or stack traces". The Non-Functional Requirements line "No user ids, IP addresses or device models are stored" applies to release data, and feedback stores what the app user sends, including the device model (see Personal data). No published docs change in this PR. | Review only |
| 21 | **Server and CLI: feedback** | M | Migration 0008. `POST /v1/feedback` and replies. The device Worker's three `ratelimits` bindings, per-install and daily limits. R2 `feedback/` keys. The prune step in `runChecks`. Console API for items, messages, screenshots, export and erase. Settings → Projects (rename, and feedback on or off with both confirmations) and Settings → Feedback (limits and retention). Notifications for reports. `torq feedback`. Docs: new `feedback.mdx` (what to tell app users), the privacy sentence in `insights.mdx` line 73, `cli-reference.mdx`. | Validation; image type check; per-install, per-IP and daily limits, with nothing written past the cap; numbering; erase removes rows and R2 objects; the bundle route never serves `feedback/` keys; prune once a day; the device Worker size check |
| 22 | **Server and CLI: announcements** | M | Migration 0009. Matching and the launch field, with the read's errors caught. Console API, including `GET /v1/dash/announcements/:id`. The Announcements screens: the list with its `Current` and `Ended` filter, the form and its limit row, the preview (a plain card until PR 23), Publish, End, Duplicate and the read-only page. `torq announce`. torq.md: the launch response and the cost model. Docs: `client-setup.mdx`, `cli-reference.mdx`. | Matching: platform, channel, binary version comparison, time window; at most 3; launch read cost with 100 ended announcements; a failing read still answers the launch; `show=current` returns showing and scheduled announcements ordered `starts_at DESC, id`, and `show=ended` is ordered `ends_at DESC, id`, with `createdByName`; the `(time, id)` cursor pages without a gap or a repeat across equal times |
| 23 | **SDK: announcements** | M | The native interface additions for announcements, `nitrogen/generated` regenerated, `useTorqAnnouncements`, the optional banner. The default banner's look, specified under Device SDK changes, with its values exported to the console, whose preview now draws from them. Docs: `client-setup.mdx`. | Swift and Kotlin storage tests; e2e round trip; the console preview matches the banner's values |
| 24 | **SDK and console: feedback** | L | The native interface additions for feedback, regenerated code, `Torq.sendFeedback`, screenshots on both platforms, the queue, the replies hook, the optional sheet. Console screens for feedback and replies: the Feedback page, the report detail (thread, reply box, screenshot, lightbox, device fields), Erase this install and Export. Docs: `client-setup.mdx`, `feedback.mdx`. | Native tests (queue limits, screenshot scaling, `readQueuedScreenshot` on both platforms); browser tests (the reply waits for the server and keeps its text on failure; a viewer's reply box is disabled; Erase starts on Cancel); e2e round trip; manual: a real screenshot from the iOS Simulator and an Android emulator |

### Phase 7: Docker

| # | PR | Size | Contents | Tests |
|---|----|------|----------|-------|
| 25 | **Server: Bun entry and adapters** | L | `bun.ts`, `d1-sqlite.ts`, `r2-disk.ts`, migrations with `VACUUM INTO` backups, static files with the `_headers` CSP, the timer, the client IP rule, the webhook guard. The server build outputs `dist/bun.js` and copies the console to `dist/console/`. | `test-bun/`: adapter tests including `batch` rollback and `meta.changes`; SSRF cases; a backup is made before a migration; a newer database is refused |
| 26 | **Tests: one suite, two targets** | M | `test/target.ts` and the move of Cloudflare-only tests. `bun run e2e --target docker` starts `bun dist/bun.js` directly (no container) on a temporary data folder; `--target` is parsed in `e2e/run.ts`. The `bun-target` CI job. | The full server suite passes on both targets; e2e passes with `--target docker` |
| 27 | **Docker: image, compose, CLI target** | M | `packages/torq-server/Dockerfile`. Compose, Caddyfile and `.env` templates in the CLI. `torq init --target docker` and `torq deploy` for Docker; `TorqConfig` gains `target`. The `docker` CI job builds the image, then runs compose with a CI override (`build:` instead of `image:`, and a Caddyfile with `localhost` and `tls internal`), then requests `/v1/health` over HTTPS. RELEASING.md gains "Docker image": build, tag `ghcr.io/vanitascaesar1/torq-server:<version>`, push, done by the owner. Docs: new `self-hosting-docker.mdx`, `cli-reference.mdx`. | The CI smoke test; `deploy` keeps `target` in `torq.json`; `docker compose config` accepts the generated folder |

**Effort**

| Phases | PRs | Days |
|--------|-----|------|
| 0-5 | 1-19 | about 78 |
| 6 | 20-24 | about 23 |
| 7 | 25-27 | about 18 |

That is about 119 working days: 24 weeks for one developer. With two developers, Phases 6 and 7 can run at the same
time. Whichever lands second extends the other's tests: feedback and announcements in the Bun suite, or the Bun
adapters under the feedback routes.

**Milestones a developer can see**

*   **End of Phase 2:** a read-only console on Cloudflare.
*   **End of Phase 3:** the console can change releases.
*   **End of Phase 4:** notifications.
*   **End of Phase 6:** feedback.
*   **End of Phase 7:** Docker.

### Verification Plan

*   **Every PR:** `bun run typecheck` and `bun run test`.
    *   Server, CLI or protocol changes also run `bun run e2e`.
    *   Packaging changes also run `bun run smoke:pack`.
    *   SDK changes also run `swift test` and `./gradlew test`.
*   **Console PRs:** the browser tests and the budget, and the UI checklist. The Chart events, Comparison, ActionBar
    guard and Loading without shift rows in Checking the design are part of the tests of the PRs they name.
*   **PR 1:** `proto-check.mjs` passes on the prototype, and the review rubric is applied to the new mockup pages.
*   **Manual checks.** These are done by the PR author and recorded in the PR description: what ran, on what, and
    the result. Simulator and emulator checks use the e2e harness's `wrangler dev` with the local-networking
    exception in the test app's `Info.plist`, as torq.md's Verification Plan does.
    *   **Phase 2:** a real Cloudflare deployment, upgraded from v4.1, is claimed. Its console numbers for an existing
        app equal `torq insights --days 14 --json`.
    *   **Phase 3** (on the iOS Simulator):
        *   a paused release stays on a device that has it;
        *   a fresh install doesn't get the paused release;
        *   a stopped release leaves the device on its next launch.
    *   **Phase 3, in the console** (on a real phone, or the iOS Simulator's Safari): Pause from the sheet, then
        Unpause from the toast; the pause mark appears on today's chart events, and the bar's button reads `Actions…`, and the
        Stop sheet (opened from `Actions…`) has `Cancel` where the ActionBar's button was.
    *   **Phase 4** (on a real deployment):
        *   a seeded bad release (`js_error` on 10% of 200 first launches) sends one Slack message within 15 minutes,
            and a healthy one sends none;
        *   with auto-pause on, the bad release pauses once;
        *   the alert's opening is marked on the release's charts and links to its item, and resolving it adds a
            resolved mark;
        *   switching a notification target off stops its messages, and switching it on resumes them;
        *   redeploying the device Worker with the v4.1 CLI raises `server_outdated`.
    *   **Phase 6:** a report with a screenshot, from the iOS Simulator and from an Android emulator, appears in the
        console, and a reply reaches the app.
    *   **Phase 7:** a NitroUI app on the iOS Simulator updates from the Docker server over HTTPS, with Caddy's internal
        certificate authority trusted on the simulator.
