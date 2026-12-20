# Release labels, a ship check for CI, and install reports

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.4.0: #103 (labels), #104 (labels in the CLI and console), #105 (SDK
    labels), #106 (`publish --check`) and #107 (install reports). The design is #102, merged on 2026-12-09.
*   **Version:** r4 (Stage 5-9 review fixes applied)
*   **Date:** 2026-12-09
*   **Amends:** [`docs/designs/torq.md`](torq.md), [`docs/designs/update-control.md`](update-control.md) and
    [`docs/designs/dashboard.md`](dashboard.md); "Sections of earlier designs this amends" in the Technical Plan names
    each section.
*   **Inputs:** a concepts brief and a prior-art pass over the hot-updater, expo-updates, eas-cli and CodePush source.
    Both are kept in the author's `.egm/` folder, outside the repository; Additional Resources lists the sources.

--------------------------------------------------------------------------------

## Overview

Torq 0.4 adds three features that make releases easier to name, automate and support:

1.  **Release labels.** Every release gets a short name, `v1`, `v2`, `v3` and so on, counted separately for each app,
    platform and channel. People use the label in the CLI, the console, alerts and the app. The release id stays the
    real identity; the label is a name for people. Labels compare only within one platform and channel: one publish
    can be iOS `v13` and Android `v9`.
2.  **A ship check for CI.** `torq publish --check` tells a script whether the code in the working tree can go out as
    an update or needs a store build, with an exit code a script can branch on and one JSON shape.
3.  **Install reports.** `Torq.getLastInstallReport()` tells the app what happened the last time this device downloaded
    and installed an update: it was staged, or it failed, at which step, and which of Torq's checks refused it.

All three reuse what Torq already has: the server's release table and signed launch answers, the framework id that
devices report, and the device's own state. None needs a new Worker, a new paid Cloudflare product or an extra request
or database read per launch.

### Terms

*   **Label:** `v<N>`, a release's number within its app id, platform and channel. Stored as the integer N.
*   **Ship check:** `torq publish --check`, which answers "update or store build?" without publishing.
*   **OTA:** over the air: a JavaScript update Torq delivers, as opposed to a store build.
*   **Install:** what follows the server's offer of an update: the download, the checks, and staging. A check that ends
    without an offer is not an install.
*   **Install report:** the record of the last install on this device, as `getLastInstallReport()` returns it.
*   **Current release:** the release this runtime runs (`globalThis.__torqUpdateId`), or the embedded bundle.

## The Problem

**Nobody can name a release.** A release is a UUIDv7 such as `01a256e7-eafe-7742-9f54-9accb9e98d76`. Support staff,
crash reports and team chat need something a person can say and compare: "is your phone on v12 or v13?". The server's
`seq` column is no help: it is one counter for every app, platform and channel on the server, so it jumps and means
nothing to a reader. hot-updater 1.2 and CodePush both give releases short per-channel numbers for this reason.

**CI can't ask whether a change can ship as an update.** Torq already knows the answer: an update runs only on a binary
with the same framework id, and `torq publish` refuses an id no device has reported. But the answer only shows up as a
refused publish or a line in `torq doctor`'s output. A release job that should "publish an update if possible,
otherwise tell us to make a store build" has to publish, parse the error text, and guess whether a network failure
meant "no".

**An app can't explain a failed install.** When the server offered an update and the device then could not take it (a
download was cut off, a signature did not verify, a bundle was built for another framework), `checkForUpdate()` returns
`{ status: 'error', reason: 'failed' }` with an internal `detail` meant for logs, and after a restart even that is gone.
The device counts these failures as events for the server, then drops them once they are uploaded. The app can't tell
the person or its support team what went wrong. (When no update was offered at all, because of a rollout, no network or
nothing newer, `checkForUpdate()` and `lastCheckedAt` already say so.)

## Goals

*   **Labels**
    *   Every release published to a 0.4 server has a label `v<N>`, where N starts at 1 and only goes up for each (app
        id, platform, channel). Two releases on the same app, platform and channel never share a label, also when two
        publishes run at the same moment, as long as nobody deletes release rows by hand.
    *   The label appears in `torq publish`'s output, `torq releases`, `torq insights`, `torq rollout`,
        `torq rollback --to`, the console's release views, alert and notification text, and in the app as
        `useTorq().currentLabel` and `pendingUpdate.label`. Every CLI command that takes a release id also accepts a
        label, with a platform and channel to resolve it.
    *   On a binary with signed answers, the app shows a label only when a verified answer from the server named it. It
        never shows a label it cannot check, and never shows a staged release's label as the running one.
*   **Ship check**
    *   `torq publish --check` exits 0 when an update built from the working tree can reach devices, 10 when the
        change needs a store build, and 1 when the check could not answer. A check that could not reach the server
        never exits 10. It does not predict refusals that only happen at upload (token permissions, an old server).
    *   `torq publish --check --json` prints one JSON object with the same keys in every outcome, and the human output
        names the reason in one line per platform.
*   **Install reports**
    *   After any finished install (staged or failed), `getLastInstallReport()` returns it, with an error code from a
        documented list. On a 0.4 binary it is still there after a restart; on a 0.2 or 0.3 binary it lasts until the
        next restart.
    *   A report never says an update is fine when it later failed its 5-second health window: the launch outcome is
        reported separately from the install.

## Non-Goals

Amended by [binary-registration.md](binary-registration.md): "A store-build registry" is superseded.

*   **Byte patches, pull request previews and a shared key vault.** The owner ranked these second, for a later version.
*   **Building or submitting store binaries.** Ranked last, and outside Torq's scope today.
*   **Labels inside the release-signed manifest.** The CLI signs before the server picks the number. The server's signed
    launch answer carries the label instead (see the Technical Plan).
*   **Labels that compare across platforms or binaries.** iOS `v13` and Android `v13` are unrelated releases, and the
    newest label on a channel may target a newer binary than a given phone has.
*   **Download progress.** NitroUI's `fetch` can't stream response bodies yet ([update-control.md](update-control.md),
    "Future Improvements").
*   **A store-build registry.** `torq publish --check` relies on the framework ids devices report, not on a list of
    builds CI uploads. Superseded by [binary-registration.md](binary-registration.md): `torq binaries register`
    records a build before any device launches it.
*   **Sending install reports to the server.** The failure events the device already uploads carry the reasons the
    server needs. The report is for the app and the person using it.
*   **Renumbering or reusing labels.** A label is never given to a second release, including after a release is
    disabled.

## Open Questions

None. The owner's choices from the brief (labels per platform and channel, `--check` as a flag, the report in
JavaScript with native storage, no `waiting` launch state) are recorded in the sections below.

## Critical User Journeys (CUJs)

### CUJ 1: Support asks which release a phone runs

A person reports a bug. The app's support screen shows "Version 2.4.0, update v13" from `useTorq().currentLabel`.
Support runs `torq insights --platform ios` and finds the `ios v13` block, or `torq rollback --platform ios --to v12`
if v13 is the cause. Nobody copies a UUID.

### CUJ 2: CI decides between an update and a store build

