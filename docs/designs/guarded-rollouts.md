# Guarded rollouts: ramps that move on health

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.5.0: #129 (protocol), #130 (server), #131 (the ramp check), #132 (CLI),
    #133 (console) and #134 (end to end). The design is in #122, which records the D11 approval.
*   **Version:** r9
*   **Revision log:** Consistency pass (2026-12-12): the size check measures against `main` with binary registration
    merged; headroom figures updated; each amended section is assigned to the PR that writes it; `server.consoleUrl`
    in the e2e; local-only note pointers removed.
*   **Date:** 2026-12-11
*   **Release:** 0.5, feature 2 of 5. Binary registration ships first and takes migration `0013`; this design's
    migration is `0014`, and the CLI's `RAMPS_SCHEMA` is 14.
*   **Amends:** [`dashboard.md`](dashboard.md) (D11, the checks, the item lifecycle, the console API and the release
    actions), [`experiments.md`](experiments.md) (ramps and arms) and [`torq.md`](torq.md) (CUJ 4). "Sections of
    earlier designs this amends" in the Technical Plan names each section.
*   **Approvals:** the D11 amendment, approved by the owner on 2026-12-11 and its wording re-confirmed on 2026-12-12,
    recorded in the designs pull request description. The full text is under "The D11 amendment".
*   **Inputs:** the decisions for 0.5; prior art read at pinned commits (Additional Resources); a map of the server and
    CLI code at `main` 2a5091f. Revisions r2 to r9 answer seven review rounds and cross-design edits.

--------------------------------------------------------------------------------

## Overview

Torq delivers over-the-air JavaScript updates to NitroUI apps from the developer's own Cloudflare account or Docker
host: the CLI signs and publishes releases, and the app on each device verifies and runs them.

Torq can already roll a release out to a share of devices, raise the share by hand, pause, stop and roll back. A
background job checks every release's failure rate every 15 minutes, and can pause a failing release if the owner turns
auto-pause on. It can't move a release through a plan such as "1%, then 5% after two healthy hours, then 25%, then
everyone" without a person at each step.

This design adds **ramps**. A ramp is a list of steps and a minimum time per step, stored with a release:

```sh
torq publish --ramp 1,5,25,100 --dwell 2h
torq rollout v13 --platform ios --ramp 5,25,100 --dwell 6h   # on a live release
```

The 15-minute checks job, which already runs in the console Worker (cron) and in the Docker entry (a timer), now also
evaluates each ramp. It raises the release to the next step only when every gate passes. When a step fails, it pauses
the release, holds the ramp, opens one alert about it, and waits for a person. It never lowers a percentage, never
stops a release and never rolls back. Every time a ramp does not move, it records why, and the CLI and the console show
that reason.

A ramp judges what the device reports in the first seconds of a launch: crashes and failures inside the 5-second health
window. It does not see an update that breaks later in a session (Technical Plan section 2, "What a step can't see").

### Terms

*   **Release:** one published bundle for an app, platform, channel and framework id. A release is **live** (new devices
    get it, within its rollout percent), **paused** (devices that have it keep it; no new device gets it) or
    **stopped** (no device is offered it, and devices that had it fall back). **Enabled** means live or paused.
*   **Framework id:** the SHA-256 of the framework JavaScript compiled into an app binary ([torq.md](torq.md),
    "Terms"). A release runs only on binaries with its framework id, so releases for different framework ids reach
    different devices. Amended by [react-native.md](react-native.md): for React Native, the framework id is the
    fingerprint. Ramps, reference devices (the devices on a ramp's framework id that size its failure cap) and the
    one-current-ramp rule key on it unchanged.
*   **How releases share devices:** a device is offered the newest enabled release for its app, platform, channel and
    framework id whose rollout percent includes it. Each release picks its share from a hash of the install id and the
    release id, and raising a percent only adds devices. So releases on one framework id overlap: a newer one at 25%
    takes about a quarter of the devices the older one would get, and a newer one at 100% takes them all.
*   **Launch:** a device sends `applied` once for a release, when the release first passes its 5-second health window
    there, and `failed` once, when it fails there (it never tries that release again). So launches count devices that
    ran the release, not app starts. A device sends its events with its next update check, usually at the next app
    start, and an upload that is retried can count an event twice (torq.md, "Risks"). Launches are `applied + failed`
    and failures are `failed`, both without the `incompatible` reason, as the `failure_rate` check counts them.
*   **Active devices:** each device also sends `active` once a UTC day, for the release it runs. Their sum on one day is
    the number of devices that opened the app that day.
*   **Comparison release:** the release a ramp compares its step with: the release's previous release
    ([dashboard.md](dashboard.md), "Terms"), the newest older enabled release on the same app, platform, channel and
    framework id. It is the release the `regression` check and the console's comparison already use.
*   **Alert:** an inbox item of severity alert, opened by a check: `failure_rate` (the release's failure rate over 14
    days is above the threshold), `regression` (it fails more often than its previous release) or `no_healthy_launches`
    (devices downloaded it and none ran it healthily); a held ramp opens its own, `ramp_held`. An alert is open, or
    acknowledged by a member, until two check runs in a row find its condition false ("two clean runs"); then it is
    resolved.
*   **Ramp:** a release's planned rollout: steps (percentages that only go up) and a dwell. One row in the new `ramps`
    table, keyed by the release id.
*   **Step:** one percentage of the ramp. The **current step** is the one the release is at, numbered from 1 for people
    ("step 2 of 4").
*   **Dwell:** the least time a ramp stays on a step before it may move on. One value for every step, in whole hours.
*   **Current ramp:** a ramp that is `active` or `held`. At most one per app, platform, channel and framework id.
*   **Ramp check:** the part of the checks job that evaluates ramps. The rows it writes have the actor `guard`.
*   **Gate:** one condition a step must pass before the ramp moves on. Technical Plan section 3 lists the six gates.
*   **Advance:** the ramp check raises the release to the next step.
*   **Hold:** the ramp check pauses the release and freezes the ramp, which moves again only when a person resumes it.
*   **Step window:** the launches the server received for the release since the current step started.
*   **Reference devices:** the active devices on the ramp's framework id on the latest complete UTC day before the
    ramp started, frozen in the ramp row. The failure cap and the stall forecast are worked out from it. Written `A`
    in formulas, `reference_devices` in the table and `referenceDevices` in the API.
*   **Stop row and unpause row:** the audit rows that record a person stopping or making live a release. A stop row is
    `release.stopped`, or `release.rollback` with the detail's `effect` `stopped`. An unpause row is
    `release.unpaused`, `release.enabled`, or `release.rollback` with `effect` `enabled`. `changeRelease`,
    `rollBack` (`releases.ts:518-540`) and an experiment's end already write them, with the release id as `target`.

## The Problem

**A staged rollout needs a person at every step.** `torq rollout --percent` raises a release by hand. The checks job
already knows when a release is healthy: `rollout_waiting` reminds the team when a release has sat under 100% for 24
hours with a healthy rate. But the release moves only when a person raises it, so a step that becomes healthy at night
waits until someone looks.

**The tools that exist don't make a ramp.** `torq insights --fail-if` is a CI gate (exit 2): a snapshot, on the point
rate, over 14 days, with no notion of steps. The `failure_rate` check uses the Wilson lower bound, but over the same
14-day window, so a step's numbers are diluted by the steps before it. EAS and CodePush have per-update percentages and
no schedule. LaunchDarkly and Statsig have guarded schedules, but compare against a control and may roll back on their
own.

**Acting on device data has limits in Torq.** Anyone who knows an app id and a release id can post events to
`/v1/launch`, up to 40 per request, and Cloudflare applies no rate limit. [dashboard.md](dashboard.md) D11 therefore
lets the checks do one thing alone, pause, because a forged spike can at worst hold a rollout. A ramp that raises by
itself must state what forged events can do to it, and must still hold a release that fails on every device.

## Goals

*   A releaser can put a release on a ramp when publishing (`torq publish --ramp`), on a live or paused release
    (`torq rollout --ramp`), and from the console's release page.
*   The checks job moves a ramp on only when the step passes all six gates of Technical Plan section 3.
*   A step that fails a holding gate is held within one check run (at most 15 minutes after the failures reach the
    server): the release is paused, the hold's own alert goes to the alert targets in that run, and nothing moves until
    a person acts.
*   A release that fails on every device is held at the first check after its fifth failed launch, even when someone
    floods the step with forged healthy launches, as long as its real launches arrive at no less than 15% of the rate
    expected when the ramp started (three times the threshold, at the default 5%).
*   Every evaluation that does not advance records one reason from a fixed list, and the console and
    `torq rollout --status` show it with the numbers behind it.
*   A releaser learns at the start when a step is unlikely to collect enough launches in time.
*   No device Worker change beyond one error code, `ramp_active`, in the shared error table (at most 16 bytes of
    `worker.js`), and no new per-launch read or write.
*   The same behaviour on Cloudflare and Docker, tested by the server suite on both targets with a fixed clock.

## Non-Goals

*   **Automatic rollback or stop.** Forged failures would pull a good release off devices, which is D11's objection
    ([dashboard.md](dashboard.md) Alternative G). A held ramp waits for a person.
*   **Lowering a percentage.** Rollouts only go up ([AGENTS.md](../../AGENTS.md), "Rules that protect users"). A ramp's
    steps rise.
*   **Raising without a ramp.** The ramp check moves only releases a person put on a ramp, and only to the steps they
    wrote.
*   **Errors after the health window.** The gates count failures in the first 5 seconds of a launch. Gating on errors
    later in a session waits for error groups ([error-reports.md](error-reports.md)); Future Improvements.
*   **Sub-day statistics.** `stats` stays per UTC day. Technical Plan section 2 counts a step without a new table.
*   **A dwell per step** and time-of-day windows ("don't move at night"). Future Improvements.
*   **Ramps on experiment arms.** A running experiment owns its arms' percentage ([experiments.md](experiments.md)
    section 3).
*   **A notification for every advance.** Advances are audit rows and chart events. Only holds send messages.
*   **A second CI command.** `torq insights --fail-if` stays the CI gate; `torq rollout --status --json` reads a ramp.
*   **Device or SDK changes.** None. A ramp is server-side raises of an ordinary release.

## Open Questions

None open. Recorded decisions:

*   **D11 amendment:** approved and its wording re-confirmed (header, "Approvals"). If the approval is ever withdrawn,
    the fallback is a ramp that only notifies (Alternative M).

## Critical User Journeys (CUJs)

### CUJ 1: Ship overnight with a ramp

*   **Given:** an app with about 16,000 daily active iOS devices on the current build, a 0.5 server, and an alert
    target on Slack. v13, the release before, is at 100%.
*   **When:** the releaser runs `torq publish --platform ios --ramp 1,5,25,100 --dwell 2h` at 18:00 and goes home.
*   **Then:** v14 is published at 1% with the ramp. The CLI prints the failure caps at the end of each dwell (5, 8 and
    40) and one warning: "Step 1% may wait: about 40 launches expected within 6h, it needs 50." The 1% step adds about
    160 devices a day, about 7 an hour, so it collects its 50 launches around 01:30, and the next check that finds the
    step passing every gate raises v14 to 5% (an audit row by `guard`, a mark on the charts). The 5% step adds about
    27 devices an hour and passes when its 2-hour dwell ends, around 03:45; the 25% step the same way around 06:00,
    which raises v14 to 100% and finishes the ramp. At 07:00 `torq rollout v14 --platform ios --status` shows
    "Finished at 100%". No message was sent: nothing failed.

### CUJ 2: A bad release is held at its first step

*   **Given:** v14 is on a ramp at 1%. 6 of its first 50 launches fail; v13 failed 20 of 2,000.
*   **When:** the next check runs.
*   **Then:** the step's Wilson lower bound is 5.6%, over the 5% threshold, so the ramp check holds the ramp: it pauses
    v14 and opens a `ramp_held` alert, sent in that run: "Ramp held at 1% (step 1 of 4): the failure rate on this step
    is at least 5.6%, above 5%. The release is paused." In the same run the existing `failure_rate` and `regression`
    checks find v14 failing too and send their own alerts, as they would without a ramp. Devices that already run v14
    keep it; no new device gets it. The on-call engineer runs `torq rollback --platform ios --to v13`, which stops v14;
    the next check ends the ramp (`stopped`), and the `ramp_held` alert resolves after two clean runs. Or, after
    finding the failures came from a bad backend hour, they run `torq rollout v14 --platform ios --resume-ramp`. That
    unpauses v14, resolves the `ramp_held` alert and starts the step again; the new step's own launches decide. The
    14-day `failure_rate` alert stays open until its numbers recover, as today, and does not keep the ramp waiting. If
    they unpause v14 by hand instead, the next check ends the ramp as `cancelled`: v14 stays at 1% and nothing raises
    it.

### CUJ 3: A small app is warned, and asks why the ramp hasn't moved

*   **Given:** an Android app with about 300 daily active devices.
*   **When:** the releaser runs `torq publish --platform android --ramp 1,10,100 --dwell 2h`.
*   **Then:** v8 is published at 1% with a warning for both steps before the last: "Step 1% may wait: about 1 launch
    expected within 6h, it needs 50. Step 10% may wait: about 7 launches expected within 6h, it needs 50. These steps
    expect fewer than 5 launches within their dwell, so the failure cap can't act before they may move on." The next
    morning the release page says "Waiting for launches: 3 of 50 on this step." The releaser edits the ramp to
    `10,100` with `--min-launches 20` (the floor). The release is below the new first step, so it is raised to 10% at
    once and the step starts again; the warning now says about 7 launches within 6 hours against 20, and the step
    passes after about a day. Or the releaser raises by hand.

### CUJ 4: A hotfix during a ramp

*   **Given:** v14 is ramping at 25% on iOS production, built for framework id A.
*   **When:** the team publishes the fix, also for framework id A, with `torq publish --platform ios --ramp 5,100
    --dwell 1h`.
*   **Then:** the CLI builds the bundle, which is when it learns the framework id, and stops before uploading anything:
    "v14 is on a ramp for this framework id on ios/production (step 3 of 4, 25%). Add --replace-ramp to end it and start
    this one." With `--replace-ramp`, v15 is published at 5% and its ramp starts; v14's ramp ends with the cause
    `replaced` and v14 stays at 25%. v15's ramp compares with v14, its previous release. A plain `torq publish` without
    `--ramp` is never refused. A release for a new store build (framework id B) may ramp beside v14: the two reach
    different devices.

### CUJ 5: Pause, then change the plan, from a phone

*   **Given:** v14 is ramping at 5%; the releaser is away from a computer.
*   **When:** they pause v14 from the console on their phone, then open "Edit ramp…", keep the steps and change the
    dwell to 6h.
*   **Then:** while paused, the panel says "The release is paused. The ramp waits." The edit keeps the step and its
    count, since the release stays at 5%. After Unpause, the ramp counts on from where it was, with the 6-hour dwell.

### CUJ 6: A step that is not clearly bad, but not good enough

*   **Given:** v14 is on a ramp at 5%, the first release for a new framework id, so it has no comparison release. 3 of
    its 50 launches on the step fail (6%).
*   **When:** the dwell has passed.
*   **Then:** the lower bound (2.1%) passes the failure-rate gate, but the point rate is not under 5%, so the ramp waits
    with `rate_high`: "Waiting for the failure rate to fall under 5%: 6.0% on this step (3 of 50)." If more launches
    bring it under 5%, it moves on; if it reaches 6 of 50 or worse, the ramp is held. If the step is still waiting a
    day after its dwell ended, a `ramp_waiting` reminder opens in the inbox.

### CUJ 7: CI checks health after publishing

*   **Given:** a CI job publishes with a ramp and wants to fail the pipeline if the first step goes badly.
*   **When:** a later job runs `torq rollout v14 --platform ios --status --json` and
    `torq insights --release v14 --platform ios --fail-if 'failure-rate>5'`.
*   **Then:** the job reads `ramp.state` (`held` fails it) and the gate's exit code (2 when tripped). No new command.

## Technical Plan (Architecture)

### Where the work happens

```text
torq publish --ramp     ──POST /v1/admin/releases (rolloutPercent = first step)───▶ device Worker   (unchanged)
                        ──PUT /v1/dash/releases/:id/ramp──────────────────────────▶ console Worker  ramps row
console / torq rollout  ──PUT, DELETE /ramp, POST /ramp/resume────────────────────▶ console Worker
stop or roll back       ──PATCH, rollback (either Worker, unchanged)──────────────▶ a stop row in `audit`

cron */15 (console Worker) or the 15-minute timer (Docker)
  runChecks ─ decide(): + 1 read: current ramps, their releases, step counts, comparison releases and audit rows
            ─ evaluateRamps(): pure; per ramp one of advance (or done) | hold | move | end | wait | refresh
            ─ the one results batch: item writes, guarded raises and pauses, ramp rows, audit rows, outbox rows
```