A push to `main` runs `bunx torq publish --check --json`. On 0, the job runs `bunx torq publish`. On 10, it fails with
"needs a store build" and the JSON names the platform and framework id. On any other code it fails without publishing
and without guessing.

### CUJ 3: An app explains a failed update

A download is cut off on a train. The next time the person opens the support screen, the app calls
`Torq.getLastInstallReport()` and shows "The last update (v13) did not finish downloading". If the update staged and
then crashed in its first 5 seconds, the same screen shows "v13 installed but failed to start; you are on v12".

## Technical Plan (Architecture)

### Where the work happens

Publishing (CLI to the Worker):

```text
CLI ──manifest + signature + bundle──▶ Worker: INSERT release; a trigger sets label = MAX + 1
CLI ◀──────── { release: { id, label, ... } }
```

The ship check (CLI only, no write):

```text
torq publish --check: build ─▶ framework id ─▶ GET /v1/admin/binaries + publish's other checks ─▶ exit 0 | 10 | 1
```

Launch (every runtime start, and `checkForUpdate()`):

```text
device JS ──request (currentUpdateId, ...)──▶ Worker: candidates + current release by primary key (label from both)
device JS ◀──answer, signed on v2: currentLabel?, and label? on `update`
device JS on `update`: download ─▶ verify ─▶ stage ─▶ install report ─▶ native setInstallReport (0.4) or memory
```

### 1. Release labels

**Data.** Migration `0011_release_labels.sql` adds the column, numbers existing rows, adds a trigger that numbers every
new row, and adds a unique index:

```sql
ALTER TABLE releases ADD COLUMN label INTEGER;

UPDATE releases SET label = (
  SELECT n FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY app_id, platform, channel ORDER BY seq) AS n FROM releases
  ) AS numbered WHERE numbered.id = releases.id
);

CREATE TRIGGER releases_label_assign AFTER INSERT ON releases
WHEN NEW.label IS NULL
BEGIN
  UPDATE releases SET label = (
    SELECT COALESCE(MAX(label), 0) + 1 FROM releases
    WHERE app_id = NEW.app_id AND platform = NEW.platform AND channel = NEW.channel
  ) WHERE id = NEW.id;
END;

CREATE UNIQUE INDEX releases_label ON releases (app_id, platform, channel, label);
```

Existing releases get labels in the order they were published, starting at `v1` per app, platform and channel. The
column stays nullable in SQL only because `ALTER TABLE` cannot add a `NOT NULL` column without a default; the trigger
gives every new row a value.

**Assigning a number.** The publish `INSERT` in `admin.ts` does not name `label`; the trigger sets it inside the same
statement. This matters during an upgrade: `torq deploy` applies migrations before it deploys the new Worker, so for a
short time (or longer, if the Worker deploy fails) the old Worker publishes into the new schema. Its inserts get labels
too, because the trigger runs whichever Worker made the insert. `publish` already reads the row back after the insert,
so the response carries the label with no change to that read.

This is the schema's first trigger. It is used because it is the one place that covers both Workers during an upgrade;
later migrations should not take it as licence to move logic into SQL.

D1 runs the statements of one database one at a time, and the Docker target's SQLite has one writer, so two publishes
cannot read the same `MAX`. The unique index is a silent backstop for hand-edited data, not an error path the CLI
handles. Torq's own code never deletes a release row (rollback and pause only disable releases),
so `MAX + 1` never hands out a number twice unless someone deletes rows by hand. A refused or failed publish rolls
back its insert, so no gaps occur today; the docs still allow gaps, so nothing may depend on there being none.

**The admin API.** `Release` in `torq-protocol/src/api.ts` gains `label: number`, and every response that returns a
release has it. There is no `label=` query: a 0.3 server would ignore an unknown query and return the newest releases,
so a 0.4 CLI could act on the wrong one. The CLI resolves a label itself (see "Where people see it"). Rows of
`GET /v1/admin/insights` gain `label`, from a join on `releases` (the query already reads that table), so a 90-day
window labels every release in it.

**The launch answer.** Two optional fields in the answer body, which protocol v2 signs as a whole:

*   `label`: on an `update` answer, the offered release's label.
*   `currentLabel`: on any answer, the label of the release the request names in `currentUpdateId`, when that id is a
    release on this server for the same app, platform, channel and framework id. Left out for the embedded bundle and
    an unknown id.

`queryCandidates` in `torq-server/src/launch.ts` already reads the request's `currentUpdateId` by primary key, in
parallel with the candidate read. Today that read filters `AND enabled = 1`. It now reads `label` and `enabled`, drops
that filter, and `queryCandidates` drops disabled rows in JavaScript before they join the candidates, so choosing a
target is unchanged. `currentLabel` comes from that row, enabled or not. It is still one row by primary key: no extra
read, no extra round trip, and `rows_read` per launch is unchanged.

Older devices parse answers as loose objects and ignore both fields. On a binary with signed answers, JavaScript reads
the labels only from an answer that `verifyLaunchAnswer` accepted, so a proxy cannot show a false label. On a binary
without signed answers the label is as trustworthy as the rest of that answer, the same as announcements.

**On the device.** `useTorq()` gains `currentLabel: number | null`, and `PendingUpdate` gains `label: number | null`,
from the answer that offered it. The request's `currentUpdateId` is `pending ?? current`, so after an update stages in
this runtime, a later check names the staged release, not the running one. The SDK therefore takes `currentLabel` only
from an answer to a request whose `currentUpdateId` equals the current release (`__torqUpdateId`; for the embedded
bundle the field is left out and `currentLabel` stays null). Otherwise it keeps the value it has. On the next runtime,
`beginLaunch()` has loaded the staged release, so the request names the running release again.

`currentLabel` is null until this runtime's first answered check. That includes the first run of a new update:
`waitOnLaunch` skips its wait in that runtime, so the label arrives with the launch check, after the first render.
Nothing is stored natively (Alternative D).

**Where people see it.** Output that can span platforms names the platform with the label:

*   `torq publish` prints `Published ios release v13 (01a256e7-eafe-7742-9f54-9accb9e98d76) on channel production,
    rollout 100%`, with the full id in the parentheses so scripts can still read it. Against a server without labels it prints today's line.
*   `torq releases` gets a first column `label` (empty when the server has none).
*   `torq insights` heads each block with `ios v13 <id>`; a row without `label` (an older server) shows the id only.
    `--json` gate results gain `label` (null when unknown).
*   `torq rollout <release>`, `torq rollback --to <release>` and `torq insights --release <release>` take `v13` or an
    id. A label needs one platform and one channel: `rollback` and `insights` use their existing `--platform` and
    `--channel`, and `rollout` gains both (channel defaults to `torq.json`, as elsewhere). A label with no platform, or
    with `all`, is a usage error that names the flag. `insights --release v13` resolves the label from the insights rows
    it already loads, so it is not limited to the newest 100 releases; when no row in the window has that label (a
    release with no events yet), it falls back to the releases list.
*   The console shows the label beside the release id on the release page, the channel table and the channel's
    activity list (audit entries whose target is a release).
*   Alert and notification messages name the release on their "where" line: `myapp · ios · production · v13`. Webhook
    items gain `label: number | null`. The console inbox is unchanged.

`rollout` and `rollback` resolve `v<N>` from `GET /v1/admin/releases?limit=100` for that app, platform and channel and
keep the row whose `label` equals N. Rows without a `label` field mean a server older than 0.4: the CLI refuses with
"this server is too old for labels; run `torq deploy`" and never falls back to another row. A label older than the
newest 100 releases is reported as "not among the newest 100 releases; pass the release id".

**Rollback.** `torq rollback --to v12` makes v12 live again (enabled and not paused, as `releases.ts` does today) and
disables every newer release on that channel, for every framework id. Devices go back to the release that already has
`v12`. No new label is made, unlike hot-updater and CodePush, which copy the old release as a new one. The label people
see after a rollback is the old one, which is what they asked for.

### 2. `torq publish --check`

Amended by [react-native.md](react-native.md): for a React Native project `--check` computes the fingerprint and compares
the bytecode version of this machine's hermesc with the registered builds on it. It does not bundle. The exit codes are
unchanged.

Amended by [experiments.md](experiments.md): each platform entry gains `experiment`, and the text output names a running experiment; the exit codes are unchanged.

Amended by [binary-registration.md](binary-registration.md): `ota` covers registered builds, with new keys, lines and
`otherFrameworkIds`.

The brief called this `torq check`. The CLI already has `torq checks` (alert checks), and two commands one letter
apart would be mixed up, so it is a flag on the command whose refusal it predicts (Alternative F).

`torq publish --check [--platform ios|android|all] [--channel c] [--json]` answers one question: can an update built
from this working tree reach devices? It runs the checks `publish` makes before it signs, and stops there:

*   It builds the bundle for each platform and reads `/v1/admin/binaries`, as `publish` does.
*   It runs `signedAnswerProblems` (protocol below 2, a missing or wrong server key, no statement, an old
    `nitro-ui-torq`) when the app uses signed answers, because a device would refuse the answers otherwise.

It does not read the private signing key, so it runs in pull-request jobs that have no signing secret; its credential
needs only the `read` permission. It is the `--dry-run` path with a fixed result: `doctor` (which is
`publish --dry-run`) keeps its human output and tolerates a missing server, and `--check` turns the same findings into
an exit code and needs a server and a credential. A framework id that no device of that app and platform has reported
and no build registered for the channel carries gives 10. A signed-answer problem gives 1.

It does not predict refusals that only happen at upload: a credential without `release.upload`, a missing signing key,
`--critical` on a server older than 0.3, or a server error during the upload. It does not repeat checks only the
device can make (native classes, fonts, the Hermes bytecode version of a binary); `publish` has the same limits today.
The docs name both lists.

Platforms default to `all`, checked iOS then Android. An error stops the run; `platforms` holds what was checked
before it.

Exit codes:

| Code | Meaning |
|------|---------|
| 0 | Every platform checked can take this code as an update. |
| 10 | At least one platform needs a store build: no device has reported its framework id and no build registered for the channel carries it. |
| 1 | The check could not answer, or devices would refuse the answers: no server or credential, a network or server error, the build failed, a signed-answer problem, a console that could not be read, or a release older than a registered build no device has launched. |

1 overrides 10: if one platform needs a store build and the next check fails, the result is 1. A failure to reach the
server is always 1, never 10. `runPublish` returns its exit code, as `runInsights` does for `--fail-if`. The code is 10,
not `--fail-if`'s 2, because "needs a store build" is a normal answer, not a tripped health gate, and a CI script may
run both commands.

Flags: `--rollout`, `--message` and `--critical` are accepted and ignored, so a job can add `--check` to its publish
line. `--force` and `--dry-run` with `--check` are usage errors (1).

`--json` prints one object on stdout, with the same keys in every outcome:

| Field | Type | Meaning |
|-------|------|---------|
| `result` | `"ota" \| "store_build" \| "error"` | Matches the exit code 0, 10 or 1. |
| `platforms` | array | One entry per platform checked, in order. |
| `platforms[].platform` | `"ios" \| "android"` | |
| `platforms[].ota` | boolean | This platform can take the code as an update. |
| `platforms[].source` | `"reported" \| "registered" \| null` | Why `ota` is true; null when it is false. |
| `platforms[].registeredAt` | string or null | When a build with this id was registered. |
| `platforms[].unlaunched` | array | `{ binaryVersion, channel, registeredAt, commit }` for each version of this id registered and not launched. |
| `platforms[].frameworkId` | string | The bundle's framework id, 64 hex characters. |
| `platforms[].firstSeen` | string or null | When a device first reported that id (the earliest across binary versions); null when none has. |
| `platforms[].otherFrameworkIds` | array | `{ frameworkId, source, firstSeen, registeredAt, binaryVersions }` for each other framework id known for the app and platform, newest first; `[]` when none ([binary-registration.md](binary-registration.md), the reach report). |
| `error` | object or null | `{ message }` when `result` is `error`, else null. The message is for people; scripts branch on `result`. |

`ota: false` always means no device has reported the framework id and no build registered it; a script needs no other
field to tell why. A usage
error exits 1 before any output, as other commands do, so it never appears in JSON.

```json
{ "result": "ota", "error": null,
  "platforms": [{ "platform": "ios", "ota": true, "frameworkId": "3751…",
                  "firstSeen": "2026-12-08T18:20:01Z" }] }
{ "result": "store_build", "error": null,
  "platforms": [{ "platform": "ios", "ota": false, "frameworkId": "df5c…",
                  "firstSeen": null }] }
{ "result": "error", "platforms": [],
  "error": { "message": "could not reach https://torq.example.workers.dev" } }
```

(Framework ids are shortened here; the output has all 64 characters.)

Without `--json`, it prints one line per platform on stdout, such as `ios: can ship as an update (framework id 3751…
reported since 8 Dec)` or `android: needs a store build (no device has reported framework id df5c…)`. Exit 10 prints
nothing on stderr; exit 1 prints the error there, as other commands do.

The docs get a GitHub Actions example: run `bunx torq publish --check --json`; on 0, `bunx torq publish`; on 10, fail
the job with "make a store build"; on any other code, fail without publishing. It sets `concurrency:` per channel so
two pushes do not publish at once.

### 3. Install reports

Amended by [update-assets.md](update-assets.md): asset failures map to existing steps and codes.

An install is what happens after the server offers an update: download, verification, staging. Checks that end before
an offer (no answer, a refused answer, `none`, a server rollback) are not installs; `checkForUpdate()` already returns
them. This keeps the report about one release.

**Shape** (new in `nitro-ui-torq/src/types.ts`):

```ts
interface InstallReport {
  releaseId: string | null   // null only when the offered manifest did not parse (code `invalid`)
  label: number | null
  at: number                 // epoch ms when the install ended
  install:
    | { outcome: 'staged' }
    | { outcome: 'failed'; step: 'download' | 'verify' | 'stage'; code: InstallErrorCode }
  launch: { outcome: 'healthy' } | { outcome: 'failed' } | null
}
type InstallErrorCode =
  | 'network' | 'server' | 'invalid' | 'incompatible' | 'signature' | 'hash' | 'bytecode' | 'failed_before'
  | 'storage' | 'unknown'
```