| Package | What changes |
|---|---|
| `torq-protocol` | `Ramp` types, the reason lists, step and dwell parsing, the placement rule, the cap and the stall forecast, shared by the CLI, the server and the console; the `ramp_held` and `ramp_waiting` item kinds; `ramp_active` error code; `ramp` on release reads; `ramps` in the dry run. |
| `torq-server` | Migration `0014`; ramp routes and reads in the console Worker; the ramp check in `checks/`; a raise helper beside the pause helper in `releases.ts`; the `ramp_held` message; the simulation script. Nothing new in `device.ts`, and no change to the stop and rollback paths. |
| `torq-cli` | `publish --ramp`; `rollout --ramp`, `--cancel-ramp`, `--resume-ramp`, `--status [--json]`; the ramp in `torq releases` and in `torq checks run --dry-run`. |
| `torq-dashboard` | The Ramp panel on the release page, the ramp tag on the channel page, the four ramp dialogs, audit sentences, the `ramp_held` and `ramp_waiting` inbox kinds. |
| `apps/docs` | A new page "Guarded rollouts" and updates to eight pages (section 10). |

### Decisions

| # | Decision | Choice | Reason | Rejected |
|---|----------|--------|--------|----------|
| R1 | Where a ramp is stored | A `ramps` table, one row per release, written only by the console Worker (its routes and the checks). | The device Worker never reads or writes it; a partial unique index enforces one current ramp; the table every launch reads stays as it is. | Columns on `releases` (Alternative D) |
| R2 | What moves a ramp | The existing checks run, every 15 minutes, from the console Worker's cron and the Docker timer. | Same lease, same batch, same tests, no new trigger, nothing new to deploy. | A Durable Object alarm per ramp (Alternative F) |
| R3 | How a step is counted | The release's counters over its life now, minus a baseline the server stores when the step starts; days outside the release's life are not summed. | `stats` is per UTC day with a day the device chooses; this gives the step's events exactly, with no new table and no device change. | Hourly stats (Alternative C); the 14-day window |
| R4 | Gates | The six of section 3, in one canonical list. Two of them hold the ramp (the failure cap and the Wilson lower bound over the threshold); the other four make it wait. | The lower bound alone lets a release failing 10% of 50 launches move on whenever there is no comparison release. Section 2's simulation gives the measured hold and advance rates. Alerts are not a gate: they come from the same failures, over a longer window (Alternative Q). | Lower bound alone (Alternative H); upper bound (Alternative B); two agreeing runs (Alternative L); a sequential test (Alternative N); a new-alerts gate (Alternative Q) |
| R5 | A failing step | Hold: pause the release and freeze the ramp, in one run. Never roll back. | Pausing is the safe direction; D11's argument. | Automatic rollback (Alternative A) |
| R6 | One alert per hold | Every hold opens the ramp's own `ramp_held` alert, fingerprint `ramp_held:<release id>`, sent in the run that holds. The `failure_rate`, `regression` and `no_healthy_launches` checks keep their own alerts. | Every hold reaches people at once through the unchanged item lifecycle and outbox; the `ramp_held` message is the one that says what the ramp did and how to leave the hold. | Handing the hold to another check's alert (Alternative P) |
| R7 | Leaving a hold | Resume moves the ramp on again. Cancel, a stop or a rollback end it, and so does unpausing the release by hand: the next check ends that ramp as `cancelled`. Edit is refused on a held ramp. | "Hold until a person acts" needs one explicit action that says "move on again". An unpaused release with a held ramp would be a live release the ramp can never move, so it ends. | Unpause resumes (Alternative K); unpause keeps the ramp held; Edit resumes |
| R8 | Where a ramp stands | One placement rule for Start, Edit, Resume and a raise by hand: if the release is below the first step it is raised to it; otherwise the current step is the highest step at or below its percent. | Steps are a plan, not the release's state; a person may have raised the release between steps. | Refusing steps below the current percent |
| R9 | One current ramp | At most one `active` or `held` ramp per app, platform, channel and framework id. Another is refused with `ramp_active` unless the request says `replace`. | Releases on one framework id overlap (Terms): a newer one takes devices from an older one, so two ramps there would steer each other's numbers. Different framework ids never share a device. | One per channel; refusing plain publishes (Alternative G) |
| R10 | What may not ramp | A running experiment's arm (`experiment_arm`), a stopped release (`conflict`), a release already at or above the last step (`invalid_request`). | An experiment owns its arms' percent. | |
| R11 | Threshold and minimum launches | Stored on each ramp when it starts, from Settings → Checks `failure_rate` (5%, 50). The minimum can be changed by Edit; the threshold stays for the ramp's life. The ramp's gates apply whether or not the `failure_rate` and `regression` checks are switched on. | A ramp keeps the rules it started with; the audit row records them. | Reading the settings on every run |
| R12 | Failure cap | For the current step, `max(5, ⌈3 × threshold × launches expected so far⌉)`, where the expected launches come from the reference devices frozen at the start, the share of devices the step added, and the time since the step started (up to a day). | It counts only failures, which forged launches can't remove, and its inputs are fixed before the ramp starts, so a flood during the ramp can't raise it. A release failing on every device reaches it at its fifth failed launch, as long as real launches arrive at no less than 3 × threshold (15%) of the expected rate. | A cap from the step's whole reach (Alternative O); a fixed cap set by the releaser (Future Improvements); a cap from live counts |
| R13 | Stall forecast | At the start and on each edit, estimate each step's launches from the reference devices; warn when a step can't reach the minimum within three dwells, or expects fewer than 5 launches within one dwell. Advisory only. | A small app learns at once, not after a day of "waiting for launches", and learns when the cap can't protect a step. | Refusing the ramp |
| R14 | Messages | Holds only (R6). The `ramp_held` alert is sent and resent every 24 hours while open, by the existing outbox. Advances and finishes send nothing. | The outbox is keyed by item; an item per advance would fill the inbox. | Report items per advance (Alternative J) |
| R15 | A ramp that does not move | The `rollout_waiting` check skips a release with a current ramp. Instead a `ramp_waiting` reminder opens when an active ramp is still on its step a day after the step's dwell ended, whatever the reason. Inbox only, as reminders are. | `rollout_waiting` means "healthy, raise it"; a ramp raises by itself, so what needs a person is a ramp that has stopped moving. | Raising `rollout_waiting` for a ramp's waits |
| R16 | Who did it | The actor `guard` on every row the ramp check writes, including its raises, pauses and `ramp_held` items. | One name to search for in the audit log. | `check:ramp` |
| R17 | A newer release takes over | A ramp, active or held, ends (`superseded`) when a newer enabled, unpaused release on the same app, platform, channel and framework id is at 100%. | That release takes every device (Terms), so the older ramp's release gets none. | |
| R18 | Limits | 2 to 10 steps, whole percents 1 to 100, strictly rising. Dwell in whole hours, 1 hour to 7 days, default 24 hours. Minimum launches 20 (the checks' floor) to 1,000,000. | The 1-hour floor bounds how fast a forger can push a ramp (Risks); whole hours keep one format. | No floor |
| R19 | Publishing with a ramp | Two requests on purpose: the unchanged publish on the device Worker at the first step's percent, then the ramp on the console Worker. | Publishing lives on the device Worker, which has about 1.2 KB of room; if the second request fails, the release sits at its first step with no ramp, a normal and safe state the CLI explains. | A ramp field on the publish route |
| R20 | CI | No new command. `torq insights --fail-if` (exit 2) and `torq rollout --status --json`. | The ramp check does the raising; CI only reads. | Alternative I |
| R21 | Comparison release | The release's previous release, by the rule of `previousRelease` in `releases.ts`: the newest older enabled release on the same framework id, paused or not, skipping a stopped one and an arm of the same experiment. | The `regression` check and the console already compare with it, so a ramp says "higher than v13" about the same v13 they do. Regression is a wait (R23), so a flattering baseline can cost a wait, never a hold. | A ramp-only rule that also skips paused releases, held ramps and replaced ramps |
| R22 | Stopping ends the ramp | The ramp check ends a ramp whose release is stopped, or has a stop row (Terms) at or after the step's start (rule 1); an advance is conditional on there being no such row. The stop paths are unchanged. | `changeRelease`, both of `rollBack`'s batches and an experiment's end already write a stop row, found through the `audit_target` index. A stop and a re-enable within 15 minutes can't let the ramp raise the release, and the device Worker stays as it is. | Ending the ramp in the stop's own batch (Alternative R) |
| R23 | Regression | A wait, not a hold: the step waits while its comparison says `higher` by at least 1 percentage point. The comparison uses the ramp's minimum launches on both sides. | The `regression` check only notifies today. As a hold with no gap, it held 1.6% (mid step) and 4.0% (large step) of releases exactly as good as their predecessor in simulation; as a wait with the gap, 0 of 4,000 runs at either size. A real regression still keeps the ramp waiting until a person looks. | Regression as a hold with no gap |

### 1. Data model (migration `0014_ramps.sql`)

Additive only: a new table and one index. The device Worker never touches it, so the 0.4 device Worker keeps serving
while `torq deploy` applies it, as every migration since `0010` does.

```sql
-- Guarded rollouts (guarded-rollouts.md): a release's ramp of rollout steps, moved on by the checks.
CREATE TABLE ramps (
  release_id TEXT PRIMARY KEY,           -- one row per release; a later ramp on the same release reuses the row
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL,            -- the release's, copied so the index below can use it
  steps TEXT NOT NULL,                   -- JSON array: 2 to 10 whole percents, 1 to 100, strictly rising
  step INTEGER NOT NULL,                 -- index into steps of the current step, from 0
  dwell_minutes INTEGER NOT NULL,        -- whole hours, 60 to 10080
  threshold REAL NOT NULL,               -- failure-rate threshold, a fraction (0.05 is 5%)
  min_sample INTEGER NOT NULL,           -- launches the step needs, at least 20
  reference_devices INTEGER NOT NULL,    -- A: active devices on the framework id, frozen at the start (section 2)
  state TEXT NOT NULL CHECK (state IN ('active', 'held', 'done', 'ended')),
  step_started_at TEXT NOT NULL,         -- server time the current step started
  step_from INTEGER NOT NULL,            -- the release's percent before the current step: the step added the rest
  base_applied INTEGER NOT NULL,         -- the release's `applied` count over its life when the step started
  base_failed INTEGER NOT NULL,          -- the same for `failed`, without the reason `incompatible`
  reason TEXT,                           -- the last evaluation's reason (section 3); NULL once done or ended
  detail TEXT,                           -- JSON: the last evaluation's numbers and gates
  checked_at TEXT,                       -- when the ramp check last evaluated it
  end_reason TEXT CHECK (end_reason IN ('done', 'cancelled', 'replaced', 'superseded', 'stopped')),
  op TEXT NOT NULL,                      -- random value of the last write; every write names the op it read
  created_by TEXT NOT NULL, created_at TEXT NOT NULL,   -- who started it, as audit rows name actors
  ended_by TEXT, ended_at TEXT);

-- At most one current ramp per app, platform, channel and framework id, as experiments_running does for experiments.
CREATE UNIQUE INDEX ramps_current ON ramps (app_id, platform, channel, framework_id)
  WHERE state IN ('active', 'held');
```

*   **One row per release.** A new ramp on a release whose last ramp is `done` or `ended` overwrites that row. The
    history stays in the audit log (section 7).
*   **`op`.** As in `experiments` (migration `0012`, and `startExperiment` in `experiments.ts`), every write sets a
    fresh random `op` and is conditional on the `op` it read, so a person's edit and a ramp-check write that race
    can't both land.
*   **Reads.** The ramp check reads current ramps through `ramps_current`; every other read is by release id, the
    primary key. The stop and unpause rows it looks for come through the existing `audit_target` index on `audit`
    (`target`, `id`, migration `0004`). No other index is needed.
*   **A new ramp on an old row.** The start's insert is an upsert on `release_id` that overwrites only a row whose
    state is `done` or `ended`; the partial unique index refuses a second current ramp for the framework id (section
    5).
*   **Why not on `releases`.** Alternative D.

### 2. Counting a step

#### What `stats` can and can't say

`stats` holds one counter per release, UTC day, event and reason (migration `0001`). The launch handler adds to it with
an upsert, and the day is the one each event carries. The device sets that day when it queues the event, in UTC, and the
server checks only that it is a real date. A device that was offline uploads yesterday's `applied` today, under
yesterday's day. So a step that starts at 14:00 can't be read from the rows of "today since 14:00": there is no hour,
and the day is the device's, not the server's.

#### The step window

The ramp check does not use the day to place an event in time. Counters only grow: the upsert adds, and nothing in the
server deletes `stats` rows (the prune step deletes feedback only). So:

*   When a step starts, the same batch that starts it stores the release's totals in the ramp row: `base_applied` is
    the sum of the release's `applied` counts (reason empty, as devices send it), and `base_failed` the sum of its
    `failed` counts without `incompatible`. The sums run inside the write, so they are exact at the moment the step
    starts.
*   Each check run reads the same totals and takes the difference: `applied = total_applied - base_applied`,
    `failed = total_failed - base_failed`, `n = applied + failed`.
*   Both sums cover only days from the day before the release was created to the day after the run. A real device
    can't report a release before it existed, and a day either side covers clock skew; a forged row dated 1999 or 2099
    adds nothing and costs no read.

That difference is exactly the events the server received since the step started. Since a device sends one launch per
release, the step's launches are mostly the devices the step added, plus devices from earlier steps whose report
arrives late. Both are this release's evidence. Events that reached the server between a run's read and its write land
in the baseline and not in the step: they belong to the step before. The read side is as fresh as the run, so a step's
numbers are at most 15 minutes old, and the console says "as of the 14:15 check".

The dwell is measured on the server's clock only: a step the ramp check starts begins at the run's time (the cron's
scheduled time, or the timer's), and one a person starts begins at the request's time. Device clocks play no part.

#### The statistics

All on the step window, with the Wilson 95% interval the checks already use and the comparison rule the console, the
CLI and the `regression` check share. Section 3 lists the gates built on them.

*   **Failure rate:** the Wilson lower bound of `failed / n`, compared with the threshold once `n >= min_sample`.
*   **Point rate:** `failed / n`. This is the rule the `rollout_waiting` reminder already uses for "healthy enough to
    raise". A step whose lower bound is not over the threshold but whose point rate is not under it waits
    (`rate_high`) until more launches settle it one way or the other.
*   **Regression:** the comparison of the step with the comparison release's 14-day counts. `higher` means the step's
    lower bound is above the comparison release's upper bound; the gate also needs the point rates to differ by at
    least 1 percentage point. Both sides need `min_sample` launches. With too few launches on the comparison release
    (`too_few_b`), or no comparison release, the gate passes and says so; a first release would otherwise never move.

The **comparison release** is the release's previous release (R21), found by the rule of `previousRelease` in
`releases.ts` inside the ramp check's own read, not from the checks' live set (the newest 100 enabled releases), so a
deployment with many releases never leaves a ramp without one. When the previous release is a paused bad one, as for a
hotfix, the regression gate is easier to pass; the holding gates don't use the comparison at all.

Worked numbers at the defaults (threshold 5%, 50 launches), from the `wilson` and `compareReleases` functions in
`packages/torq-protocol/src/metrics.ts`:

| Step window | Point rate | Wilson 95% | No comparison release | With v13 at 20 of 2,000 (1.0%, upper 1.54%) |
|---|---|---|---|---|
| 0 of 50 | 0.0% | 0.00 to 7.14% | may advance | `same`: may advance |
| 2 of 50 | 4.0% | 1.10 to 13.46% | may advance | `same`: may advance |
| 3 of 50 | 6.0% | 2.06 to 16.22% | waits, `rate_high` | `higher` by 5 points: waits, `regression` |
| 5 of 50 | 10.0% | 4.35 to 21.36% | waits, `rate_high` | waits, `regression` |
| 6 of 50 | 12.0% | 5.62 to 23.81% | hold | hold |
| 9 of 100 | 9.0% | 4.81 to 16.23% | waits, `rate_high` | waits, `regression` |
| 10 of 100 | 10.0% | 5.52 to 17.44% | hold | hold |
| 60 of 1,000 | 6.0% | 4.69 to 7.65% | waits, `rate_high` | waits, `regression` |

Without the point-rate gate, the "no comparison release" column would read "may advance" for 3, 5 and 9 failures. An
upper-bound gate would stop those too, but needs 73 launches with no failure at all, or 110 with one, before every step
(Alternative B).

#### The failure cap

The cap is the gate a flood of forged healthy launches cannot dilute: forged `applied` events raise `n` and lower every
rate, but they never remove a real failure. So the cap compares failures with what the step should collect, and takes
that from numbers fixed before the ramp starts.

*   **Reference devices** (`A`). When a ramp starts, the server sums the `active` counts of the latest complete UTC day
    over the enabled releases on the ramp's app, platform, channel and framework id: the devices on this build that
    opened the app that day. For the first release on a new framework id there are none; then it takes the whole
    channel's active devices, which counts devices on other builds too and so errs toward a higher cap. `A` is stored
    in the ramp row and never read again.
*   **Expected launches.** A step adds `step_percent − step_from` points of share. Over `t` hours since the step
    started, it should collect `A × (step_percent − step_from) / 100 × min(t, 24) / 24` launches: the added devices
    open the app over about a day.
*   **The cap** at time `t` is `max(5, ⌈3 × threshold × expected launches by t⌉)`, checked at every run. At the default
    5% threshold that is 15% of the expected launches. It grows during the first day of the step, so a step that lasts
    longer than its dwell gets a cap that fits its length, and it never depends on what arrived.

Worked numbers at the default 5% threshold and a 2-hour dwell. "Every device fails" assumes launches arrive at the
expected rate; "at the threshold" is a release that fails exactly 5% of launches:

| App and step | Adds | Expected by the dwell's end | Cap then | Every device fails: held at | At the threshold: failures by then |
|---|---|---|---|---|---|
| CUJ 1, `A` = 16,000: 1% | 1 point, 6.7 an hour | 13 | 5 | the check after 5 launches, about 45 min | about 0.7 |
| CUJ 1: 5% | 4 points, 27 an hour | 53 | 8 | the first check, 15 min | about 2.7 |
| CUJ 1: 25% | 20 points, 133 an hour | 267 | 40 | the first check | about 13 |
| `A` = 400,000: 1% | 1 point, 167 an hour | 333 | 50 | the first check | about 17 |
| `A` = 400,000: 5% | 4 points, 667 an hour | 1,333 | 200 | the first check | about 67 |
| `A` = 400,000: 25% | 20 points, 3,333 an hour | 6,667 | 1,000 | the first check | about 333 |

A release that fails on every device reaches the cap at its fifth failed launch, because the cap grows at 15% of the
expected launch rate while its failures grow at the full real rate. That needs two conditions:

*   real launches arrive at no less than 15% (`3 × threshold`) of the expected rate; a step whose launches arrive more
    than about 6.7 times slower than `A` predicts never reaches its cap;
*   the step expects at least 5 launches within its dwell; the forecast warns when it doesn't (CUJ 3).

A release at the threshold collects a third of the cap on average.

**What forged launches can still do.** With forged healthy launches drowning the rates, the cap is the only gate left,
and it holds a release reliably once its real failure rate is about five times the threshold. In the simulation below,
on a mid-sized step flooded with ten forged launches for every real one, a release failing 10% (twice the threshold)
moved on 69% of the time, one failing 15% 32%, and one failing 25% 2%. Three more ways to weaken the cap remain:

*   inflating `A` before the ramp starts, by posting `active` events for the framework id's releases on the day the
    reference is taken (the dialog, the CLI and the `ramp.started` audit row show `A`);
*   a step whose real launches arrive far slower than `A` predicts (a new store build whose devices are mostly on the
    embedded bundle), where the cap trips late or never;
*   a small step that expects fewer than 5 launches in its dwell, where the cap can't act in time (the forecast warns).

#### How often a ramp holds and advances

A Monte Carlo of one step under these rules, with the repository's `wilson` and `compareReleases`: launches arrive at a
steady rate for a day and then stop, each fails with the true rate, the check runs every 15 minutes, and the
comparison release failed 20 of 2,000 (1%). Defaults: threshold 5%, 50 launches, 2-hour dwell, cap factor 3, floor 5.
4,000 runs per cell, so each figure is within about 1.5 points. "Hold" and "advance" are the step's outcome within 72
hours; the rest are still waiting (on `rate_high` or `regression`). The script, `packages/torq-server/scripts/
ramp-sim.ts`, is committed with the ramp check (PR 4) and is the source of truth for these figures. It drives the
server's own pure `evaluateRamps` with the mulberry32 generator and the fixed seed 12345, and prints this table and
the variants the conclusions below cite (regression as a hold, cap factors 2 and 3, and floods at other step sizes and
launch rates). The table below is that script's output. The user docs quote a few of its figures.

| True failure rate | Small step, 6.7 launches/h: hold / advance | Mid step, 27/h: hold / advance | Large step, 133/h: hold / advance | Mid step with a forged flood of 10× healthy launches: hold / advance |
|---|---|---|---|---|
| 1% | 0 / 99.9 | 0 / 100 | 0 / 100 | 0 / 100 |
| 2% | 0.1 / 98.5 | 0.2 / 99.2 | 0.0 (1 of 4,000) / 97.3 | 0.0 (1 of 4,000) / 100 (3,999 of 4,000) |
| 3% | 1.0 / 91.9 | 1.0 / 92.9 | 0.6 / 67.0 | 0.3 / 99.7 |
| 5% | 11.8 / 64.8 | 14.8 / 61.9 | 20.2 / 8.4 | 2.8 / 97.2 |
| 10% | 79.4 / 13.3 | 89.3 / 10.7 | 100 / 0, median 30 min | 30.7 / 69.3 |
| 15% | 98.0 / 1.8 | 98.9 / 1.1 | 100 / 0, median 15 min | 68.5 / 31.5 |
| 25% | 100 / 0, median 180 min | 100 / 0, median 45 min | 100 / 0, median 15 min | 98.0 / 2.0 |
| 100% | 100 / 0, median 45 min | 100 / 0, median 15 min | 100 / 0, median 15 min | 100 / 0, median 15 min |

What the simulation decides:

*   **Regression is a wait with a 1-point gap (R23).** As a hold with no gap, a release exactly as good as its
    predecessor (1%) was held in 1.6% of mid steps and 4.0% of large ones, so about 5 to 12% of three-step ramps. As a
    wait with the gap, it was held in 0 of 4,000 mid-step runs and 0 of 4,000 large-step runs, and a real regression
    of 2 to 4 points on a large step (true rates of 3 to 5%) waits for a person (32 to 71% still waiting at 72
    hours).
*   **The cap factor is 3.** With real launches twice the estimate, factor 2 held a 2%-failing release 4.7% of the time
    and a 3%-failing one 18.9%; factor 3, 1.3% and 7.4%. Under a flood, factor 3 still held 98% of releases failing
    25% at a mid step.
*   **Measured rates at the defaults, without forgery.** At 2% or less a step advanced in 97.3% of runs or more; at 3%
    a large step waited on `regression` against its 1% predecessor in 32% of runs. At the threshold (5%) a step was
    held or still waiting in 35% (small), 38% (mid) and 92% (large) of runs. A 10%-failing release advanced from a mid
    step in 10.7% of runs, so through three such steps in about 0.1%.
*   **A small step under a flood is weak.** A release failing on every device was held in all 4,000 small-step runs
    (at a median of 45 minutes); one failing 25% was held in 19% of them, and one failing 10% in 0.9%.

#### The stall forecast

When a ramp starts or is edited, the server estimates each step's launches from the same reference devices:

`expected within three dwells = A × (percent − previous percent) / 100 × min(1, 3 × dwell / 24 h)`

The previous percent is the step before, or for the first step the release's percent before the ramp (0 for a new
publish). For every step before the last, the answer carries a warning when `expected` is under `min_sample` ("Step 1%
may wait: about 40 launches expected within 6h, it needs 50."), and when the step expects fewer than 5 launches within
one dwell ("the failure cap can't act before it may move on"). A first step at the release's own percent adds no
devices, and the warning says so: "Step 5% adds no devices: v14 is already at 5%."

Three dwells is the margin: launches arrive unevenly over a day, so a step that needs somewhat more than its dwell is
normal, while one that needs more than three times its planned length will look stuck. The warning changes nothing; the
console shows it in the dialog as the releaser types, and the CLI prints it. The estimate is rough: devices report one
or two app starts after they are offered a release.

#### What a step can't see

The device reports `failed` only when the update throws or dies within its 5-second health window, or fails to load. An
update that crashes a minute into a session, breaks a screen or corrupts data passes every gate, and a ramp carries it
to 100% on schedule. The docs say so, recommend a 24-hour dwell for changes beyond small fixes so that people and
`js_error` counts in `torq insights` have a day to show a problem, and point at error groups
([error-reports.md](error-reports.md)) as the future gate.

#### Looking every 15 minutes

The check looks 96 times a day, and repeated looks at a 95% interval raise the chance that noise once crosses a line.
The simulation includes those looks: the hold figures for good releases above are what they cost. For advances the
guards are the dwell (server time), the minimum launches and the point rate under the threshold.

### 3. The ramp check in the checks job

#### Reads

`decide()` in `checks/run.ts` gains one read beside its other parallel reads. Per current ramp it returns: the release
(state, percent, framework id, experiment), the two step sums of section 2, the comparison release and its 14-day
`applied` and `failed` counts, the newest stop row (Terms) at or after the step's start, and for a held ramp the newest
unpause row, all as subqueries of one statement. The other inputs are already read: the open and acknowledged items and
this run's findings. The ramp check does not depend on the checks' live set or its stats read, so the releases those
leave out never stall a ramp. The live set's own read gains one column, whether the release has a current ramp, so the
`rollout_waiting` check can skip it without another query.

#### The gates

The canonical list, in the order the ramp check tests them. Each is keyed by the reason code it records when it fails.

| Gate | Passes when | When it fails | Reason |
|---|---|---|---|
| Failure cap | Failures on the step are under the cap now (section 2) | hold | `failure_cap` |
| Failure rate | `n < min_sample`, or the Wilson lower bound is at or under the threshold | hold | `failure_rate` |
| Regression | The step is not `higher` than the comparison release by at least 1 point (R23) | wait | `regression` |
| Dwell | The dwell has passed since the step started | wait | `dwell` |
| Launches | `n >= min_sample` | wait | `sample` |
| Point rate | `failed / n` is under the threshold | wait | `rate_high` |

The two holding gates come first: a step that is failing is held at once, not after its dwell.

#### Evaluation order

`evaluateRamps` in `checks/ramp.ts` is a pure function, like the checks' `evaluate()`. For each current ramp, the first
rule that applies decides:

| # | When | Change | Reason or end |
|---|------|--------|---------------|
| 1 | The release is stopped, or has a stop row at or after the step's start (R22) | `end`, `ended_by` the stop row's actor | `stopped` |
| 2 | A newer enabled, unpaused release on the same app, platform, channel and framework id is at 100% | `end` | `superseded` |
| 3 | The ramp is `held` | the release is live (a person unpaused it): `end`, `ended_by` the newest unpause row's actor; otherwise `refresh` (new numbers, state kept) | `cancelled`, or the hold's reason, kept |
| 4 | The release's percent is above the current step (a person raised it) | `move` by the placement rule (R8), or `done` if at or above the last step | `moved`, then `new` |
| 5 | The release is paused | `wait` | `paused` |
| 6 | A gate fails (the first in the gate list) | `hold` or `wait` | that gate's reason |
| 7 | Every gate passes | `advance` to the next step; `done` if that is the last | (next step starts as `new`) |

*   Rules 1 and 2 end held ramps too: a stopped or overtaken release has nothing left to hold.
*   Rule 1 covers a stop followed by a re-enable between two runs: the audit row stays. A step that starts after the
    re-enable has a later start, so an older stop never ends a newer ramp.
*   Rule 3 means a held ramp ignores raises by hand while its release stays paused; Resume places it by R8. Unpausing
    the release ends the ramp (R7), whether by Unpause, by a re-enable or by a rollback to it; the unpause row says who
    did it.
*   Rule 4 with steps `10, 50, 100` and a raise by hand to 60: the current step becomes 50% (step 2), the release stays
    at 60%, `step_from` is 10, and the next advance raises it to 100%.
*   Rule 5 comes before the gates: a paused release is already not spreading, and the next run after an unpause holds
    it if it still fails.
*   An advance needs nothing from earlier runs: the first run in which every gate passes moves the ramp on. A second
    run right after it (a restart, a test) can't move it again, because the new step's dwell has only just started.
*   Every `wait` and `refresh` writes the reason, the numbers and the time of the check. The numbers cover every gate,
    not only the first that failed, so "why hasn't it moved" shows them all: launches, failures, rate, Wilson
    interval, time on the step, the cap now and at the dwell's end, the comparison release and its verdict, and a pass
    or fail for each of the six gates.

#### The reason list

`RampReason` in `torq-protocol`: the six gate reasons, plus `new`, `paused` and the note `moved`. Waits keep the ramp
`active`; holds make it `held`. Nine in all: six waits, two holds and one note.

| Reason | Kind | Console and CLI text (example) |
|---|---|---|
| `new` | wait | "Waiting for the first check, within 15 minutes." |
| `dwell` | wait | "Waiting until 14:30: each step lasts at least 2 hours." |
| `sample` | wait | "Waiting for launches: 34 of 50 on this step." |
| `rate_high` | wait | "Waiting for the failure rate to fall under 5%: 6.0% on this step (3 of 50)." |
| `regression` | wait | "This step fails more often than v13 (6.0% against 1.0%). Waiting until more launches clear it or a person acts: raise by hand or cancel." |
| `paused` | wait | "The release is paused. The ramp waits until it is unpaused." |
| `failure_cap` | hold | "Held at 25%: 40 failed launches on this step, three times the threshold of the 267 launches expected by now." |
| `failure_rate` | hold | "Held at 5%: the failure rate on this step is at least 5.6%, above 5%." |
| `moved` | note | "Moved to step 3 after a raise by hand. The step starts again." (one run only) |

A hold's sentence ends with "The release is paused."

End reasons: `done` ("Finished at 100%"), `cancelled` (by Cancel, or by unpausing a held ramp's release), `replaced` (by
another ramp for the same framework id), `superseded` (a newer release reached 100%), `stopped` (the release was
stopped or rolled back).

#### Writes

Every ramp-check write goes into the run's one results batch, in this order: the other checks' item statements, so an
auto-pause in the same run lands first; the ramp statements; the ramp items' statements, conditional on what the ramp
statements wrote (section 6); and the outbox statements, so a hold's message is sent in the same run. Every statement is
conditional on the ramp's `op` as read and on the release's state, so a person who acted between the read and the
write wins, and an audit row is written only with the change it records, the pattern every release write already uses.

*   **Advance:** the release is raised to the next step with the same conditions as a manual raise (only up, no running
    experiment), plus: enabled, not paused, no stop row since the step started, and the ramp still `active` with the
    `op` the run read. The ramp row then moves to the next step with fresh baselines and `step_from`, but only
    if the release is now at or above that step, so a pause that won the race blocks both. The raise's audit row is
    `release.rollout` by `guard`, with the ramp step in its detail; the last step also writes `ramp.done`.
*   **Hold:** the release is paused by `guard`, on the same conditions as auto-pause plus the ramp's `op`, then the
    ramp becomes `held`, with a `ramp.held` audit row. The ramp's update does not depend on the pause landing: if
    auto-pause already paused the release earlier in the batch, the ramp check's pause writes nothing and the ramp is
    still held. A held ramp is never evaluated for another hold (rule 3), so a hold pauses at most once. The message:
    section 6.
*   **Move, end, wait, refresh:** one conditional update of the ramp row, and for move and end a `ramp.moved` or
    `ramp.ended` audit row. Waits write no audit row. An end on rule 1 or rule 3 names the person from the audit row it
    read, so the panel can say who stopped or unpaused the release.

A dry run (the console's on-demand run, which is always a dry run) lists the planned ramp changes in a new `ramps`
field of its answer and writes nothing.

### 4. Concurrency and idempotence

The checks lease lets one run at a time evaluate ramps. Everything else that can touch a ramp's release or row:

| Racing with the ramp check's write | What happens |
|---|---|
| A person raises the release (admin or console `PATCH`) | Both raises only go up, so the higher one stays. The ramp moves on if the release is at or above the new step, and the next run applies rule 4 to anything higher. |
| A person pauses | The ramp check's raise needs the release unpaused, and its ramp update needs the raise to have landed: neither writes. Next run: `paused`. |
| Auto-pause in the same run | The item statements, with auto-pause, come first in the batch. The ramp check's pause then writes nothing and its hold still lands. |
| A person unpauses a held ramp's release | The release is live at its current percent. The held ramp never raises it; the next run ends the ramp as `cancelled` (rule 3). |
| A person stops or rolls back | The stop sets `enabled = 0` and writes a stop row. If the ramp check's batch commits first, its raise is then stopped anyway; if after, its raise needs an enabled release with no stop row since the step started, so it writes nothing, and its ramp update needs the raise. The next run ends the ramp (rule 1), even if the release was re-enabled in between. |
| An experiment starts on the channel | Arms start from stopped releases that never ran, so a ramped release is never an arm. The raise keeps the manual raise's "no running experiment" condition anyway. |
| A person edits, cancels, resumes or replaces the ramp | Each sets a new `op`. The ramp check's statements name the old one and write nothing, audit rows included. |
| The results batch fails and is retried | A batch is atomic on both targets, so the retry starts from the same state. A retry after a commit would find new tokens and write nothing. |
| Two runs at once | Impossible: the lease. A run that dies leaves the lease to expire after 5 minutes. |
| The checks stop running | Ramps freeze: no advance, and no hold either, so a step that starts failing while the checks are down keeps its percent and is not paused. The console's checks banner shows a job with no good run for 60 minutes, and `checks.lastOk` in `/v1/health` lets monitoring catch it. |

The routes in section 5 are guarded the same way: a ramp write names the `op` it read, and a raise that comes with a
ramp (R8) is in the same batch and conditional on the ramp row the batch wrote. Between a stop or an unpause and the
next run, the ramp row is still current but can't raise the release; the routes apply rules 1 and 3 themselves
(section 5).

### 5. Ramps from people: console routes

All in the console Worker. The permission row is `release.act`: releasers and owners, the admin token, and releaser
service tokens, the same people who may raise by hand. Bearer requests work, so the CLI uses them, as it already does
for the inbox. Times come from the request's clock, which tests can set on a local test server.

| Route | Body | Does |
|---|---|---|
| `PUT /v1/dash/releases/:id/ramp` | `{ steps, dwellMinutes?, minSample?, replace? }` | Starts a ramp, or edits the active one. Answers `{ release, ramp, replaced, warnings }`: `replaced` is the release whose ramp it ended or null; `warnings` is the stall forecast. |
| `DELETE /v1/dash/releases/:id/ramp` | none | Cancels the current ramp (`ended`, `cancelled`). The release keeps its percent and state. Answers `{ ramp }`. |
| `POST /v1/dash/releases/:id/ramp/resume` | none | A held ramp: unpauses the release if paused, makes the ramp `active`, places it (R8), starts the step again, and resolves its `ramp_held` item. Answers `{ release, ramp }`. |
| `GET /v1/dash/ramps?appId&platform&channel[&frameworkId][&releases=<id,…>]` | | `{ current, ramps }`: the current ramps on the channel (one per framework id, or the one for `frameworkId`), and the ramps of the listed releases. |
| `GET /v1/dash/releases` and `GET /v1/dash/releases/:id` | | Each release gains `ramp`: its current ramp, or its last one, or null, read by release id. |

**The body.** `steps` is the whole plan, always sent. The other fields are optional: on a start they take their
defaults (24 hours, the settings' minimum); on an edit they keep the ramp's values. `replace` matters only on a start.

**A ramp the next run would end.** Every ramp route first applies rules 1 and 3 of section 3 to the current ramp: one
whose release is stopped or has a stop row since its step started, or a held one whose release is live, is ended in the
route's batch (`stopped` or `cancelled`, as the run would), and the request goes on as if there were no current ramp. So
a `PUT` after a stop and a re-enable starts a new ramp, and a Resume after an unpause by hand is refused: "The ramp
ended when v14 was unpaused by hand."

**Placement (R8).** If the release's percent is below the first step, the release is raised to the first step, which
becomes the current step. Otherwise the current step is the highest step at or below the release's percent, and the
release is not raised. The step starts again (new start time, new baselines, `step_from` the percent before) when the
release is raised or the current step's percent changes; otherwise it keeps its start and its count.

**Start** (no current ramp on this release). Checks, in order: the release exists; it is not a running arm; it is
enabled ("A ramp needs a live or paused release. Re-enable it first."); the steps, dwell and minimum are valid (R18);
the last step is above the release's percent ("The last step must be above the current 25%."); no other current ramp for
the release's app, platform, channel and framework id unless `replace` (`ramp_active`, 409, naming the other release by
label). Then it reads the reference devices and the `failure_rate` threshold and minimum (the checks' own settings
read), works out the forecast, and writes one batch:

1.  With `replace`, end the other current ramp (`replaced`) with its `ramp.ended` row.
2.  Insert the ramp row, placed by R8: `active`, reason `new`, the baselines summed inside the write, `A`, a new
    `op`. It is an upsert on `release_id`: a new row, or an overwrite of this release's last ramp only if that one is
    `done` or `ended`. It writes nothing if a current ramp exists for the framework id; the handler then reads again
    and answers `ramp_active`. A start that commits in between trips the partial unique index instead; the handler
    catches that error and answers `ramp_active` too, as `startExperiment` does for `experiments_running`.
3.  If placement raises the release, raise it with the caller as the actor, conditional on the row step 2 wrote.
4.  The `ramp.started` audit row with the steps, dwell, threshold, minimum, `A` and the caps at each dwell's end.
5.  Resolve the release's `ramp_held` item, if one is open or acknowledged, with no quiet time (section 6).

**Edit** (an active ramp on this release; a held one is refused with `conflict`: "Resume or cancel the held ramp
first."). The same validity checks against the merged body, then placement by R8, which may raise the release. `A` stays
the one frozen at the start. Audit `ramp.edited` with what changed. A `torq rollout --ramp` on a release with an active
ramp is an edit.

**Cancel** writes `ramp.ended` with the cause `cancelled` and, if the ramp has a `ramp_held` item, resolves it with no
quiet time, so a later hold can open it again at once.

**Resume** needs an enabled release and a held ramp (`conflict` otherwise: "The ramp is not held."). A ramp waiting on
`regression` is not held: raise by hand or cancel. One batch: the release's unpause with its `release.unpaused` row if
it was paused, the ramp `active` with reason `new`, placed by R8 (a raise by hand while held moves it up), a new step
start and fresh baselines, `ramp.resumed`, and the `ramp_held` item's resolve with no quiet time. The step starts
again so that the dwell, the minimum launches and the cap count only what happens after a person looked.

**Publishing with a ramp** is the two requests of R19. If the second fails, the CLI says so and prints the command that
sets the ramp (section 8).

**Stopping** (R22) needs no route change. `changeRelease` and `rollBack` in `releases.ts`, on either Worker, already
write a stop row for every release they stop; the next run ends the ramp from it, with the stop's actor
as `ended_by`, and the Ramp panel shows "Ramp ended: v14 was stopped by Ana". Until then the panel says "The ramp ends
at the next check: v14 was stopped."

### 6. Notifications and the inbox

*   **One alert for every hold (R6).** When the ramp check holds a ramp, its `ramp_held` finding joins the run's
    findings before the items are read, so the lifecycle opens the item and the outbox statements later in the same
    batch send it in that run. The finding stays true while the ramp is held. The `failure_rate`, `regression` and
    `no_healthy_launches` checks are not changed: a bad first step can send their alerts beside the `ramp_held` one,
    as they would without a ramp.
*   **No alert for a hold that didn't happen.** Each ramp finding carries the `op` that its ramp's own statement in
    this batch writes, and every item write for it (open, reopen, wake, refresh) is conditional on the ramp row having
    that `op` and the matching state (`held` for `ramp_held`, `active` for `ramp_waiting`). Those item writes come
    after the ramp statements in the batch. A person who cancelled, resumed or edited the ramp between the read and
    the write wins: the ramp statement writes nothing, so neither does the item, and the outbox, which sends only
    items that exist, sends nothing.
*   **The `ramp_held` kind.** Severity `alert`, fingerprint `ramp_held:<release id>`. `ItemKind` gains it;
    `CHECK_KINDS` does not, because it has no row in Settings → Checks. Its detail: reason, step, percent, launches,
    failures, rate, Wilson interval, threshold, cap and comparison release.
*   **The lifecycle changes in two places only:** the actor of the two ramp kinds is `guard`, and a finding may carry
    that extra condition. Otherwise it is as for any alert. While the ramp is held the item is refreshed; once it is not
    (ended by a stop, a newer release, an unpause by hand), two clean runs resolve it. Start, Resume and Cancel resolve
    it at once with no quiet time, the member Resolve without its 24-hour quiet, so the next hold on the release opens
    it again and sends it in that run. `ramp_held` items are opened and resolved by `guard`, not `check:<kind>`.
*   **Sending is unchanged.** Every open alert goes to each target that takes alerts, and again every 24 hours while it
    stays open and unacknowledged. The `ramp_held` message: "Ramp held at 5% (step 2 of 4): the failure rate on this
    step is at least 5.6%, above 5%. The release is paused. Resume it with `torq rollout v14 --platform ios
    --resume-ramp`, or roll back."
*   **The reminder (R15).** `rollout_waiting` skips releases with a current ramp. The ramp check's `ramp_waiting`
    finding, severity `reminder`, fingerprint `ramp_waiting:<release id>`, is true while an active ramp is still on
    its step a day after the step's dwell ended (`step_started_at` + dwell + 24 hours), whatever it waits on: "Ramp
    waiting at 5% for a day past its dwell: failure rate 6.0%, not under 5%". Like every reminder it shows in the inbox
    and is not sent; an advance, a hold or an end makes it false, and two clean runs resolve it. It has no Settings →
    Checks row.

### 7. Audit rows

Every row has the release id as `target`, so the release page's Audit panel and Settings → Audit show them.

| Action | Actor | Detail |
|---|---|---|
| `ramp.started` | the person | `{ steps, dwellMinutes, threshold, minSample, referenceDevices, caps, replaced }` |
| `ramp.edited` | the person | `{ from, to }` |
| `ramp.resumed` | the person | `{ step, percent }` |
| `ramp.ended` | the person, or `guard` | `{ cause: 'cancelled' \| 'replaced' \| 'superseded' \| 'stopped', step, percent, by? }`; `by` names the person whose stop or unpause the ramp check found (rules 1 and 3) |
| `ramp.moved` | `guard` | `{ fromStep, toStep, percent }` (after a raise by hand) |
| `ramp.held` | `guard` | `{ reason, step, percent, n, failed, lower, threshold, cap }` |
| `ramp.done` | `guard` | `{ percent }` |
| `release.rollout` | `guard` | `{ from, to, ramp: { step, of } }` |
| `release.paused` | `guard` | `{ percent }` (the existing shape) |

`release.rollout` and `release.paused` are already chart events, so the ramp check's raises and pauses show on the
release's charts with no change. The `ramp.*` rows are not chart events.

### 8. CLI

#### Flags

| Command | New flags |
|---|---|
| `torq publish` | `--ramp <p1,p2,…>`, `--dwell <1h…168h \| 1d…7d>` (default `24h`), `--min-launches <n>`, `--replace-ramp` |
| `torq rollout <ref>` | `--ramp <…>` (with `--dwell`, `--min-launches`, `--replace-ramp`), `--cancel-ramp`, `--resume-ramp`, `--status [--json]` |

*   `--ramp` with `--rollout` or `--stopped` is a usage error (exit 1). `--dwell`, `--min-launches` and
    `--replace-ramp` need `--ramp`. `--json` on `rollout` needs `--status`.
*   `--dwell` takes whole hours (`6h`) or days (`2d`); `90m` and `1h30m` are refused with "Use whole hours, such as
    2h." On `torq rollout --ramp` against an active ramp it is an edit, and flags left out keep the ramp's values.
*   `torq rollout` keeps its "exactly one action" rule, with `--ramp`, `--cancel-ramp`, `--resume-ramp` and `--status`
    as actions. `--min-launches` already means "launches the sample needs" on `torq insights`; it means the same here.
*   Parsing steps and dwell is shared with the server through `torq-protocol`, so both refuse the same values with the
    same words.

#### Before anything is uploaded

The framework id of a bundle is known only once it is built, so `publish --ramp` checks in two stages:

1.  Before building, as `--stopped` already does with `requireExperimentServer`:
    *   `torq.json` has a console URL, since the ramp routes are the console's. Without one: "Ramps need the console.
        Run `torq deploy` first." (exit 1);
    *   the server's schema is at least `RAMPS_SCHEMA` (14), as an experiment arm needs `EXPERIMENTS_SCHEMA` (12):
        "This server is too old for ramps. Run `torq deploy` to upgrade it, then try again." (exit 1).
2.  After the build (after `collectFindings`), before any `createRelease` or upload: per built platform, the current
    ramp for that platform, channel and the bundle's framework id, from `GET /v1/dash/ramps`. A current ramp without
    `--replace-ramp` stops the command with nothing uploaded: "v14 is on a ramp for this framework id on
    ios/production (step 3 of 4, 25%). Add --replace-ramp to end it and start this one."

Every `rollout` ramp action makes the checks of stage 1 before its request. A ramp route that answers 404 (a console
older than its device Worker) gets the same "too old" message.

`publish --dry-run --ramp` parses the steps and dwell, builds as a dry run does, and prints the ramp it would start
and, if the console and a credential are there, the current ramp it would refuse or replace. It writes nothing and
needs no console: without one it prints "ramp: not checked (no console in torq.json)". The caps and the forecast need
the server, so a dry run says "caps and forecast: shown when the ramp starts".

#### Output

```text
$ torq publish --platform ios --ramp 1,5,25,100 --dwell 2h
Published ios release v14 (01JG8Q2M…) on channel production, rollout 1%
  ramp 1% → 5% → 25% → 100%, at least 2h a step; the checks move it on while it is healthy
  failure caps at the end of each dwell: 5, 8, 40 (from about 16,000 active devices on this build)
  warning: step 1% may wait: about 40 launches expected within 6h, it needs 50

$ torq rollout v14 --platform ios --status
ios v14 (01JG8Q2M…): rollout 5%, live, ramp step 2 of 4
  steps      1% → [5%] → 25% → 100%
  dwell      2h, 1h 20m so far (14:30 UTC at the earliest)
  this step  34 launches, 0 failed: rate 0.0% (0.0 to 10.2%), threshold 5%
  failures   0, cap now 6 (8 at the dwell's end)
  compared   v13: too few launches on this step to compare
  waiting    for launches: 34 of 50 on this step
  checked    14:15 UTC
```

If the ramp request fails after a publish: `Published ios release v14 at 1%, but its ramp was not set (<server
message>). Set it with: torq rollout v14 --platform ios --ramp 1,5,25,100 --dwell 2h` and exit 1. The command keeps
`--replace-ramp` when the publish had it.

`--status --json` prints `{ release: { id, label, platform, channel, rolloutPercent, state }, ramp }`, where `ramp` is
the API's `Ramp` or null. It exits 0 whatever the ramp's state; a script reads `ramp.state` and `ramp.reason`.

`torq releases` adds the ramp to its `state` column ("live, ramp 2/4", "paused, ramp held", "live, ramp done") from one
`GET /v1/dash/ramps?…&releases=` per platform with the ids it listed; the releases themselves still come from the admin
API. If the ramps can't be read, the column is as today and one line says why: "ramps: not shown (console
unreachable)" for no answer or a 5xx, "(this server is too old for ramps; run `torq deploy`)" for a console without the
route, "(the console refused this token: 401)", or "(the console answered 404)" for any other answer below 500.

`torq checks run --dry-run` prints the planned ramp changes after the items: "ios v14: would move to 25%",
"ios v15: would hold at 5% (failure_rate)", "android v8: waits (sample)".

**CI.** `torq insights --fail-if` covers "fail the pipeline if a release is unhealthy" (exit 2) and is documented next
to ramps. A job that needs the ramp's own state uses `rollout --status --json`. There is no gap that needs a second
gate.

### 9. Console

The console's rules in [dashboard.md](dashboard.md) (tokens, dialogs, sheets, ActionBar, toasts) apply unchanged; this
lists only what is new.

*   **Release page, Ramp panel.** Shown when the release has a ramp, under the tiles and above Activity.
    *   The step track: one chip per step, the passed ones filled, the current one marked, the rest muted; "Step 2 of
        4".
    *   One sentence from the reason (section 3), then "as of the 14:15 check".
    *   The gate list: six rows in the order of section 3's list, each with a mark (passed, waiting, failed) and its
        numbers.
    *   The next step's estimate, with the Raise dialog's device estimate (dashboard.md D18: the channel's active
        devices times the share added): "Next: 25%, up to about 1,200 more devices."
    *   Held: the panel is critical-tinted and the sentence is the hold's. Done or ended: one line, "Ramp finished at
        100% on 11 Dec, 07:00", "Ramp cancelled by Ana on 11 Dec, 13:02", "Ramp cancelled: v14 was unpaused by Ana"
        or "Ramp ended: v14 was stopped by Ana". Between a stop or an unpause and the next run: "The ramp ends at the
        next check."
*   **Actions:**

    | State | Row | Primary | Menu adds |
    |---|---|---|---|
    | Live or paused, no ramp | as today | as today | `Set up ramp…` |
    | Live, ramp active | stop, pause, `Edit ramp…` | none | `Raise rollout…` (a raise by hand moves the ramp), `Cancel ramp…` |
    | Paused, ramp active | stop, raise, unpause | unpause, unless an alert is open | `Edit ramp…`, `Cancel ramp…` |
    | Paused, ramp held | stop, `Resume ramp…` | none (an alert is open) | `Unpause rollout…` (with "This ends the ramp."), `Cancel ramp…` |
    | Running arm | as today | as today | no ramp actions |

*   **Dialogs** (dialogs on a desktop, sheets on a phone, as dashboard.md "The console"):
    *   **Set up ramp / Edit ramp:** Steps ("1, 5, 25, 100", checked as the CLI checks them), Dwell (1 h, 2 h, 6 h,
        12 h, 24 h, or a custom number of hours), and Advanced: Minimum launches, with its default shown. Edit opens
        with the ramp's values. Under the fields: the cap of each step at its dwell's end and where it comes from
        ("from about 16,000 active devices on this build"), the stall forecast's warnings as the releaser types, where
        the ramp will stand (R8: "v14 goes to 10% now" or "v14 stays at 25%, step 2"), and the device estimate of any
        raise. When another release ramps for the same framework id, a warning row: "v13 is on a ramp for this
        framework id. Starting this one ends it; v13 stays at 25%.", and the button reads `Replace ramp`. Otherwise
        `Start ramp` or `Save ramp`.
    *   **Cancel ramp** (alert dialog): "v14 stays at 5% and keeps its state. Nothing else changes."
    *   **Resume ramp:** the hold's sentence, then "Unpauses v14 at 5% and starts this step again: at least 2 h and 50
        launches before 25%." ("Unpauses" only when it is paused.)
    *   **Raise rollout,** with an active ramp: "v14 is on a ramp. Raising by hand moves the ramp to the step at or
        below the new percent, and that step starts again." With a held ramp: "The ramp stays held."
    *   **Unpause rollout,** with a held ramp: "Unpausing ends the ramp at the next check; v14 stays at 5% and nothing
        raises it. To let the ramp move on, resume it instead."
    *   **Pause rollout,** with a ramp: "The ramp waits while the release is paused."
    *   **Stop rollout** and **Roll back,** with a ramp: "This ends v14's ramp at the next check."
*   **Channel page.** The rollout cell gains a tag: "ramp 2/4", "ramp held", or nothing once done.
*   **Inbox.** `ramp_held` items read "Ramp held" with the hold's sentence and "Resume or cancel the ramp to close
    this." `ramp_waiting` reminders read "Ramp waiting" with the wait's sentence.
*   **Audit.** The actor `guard` reads "Ramp guard", in the style of the checks. The `ramp.*` actions get sentences
    ("Ramp started: 1% → 5% → 25% → 100%, 2 h a step", "Moved to 25% (ramp step 3 of 4)", "Ramp held at 5%: failure
    rate").
*   **Settings → Checks.** Under `failure_rate`: "New ramps start with this threshold and minimum. Ramps check their
    steps even when this check is off." Under `rollout_waiting`: "Releases on a ramp get a ramp reminder instead, a
    day after a step's dwell ends."

### 10. Docs pages

| Page | Change |
|---|---|
| `apps/docs/content/docs/guarded-rollouts.mdx` (new, after `rollouts-and-rollbacks` in `apps/docs/content/docs/meta.json`) | What a ramp is; starting one; what a launch counts; the gates; how a step is counted; the failure cap, what forged launches can still do, and the forecast; a few of the simulation's figures; holds, the `ramp_held` alert, and resuming; why a ramp hasn't moved (the reason table) and the `ramp_waiting` reminder; editing, cancelling, raising by hand, unpausing a held release, stopping; hotfixes, framework ids and `--replace-ramp`; what a step can't see and the 24-hour dwell advice; CI; limits. |
| `apps/docs/content/docs/rollouts-and-rollbacks.mdx` | "Staged rollout" links to the new page; stopping, rolling back and unpausing a held release end a ramp at the next check; "The audit log" lists `guard` and the `ramp.*` actions. |
| `apps/docs/content/docs/publishing.mdx` | "Options": `--ramp` and its companions. |
| `apps/docs/content/docs/cli-reference.mdx` | Every new flag, matching the CLI's help text. |
| `apps/docs/content/docs/checks-and-notifications.mdx` | "The checks": the ramp check, the `ramp_held` alert per hold beside the other checks' alerts, `ramp_waiting` in place of `rollout_waiting` for ramps; "Pausing a failing release": what a ramp does without auto-pause; "What a run costs": one more query. |
| `apps/docs/content/docs/console.mdx` | The Ramp panel, its actions and dialogs. |
| `apps/docs/content/docs/insights.mdx` | "Gate CI on update health" links to ramps and `rollout --status --json`. |
| `apps/docs/content/docs/experiments.mdx` | Arms can't ramp. |
| `apps/docs/content/docs/limitations.mdx` | "Risks to know": a ramp sees only health-window failures; forged healthy launches can carry a release failing above the threshold along its schedule (with the measured rates); inflated active devices before a ramp raise its cap; forged stats rows cost reads; steps move at most every 15 minutes; ramps freeze while the checks are down. |

### 11. Cost

*   **Queries per run.** One more read. [dashboard.md](dashboard.md) counts 11 for a steady run, 13 for a UTC day's
    first run that prunes, 14 with more than 100 enabled releases, and at most 15 with a retried write batch; each
    becomes one more: 12, 14, 15 and 16. The free plan's limit is 50. Writes go into the existing batch: no new query.
*   **Rows read.** Per ramp and run: the release's own rows over its life (about 10 a day, so 70 for a 7-day-old
    release), the comparison release's 14 days (about 140), and the release's few audit rows through `audit_target`.
    That is about 20,000 rows a day per ramp, against 5 million. Forged rows can raise it (Risks).
*   **Writes.** One `ramps` update per current ramp per run, 96 a day each, against 100,000.
*   **CPU.** A few arithmetic steps per ramp. The throwaway deployment (Verification Plan) checks it: no more than
    1 ms added to the median `cpuTime` of a scheduled run.
*   **Routes.** Starting or editing a ramp reads the reference devices (one day of `active` rows on the channel) and
    the release; that is about the release page's own cost.
*   **Device Worker.** Only `ramp_active` in the shared error table reaches it: at most 16 bytes of the minified
    `worker.js` (`ramp_active:409,`). A build of `main` with binary registration merged is about 55,399 bytes (55,090
    at 2a5091f plus its 309) against a limit of 56,570, so about 1,171 bytes of room. The raise helper
    `raiseStatements` sits in `releases.ts`, which the device Worker imports, but only the ramp code calls it, and
    `changeRelease` keeps its own raise unchanged, so the minifier drops the helper, as it already drops the pause
    helper (that build holds `release.paused` only in `changeRelease`). The size check confirms it; the budget is not
    raised.

### 12. Compatibility and upgrade

| Situation | Behaviour |
|---|---|
| `torq deploy` to 0.5 | `0014` applies before either Worker. The old console Worker ignores `ramps`; the old device Worker never touches it, and its stops write the same stop rows. |
| CLI 0.5, server 0.4 | Ramp commands stop before uploading: "This server is too old for ramps…". Everything else as before. |
| CLI 0.4, server 0.5, a ramp running | `torq rollout --percent` works and the ramp check reconciles (rule 4). A stop, rollback or unpause from the 0.4 CLI writes the audit row the next run ends the ramp from. `torq releases` shows no ramp. `torq publish` is never refused for a ramp. |
| Docker | The same code: the Docker timer calls the same checks run. No change to `bun.ts`. |
| Downgrade | Refused by schema, as today. |

### The D11 amendment

**Approved by the owner on 2026-12-11; this wording re-confirmed on 2026-12-12.** PR 4 replaced its three flood
figures with the committed simulation's output (they were 79%, 43% and 5%). The D11 row in [dashboard.md](dashboard.md)'s
Decisions table becomes:

| # | Decision | Choice | Reason | Alternatives |
|---|----------|--------|--------|--------------|
| D11 | Acting on device data | Checks send notifications. Two things happen without a person, and each needs a person to switch it on. (1) Auto-pause: pausing a release on a failure-rate alert, when the owner turns auto-pause on (off by default), at most once per item. (2) Ramps ([guarded-rollouts.md](guarded-rollouts.md)): for a release a releaser put on a ramp, raising its rollout to the ramp's next step when every gate passes, and pausing it when a step fails, at most once per hold. Nothing automatic lowers a percentage, stops a release, rolls back, or raises a release that has no ramp or past the steps a person wrote. | Anyone can post to `/v1/launch`. Forged failures can at worst hold a rollout. Forged healthy launches can carry a release that fails above the failure threshold along its ramp's schedule, never faster than its dwell: in simulation, on a mid-sized step flooded with ten forged launches for every real one, a release failing 10% against a 5% threshold moved on 69% of the time, one failing 15% 32%, and one failing 25% 2%. They can't carry a release that fails on every device, as long as its real launches arrive at no less than 15% of the rate expected when the ramp started: the failure cap counts only failures, is fixed before the ramp starts, and holds the step at the first check after its fifth failed launch. Someone who inflates the app's active devices before a ramp starts can raise that cap. Neither can move a device off an update. | Automatic stop or rollback; raising without a written ramp |

The Risks table's "Forged events cause a pause" row gains "or hold a ramp. Needs auto-pause on, or a ramp." and a new
row "Forged healthy launches push a ramp on | A release failing above the threshold reaches its last step on its own
schedule (simulated: 69% of mid steps at twice the threshold under a 10× flood) | Low (needs a ramp, the app id and
the release id) | The dwell (time can't be forged), the 1-hour floor, the failure cap fixed before the ramp starts, the
regression gate. See guarded-rollouts.md."

### Sections of earlier designs this amends

Each section's content is written by the pull request named in brackets, the one that changes the behaviour (Detailed
Implementation Plan). PR 1 writes D11's approved text, the Risks rows, and a one-line "Amended by guarded-rollouts.md"
note in every section below.

*   [`dashboard.md`](dashboard.md):
    *   "Decisions", D11 (above) (PR 1) and D12 (adds `ramp_held` and `ramp_waiting`, items that are not configurable
        checks) (PR 4).
    *   "Background checks", "Fitting Cloudflare's free plan": the ramps read and the query counts (section 11) (PR 4).
    *   "The checks": `rollout_waiting` skips ramped releases, which get `ramp_waiting` instead (R15, section 6); a row
        for the ramp check pointing here (PR 4).
    *   "Item lifecycle": the `ramp_held` and `ramp_waiting` kinds and the actor `guard`; `ramp_held` is resolved by
        Start, Resume or Cancel with no quiet time (PR 4).
    *   "Console API": the four ramp routes and `ramp` on the release reads (PR 3).
    *   "Release actions" and the actions table in "The console": the ramp rows (section 9); stopping, rolling back and
        unpausing a held release end the ramp at the next check (PR 6).
    *   "Raise rollout", "Unpause rollout", "Pause rollout", "Stop rollout" and "Roll back" dialogs: the ramp notes
        (PR 6).
    *   "Risks & Mitigations": the two rows above (PR 1).
*   [`experiments.md`](experiments.md), section 3 "The experiment's life": a running arm can't get a ramp
    (`experiment_arm`), like "Raise one arm" (PR 3).
*   [`torq.md`](torq.md), CUJ 4 "Staged rollout and manual rollback": a ramp is the unattended form of the same steps
    (PR 5).

## Alternatives Considered

### Alternative A: Roll back on failure (LaunchDarkly, Statsig)

*   **Pros:** devices leave a bad release without waiting for a person.
*   **Cons:** forged failures would move devices off a good release, the outcome [dashboard.md](dashboard.md) D11 rules
    out. A rollback also stops the release for devices outside the ramp's latest step.
*   **Reason for rejection:** Rejected by author: anyone can post failures, so an automatic rollback hands a forger the
    power to pull a good release. Pause and notify.

### Alternative B: Advance on the Wilson upper bound

*   **Pros:** an advance would mean "confidently under the threshold".
*   **Cons:** with a 5% threshold a step needs 73 launches and no failure, or 110 and one, before it may move. A small
    app's 1% step may never get there.
*   **Reason for rejection:** Rejected by author. The point rate under the threshold (Technical Plan section 2's
    table) waits on the common bad release without stalling small apps.

### Alternative C: Hourly stats for exact step windows

*   **Pros:** the step window could be read by time, and the console could chart hours.
*   **Cons:** a new write path on every launch in the device Worker (bytes it doesn't have, and twice the D1 writes),
    and the hour would still be the device's, not the server's.
*   **Reason for rejection:** Rejected by author: the counter baseline (section 2) is exact for a step with no device
    change.

### Alternative D: Ramp columns on `releases`

*   **Pros:** no join; the release row says everything.
*   **Cons:** about 20 columns on the table every launch reads; "one current ramp" would need a partial index over
    release state; a new ramp on the same release loses the last one's row anyway.
*   **Reason for rejection:** Rejected by author: a one-to-one table keeps the launch path's table as it is.

### Alternative E: Update the ramp when a person raises by hand

*   **Pros:** the ramp would move at once, not at the next run.
*   **Cons:** the admin `PATCH` is in the device Worker, which has about 1.2 KB of room; placement needs the ramp's
    steps and a new baseline; and the console's `PATCH` would need the same logic, twice.
*   **Reason for rejection:** Rejected by author: rule 4 gives the same result within 15 minutes, and the delay only
    makes a dwell longer. Stops and unpauses are read back the same way, from their audit rows (rules 1 and 3).

### Alternative F: A Durable Object alarm per ramp

*   **Pros:** an advance could happen on the minute the dwell ends.
*   **Cons:** a new binding on Cloudflare, no equivalent on Docker, and its own tests.
*   **Reason for rejection:** Rejected by author: a 15-minute delay is small next to steps measured in hours.

### Alternative G: Refuse publishing during a ramp (CodePush)

*   **Pros:** one release per channel at a time keeps the state simple.
*   **Cons:** it slows hotfixes, the case Expo's `--force-end-active-rollout` exists for; and the publish route is in
    the device Worker.
*   **Reason for rejection:** Rejected by author: only a second ramp for the same framework id is refused, with
    `--replace-ramp` as the fix; a plain publish is never refused, and a newer release at 100% ends the old ramp (R17).

### Alternative H: Advance on the Wilson lower bound alone

*   **Pros:** the fewest gates; small apps move on soonest.
*   **Cons:** with no comparison release, 5 of 50 (10%) has a lower bound of 4.35% and moves on. That is every first
    release on a new framework id.
*   **Reason for rejection:** Rejected by author: an advance also needs the point rate under the threshold, the rule
    `rollout_waiting` already uses for "healthy enough to raise". Holding stays on the lower bound.

### Alternative I: A CI command that waits for a step (`torq rollout --wait`)

*   **Pros:** a pipeline could block until a step passes.
*   **Cons:** a CI job that waits hours; and the ramp check already acts without CI.
*   **Reason for rejection:** Rejected by author: `insights --fail-if` and `rollout --status --json` cover CI.

### Alternative J: A message for every advance

*   **Pros:** the team sees progress in Slack.
*   **Cons:** messages go through items (the outbox is keyed by item); an item per advance would fill the inbox with
    things nobody needs to act on.
*   **Reason for rejection:** Rejected by author. Advances are audit rows and chart events; Future Improvements has
    a non-item "activity" message.

### Alternative K: Unpausing the release resumes the ramp

*   **Pros:** one action instead of two.
*   **Cons:** "unpause" means "let devices have it at this percent", not "let the ramp raise it again"; the ramp would
    move on with the failure still in its numbers.
*   **Reason for rejection:** Rejected by author (R7). Resume is explicit and starts the step again. Keeping the ramp
    held after an unpause was rejected too: it leaves a live release that the ramp can never move and that needs its
    own actions, messages and panel state. Unpausing ends the ramp as `cancelled`.

### Alternative L: Two check runs agreeing before an advance

*   **Pros:** an advance would need the gates to pass on two looks, 15 minutes apart, as a guard against the 96 looks
    a day.
*   **Cons:** the two looks share almost all their data (the second adds 15 minutes of events to the first), so they
    are not independent tests and add little against noise. It costs a column, a reason, a panel row, tests, and 15 to
    30 minutes on every step.
*   **Reason for rejection:** Rejected by author: the dwell already makes time pass, the minimum launches and the
    point-rate gate guard an advance, and the simulation held 0 of 4,000 mid-step runs of a release as good as its
    predecessor.

### Alternative M: A ramp that only notifies

*   **Pros:** no automatic raise, so D11 needs no amendment; forged launches can at most send a wrong "ready" message.
*   **Cons:** a person still raises every step, which is the problem this design addresses.
*   **Reason for rejection:** Rejected by author, and kept as the fallback if the owner withdraws the D11 approval: the
    same tables, gates and reasons, without the advance write and the hold's pause.

### Alternative N: A sequential test (SPRT or always-valid intervals)

*   **Pros:** exact error rates under looks every 15 minutes, and often a decision with fewer launches.
*   **Cons:** it needs two set rates to tell apart (a "good" and a "bad" rate) per app, new maths that the console, the
    CLI and the `regression` check don't share, and it still can't count forged launches out.
*   **Reason for rejection:** Rejected by author for now: at the defaults, the Wilson rules with a dwell and a minimum
    held 0 of 4,000 mid-step runs at 1% and 90% at 10% (section 2). Future Improvements.

### Alternative O: Count each step's reach on the server, or cap on the step's whole reach

*   **Pros:** a cap from the devices actually offered the release (counted from launch requests) would follow real
    traffic; a cap of the threshold times the devices the step reaches in total is simple.
*   **Cons:** counting offers needs a write on every launch request in the device Worker. A cap from the whole reach is
    rarely reached: only devices that report during the step count, so a 25% step with a 2-hour dwell collects about
    267 launches against a cap of 300, and a release failing on every device never trips it.
*   **Reason for rejection:** Rejected by author: the expected launches during the step, from active devices frozen at
    the start (R12), trip for a failing release at its fifth failed launch and need no device-Worker change.

### Alternative P: Hand a hold to another check's alert

*   **Pros:** one message per release: when the `failure_rate` or `regression` check fires in the same run, its alert
    would carry the hold ("The ramp is held and the release paused") and no `ramp_held` item would open.
*   **Cons:** every hold must still reach people at once, so the hand-off would clear the carrying alert's last-sent
    time and reopen it if a member had acknowledged it: a second exception to the item lifecycle. A `ramp_held` alert
    would still be needed when no other alert is open, and again when the carrying alert resolves while the ramp is
    held. Three message kinds would gain ramp lines, and the panel a "See alert #n" state.
*   **Reason for rejection:** Rejected by author: a hold's own alert, through the unchanged lifecycle, is simpler and
    always says what the ramp did. A bad first step can send two or three alerts in one run; each says something
    different, and two of them are sent today without a ramp.

### Alternative Q: A gate on alerts opened during the ramp

*   **Pros:** a ramp would wait while any alert on its release is new, including the 14-day `failure_rate` and
    `regression` checks and `no_healthy_launches`.
*   **Cons:** those alerts come from the same failures the step's gates already count, over a longer window that
    includes earlier steps, so a 14-day alert can stay open for days after the step's own numbers recover. Telling new
    alerts from old needs a time set by Start and Resume, a Resume for an active ramp, lists of open alerts in the CLI
    and the dialogs, and two more console states. `no_healthy_launches` (downloads, no healthy launch) already keeps a
    step waiting on `sample`, since a step with no launches never reaches its minimum.
*   **Reason for rejection:** Rejected by author: the six gates judge the step on its own launches; alerts tell people,
    and the ramp check doesn't need them.

### Alternative R: End the ramp in the stop's own batch

*   **Pros:** the ramp ends the moment its release is stopped, not at the next run.
*   **Cons:** the admin `PATCH` and `rollBack` run in the device Worker, so the ramp table and its statement would enter
    a bundle every launch loads, an estimated 0.3 KB of its 1,171 bytes of room; the device Worker would write a table
    only the console Worker otherwise owns.
*   **Reason for rejection:** Rejected by author: every stop already writes a stop row, and an advance
    conditional on there being none since the step started gives the same safety: a stop and a re-enable between two
    runs can't let the ramp raise the release (R22).

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| Forged healthy launches (`applied` events for the release id) | A release failing above the threshold moves on when the real numbers would not (simulated, mid step under a 10× flood: 69% at 10% failing, 32% at 15%, 2% at 25%) | Low: needs a ramp, the app id and a release id, which are not secret; 40 events a request and no launch rate limit on Cloudflare | It can't beat the dwell (server time) or the 1-hour floor, so the fastest a forger gets is the releaser's own schedule. It can't remove real failures, and the cap is fixed before the ramp starts, so a release failing on every device is held at its fifth failed launch, as long as real launches arrive at no less than 15% of the expected rate. The regression gate compares with an earlier release. Documented in `limitations.mdx`. |
| Inflated active devices before a ramp starts | A higher cap for the new ramp | Low: needs the framework id's release ids and the right day | `A` is shown in the dialog and the CLI at the start and recorded in `ramp.started`; the rate gates still apply without a flood; a fixed cap set by the releaser is a Future Improvement. |
| Forged failures | A ramp is held and the release paused | Low | D11's accepted risk: a hold only stops spreading; a message tells a person; Resume starts the step again. |
| Forged stats rows (events with many distinct reasons, or on many days) | More rows for the ramp check to sum every run: about 52,000 rows on one ramped release would use the free plan's daily reads; the checks' own stats read cannot be filled this way: it ends today and folds every reason but `incompatible` into one bucket, so a release costs at most 4 rows | Low | Days outside the release's life are not summed (section 2) and `applied` is summed only with an empty reason, so those routes cost nothing; the checks' stats read is bounded by construction (future days excluded, reasons folded); the rest is documented, and ingest-side limits on reasons are a Future Improvement. |
| An update that breaks after its health window | A ramp carries it to 100% on schedule | Medium | Documented; the docs recommend a 24-hour dwell for changes beyond small fixes and point at `js_error` counts in `torq insights`; error groups ([error-reports.md](error-reports.md)) are the future gate. |
| Real launches far slower than the reference devices predict | The cap trips late, or never when launches arrive at under 15% of the expected rate | Low | The rate gates still apply without a flood; the forecast and the dialog show the expected launches. |
| A step close to the threshold with no comparison release | The ramp waits in `rate_high` | Medium | More launches settle it; the `ramp_waiting` reminder a day after the dwell; a person may raise by hand. |
| A real regression of a point or two | The ramp waits in `regression` | Medium | Intended: the `ramp_waiting` reminder a day after the dwell; a person raises by hand or cancels. |
| Small apps never reach the minimum launches | A ramp sits at its first step, and its cap can't act within the dwell | Medium | The forecast warns at the start; the reason says so; the floor is 20. |
| A bad previous release as the comparison (a hotfix after a paused release) | The regression gate passes a step it would have waited on | Medium | The same baseline the `regression` check and the console use; the holding gates and the point-rate gate don't depend on it. |
| A stop and a re-enable between two runs | The ramp row stays current for up to 15 minutes | Low | Its advance needs no stop row since the step started, so it can't raise the release; the next run ends it (R22). |
| Several alerts for one bad step | `ramp_held`, `failure_rate` and `regression` messages in one run | Medium | Each says something different; two are sent today without a ramp (Alternative P). |
| The checks job stops | Ramps freeze: no advance and no hold | Low | The existing checks banner and `checks.lastOk` in `/v1/health`. A step that starts failing meanwhile keeps its percent until the checks return. |
| Events counted twice ([torq.md](torq.md) "Risks") | Both numerator and denominator read high | Low | Already documented; the rate moves little because both sides grow together. |
| A crash that never reports | The step's failure rate reads lower than the real one | Medium | The documented lower bound of all Torq counts; the dwell gives the device time to report the next launch. |
| Looking 96 times a day | A false hold or advance on noise | Low | Included in the simulation: a release as good as its predecessor was held in 0 of 4,000 mid-step runs; one at 2%, in 0.2%. |

## Non-Functional Requirements

*   **Security.** No new credential, no new public route. The ramp routes need `release.act`, the same as a raise.
    Signing keys and tokens are untouched. "Rules that protect users" ([AGENTS.md](../../AGENTS.md)) all still hold:
    the ramp check only raises, through the same only-up statement as a manual raise.
*   **Performance.** No change to `/v1/launch`. One query and a few hundred rows per ramp per checks run (Technical Plan
    section 11).
*   **Rollout and rollback.** A ramp can be cancelled at any time, which leaves the release exactly as it is. Cancelling
    every ramp stops all automatic raises; the ramp check does nothing without a current ramp.

--------------------------------------------------------------------------------

## Additional Resources

*   In this repository: [dashboard.md](dashboard.md) (D11, D18, "Background checks", "Item lifecycle", "The
    console"), [experiments.md](experiments.md) (section 3, the guarded-batch and `op` pattern), [torq.md](torq.md)
    ("Terms", "Risks"), [error-reports.md](error-reports.md) (error groups), and [AGENTS.md](../../AGENTS.md) "Rules
    that protect users".
*   eas-cli (MIT) at [`888a6b9`](https://github.com/expo/eas-cli/tree/888a6b9/packages/eas-cli/src):
    `commands/update/edit.ts`, `update/active-rollout.ts` (the refusal message shape for `ramp_active`).
*   Expo docs at [`0eec306`](https://github.com/expo/expo/tree/0eec306/docs/pages/eas-update):
    `eas-update/rollouts.mdx`.
*   code-push-server (MIT) at [`ff1d84c`](https://github.com/microsoft/code-push-server/tree/ff1d84c/api/script):
    `routes/management.ts`, `utils/rollout-selector.ts` (the raise-only and unfinished-rollout rules, as a checklist).
*   hot-updater (MIT) at [`332f131`](https://github.com/gronxb/hot-updater/tree/332f131/docs/content/docs): `concepts/
    automatic-rollback.mdx`, `guides/insights.mdx` (insights never roll back).
*   Capgo (AGPL-3.0) at [`bbb9cf4`](https://github.com/Cap-go/capgo/tree/bbb9cf4/supabase/functions/_backend/utils):
    `rollout.ts`, for ideas only (minimum attempts, a reason for every skipped trigger). Nothing copied.
*   Web docs, read 2026-12-11:
    [LaunchDarkly guarded rollouts](https://launchdarkly.com/docs/home/releases/guarded-rollouts),
    [Statsig Safeguards](https://docs.statsig.com/feature-flags/safeguards-overview),
    [Statsig staged rollouts](https://docs.statsig.com/feature-flags/multiple-rollout-stages), and Firebase Remote
    Config rollouts.
*   No code is copied from any of these sources.

## Future Improvements

*   **Error groups as a gate:** hold a step whose new error groups ([error-reports.md](error-reports.md)) pass a
    threshold, so breakage after the health window counts.
*   **A dwell per step** (`--dwell 1h,6h,24h`): a JSON list beside `steps`; the gates don't change.
*   **Quiet hours:** no advance between set hours in a time zone, so a step never lands at 3 a.m.
*   **Activity messages:** a non-item message kind for advances and finishes, for targets that ask for it.
*   **A sequential test** (Alternative N) once there are real ramp numbers to set its two rates from.
*   **Ingest limits:** refuse event days far from today and reasons outside the device's list at `/v1/launch`, if the
    device Worker gains the room.
*   **Signed events:** if devices ever sign their events, forged launches stop being a risk, and the floor on dwell
    could go.
*   **A fixed failure cap** (`--max-failures`, a nullable column on `ramps`): for a releaser who distrusts the
    reference devices or expects launches far slower than they predict.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Six pull requests after this one, in order; each is complete, green on its own, and updates its own docs and
`CHANGELOG.md` ("Unreleased"). The order of 0.5 is fixed: binary registration (feature 1) merges first and takes
migration `0013`; nothing else here depends on it. This feature's migration is `0014`.

Line references are at `main` 2a5091f. "(create)" marks a new file, "(modify)" an existing one; the same holds for
tests.

### PR 1: The design (`Docs: guarded rollouts design`)

*   `docs/designs/guarded-rollouts.md` (create): this document.
*   `docs/designs/dashboard.md` (modify): D11's approved text and the two Risks rows, and a one-line "Amended by
    guarded-rollouts.md" note in each section listed under "Sections of earlier designs this amends".
*   `docs/designs/experiments.md`, `docs/designs/torq.md` (modify): the same one-line notes.
*   The pull request description records the owner's approval of the D11 amendment (2026-12-11) and the
    re-confirmation of its wording (2026-12-12).

### PR 2: Shared types and maths (`Protocol: ramp types, cap and forecast`)

Every new field is required unless marked optional (`?`).

*   `packages/torq-protocol/src/ramps.ts` (create).
    *   Types:
        *   `Ramp`: `releaseId`, `appId`, `platform`, `channel`, `frameworkId`, `steps: number[]`, `step: number` (index
            of the current step, from 0), `dwellMinutes`, `threshold`, `minSample`, `referenceDevices`,
            `state: RampState`, `stepStartedAt: string`, `stepFrom: number`, `reason: RampReason | null`,
            `detail: RampDetail | null`, `checkedAt: string | null`, `endReason: RampEndReason | null`, `createdBy`,
            `createdAt`, `endedBy: string | null`, `endedAt: string | null`.
        *   `RampState` (`active`, `held`, `done`, `ended`); `RampReason` (the nine of section 3); `RampEndReason`
            (`done`, `cancelled`, `replaced`, `superseded`, `stopped`); `RampGate` (the six gate names, in the gate
            list's order); `RampGateState` (`passed`, `waiting`, `failed`: a failed gate holds, a waiting one waits);
            `RampGates = Record<RampGate, RampGateState>`.
        *   `RampDetail`: `n`, `applied`, `failed: number`; `rate`, `lower`, `upper: number | null`; `threshold`,
            `minSample`, `elapsedMinutes`, `dwellMinutes`, `capNow`, `capAtDwell: number`; `comparison:
            { releaseId: string, label: number | null, n: number, failed: number, verdict, points: number | null } |
            null`, with `verdict` one of `compareReleases`' answers; `gates: RampGates`.
        *   `RampWarning`: `step`, `percent`, `expectedLaunches`, `minSample`, `withinMinutes: number`;
            `addsNoDevices`, `capTooLate: boolean`.
        *   `PutRampRequest`: `steps: number[]`, `dwellMinutes?`, `minSample?: number`, `replace?: boolean`.
        *   `PutRampResponse`: `release: DashRelease`, `ramp: Ramp`, `replaced: { releaseId: string, label: number |
            null } | null`, `warnings: RampWarning[]`.
        *   `CancelRampResponse`: `ramp: Ramp`. `ResumeRampResponse`: `release: DashRelease`, `ramp: Ramp`.
            `RampsResponse`: `current: Ramp[]`, `ramps: Ramp[]`.
    *   Constants: `RAMP_LIMITS` (R18); `RAMP_CAP_FACTOR = 3`; `RAMP_CAP_FLOOR = 5`; `REGRESSION_GAP_POINTS = 1`;
        `RAMP_WAITING_HOURS = 24`.
    *   Functions:
        *   `parseSteps(text | number[])`, `parseDwell(text)` (`<n>h` or `<n>d`, to minutes), `formatDwell(minutes)`;
        *   `placeRamp({ steps, percent })` (R8: `{ step, raiseTo }`);
        *   `expectedLaunches({ referenceDevices, fromPercent, percent, elapsedMinutes })`;
        *   `rampCap({ referenceDevices, fromPercent, percent, threshold, elapsedMinutes })` (R12);
        *   `rampRegression(step, comparison, minSample)` (`compareReleases` plus the gap);
        *   `rampForecast({ steps, startPercent, dwellMinutes, minSample, referenceDevices })`;
        *   `rampSentence(ramp, labels)` for the reason and end tables.
    *   Why: one set of rules and words for the CLI, the server and the console.
*   `packages/torq-protocol/src/console.ts` (modify):
    *   `ItemKind` (`:404`) adds `ramp_held` and `ramp_waiting`.
    *   `DashRelease` gains `ramp?: Ramp | null`, optional like `everRun`: present (a ramp or null) on the reads that
        join `ramps` (`GET /v1/dash/releases` and `GET /v1/dash/releases/:id`, PR 3), absent on answers that don't,
        such as the release `PATCH`. `ReleaseListItem` extends `DashRelease`, so it gets it too.
    *   `PlannedRamp`, beside `PlannedItem`: `appId`, `releaseId`, `label: number | null`, `platform`, `channel`,
        `change` (`advance`, `done`, `hold`, `move`, `end`, `wait`, `refresh`), `fromPercent: number`,
        `toPercent: number | null`, `reason: RampReason | null`, `endReason: RampEndReason | null`.
    *   `ChecksDryRunResponse` (`:624-638`) gains `ramps: PlannedRamp[]`.
    *   The `AuditEntry.actor` comment lists `guard`.
*   `packages/torq-protocol/src/api.ts` (modify): `ERROR_CODES` (`:128-150`) gains `ramp_active: 409`. This is the only
    change that reaches the device Worker: at most 16 bytes of `worker.js`.
*   `packages/torq-protocol/src/index.ts` (modify): the exports.
*   Placeholders, so this PR builds and passes on its own:
    *   `packages/torq-server/src/checks/run.ts` (modify): `dryRunResponse` (`:267`) answers `ramps: []`.
    *   `packages/torq-server/src/dash-items.ts` (modify): `KINDS` (`:85`) adds the two ramp kinds, so the inbox
        filter accepts them.
    *   `packages/torq-server/test/console-items.test.ts` (modify): the dry run's `toEqual` (`:853`) gains `ramps: []`.
    *   `packages/torq-cli/test/checks.test.ts` (modify): the dry-run literal (`:13`) gains `ramps: []`.
    *   `packages/torq-dashboard/src/routes/inbox-detail.tsx` (modify): `numbersOf` (`:70`) gains cases for the two
        ramp kinds that return the opened time, the channel and the project; its switch has no default, so `tsc`
        refuses a new kind without them. PR 6 adds their numbers.
    *   Checked, and unchanged because `ramp` is optional: the five `toDashRelease` callers (`dash-writes.ts:18`,
        `dash-reads.ts:333`, `:423`, `:464`, `:465`), the fallback `ReleaseListItem` literal in
        `release-actions/index.tsx:118` (it spreads the release), and the fixture of `estimates.test.ts:20-45`.
        `notify/message.ts`'s switch has a default.
*   `packages/torq-protocol/test/ramps.test.ts` (create), each case with what it shows:
    *   limits: 1 and 11 steps refused, 2 and 10 accepted; 0 and 101 refused; a repeat, a fall and a fraction refused;
        dwell `1h` and `7d` accepted; `0h`, `169h`, `8d`, `30m` and `1h30m` refused; `formatDwell` round trips;
    *   placement: below the first step (raise to it), on a step, between steps, above the last;
    *   the cap: section 2's table row by row (CUJ 1 and `A` = 400,000), the floor of 5, growth up to a day and not
        past it; a release failing on every launch at each table row reaches the cap at its fifth failed launch, and
        one whose launches arrive at 14% of the expected rate never does;
    *   regression: `higher` by 0.9 points passes, by 1.0 waits;
    *   the forecast: CUJ 1's and CUJ 3's numbers, no warning for the last step, and the "adds no devices" and "cap
        can't act" warnings;
    *   sentences: one per reason and one per end reason.
*   `bun run --cwd packages/torq-server size` in this PR: `worker.js` grows by at most 16 bytes.

### PR 3: Ramps on the server, without the ramp check (`Server: ramps table and routes`)

*   `packages/torq-server/migrations/0014_ramps.sql` (create): section 1.
*   `packages/torq-server/test/migrations.test.ts` (modify): `0014` over previous rows; the partial unique index refuses
    a second current ramp for one framework id, allows one for another framework id, and allows a second ended one.
*   `packages/torq-server/src/releases.ts` (modify):
    *   `raiseStatements(db, actor, at, id, percent, also, ramp?)` (create), beside `pauseStatements` (`:422-438`),
        built on `audited()` (`:280-289`) with the manual raise's conditions (`:348-357`: only up, no running
        experiment), the caller's extra conditions, and an optional ramp step in the audit detail.
    *   `changeRelease` keeps its own raise, unchanged. Only `ramps.ts` and `checks/ramp.ts` call `raiseStatements`,
        so the device Worker's bundle drops it, and its `release.rollout` rows stay byte for byte as they are. The two
        raises share their conditions by a test, not by code (below).
    *   `ReleaseReadRow` gains `ramp_json?: string | null`, and `toDashRelease` sets `ramp` when the row has it.
*   `packages/torq-server/src/dash-reads.ts` (modify): `RELEASE_READ_SQL` (`:147-149`) gains `ramp_json`, the release's
    ramp row as one JSON object from a subquery on the `ramps` primary key, or null. `releases` (`:303-340`) and
    `release` (`:394`) then carry `ramp` with no second query.
*   `packages/torq-server/src/dash-items.ts` (modify): the member resolve's statements move into an exported
    `resolveItemStatements(db, actor, at, where, quietUntil: string | null)`, built on `itemAudit`
    (`checks/lifecycle.ts:138`). The member route passes now + 24 hours, as today; the ramp routes pass null.
*   `packages/torq-server/src/ramps.ts` (create). Console-only: a header comment says the device Worker must never
    import it.
    *   Reads: `rampsRead` (current ramps through `ramps_current`, listed ones by primary key) and `toRamp`; the step
        baselines over the clamped days, `failed` without `incompatible`; the reference devices, from one
        read of the channel's `active` rows on `latestCompleteDay(now)`: `activeOnDay` summed over the enabled releases
        on the framework id, or the channel total of `activeTotals` (`src/stats.ts:111-117`) when that is 0; the
        threshold and minimum through `settingsByKind(effectiveSettings(rows))` over `SETTINGS_SQL`
        (`checks/settings.ts`), as the checks read them.
    *   Rules 1 and 3 for the routes (section 5): the newest stop row since the step started and the newest unpause row,
        by the predicates of Terms, through `audit_target`.
    *   `startOrEditRamp`. A start is one batch:
        1.  With `replace`, end the other current ramp (`replaced`) and write its `ramp.ended` row.
        2.  Upsert the ramp row: `INSERT … SELECT … WHERE NOT EXISTS (a current ramp for the app, platform, channel
            and framework id) ON CONFLICT (release_id) DO UPDATE SET … WHERE ramps.state IN ('done', 'ended')`, with a
            new `op`.
        3.  If placement raises the release, `raiseStatements` by the caller, conditional on the ramp row having that
            `op`.
        4.  The `ramp.started` row, an `INSERT … SELECT … FROM ramps WHERE release_id = ? AND op = ?`.
        5.  The release's `ramp_held` item resolved through `resolveItemStatements` with no quiet time.
    *   After the batch, as `startExperiment` does (`experiments.ts:316-360` and `:389-397`): a `UNIQUE constraint
        failed: ramps.` error, or an upsert that changed nothing, reads again and answers `ramp_active` naming the
        other release. An edit is one conditional update on the `op` it read, with the raise of step 3 if placement
        raises.
    *   `cancelRamp` and `resumeRamp`: one batch each, as section 5 says, conditional on the `op` read.
*   `packages/torq-server/src/dash-ramps.ts` (create): the four handlers, with the existing `requestNow`
    (`src/clock.ts:15-24`, which honours `x-torq-now` only on a local test server) and `actorOf`
    (`src/permissions.ts:90`).
*   `packages/torq-server/src/dash.ts` (modify): the four routes in `ROUTES` (`:126-224`), all `release.act` except the
    `GET` (`read`).
*   `packages/torq-server/test/ramps-helpers.ts` (create): builds on `checks-helpers.ts` (`release`, `counts`,
    `setting`, `run`, `auditRows`, `counting`) and `experiments-helpers.ts` (`racing`, `OTHER_FRAMEWORK`, `error`);
    adds `activeOn(day, releaseId, n)`, `startRamp(id, body)` and `rampOf(id)`.
*   `packages/torq-server/test/console-ramps.test.ts` (create):
    *   start: raises to the first step with one `release.rollout` and one `ramp.started` row; on a release between
        steps, places it without a raise;
    *   baselines: equal the clamped sums at the start, including rows with old days; rows dated 1999 and 2099 never
        count;
    *   reference devices: one framework id's `active` rows; the channel total for a new framework id;
    *   the answer: the forecast's warnings; the threshold and minimum from Settings → Checks;
    *   refusals: `not_found`, `experiment_arm`, a stopped release, at or above the last step, a bad dwell; each leaves
        no ramp row and no audit row;
    *   one current ramp: `ramp_active` names the other release on the same framework id; a ramp on
        `OTHER_FRAMEWORK` is allowed; `replace` ends the other with `ramp.ended { cause: 'replaced' }` and leaves its
        percent; two starts racing (`racing`) leave one ramp and answer `ramp_active` to the loser; a start on a
        release whose last ramp ended reuses the row;
    *   edit: leaving out `dwellMinutes` keeps it; `A` is kept; the same placement keeps the step start and count, a
        raise restarts it; an edit of a held ramp is `conflict`;
    *   cancel and resume: cancel resolves a `ramp_held` item with no quiet time; resume of a held ramp unpauses,
        places by R8 after a raise by hand, restarts the step and resolves the item with no quiet time; resume of an
        active ramp is `conflict`;
    *   stops and unpauses before a route: after a stop by `PATCH` and a re-enable, and after a rollback that stops
        the release (`release.rollback` with `effect` `stopped`), a `PUT` ends the old ramp as `stopped` and starts a
        new one; after an unpause by hand, a re-enable, or a rollback to the release, Resume is refused and the ramp
        ends as `cancelled`;
    *   the raise rule: `raiseStatements` and the admin `PATCH` refuse the same raises (a lower percent, a running
        arm) on the same rows;
    *   access and clock: a viewer gets 403, a releaser service token 200; `x-torq-now` sets the step start on a local
        test server only;
    *   reads: `GET /v1/dash/releases`, `GET /v1/dash/releases/:id` and `GET /v1/dash/ramps?…&releases=` carry the
        ramps; the release `PATCH` answer has no `ramp` field.
*   `bun run --cwd packages/torq-server size`: no growth beyond PR 2's 16 bytes.
*   Docs: `CHANGELOG.md` under Internal; `docs/designs/dashboard.md` ("Console API") and `docs/designs/experiments.md`
    (section 3), as in "Sections of earlier designs this amends".

### PR 4: The ramp check (`Checks: move ramps on and hold failing steps`)

*   `packages/torq-server/src/checks/ramp.ts` (create):
    *   `RampReadRow`, the row of `RAMPS_SQL`: the ramp's columns; the release's `seq`, `enabled`, `paused`,
        `rollout_percent`, `framework_id`, `experiment_id` and `arm_running`; `total_applied` and `total_failed`, the
        clamped step sums; `comparison_id`, `comparison_label`, `comparison_applied` and `comparison_failed`;
        `stopped_by` and `stopped_at`, from the newest stop row since the step started; `unpaused_by`, from the newest
        unpause row.
    *   `RampChange`: `type` (`advance`, `done`, `hold`, `move`, `end`, `wait`, `refresh`), `ramp: RampReadRow`,
        `op: string` (the new `op` it writes), `toStep?: number`, `toPercent?: number`, `reason: RampReason | null`,
        `endReason: RampEndReason | null`, `endedBy?: string`, `detail: RampDetail`.
    *   `RAMPS_SQL`, section 3's read: current ramps through `ramps_current` with their releases and running
        experiments; the two step sums; the comparison release by the rule of `previousRelease`
        (`src/releases.ts:97-124`), its two `PREVIOUS_SQL` lookups rewritten as correlated subqueries, and its 14-day
        sums, all with `failed` without `incompatible`, as `countsOf` (`checks/evaluate.ts:51`) counts it; the stop
        and unpause rows by the predicates of Terms, through `audit_target`.
    *   `evaluateRamps({ ramps, now })`: pure; section 3's rules and gate list; the cap through `rampCap`; returns
        `RampChange`s without their `op`.
    *   `rampFindings(changes)`: a `ramp_held` finding per hold or refresh of a held ramp, and a `ramp_waiting` finding
        per active ramp still on its step `RAMP_WAITING_HOURS` after its dwell ended. Each carries `when`: the ramp
        row has the change's `op` and the state it writes (section 6).
    *   `rampStatements(db, changes, now)`, every statement conditional on the `op` the run read:
        *   advance: `raiseStatements` by `guard`, also conditional on the release being enabled and unpaused and on
            no stop row since the step started; then the ramp row's next step with fresh baselines, conditional on the
            release now being at or above that step; `ramp.done` on the last step;
        *   hold: `pauseStatements` by `guard`; then the `ramp.held` row and the ramp's `held` state, not conditional
            on the pause;
        *   move, end, wait, refresh: one update of the ramp row, and for move and end the audit row.
    *   `plannedRamp(change)` for the dry run.
*   `packages/torq-server/src/checks/run.ts` (modify):
    1.  `LIVE_SQL` (`:64-66`) gains `ramped`, whether a current ramp exists for the release (an `EXISTS` on
        `ramps`), and `LiveRelease` (`checks/evaluate.ts:14`) the field: no new query.
    2.  `RAMPS_SQL` joins `decide()`'s `Promise.all` (`:177-186`).
    3.  `decide()` runs `evaluateRamps` and draws each change's new `op` once. `Plan` gains
        `rampChanges: RampChange[]`, empty when the run fails on `stats_truncated`.
    4.  The ramp findings join `findings` before the `ITEMS_SQL` read (`:250-253`), so their items are read.
    5.  `leaveAlone` (`:154-170`) never leaves a `ramp_held` or `ramp_waiting` item: the ramp check judges every
        current ramp each run, whatever the stats read held back.
    6.  The `statements` closure (`:340`) builds, in order: the check items' changes (with auto-pause), then
        `rampStatements`, then the ramp items' changes, then `notifyStatements`. It is rebuilt for the retry
        (`:344`) with the same `op` values, so a retry of an unapplied batch writes the same rows.
    7.  `dryRunResponse` (`:267`) fills `ramps` from `plan.rampChanges` through `plannedRamp`.
    8.  `RunResult` is unchanged: its `opened` and `resolved` count ramp items like any item change in the plan.
*   `packages/torq-server/src/checks/evaluate.ts` (modify): `Finding.kind` widens to
    `CheckKind | 'ramp_held' | 'ramp_waiting'`, and `Finding` gains `when?: { sql: string, binds: unknown[] }`; the
    "healthy enough to raise" test of `rollout_waiting` (`:256-261`) becomes an exported
    `readyToRaise(rate: Rate | null, minSample, threshold)` that the point-rate gate also calls; `rollout_waiting`
    (`:254`) skips a release whose `ramped` is 1 (R15).
*   `packages/torq-server/src/checks/lifecycle.ts` (modify), the two lifecycle changes of section 6:
    *   `actorFor(kind)` (`guard` for the two ramp kinds, else `check:<kind>`) at every actor site: the insert's
        `acted_by` (`:205`), the `item.opened` row (`:211-214`), the reopen's row (`:226`), the reopen and wake's
        `acted_by` (`:242`), and the resolve (`:273-281`);
    *   `finding.when`, when present, joins the WHERE of the reopen, wake and touch, and the open's insert becomes
        `INSERT … SELECT … WHERE <when> ON CONFLICT (fingerprint) DO NOTHING`. Its `item.opened` row finds the item by
        what the insert stamped, as today, so it is written only if the insert was.
*   `packages/torq-server/src/notify/message.ts` (modify): the `ramp_held` lines, a case in the switch at `:87`.
*   `packages/torq-server/scripts/ramp-sim.ts` (create): the Monte Carlo of section 2, the source of truth for its
    figures. It imports the pure `evaluateRamps` and `rampCap`, so it runs the server's own rules, draws from mulberry32
    with the fixed seed 12345, and prints section 2's table and the variants its conclusions cite. Run with
    `bun packages/torq-server/scripts/ramp-sim.ts` (about 30 seconds); not part of the test suite. This PR replaces
    section 2's table in this document with its output.
*   `packages/torq-server/tsconfig.bun.json` (modify): `include` adds `scripts`, so the script is type-checked.
*   `packages/torq-server/test/console-ramps-guard.test.ts` (create), with `runScheduled(at)` at fixed times:
    *   advance: a ramp `10,50,100`, dwell 60 minutes, 50 launches, runs at +15 minutes (`dwell`), +60 with 49
        launches (`sample`) and +75 with 50 (advance to 50% with a `release.rollout` row by `guard` and
        `ramp: { step: 2, of: 3 }`); the new step starts as `new` with `step_from` 10; a run 5 minutes later does not
        move it again; the last advance writes `ramp.done`;
    *   waits: 3 of 50 with no comparison release waits on `rate_high`, 2 of 50 advances; 5 of 50 against a comparison
        at 20 of 2,000 waits on `regression` and is not paused, 2 of 50 against it advances;
    *   the reminder: a step still waiting 24 hours after its dwell ended opens a `ramp_waiting` item (none a minute
        earlier, and no outbox row), which resolves after an advance and two clean runs; `rollout_waiting` opens none
        for the release while its ramp is current;
    *   step counts: events posted after the step started with yesterday's `day` count; events posted before it don't;
        rows dated 1999 and 2099 never do; `failed` events with `incompatible` count neither as launches nor as
        failures, so they move neither the rate nor the cap;
    *   holds: 6 of 50 holds on `failure_rate` with one `release.paused` row by `guard`, a `ramp_held` item opened by
        `guard` and an outbox row in the same run, beside the `failure_rate` and `regression` items; a later run
        writes no second pause; with auto-pause on, the pause row is the check's and the ramp is still held;
    *   no alert for a hold that didn't happen: a cancel, and a resume, applied between the read and the write
        (`racing`) leave no `ramp_held` item and no outbox row;
    *   leaving a hold: after Resume, the `ramp_held` item is resolved, the `failure_rate` alert stays open, a healthy
        new step advances, and a second hold reopens the item and sends it in that run; an unpause by hand, a
        re-enable and a rollback to the release each end the ramp at the next run as `cancelled`, with `ended_by` the
        person, and the item resolves after two clean runs;
    *   the cap: a release failing every launch, with 10 times as many forged `applied` events, is held on
        `failure_cap` at the first run with 5 or more failures; the cap grows with time, stops growing after a day,
        and never changes with the counts;
    *   the comparison: the previous release, paused or not, never a stopped one; `RAMPS_SQL`'s comparison equals
        `previousRelease` on the rows of `console-read.test.ts`'s previous-release case;
    *   pauses and raises: a paused release gives `paused` and no hold; a raise by hand to 60 moves the ramp to the
        50% step and restarts it (`ramp.moved`); one to 100 makes it done; one while held changes nothing until
        Resume;
    *   ends: a newer release at 100% on the same framework id ends it, active or held (`superseded`), one on another
        framework id does not; a stop by the admin `PATCH`, by the console, and by each rollback mode ends it at the
        next run (`stopped`, `ended_by` the person); a stop and a re-enable before the next run end it too and never
        raise; a stop dated before the step started does not end it;
    *   scale: with 120 enabled releases, a ramp on the oldest is evaluated with its comparison release; a release
        held back by the stats row cap still has its ramp items judged;
    *   races (`racing`): a cancel, a pause, a stop, and a stop followed by a re-enable between the read and the write
        each leave no raise and no audit row; applying the same batch twice moves the ramp once;
    *   the dry run lists the planned ramp changes and writes nothing.
*   Query bounds, one more read each (modify): `test/console-checks.test.ts` (a steady run at most 12, today 11),
    `test/console-checks-seed.test.ts` (a UTC day's first run at most 15, today 14, and the steady run at most 12),
    `test/console-notify.test.ts` (`:568`, at most 15, today 14) and `test/console-email.test.ts` (`:147`, at most 14,
    today 13).
*   Docs: `apps/docs/content/docs/checks-and-notifications.mdx` (the ramp check, `ramp_held`, `ramp_waiting`, costs),
    `apps/docs/content/docs/limitations.mdx`, `apps/docs/content/docs/rollouts-and-rollbacks.mdx` (a stop, a rollback
    or an unpause of a held release ends a ramp); `docs/designs/dashboard.md` (D12, "Background checks", "The checks",
    "Item lifecycle", "Fitting Cloudflare's free plan").

### PR 5: CLI (`CLI: publish and rollout with ramps`)

*   `packages/torq-cli/src/args.ts` (modify): the flags and help text of section 8.
*   `packages/torq-cli/src/api.ts` (modify): `RampApi` (`ramps`, `put`, `cancel`, `resume`) beside `ConsoleApi`
    (`:66-97`), built from `consoleUrl(ctx)` (`src/commands/console.ts:35-40`) and `readCredential`
    (`src/config.ts:147`). `torq rollout` still resolves the release through `AdminApi`.
*   `packages/torq-cli/src/health.ts` (modify): `RAMPS_SCHEMA = 14` and `requireRampServer`, as `EXPERIMENTS_SCHEMA` and
    `requireExperimentServer` (`:49-59`); a 404 from a ramp route gets the same message.
*   `packages/torq-cli/src/commands/publish.ts` (modify), in the order section 8 gives:
    1.  `PublishOptions.ramp` and the usage errors, beside `--stopped`'s (`:55-60`).
    2.  Before the build, beside `--stopped`'s schema check (`:426-427`): the console URL and `requireRampServer`.
    3.  The build, as today (`collectFindings`, `:429`).
    4.  `--dry-run`: the ramp lines of section 8, then return.
    5.  Per built platform, before any `createRelease`: the current ramp for its framework id through `RampApi`; a
        refusal without `--replace-ramp` ends the command with nothing uploaded.
    6.  `createRelease` with `rolloutPercent: steps[0]` (`:490-496`).
    7.  The `PUT`, then the output with caps and warnings (`:503-508`), or the failure message and exit 1.
*   `packages/torq-cli/src/commands/rollout.ts` (modify): the four ramp actions in the one-action rule (`:14-16`); an
    edit sends only the flags given.
*   `packages/torq-cli/src/commands/ramp-status.ts` (create): the `--status` text and JSON.
*   `packages/torq-cli/src/commands/releases.ts` (modify): the ramp in the state column (`:26-33`), only when
    `torq.json` has a console; one line when it can't be read.
*   `packages/torq-cli/src/commands/checks.ts` (modify): the dry run's ramp lines.
*   Tests:
    *   `test/args.test.ts` (modify): each usage error; `--dwell 90m`.
    *   `test/ramp.test.ts` (create): a start prints caps and warnings; an edit keeps unset flags; an edit of a held
        ramp is refused with the server's words; cancel; resume; `--status` text and JSON snapshots; `ramp_active`
        and `--replace-ramp`; a current ramp on another framework id does not stop the publish; a server on schema 13,
        and a ramp route answering 404, are refused before any upload; a failed `PUT` after a publish prints the
        command and exits 1; `publish --dry-run --ramp` with and without a console.
    *   `test/publish.test.ts` (modify): no upload and no `createRelease` when the post-build check refuses; no build
        when `torq.json` has no console or the server is too old.
    *   `test/admin.test.ts` (modify): the ramp in `torq releases`' state column; the "ramps: not shown" line when the
        console can't be read; no line and no console call when `torq.json` has no console; `rollout --help` lists
        the ramp actions; `--percent`, `--pause` and the other existing actions make no console call.
    *   `test/checks.test.ts` (modify): the dry run's ramp lines.
*   Docs: `apps/docs/content/docs/guarded-rollouts.mdx` (create) and `meta.json`; `cli-reference.mdx`,
    `publishing.mdx`, `insights.mdx` and `experiments.mdx` in `apps/docs/content/docs` (modify);
    `docs/designs/torq.md` (CUJ 4).

### PR 6: Console (`Console: ramps on the release and channel pages`)

*   `packages/torq-dashboard/src/lib/ramps.ts` (create): the panel's view model (six gate rows in the gate list's
    order, sentences through `rampSentence`, the cap now and at the dwell's end through `rampCap`, the next step's
    device estimate through `raiseEstimate`, `src/lib/estimates.ts:55`), and the dialog's live caps, forecast and
    placement through `rampCap`, `rampForecast` and `placeRamp`.
*   `packages/torq-dashboard/src/components/ramp-panel.tsx`, `ramp-dialogs.tsx` (create): sizes from dashboard.md's
    dialog and Raise preset rules (Set up and Edit as wide as Raise, the step chips as the Raise presets), the Panel
    component, and on a phone, sheets with the confirm in the ActionBar's box.
*   `packages/torq-dashboard/src/lib/actions.ts` (modify): the ramp action ids and section 9's table, beside
    `actionsFor` (`:29`).
*   `packages/torq-dashboard/src/components/release-actions/index.tsx`, `dialogs.tsx` (modify): the new dialogs, and
    the notes in Raise, Unpause, Pause, Stop and Roll back.
*   `packages/torq-dashboard/src/lib/release-writes.ts`, `src/lib/api.ts` (modify): the ramp calls.
*   `packages/torq-dashboard/src/routes/release.tsx` (modify): the Ramp panel.
*   `packages/torq-dashboard/src/routes/channel.tsx`, `src/components/channel-rows.tsx` (modify): the ramp tag in the
    rollout cell.
*   `packages/torq-dashboard/src/routes/inbox-detail.tsx` (modify): the numbers of the two ramp kinds in `numbersOf`.
*   `packages/torq-dashboard/src/lib/audit.ts` (modify): `guard` in `whoOf` (`:161`); the `ramp.*` sentences.
*   `packages/torq-dashboard/src/lib/items.ts`, `src/copy.ts` (modify): `ramp_held` and `ramp_waiting`; every new
    string.
*   `packages/torq-dashboard/src/routes/settings-checks.tsx` (modify): the two notes of section 9.
*   Tests:
    *   `src/lib/ramps.test.ts` (create); `src/lib/actions.test.ts`, `src/lib/audit.test.ts` (modify).
    *   `tests/ramps.spec.ts` (create, Playwright):
        *   the panel for `new`, `dwell`, `sample`, `rate_high`, `regression`, held, waiting to end after a stop or an
            unpause, done, and ended by cancel, by an unpause and by a stop;
        *   Set up validates steps and dwell as the CLI does and shows the caps, the forecast and the placement as the
            fields change; Edit opens with the ramp's values; Replace shows the warning and its button;
        *   Edit, Cancel and Resume call the routes and reload;
        *   the actions per state (section 9's five rows), including a held ramp with no primary on a phone;
        *   screenshots and axe for each dialog and sheet.
    *   `tests/screens.ts` and its fixtures (modify): the ramp states.
*   Docs: `apps/docs/content/docs/console.mdx`; `docs/designs/dashboard.md` ("Release actions", the actions table and
    the five dialogs).

### PR 7: End-to-end (`E2E: a ramp moves on and holds`)

The harness needs the real cron at chosen times. The mechanism, decided here:

1.  `e2e/lib/router-worker.ts` (modify) exports `scheduled(controller, env)`, which forwards to the console Worker
    over its service binding: `env.CONSOLE.scheduled({ scheduledTime: new Date(controller.scheduledTime), cron:
    controller.cron })`. `RouterEnv`'s `CONSOLE` gains that method.
2.  `router.jsonc` in `e2e/lib/server.ts` (modify) gains `compatibility_flags: ['service_binding_extra_handlers']`,
    the flag that gives a service binding `scheduled()`. It is experimental; `wrangler dev --local` runs `workerd`
    with `--experimental`, and the router is never deployed.
3.  `runCron(at)` in `e2e/lib/server.ts` calls `GET <origin>/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*&time=<ms>`.
    The pinned `wrangler` (4.170.0, Miniflare 5.20261129) serves that path on the first config, the router, without
    `--test-scheduled`, and passes `time` as the scheduled time, which the console Worker's `scheduled()` hands to
    `runChecks` (`src/console.ts:46-47`).

If a later `wrangler` or `workerd` breaks it, the fallbacks, in order:

1.  A second `wrangler dev --local -c console.jsonc` on its own port with the same `--persist-to`, so the console
    Worker is a first config and its own `/cdn-cgi/local/scheduled` runs the checks on the shared database.
2.  The scenario skips with a line in the output, as on `--target docker`, and the server suite's `runScheduled`
    tests stand for it.

The files:

*   `e2e/lib/router-worker.ts`, `e2e/lib/server.ts` (modify): the mechanism above.
*   `e2e/lib/scaffold.ts` (modify): `initTorq` writes `console: server.consoleUrl` into `torq.json` beside
    `server`, since the router serves the console at the same origin.
*   `e2e/lib/world.ts` (modify): `World` gains `publishWithRamp(platform, steps, options)`, `ramp(platform, id)`,
    `resumeRamp(id)` and `runCron(at)`. `CliWorld` runs the real CLI, locally only. `SyntheticWorld`, the CI path,
    publishes as today and calls the console's ramp routes directly with the admin token.
*   `e2e/run.ts` (modify): `rampScenario(platform)`:
    1.  2,000 fixed install ids report `active` on the previous day, so the reference devices are known.
    2.  Publish with `--ramp 10,50,100 --dwell 1h --min-launches 50` (or its `PUT` in `SyntheticWorld`).
    3.  The devices launch and report `applied`.
    4.  Cron at now + 30 minutes: the ramp waits on `dwell`.
    5.  Cron at now + 65 minutes: an advance to 50%, with a `release.rollout` row by `guard`; the share offered the
        release rises to 50 ± 4%.
    6.  Devices in the new step fail their health window; the next cron holds the ramp: the release is paused, a
        `ramp_held` alert is open on it with an outbox row, no new install is offered it, and devices already on it
        keep it.
    7.  Resume unpauses the release and starts the step again.
    8.  A rollback to the previous release stops it; the next cron ends the ramp as `stopped`. The cron times are
        ahead of the request clock, so this end comes from rule 1's "the release is stopped", not from the stop row's
        time.
*   `--target docker` runs the harness against the Docker entry as a plain Bun process (`bun dist/bun.js`, without a
    container). The scenario skips there with a line: that entry's timer runs on the real clock, which the harness
    can't move. The server suite's Bun target covers the same rules with `runScheduled`.
*   `e2e/RESULTS.md`: rewritten only by `bun e2e/run.ts --update-results`.

### Verification Plan

*   **Every PR:** `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run test`.
*   **Protocol (PR 2):** `bun run --cwd packages/torq-protocol test`; `bun run --cwd packages/torq-server size`:
    `worker.js` grows by at most 16 bytes.
*   **Server (PRs 3 and 4), Workers runtime and Bun, both with a fixed clock** (`runScheduled(at)` and `x-torq-now`):
    *   `cd packages/torq-server && bunx vitest run test/console-ramps.test.ts test/console-ramps-guard.test.ts
        test/console-checks.test.ts test/console-checks-seed.test.ts test/console-notify.test.ts
        test/console-email.test.ts test/console-items.test.ts test/console-read.test.ts test/migrations.test.ts`
    *   `cd packages/torq-server && TORQ_TEST_TARGET=bun bun test --isolate --config=bunfig.target.toml
        test/console-ramps test/console-checks test/console-notify test/console-email test/console-items
        test/migrations`
    *   `bun run --cwd packages/torq-server test` and `bun run --cwd packages/torq-server test:bun-target` in full.
    *   `bun run --cwd packages/torq-server size`: `worker.js` at most 16 bytes above a `dist/worker.js` built from
        `main` when this PR is cut, which includes binary registration (about 55,399 bytes), with no change to
        `scripts/size-check.ts`. More means ramp code reached the device Worker.
*   **Simulation (PR 4):** `bun packages/torq-server/scripts/ramp-sim.ts` prints section 2's table and the variants
    its conclusions cite; this document's table is its output. Any change to the rules or defaults reruns it and
    updates both.
*   **CLI (PR 5):** `bun run --cwd packages/torq-cli test`; `bun run smoke:pack` (the packed CLI's help lists the new
    flags; `torq publish --dry-run --ramp 1,100` in the smoke app, which has no console, prints the plan and "ramp:
    not checked (no console in torq.json)").
*   **Console (PR 6):** `bun run --cwd packages/torq-dashboard test`, `bun run --cwd packages/torq-dashboard build`,
    `bun run --cwd packages/torq-dashboard budget`,
    `bun run --cwd packages/torq-dashboard test:e2e tests/ramps.spec.ts`, then the full `test:e2e` as CI's sharded job
    runs it.
*   **End to end (PR 7):** `bun run e2e`; `bun run e2e --target docker` (the ramp scenario reports itself skipped).
*   **Docs (PRs 3 to 6):** `bun run --cwd apps/docs typecheck`, `bun run --cwd apps/docs build`;
    `apps/docs/content/docs/cli-reference.mdx` matches `args.ts`.
*   **On a throwaway Cloudflare deployment** (the owner's, as dashboard.md PR 14 did): one ramp `1,100 --dwell 1h` on a
    test app, and `wrangler tail --format json` on the console Worker. Pass: the ramp finishes, and the median
    `cpuTime` of four scheduled runs with the ramp current is no more than 1 ms above the median of the four runs
    before it started, with every run under the plan's CPU limit.
*   **Not needed:** native tests and `smoke:pack --native`: no Swift, Kotlin or SDK change. No simulator.
*   **What a pass does not show:** the e2e and server runs drive time by hand, and the simulation in section 2 assumes
    launches arrive steadily; no ramp has run for real days against real devices before release. The throwaway
    deployment is the only real-clock check.