`network`, `invalid`, `incompatible`, `signature`, `hash`, `bytecode` and `failed_before` are the reasons the device
already sends to the server ([torq.md](torq.md), "Native verification (`stageUpdate`)"), so a report and `torq insights`
use the same words. `server`, `storage` and `unknown` exist only in reports. `step` is the part of the install that was
running when it ended; the table shows where each code comes from:

| Step | Codes | Source |
|------|-------|--------|
| `download` | `network` | The bundle request threw `NetworkFailure` (no connection, the timeout, a body cut off). |
| `download` | `server` | The bundle request got an error status, such as 404 or 500. |
| `verify` | `invalid`, `incompatible`, `signature`, `hash`, `bytecode`, `failed_before` | JavaScript's manifest checks, or native `stageUpdate`'s reason. |
| `stage` | `storage` | Native `stageUpdate` returned `write_failed`. |
| `stage` | `unknown` | Native `stageUpdate` threw. |
| `verify` | `unknown` | A manifest check threw (for example `hasHybridClass`). |

Asset downloads, which run before the bundle's, map to the same steps and codes (update-assets.md section 4):

| `fetchAssets` answer | Step | Code |
|----------------------|------|------|
| `hash` | `verify` | `hash` |
| `missing`, `server` | `download` | `server` |
| `network` | `download` | `network` |
| `storage` | `stage` | `storage` |
| `invalid`, `signature`, `incompatible`, `failed_before` | `verify` | the same word |
| a rejected promise or a throw | `download` | `unknown` |

The download step has no `unknown`: the download helper turns every throw into `NetworkFailure`. `server` exists only
in the report: for `checkForUpdate()` an error status on the bundle stays `network`, with its 60-second retry floor, as
today. Codes can be added in a minor version and are never renamed or removed; the docs tell apps to treat an unknown
code as `unknown`.

`launch` is derived by JavaScript when the report is read, and only for `install.outcome === 'staged'`: `healthy` when
`getState().current` is that release and confirmed, `failed` when its id is in `failed`, otherwise null. Null means "not
known": not yet started, inside its first 5 seconds, or replaced since (a later update or a server rollback); apps show
nothing for it. It is separate from `install`, so a staged update that then failed is never reported as fine. The reason
a launch failed is in `torq insights`, which already has it from the device's events.

**Who writes it.** JavaScript runs the whole install, so JavaScript writes the report. The call to `stageOffered` in
`launch.ts` is wrapped so that every way out of the offer path, a return or a throw, becomes exactly one report, except
a successful `sameAsRunning` (the offer was the release already running, so nothing was installed; if restaging it
fails, that is reported like any failed install). Today a `NetworkFailure` from the download leaves `stageOffered` as a
throw that only `runLaunchCheck` catches; the wrapper writes the report and rethrows, so `runLaunchCheck` behaves as
today. A check that ends before an offer leaves the previous report as it was.

**Where it lives.**

*   On a 0.4 binary: two new native methods. `setInstallReport(json: string)` saves the string as the `installReport`
    field of `state.json`; `getInstallReport(): string` returns it, or `""` when there is none. Native never parses
    it, so Swift and Kotlin don't depend on the report's shape. `beginLaunch()` clears it on a binary change, with the
    fields it already clears there, so a store upgrade does not show the old binary's report. `getState()` does not
    include it (the store drops it from the state JSON, as it does feedback). A stored value that does not parse reads
    as null in JavaScript.
*   On a 0.2 or 0.3 binary (the methods are missing): JavaScript keeps the report in memory for this runtime. Its
    `launch` is always null there: an update staged in this runtime has not run yet. After a restart the report is gone
    and `getLastInstallReport()` returns null.

**API.** `Torq.getLastInstallReport(): InstallReport | null`, synchronous (native reads come from memory on 0.4
binaries, as `getState` does). Not added to `useTorq()`, which re-renders on change: an app reads the report when it
shows an error or a support screen (Alternative L).

### Compatibility

| Combination | Behaviour |
|-------------|-----------|
| CLI 0.4, server 0.3 | Publishing works and prints no label. A `v<N>` argument is refused with "run `torq deploy`". `--check` works (it needs no new endpoint). `insights` prints ids. |
| CLI 0.3, server 0.4 | Unchanged; the CLI ignores the `label` fields. |
| `nitro-ui-torq` 0.4 JavaScript, server 0.3 | `currentLabel` and `pendingUpdate.label` stay null. Install reports work. |
| `nitro-ui-torq` 0.4 JavaScript on a 0.2 or 0.3 binary | `currentLabel`, `pendingUpdate.label` and `getLastInstallReport()` work; the report lasts until the next restart and its `launch` is null. Nothing throws. |
| A 0.2 or 0.3 binary's own JavaScript, server 0.4 | The answer's new fields are ignored. |

The console ships inside the server, so the two always match.

### Sections of earlier designs this amends

*   [`torq.md`](torq.md):
    *   "D1 schema": the `label` column, the trigger and the index.
    *   "Admin endpoints": `label` on releases and on insights rows.
    *   "Public endpoints": the two answer fields; the current-release read no longer filters `enabled`.
    *   "Storage": `installReport` in `state.json`.
    *   "`beginLaunch()`: once per load, before any JavaScript": clears `installReport` on a binary change.
    *   "Native module spec": `setInstallReport` and `getInstallReport`.
    *   "CLI": `--check`, labels as arguments, `rollout --platform/--channel`, the new output.
    *   "Future Improvements": `torq binaries register` would close `--check`'s first-release gap.
*   [`update-control.md`](update-control.md), "Public API": `useTorq()` gains `currentLabel`; `PendingUpdate` gains
    `label`; `Torq.getLastInstallReport()`.
*   [`dashboard.md`](dashboard.md): the label on the release page, the channel table and the channel's activity list,
    and in alert and notification text and webhook items.

## Alternatives Considered

### Alternative A: A counter table for labels (hot-updater)

hot-updater keeps a `label_sequences` row per channel and platform, bumps it in the publish transaction, and has retry
and repair code for races.

*   **Pros:** works on databases with concurrent writers; does not depend on rows never being deleted.
*   **Cons:** an extra table to keep in step with `releases`; a reset (hot-updater does one when a channel is deleted)
    restarts the numbers.
*   **Reason for Rejection:** D1 and the Docker target's SQLite have one writer, and Torq never deletes a release, so
    `MAX + 1` in a trigger gives the same guarantee with nothing to keep in step.

### Alternative B: The label inside the signed manifest

*   **Pros:** the release key vouches for the label on every binary, including ones without signed answers.
*   **Cons:** the CLI signs before the server picks the number, so the CLI would have to ask for a number first (a
    second request, and a reservation a failed upload leaves unused) or pick it itself and race other publishers.
*   **Reason for Rejection:** the signed launch answer already covers binaries with signed answers, which every build
    made since 0.2 has once `torq deploy` certified the app.

### Alternative C: Labels from history length (CodePush)

CodePush's JSON store numbers a release by the length of its history, and its Azure store from the last history entry,
without a lock.

*   **Pros:** no schema change.
*   **Cons:** both can hand out a number twice.
*   **Reason for Rejection:** a label that two releases can share is worse than none.

### Alternative D: The label stored natively with the staged update

Native would keep each update's label in `state.json`, so the app knows it at once after a restart.

*   **Pros:** `currentLabel` from the first render, also on the first run of a new update.
*   **Cons:** a new native field and a new binary for a value shown only to people.
*   **Reason for Rejection:** the gap is one launch check, and the label only labels things for people; nothing in the
    app decides on it. It can be added later without a protocol change.

### Alternative E: A rollback makes a new label (hot-updater, CodePush)

Those systems copy the old release as a new one, so a rollback to v12 shows up as v14.

*   **Pros:** labels only ever go up on a device.
*   **Cons:** Torq's rollback disables newer releases and leaves the old one as it was, so "v14" would name a release
    that does not exist as a row, and support staff would see "v14" on a phone that runs v12's code.
*   **Reason for Rejection:** the label must name the code the phone runs.

### Alternative F: `torq check` as its own command, or `--json` on `doctor`

*   **Pros:** a short command name; `doctor` already prints the same findings.
*   **Cons:** `torq checks` (alert checks) already exists, one letter apart. `doctor` is a human report with no
    contract on its exit code.
*   **Reason for Rejection:** the exit codes predict `publish`'s framework-id refusal, so they belong on `publish`.
    There `publish`, `doctor` and `--check` share the same findings; `--check` also needs a server and a credential.

### Alternative G: Exit 0 for "needs a store build", with the answer only in JSON (hot-updater, EAS)

`native-build find` and `eas fingerprint:compare` both exit 0 when no build matches.

*   **Pros:** one success code; the answer is in one place.
*   **Cons:** every CI job needs `jq`, and a script that forgets the field treats "needs a store build" as success.
*   **Reason for Rejection:** a distinct code (10) lets a plain shell script branch, JSON is still there, and the rule
    that a failed lookup never looks like "needs a store build" is easier to keep with codes.

### Alternative H: A store-build registry (hot-updater)

Amended by [binary-registration.md](binary-registration.md): this alternative is now adopted.

CI would record each store build's framework id when it is made, so `--check` knows about a build before any device
opens it.

*   **Pros:** no first-release gap.
*   **Cons:** Torq does not make store builds, and a registry can list a build nobody installed; a device report cannot.
*   **Reason for Rejection (for now):** right after a new store build, `--check` said 10 until one device opened it,
    the same gap `publish` had. `torq binaries register` closes it: `--check` and `publish` count a registered build for
    its channel (binary-registration.md, PR 5).

### Alternative I: Device counts and last-seen time in `--check`

*   **Pros:** shows whether an id is in active use.
*   **Cons:** `binaries` stores only when an id was first seen. A count or last-seen time means a write per launch,
    which the cost model avoids.
*   **Reason for Rejection:** `firstSeen` is enough to tell a fresh id from an old one.

### Alternative J: Install reports only in native (hot-updater)

hot-updater writes `install-report-v1.json` from native code.

*   **Pros:** native sees every step.
*   **Cons:** in Torq the download and the manifest checks happen in JavaScript, which already knows each outcome; a
    native report would need a new binary to report anything at all.
*   **Reason for Rejection:** building the report in JavaScript gives 0.2 and 0.3 binaries reports too (in memory), and
    native only stores a string.

### Alternative K: Install reports sent to the server

Like expo-updates' recent-failure headers.

*   **Pros:** the server sees reports.
*   **Cons:** the device already uploads a `failed` or `rejected` event with the same reason, which `torq insights` and
    the console show.
*   **Reason for Rejection:** a second copy would double what the server stores.

### Alternative L: The install report in `useTorq()`

*   **Pros:** reactive; a screen updates when a report arrives.
*   **Cons:** `useTorq()` re-renders its users on every change.
*   **Reason for Rejection:** a report changes rarely and matters on a support or error screen, so a plain function is
    enough and keeps renders down.

### Alternative M: One label per (app, channel), shared by both platforms of a publish

*   **Pros:** iOS `v13` and Android `v13` would be the same publish.
*   **Cons:** platforms publish independently (`--platform ios` alone is common), so shared numbers leave holes on the
    other platform, and Torq would need a publish-group concept it does not have.
*   **Reason for Rejection:** per-platform numbers stay simple, and output that spans platforms names the platform.

## Risks & Mitigations

Amended by [binary-registration.md](binary-registration.md): the first-release-gap row is closed for builds registered
before the release.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| The old Worker publishes between migration and Worker deploy | Releases without labels | The trigger labels every insert, whichever Worker made it. |
| Release rows deleted or edited by hand | `MAX + 1` can reuse a label, or the unique index refuses a publish | Documented: Torq never deletes rows; labels are unique while rows are not hand-edited; one writer on both targets. |
| People compare labels across platforms or binaries | "Android v9 is older than iOS v13" | Output spanning platforms prints `ios v13`; the docs say labels count per platform and channel. |
| A 0.4 CLI against a 0.3 server | A label resolves to the wrong release | No `label=` query; the CLI refuses when rows have no `label` field. |
| The app shows a staged release's label as running | Support is told the wrong version | `currentLabel` is taken only from answers to requests that name the running release. |
| Labels on binaries without signed answers | A proxy could show a false label | Same trust as the rest of that answer; signed-answer binaries read labels only from verified answers. |
| Checks only the device can make | `--check` says 0 and a device refuses the update | Same as `publish` today; the docs list them (classes, fonts, bytecode version). |
| `binaries` is per app and platform, not per channel | `--check` says 0 for a channel no such device uses | Same rule as `publish`; documented. |
| The first-release gap | `--check` says 10 right after a store build | Closed for a build registered with `torq binaries register`; otherwise documented, with `publish --force`. |
| `--check` says 0 and `publish` is refused at upload | CI starts a publish that fails | Documented: `--check` answers whether devices can take the update, not whether this credential may upload; the publish step reports its own error. |
| A failed lookup read as "needs a store build" | CI asks for a store build it does not need | Any failure is 1, never 10; 1 overrides 10; tests cover network errors and 500s. |
| Reports lost on restart on 0.2/0.3 binaries | The support screen shows nothing after a restart | Documented; a 0.4 binary keeps them. |
| Older native code rewrites `state.json` | `installReport` is dropped | Only after a downgrade, which `beginLaunch()` treats as a binary change anyway; the report reads as null. |
| A store upgrade leaves an old report | The app explains a failure from the previous binary | `beginLaunch()` clears `installReport` on a binary change. |
| The trigger body trips a migration runner | `torq deploy` fails | PR 2 runs the migration through `wrangler d1 migrations apply` and the Bun runner (`db.exec`) in tests. |

## Non-Functional Requirements

*   **Security:** no verification step changes. Labels on signed-answer binaries come only from verified answers.
    `--check` never reads the signing key and needs only a `read` credential.
*   **Compatibility:** see "Compatibility" in the Technical Plan. `useTorq().currentLabel`, `pendingUpdate.label` and
    `Torq.getLastInstallReport()` return null on an older binary or server instead of throwing.
*   **Cost:** no extra request or database read per launch: `currentLabel` comes from the primary-key read
    `queryCandidates` already makes. The label is a column on the row publish already writes; the trigger's `MAX` reads
    the unique index. The cost model in [torq.md](torq.md) is unchanged.
*   **Launch time:** unchanged; no new request, and the report write happens only after an install.
*   **Delivery:** server, CLI and `nitro-ui-torq` ship at 0.4.0. Run `torq deploy` before relying on labels; install
    reports and `--check` need no server change. Persistent install reports need a new store build.

## Additional Resources

*   [`docs/designs/torq.md`](torq.md): "D1 schema", "Choosing the response", "Native verification (`stageUpdate`)",
    "`beginLaunch()`: once per load, before any JavaScript", "Cost model".
*   [`docs/designs/update-control.md`](update-control.md): "Public API", "Compatibility".
*   [`docs/designs/protocol-v2.md`](protocol-v2.md): the signed launch answer.
*   [`AGENTS.md`](../../AGENTS.md): "Rules that protect users".
*   hot-updater 1.2 release notes: https://hot-updater.dev/blog/v1-2
*   Prior art read for this design: hot-updater (`label_sequences`, `install-report-v1.json`, `native-build find`),
    expo-updates (recent-failure headers), eas-cli (`fingerprint:compare`), CodePush (history-length labels).

## Future Improvements

Amended by [binary-registration.md](binary-registration.md): the store-build registry item is closed.

*   ~~`torq binaries register`~~: done; `--check` knows a registered build before a device opens it.
*   **A native label** (Alternative D), if apps need it on the first render of a new update.
*   **The label in the console inbox.**
*   **Labels in the device's events**, so the console can show the label for the embedded bundle's failures too.
*   **Duration and size in install reports**, if apps want to show them.
*   **A "copy report" helper** that formats an install report for a support ticket.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Six pull requests. Each builds and passes the checks on its own and updates the docs pages its change touches.

*   **Order.** PR 1 merges first. PR 2 and PR 4 branch from `main` after it; PR 3 and PR 5 stack on PR 2; PR 6 stacks
    on PR 5. When two PRs touch the same file (`publish.ts`, `publish.test.ts`, `publishing.mdx` and
    `cli-reference.mdx` in PRs 3 and 4), whichever merges second rebases.
*   **CHANGELOG.** PRs 2 to 6 each add a line under Unreleased.
*   **Earlier designs.** PR 1 adds pointers only. Each later PR writes the content of the [torq.md](torq.md) sections
    its change amends, named in its list below.

### PR 1: The design

*   `docs/designs/labels-check-reports.md` (Create): this document, after review.
*   `docs/designs/torq.md`, `docs/designs/update-control.md`, `docs/designs/dashboard.md` (Modify): a pointer to this
    document from each section listed in "Sections of earlier designs this amends".

### PR 2: Labels on the server and in the protocol

1.  `packages/torq-server/migrations/0011_release_labels.sql` (Create): the column, the backfill, the
    `releases_label_assign` trigger and the `releases_label` unique index, exactly as given in the Technical Plan.
2.  `packages/torq-server/src/admin.ts` (Modify):
    *   The publish `INSERT` stays as it is; the trigger sets `label`. Keep the read-back with `releaseById` after the
        batch, and never switch it to `RETURNING`, which reports values from before `AFTER` triggers run.
    *   Narrow the `catch` around the insert: only `UNIQUE constraint failed: releases.id` becomes `duplicate_release`.
        Any other constraint error, including `releases_label`, is rethrown as an internal error.
    *   `insights` selects `r.label` with a `LEFT JOIN releases r ON r.id = stats.release_id`; rows for the embedded
        bundle get null.
    *   `toRelease` needs no change: callers use `SELECT *` and `camel()`.
3.  `packages/torq-server/src/releases.ts` (Modify): `label` on `ReleaseRow` and in `toDashRelease`.
4.  `packages/torq-server/src/launch.ts` (Modify):
    *   `COLUMNS` gains `label`; the current-release read (by the unique `id` index) also selects `enabled` and drops
        `AND enabled = 1`.
    *   `queryCandidates` leaves a disabled current row out of the candidates and returns its `label` as
        `currentLabel`.
    *   `findTarget` passes `currentLabel` on; `decide` puts `label` on an `update` decision; `handleLaunch` adds
        `label` and `currentLabel` to `answerBody`, which protocol v2 then signs.
5.  `packages/torq-server/src/dash-reads.ts` (Modify):
    *   `label` in the column list of the `projects()` query and in `channelRelease()`.
    *   `AUDIT_SELECT` (already joined to `releases r`) selects `r.label`.
6.  `packages/torq-server/src/checks/notify.ts` (Modify): `DUE_SQL` (already joined to `releases`) selects `r.label`;
    `DueRow` and `noticeOf` carry it into `Notice`.
7.  `packages/torq-server/src/notify/message.ts` (Modify): `whereLine` appends ` · v13` when `label` is not null; the
    webhook item gains `label`.
8.  `packages/torq-protocol/src/api.ts` (Modify): `Release.label: number`; `label: number | null` on insights rows;
    `label?: number` on the `update` `LaunchResponse` and `currentLabel?: number` on `LaunchResponseBase`. These are
    types only: the SDK has its own answer types (PR 5).
9.  `packages/torq-protocol/src/console.ts` (Modify): `label: number` on `ChannelRelease` (it extends `ReleaseSummary`,
    not `Release`); `label: number | null` on `AuditEntry`. `DashRelease` and `ReleaseListItem` get it from `Release`.
10. `packages/torq-protocol/src/notifications.ts` (Modify): `label: number | null` on the webhook item.
11. `packages/torq-dashboard/src/lib/estimates.test.ts` and the other dashboard tests that build a typed release
    (Modify): fixtures carry `label`, so the typecheck passes in this PR.
12. Tests (Modify):
    *   `packages/torq-server/test/migrations.test.ts`: the 0010 case's two `migrateBefore()` calls become
        `migrateBefore('0011')`. A new "0011_release_labels over the earlier migrations" case checks the backfill on the
        rows earlier cases left (`upgrade-app` ios/production 1 to 4, `accounts-app` android/production 1 to 2,
        `v1-app` 1), that an insert without `label` (the old Worker's) gets MAX + 1, and that the index exists.
    *   `packages/torq-server/test/admin.test.ts`: labels count from 1 per app, platform and channel; a second platform
        or channel starts its own count; two publishes sent together get different labels; a duplicate id is still
        `duplicate_release`; a forced label clash is not; insights rows carry `label`.
    *   `packages/torq-server/test/launch.test.ts`: `label` on update answers; `currentLabel` for a candidate, an older
        release and a disabled one (still not offered); none for embedded and unknown ids; the signed answer covers
        both.
    *   `packages/torq-server/test/cloudflare-only/launch-cost.test.ts`: `rows_read` per launch is unchanged with the
        current release a candidate, older, or disabled.
    *   `packages/torq-server/test/console-read.test.ts`, `console-notify.test.ts`: the label in channel rows, audit
        entries, the where line and webhook items.
13. Docs (Modify): [torq.md](torq.md) "D1 schema", "Admin endpoints", "Public endpoints"; `how-it-works.mdx` (what a
    label is, counted per platform and channel); `checks-and-notifications.mdx` (the where line and the webhook
    `label`).

`health.ts` needs no change: `__TORQ_SCHEMA__` is the highest migration number at build time, so `/v1/health` reports
schema 11 and `torq deploy`'s "server is older" check uses it as is.

### PR 3: Labels in the CLI and the console (stacks on PR 2)

1.  `packages/torq-cli/src/releaseRef.ts` (Create):
    *   `parseReleaseRef(arg)`: `^v[1-9][0-9]*$` is a label N; anything else is an id.
    *   `resolveRelease(api, { appId, platform, channel, ref })`: an id passes through. A label calls
        `api.listReleases({ appId, platform, channel, limit: 100 })` and reads `label` as possibly missing.
    *   Refusals: no row has a `label` field gives "this server is too old for labels; run `torq deploy`"; 100 rows and
        N below the lowest label gives "v13 is not among the newest 100 releases; pass the release id"; otherwise no
        match gives "no release v13 on ios/production".
2.  `packages/torq-cli/src/commands/rollout.ts` (Modify): `--platform` and `--channel` flags (channel defaults to
    `torq.json`); the argument goes through `resolveRelease`. A label with no `--platform`, or with `all`, is a usage
    error naming the flag.
3.  `packages/torq-cli/src/commands/rollback.ts` (Modify): `--to` goes through `resolveRelease`, with the same usage
    error.
4.  `packages/torq-cli/src/commands/insights.ts`, `insights-gate.ts` (Modify): blocks and `--fail-if` results are
    headed `ios v13 <id>` from the rows' `label` (the id alone when null); `--json` gate results gain `label`;
    `--release v13` resolves from the rows, then falls back to `resolveRelease`.
5.  `packages/torq-cli/src/commands/releases.ts` (Modify): a first `label` column (`v13`, empty when missing).
6.  `packages/torq-cli/src/commands/publish.ts` (Modify): `Published ios release v13 (<full id>) on channel <c>, rollout <n>%`
    when the response has a label, today's line when it doesn't.
7.  `e2e/lib/world.ts` (Modify): the publish regex accepts an optional `v<N>` and reads the id from the parentheses.
    `e2e/run.ts` (Modify): the `torq releases` matcher (around line 1425) and the insights block matcher (around line
    1570) find the id anywhere in the line, not at its start.
8.  `packages/torq-dashboard/src/routes/release.tsx`, `routes/channel.tsx`, `components/channel-rows.tsx`,
    `components/release-actions/dialogs.tsx` (Modify): the label beside the id on the release page, the channel rows
    and the channel's activity list (around `channel.tsx:498`), and in the confirm dialogs ("Roll back to v12?").
9.  Tests (Modify or Create): `releaseRef.test.ts` (Create: each refusal; a 0.3 server's rows never resolve);
    `publish.test.ts`, `insights.test.ts`, `insights-gate.test.ts`, `admin.test.ts`, `args.test.ts`,
    `rollback-v41.test.ts`, `insights.snapshot.test.ts` and `__snapshots__/insights.snapshot.test.ts.snap`.
10. Docs (Modify): [torq.md](torq.md) "CLI"; `cli-reference.mdx`, `publishing.mdx`, `rollouts-and-rollbacks.mdx`,
    `insights.mdx`, `console.mdx` (labels in examples and as arguments; counted per platform and channel).

### PR 4: `torq publish --check`

1.  `packages/torq-cli/src/commands/publish.ts` (Modify):
    *   Extract `collectFindings(root, config, api, ctx, options)` from `runPublish`. For each platform in order (iOS,
        then Android) it builds the bundle and reads `binaries`, and returns `{ built, answerProblems, answerNotes }`,
        where each `Built` gains `firstSeen` (the earliest `firstSeen` among binaries with that framework id). Then it
        runs `signedAnswerProblems` once. The upload path, `doctor` and `--check` all call it.
    *   `--check` does not call `describePin` or `describeSigningKey` and never reads the private key. It refuses a
        missing server or credential.
    *   With `--json`, progress lines (`Building ios`) go to stderr; stdout holds only the JSON object.
    *   `runPublish` returns an exit code (as `runInsights` does). In `--check` mode it catches every error after
        argument parsing, prints the JSON object (`result: "error"`, `platforms` as checked so far) or the human line,
        writes the message to stderr, and returns 1. A signed-answer problem gives `result: "error"` with every
        platform in `platforms`.
    *   `--check` with `--force` or `--dry-run` exits 1 with a usage error before any output.
2.  `packages/torq-cli/src/args.ts` (Modify): `--check` and `--json` on `publish`.
3.  `packages/torq-cli/src/cli.ts` (Modify): `return await runPublish(...)`, exiting with its code as for
    `insights --fail-if`, with no error banner for 10.
4.  `packages/torq-cli/test/publish.test.ts` (Modify):
    *   0, 10 and 1 (no server, no credential, network error, 500, build failure, a signed-answer problem); no key file
        is needed.
    *   iOS 10 then Android 1 gives 1; one platform 0 and the other 10 gives 10; a network error is never 10.
    *   The JSON keys are the same in every outcome; stdout parses as one object; `firstSeen` is the earliest.
    *   `--rollout`, `--message` and `--critical` are accepted and ignored; `--force` or `--dry-run` with `--check`
        exits 1.
    *   A snapshot of the human lines (`8 Dec` as the date).
5.  `e2e/run.ts`, `e2e/lib/world.ts` (Modify): `--check` before the first device report gives 10, after it 0, and with
    a temporary `torq.json` whose `server` is a closed port, 1.
6.  Docs (Modify): [torq.md](torq.md) "CLI"; `publishing.mdx` ("Check before you publish": the exit codes and JSON
    fields, what the check cannot see, the first-release gap, the GitHub Actions example with `concurrency:`);
    `cli-reference.mdx` (the flag).

### PR 5: Labels in the SDK (stacks on PR 2)

1.  `packages/nitro-ui-torq/src/types.ts` (Modify): `label?` on the `update` answer and `currentLabel?` on every
    answer; `currentLabel: number | null` on the snapshot; `label: number | null` on `PendingUpdate`.
2.  `packages/nitro-ui-torq/src/launch.ts` (Modify): read `label` and `currentLabel` from the parsed answer, keeping
    each only when it is a positive integer (else null, never rejecting the answer); carry `label` on the `staged`
    outcome and on failed install outcomes (PR 6 uses it); return `currentLabel` and the request's `currentUpdateId`
    with every outcome that has an answer.
3.  `packages/nitro-ui-torq/src/updateStore.ts` (Modify): when the request's `currentUpdateId` equals
    `deps.runningUpdateId`, set `currentLabel` to the answer's value, or null when it has none; otherwise keep it.
    (`runningUpdateId` is `undefined` on the embedded bundle and never equals the request's `null`, so `currentLabel`
    stays null there.) Add `currentLabel` to `publish()`'s field comparison.
4.  `packages/nitro-ui-torq/src/useTorq.ts`, `index.ts` (Modify): `currentLabel` in `IDLE`; doc comments.
5.  Tests (Modify): `test/launch.test.ts`, `test/updateStore.test.ts`:
    *   Labels from signed answers; from an unsigned (v1) binary's answer; a label of the wrong type is ignored; an
        answer `verifyLaunchAnswer` rejected yields no label.
    *   Staged in this runtime, then checked again: `currentLabel` unchanged.
    *   The embedded bundle keeps `currentLabel` null; the snapshot changes when only `currentLabel` changes.
6.  Docs (Modify): [update-control.md](update-control.md) "Public API"; `client-setup.mdx` (`currentLabel` and
    `pendingUpdate.label`, when each is null, and a support-screen example).

### PR 6: Install reports (stacks on PR 5)

1.  `packages/nitro-ui-torq/src/types.ts` (Modify): `InstallReport` and `InstallErrorCode`; `setInstallReport` and
    `getInstallReport` added to `TorqNative`'s `Partial<Pick<…>>`, next to `newLaunchNonce` and
    `verifyLaunchAnswer`.
2.  `packages/nitro-ui-torq/src/Torq.nitro.ts` (Modify): `setInstallReport(json: string): void` and
    `getInstallReport(): string`, declared like the other methods (not optional); optional only in `TorqNative`.
3.  `packages/nitro-ui-torq/nitrogen/generated/**` (Regenerate with `bun run --cwd packages/nitro-ui-torq specs`).
4.  `packages/nitro-ui-torq/src/installReport.ts` (Create):
    *   Turns an install's ending into `step` and `code` by the table in the Technical Plan.
    *   Stores the JSON through the native methods when both exist (a guard generalised from `hasSignedLaunch`), else
        in memory.
    *   Reads it back (`""` or a value that does not parse is null) and derives `launch` from `getState()` for staged
        reports.
5.  `packages/nitro-ui-torq/src/launch.ts` (Modify):
    *   `stageOffered` keeps the running step in a local variable and returns a structured ending: the outcome plus
        `{ step, code, releaseId, label }` for an install.
    *   An error status on the bundle stays `{ kind: 'network' }` outward and carries `status`, so `checkForUpdate()`
        keeps its 60-second retry floor and the report gets `server`.
    *   The call to `stageOffered` is wrapped: every return or throw writes one report, except a successful
        `sameAsRunning`; a throw is rethrown after the write.
6.  `packages/nitro-ui-torq/src/index.ts` (Modify): `Torq.getLastInstallReport`; export `InstallReport` and
    `InstallErrorCode`.
7.  `packages/nitro-ui-torq/ios/TorqStore.swift`, `ios/HybridTorq.swift` (Modify):
    *   `installReport` as an optional string in `state.json`, omitted when there is none.
    *   The two methods; `beginLaunch()` clears the field on a binary change, with the fields it already clears.
    *   `stateJson()` drops `installReport`, as it drops feedback, so `getState()` is unchanged.
8.  `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqStore.kt`, `HybridTorq.kt` (Modify): the
    same on Android.
9.  Native test vectors (Create or Modify):
    *   `packages/nitro-ui-torq/tests/vectors/generate-install-report.ts` and `install-report.json` (Create), modelled
        on `generate-feedback.ts`: set, get, `""` when none, survives a reload of `state.json`, a file without the
        field loads as before.
    *   `tests/vectors/generate.ts` and `begin-launch.json` (Modify): a binary change clears `installReport`.
    *   `tests/swift/Tests/TorqTests.swift` and `tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify): the
        `setInstallReport` and `getInstallReport` ops in the `perform` dispatch, and the new vector file.
10. `packages/nitro-ui-torq/test/fakes.ts` (Modify): a native fake with and without the two methods.
11. `packages/nitro-ui-torq/test/installReport.test.ts` (Create), `test/launch.test.ts` (Modify):
    *   Each ending: a download timeout (`network`); a 404 on the bundle (`server`, and `checkForUpdate()` still says
        `network`); an unparseable manifest (`invalid`, `releaseId` null); `incompatible`; each native reason
        (`signature`, `hash`, `bytecode`, `failed_before`, `write_failed` as `storage`, a native throw as `unknown` at
        `stage`); `hasHybridClass` throwing (`unknown` at `verify`).
    *   A successful `sameAsRunning` writes nothing; a failed restage of the same id is reported.
    *   `none`, a refused answer and `rollBackToEmbedded` leave the previous report as it was.
    *   The in-memory fallback on a binary without the methods; a stored value that does not parse reads as null.
    *   `launch`: `healthy`, `failed`, null for failed installs, and null after a later rollback.
12. `e2e/device/swift/Sources/torq-device/main.swift`, `e2e/device/kotlin/src/main/kotlin/Main.kt`, `e2e/lib/device.ts`,
    `e2e/run.ts` (Modify): the two ops in the device programs; a hash failure and a staged update produce the expected
    reports through the Swift and Kotlin code.
13. Docs (Modify): [torq.md](torq.md) "Storage", "`beginLaunch()`" and "Native module spec";
    [update-control.md](update-control.md) "Public API"; `client-setup.mdx` ("Why an update failed to install": the
    shape, the codes, a support-screen example, and that on 0.2 and 0.3 builds the report lasts until the next
    restart).

### Verification Plan

*   **Every PR:** `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`,
    `bun run --cwd packages/torq-server test:bun-target`, `bun run e2e` and `bun run e2e --target docker`.
*   **PR 2:** `bun run --cwd packages/torq-server size`. `bun run e2e` applies the real migrations through the pinned
    wrangler, so it checks that wrangler accepts the trigger; `migrations.test.ts` checks the Bun runner and an insert
    from the old Worker.
*   **PRs 4 and 6:** `bun e2e/run.ts --update-results` after the e2e run, as they add e2e checks.
*   **PR 6:**
    *   `swift test --package-path packages/nitro-ui-torq/tests/swift`
    *   `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)`
    *   `bun run smoke:pack -- --native ios` and `bun run smoke:pack -- --native android` (the unit tests don't
        compile `HybridTorq`).
*   **Device, after PR 6** (iOS Simulator, then Android Emulator, never both at once):
    *   A Release build of the example app with `nitro-ui-torq` 0.3.x. Install the packed 0.4 package's JavaScript
        without a native rebuild (`torq publish` from the app with the 0.4 package), and publish a second release.
        Expected: after a check, `currentLabel` is the running release's label. A bundle changed by one byte after
        publishing (the stored file on a Docker server) gives `{ outcome: 'failed', step: 'verify', code: 'hash' }`
        until the app restarts, then null.
    *   A Release build with 0.4. Expected: the report survives a restart; an update that throws at start shows
        `launch: { outcome: 'failed' }` on the next launch.
