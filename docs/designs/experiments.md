# A/B releases and release comparison

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.4.1: #113 (protocol), #114 (server), #115 (`insights --compare`), #116
    (compare screen), #117 (CLI), #118 (console), #119 (docs) and #120 (end to end). The design is #112.
*   **Version:** r6 (rollback ends an experiment through End; every way to go live is guarded; shared count builders)
*   **Date:** 2026-12-09
*   **Release:** 0.4.1 (see Open Questions). It builds on 0.4.0 ([labels-check-reports.md](labels-check-reports.md)):
    arms are named by their labels, `publish --check` learns about experiments, and the migration number follows
    0.4.0's `0011`.
*   **Amends:** [`torq.md`](torq.md), [`dashboard.md`](dashboard.md) and
    [`labels-check-reports.md`](labels-check-reports.md). "Sections of earlier designs this amends" in the Technical
    Plan names each section.
*   **Inputs:** a prior-art pass over the eas-cli, Capgo, hot-updater, code-push-server, Pushy, Shorebird, GrowthBook
    and Statsig source, and Firebase A/B Testing's docs. Additional Resources links each source at the commit read.

--------------------------------------------------------------------------------

## Overview

Torq 0.4.1 adds two features for choosing between versions of an app's JavaScript by measured failure rates:

1.  **Experiments (A/B releases).** A developer publishes two or three stopped releases of the same app, platform,
    channel and framework id, then starts them together as the *arms* of one experiment at a fixed split, such as
    50/50. Each device in the experiment lands in one arm and stays there. To test a change against the current code,
    one arm is the current code published again (the *control*). The experiment ends when the developer picks a
    winner, which takes over the experiment's devices and then rolls out like any release, or ends it with no winner,
    which sends every device back to the release it ran before.
2.  **Release comparison.** Two releases' health side by side over the same days: launches, failure rate with its 95%
    interval, JavaScript errors, and a one-line verdict ("fails more often", "fails less often", "no clear
    difference", "too few launches"). It works for any two releases of one app on the same platform and channel, in
    the CLI and the console. When both releases are arms of one experiment, it is the experiment's verdict.

Both reuse what Torq has: the launch request, the `stats` table, the Wilson interval, and the verdict rule the console
and the `regression` check already use. Devices need no change: the server picks the arm, and the signed launch answer
keeps its format. A launch costs no extra database read.

### Terms

*   **Experiment:** two or three releases (its *arms*) on one app id, platform, channel and framework id, started
    together with fixed weights. It is *running* or *ended*. Amended by [react-native.md](react-native.md): the
    framework id of a React Native experiment is the fingerprint, and the per-framework-id lock works unchanged.
*   **Arm:** one release in an experiment. It keeps its id and label. [Which releases count as
    arms](#which-releases-count-as-arms) defines the three kinds each rule uses.
*   **Control:** an arm built from the code that devices already run, published again so it reaches devices the same
    way the other arms do. The server stores no control flag; the word is for people and the docs.
*   **Split:** the arms' weights together, written `50,50`. A *weight* is one arm's share of the devices in the
    experiment, a whole percent; the weights add up to 100. The *split check* tests whether downloads match the split.
*   **Percent (of an experiment):** the share of the channel's devices, a whole percent, that are in the experiment.
    Like a rollout percentage, it only goes up.
*   **Outside release:** the previous release of the experiment's first arm (dashboard.md "Terms"), skipping its other
    arms, or the embedded bundle when there is none. Devices outside the experiment run it or something older. The
    Experiment screen names it and never compares it with the arms ([Why a control arm](#why-a-control-arm)).
*   **Verdict:** the one-line answer of a comparison, from decision D21, "Comparison with the previous release", in
    dashboard.md "Decisions".

## The Problem

A developer with two ways to build a screen, or a refactor they want to check against the current code, has no way with
Torq today to run both at once on a fixed share of devices each.

*   **Two rollouts are not a split.** Each release picks its own devices with its own hash of `installId:releaseId`
    ([rollout.ts](../../packages/torq-protocol/src/rollout.ts)), and the server takes the newest release a device is in
    ([launch.ts](../../packages/torq-server/src/launch.ts), `findTarget`). With A published before B and both at 50%,
    B reaches 50% of devices, A 25%, and the last 25% get nothing new. Raising either one moves devices between them.
*   **A newer release ends the test silently.** The newest release wins, so publishing anything at 100% during the test
    takes every device.
*   **Only one comparison exists.** The console's Release page compares a release's failure rate with the previous
    release's over the last 14 UTC days. The CLI has no comparison, and no screen puts two releases' numbers side by
    side.
*   **New against old compares two kinds of device.** A release's failure rate counts first launches of that update.
    While a new release rolls out, the old release gets first launches only from fresh installs, and the new one from
    people updating with the old version's saved data. A difference between the two rates can come from that, not from
    the code.

The prior-art pass found the same gaps elsewhere. EAS's branch rollout splits two branches, and the split can be lowered
(eas-cli `95563a6`, `rollout/branch-mapping.ts`). Capgo shipped an A/B feature in 2023 that drew `Math.random()` per
request, so devices changed arms, and has since replaced it with a one-candidate rollout (Capgo `5b5e844`). hot-updater,
CodePush, Pushy and Shorebird have rollouts only.

## Goals

*   **G1. A true split.** In a running experiment at percent P with weights w1..wk, a device is in the experiment with
    probability P/100 and in arm i with probability wi/100 given that it is in. It keeps its arm across launches.
    Raising P adds devices and moves none between arms.
*   **G2. Clean groups.** A device that fails its arm, or whose arm is paused or stopped before the device downloads it,
    runs the release it would run outside the experiment, never another arm.
*   **G3. A fair verdict.** Arms are compared with each other, and every arm reaches the same kind of devices at the
    same time. The docs tell developers to test against the current code with a control arm.
*   **G4. A safe end.** Picking a winner moves the experiment's devices to it, and it rolls out from there; ending with
    no winner, or rolling back, sends every device in the experiment to what it ran before. Each is one request. A
    store build first seen during the experiment never gets the arms or the winner (see
    [Store builds and the `min_seq` floor](#store-builds-and-the-min_seq-floor)).
*   **G5. No silent overlap.** While an experiment runs, no other release can reach its devices: publishing a live
    release for its framework id, or making a newer one live, is refused with an error that names the experiment, and
    `publish --check` reports it before CI publishes.
*   **G6. One comparison rule.** One function and one window rule for the verdict, used by the CLI, the console and the
    `regression` check. The console and the CLI give the same verdict for the same two releases and days; the check
    uses the same rule with its own minimum sample.
*   **G7. Visible sample size.** The comparison shows the launches behind each rate, says "too few launches" when a side
    has fewer launches than the minimum (`minSample`), and warns when the arms' downloads do not match the split.
*   **G8. No added cost.** No new Worker, no new Cloudflare product, no extra database read per launch, and the launch
    query still uses `releases_target_v2`. The launch cost test's `rows_read` limit does not change.
*   **G9. Protected rules hold.** Every rule in [AGENTS.md](../../AGENTS.md) "Rules that protect users" still holds,
    including "rollout percentages only go up", for releases and for experiments.

## Non-Goals

*   **Business metrics** such as conversion or revenue. Torq counts launches and failures. An app that wants those sends
    `useTorq().currentLabel` (0.4.0) with its own analytics events and splits by it. The docs show how.
*   **Acting on the verdict automatically.** Nothing acts on the verdict. A fixed 95% rule checked many times reports a
    difference by chance more often than 1 time in 20. The existing opt-in auto-pause, which looks at one release's
    own failure rate, still applies to each arm.
*   **Changing weights after the start**, or lowering the percent. Either would move devices between arms or out of the
    test.
*   **More than three arms.** More arms need more launches per arm before any verdict, and each extra arm adds a
    verdict line.
*   **Targeting** by binary version, country, user or any device attribute.
*   **One experiment across platforms.** iOS and Android are separate experiments, because they are separate releases
    with separate numbers.
*   **Sequential tests, Bayesian "chance to win", or more than one metric in the verdict.** The verdict is about the
    failure rate only.
*   **Keeping an arm across a reinstall.** A reinstall is a new install id and a new draw, as in every system the
    prior-art pass read.

## Open Questions

None open. Recorded decisions:

*   **Both features in 0.4.1** (owner, 2026-12-09). The changelog has so far put new tables, commands and screens in
    minor releases; the 0.4.1 entry notes the exception. If the experiments track is not ready when the comparison
    track is, the comparison ships alone in 0.4.1 and experiments move to the next minor release.
*   **A/B and the compare view together** (owner, 2026-12-09), rather than either alone or docs only.

## Critical User Journeys (CUJs)

### CUJ 1: Test a new checkout screen against the current one

*   **Given:** an app on `production` iOS runs release `v20`. The developer has the new checkout screen on a branch, and
    a Torq 0.4.1 server and CLI.
*   **When:** they run `torq publish --platform ios --stopped` from `main` (the control, label `v21`) and from the
    branch (`v22`), then `torq experiment start checkout --platform ios --arms v21,v22 --split 50,50 --percent 20`.
*   **Then:** about 10% of iOS devices get `v21`, 10% get `v22`, and 80% stay on `v20`. `torq experiment status
    checkout --platform ios` shows `v21` and `v22` side by side, says that devices outside run `v20`, and gives one
    verdict line: `v22` against `v21`. Their analytics, split by `useTorq().currentLabel`, show conversion per arm.

### CUJ 2: One arm crashes

*   **Given:** CUJ 1 is running. `v22` throws at start on some devices.
*   **When:** devices on `v22` fail their 5-second health window.
*   **Then:** each such device rolls back and runs `v20`, never `v21`. The `failure_rate` check opens an alert on `v22`,
    and with auto-pause on, it pauses `v22`, so devices assigned to `v22` that don't have it yet stay on `v20`. The
    Experiment screen says "Split check not run: v22 is paused" and, once the intervals separate, "v22 fails more often
    than v21". `v22` can't be picked as the winner while it is paused.

### CUJ 3: Pick the winner

*   **Given:** CUJ 1 has run for a week with no clear difference in failures, and analytics favour `v22`.
*   **When:** the developer runs `torq experiment end checkout --platform ios --winner v22`, or presses
    `End experiment…` in the console and picks `v22`.
*   **Then:** `v21` is stopped. At their next launch, the devices that were on `v21` get `v22`, and `v22` covers 20% of
    the channel, as the experiment did. The developer raises it like any rollout (`torq rollout v22 --percent 100`).

### CUJ 4: CI keeps publishing from `main` during the test

*   **Given:** CUJ 1 is running on iOS only, and CI runs 0.4.1's documented recipe: `torq publish --check --json`, then
    `torq publish --platform <p>` for each platform whose entry has `ota: true` and `experiment: null`.
*   **When:** a merge to `main` starts the job.
*   **Then:** `--check` exits 0; its iOS entry has `experiment: { name: "checkout", … }` and its Android entry has
    `experiment: null`. The recipe publishes Android and skips iOS with a notice naming the experiment, and the job
    passes. A direct `torq publish --platform ios` would be refused with `experiment_running` and store nothing.

### CUJ 5: Something goes wrong at night

*   **Given:** CUJ 1 is running, and an alert fires on the channel.
*   **When:** the person on call presses `Roll back` in the console and keeps its first option, or runs `torq rollback
    --platform ios`.
*   **Then:** the confirmation and the CLI's output say "Stops v21 and v22 and ends experiment checkout. Their devices
    go back to v20." Every arm is stopped and the experiment ends with no winner, in one request. They don't need to
    know an experiment was running.

### CUJ 6: Compare two releases without an experiment

*   **Given:** `v23` has rolled out to 30% after `v22`.
*   **When:** the developer runs `torq insights --compare v23 --platform ios`, or opens `v23` in the console and chooses
    `Compare…`.
*   **Then:** they see `v23` next to `v22` (its previous release) over the same 14 UTC days the Release page uses, with
    launches, failure rate and interval, JavaScript errors per 1,000 active device-days, and the verdict the Release
    page tile shows. The Compare screen notes that a rollout compares people updating with people installing.

## Technical Plan (Architecture)

### Where the work happens

```text
CLI publish --stopped    ──▶ device Worker admin: an ordinary release row, enabled = 0
CLI / console start      ──▶ one guarded batch: experiments row (running); arms get ranges, percent, enabled = 1
device launch            ──▶ launch.ts: same one query; an arm row is tested with the experiment hash
CLI / console end,
rollback of an arm       ──▶ one guarded batch: losers stopped, ranges cleared; a winner keeps its range at full width
CLI insights --compare,
CLI experiment status    ──▶ /v1/admin/insights rows ─┐
console Compare/Experiment ─▶ /v1/dash reads ──────────┴▶ torq-protocol armCounts() + compareReleases() ─▶ verdict
```

| Package | Change |
|---------|--------|
| `torq-protocol` | `experimentDraw()` and `inExperiment()` next to `inRollout()`; `compareReleases()` (its rule moved from the dashboard's `lib/compare.ts`), `splitCheck()`, `armCounts()`, `experimentData()` and `experimentView()`; `pickPrevious()` moved from the server so the CLI can use it; types and error codes. |
| `torq-server` | Migration `0012`; experiment columns on the launch, release and checks reads; publishing stopped; Start, Raise and End; the guards on publish and on making a release live; rollback to a point ends experiments; experiment and compare reads. |
| `torq-cli` | `publish --stopped`; `publish --check` reports experiments; `rollback` ends an experiment whose arm is newest; the `experiment` commands (`list`, `status`, `start`, `raise`, `end`); `insights --compare`. |
| `torq-dashboard` | Experiment row on the channel page, the Experiment screen, the Compare screen, `Compare…` on a release, the Roll back dialog. |
| `nitro-ui-torq` | None. |
| `apps/docs` | A new Experiments page; Insights, Publishing, Rollouts and rollbacks, Console and CLI reference updated. |

### 1. Data model

Migration `0012_experiments.sql`, additive only:

```sql
CREATE TABLE experiments (
  id TEXT PRIMARY KEY,                    -- randomToken(12): 16 base64url characters; the hash salt
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL, framework TEXT NOT NULL,
  name TEXT NOT NULL,                     -- 1 to 40 of [a-z0-9-], starting with a letter or digit
  state TEXT NOT NULL CHECK (state IN ('running', 'ended')),
  percent INTEGER NOT NULL,               -- 1 to 100; only goes up
  weights TEXT NOT NULL,                  -- JSON [{ "releaseId": "...", "weight": 50 }] in arm order
  outcome TEXT CHECK (outcome IN ('winner', 'none')),
  winner_release_id TEXT,
  op TEXT NOT NULL,                       -- the token of the last write; see "Every write guards itself"
  created_by TEXT NOT NULL, started_at TEXT NOT NULL,   -- actorOf(principal), as audit rows use
  ended_at TEXT, ended_by TEXT);
-- At most one running experiment per app, platform, channel and framework id.
CREATE UNIQUE INDEX experiments_running ON experiments (app_id, platform, channel, framework_id)
  WHERE state = 'running';
CREATE INDEX experiments_by_channel ON experiments (app_id, platform, channel, started_at);

ALTER TABLE releases ADD COLUMN experiment_id TEXT;   -- set at Start; kept after the end, for history
ALTER TABLE releases ADD COLUMN arm_lo INTEGER;       -- set at Start; cleared when the arm is stopped by an end
ALTER TABLE releases ADD COLUMN arm_hi INTEGER;
```

*   An arm's range is `[arm_lo, arm_hi)` inside 0 to 100. Arm 1 has `[0, w1)`, arm 2 `[w1, w1 + w2)`, and so on, in
    `seq` order. The ranges never overlap.
*   While running, every arm's `rollout_percent` equals the experiment's `percent`, written in the same batch, so the
    launch query reads everything it needs from the `releases` rows it already reads: no join, no extra read.
*   **The lock is per framework id.** Arms reach one framework id, and the launch query never offers a release of
    another framework id to those devices. So a hotfix for another store build on the same channel is not blocked.
*   **Names.** Start refuses a name that a running experiment on the same app, platform and channel already has, on any
    framework id, so a name always means one running experiment. Names may repeat once an experiment has ended; a name
    in a command then means the newest experiment with that name on that app, platform and channel. An id also works.
*   The migration only adds a table and columns. A 0.4.0 device Worker ignores them; [Compatibility](#compatibility)
    covers deploys.

#### Which releases count as arms

Each rule uses one of these kinds:

| Kind | SQL on the release row | Used by |
|------|------------------------|---------|
| Hashed by an experiment | `arm_lo IS NOT NULL` | The launch test (section 2). A running arm, or a winner. |
| Running arm | `experiment_id` names a `running` experiment | The `experiment_arm` refusals and `rollback --to` (section 3); `rollout_waiting` skips it; Raise updates it; the console hides its rollout action. |
| Arm of the same experiment | `experiment_id IS NOT NULL AND experiment_id = <this release's experiment_id>` | `pickPrevious` and `previousRelease` skip it (section 4). |

The console tags each release that has an `experiment_id` with "Arm of <name>". After the end, a loser is an ordinary
stopped release with no range, and the winner is an ordinary release that keeps its full range (section 3).

### 2. Which arm a device gets

`experimentDraw(installId, experimentId)` and `inExperiment(draw, percent, lo, hi)` in
[rollout.ts](../../packages/torq-protocol/src/rollout.ts):

```text
experimentDraw:
  h = sha256Hex(installId + ':x:' + experimentId)       // 64 hex characters
  return { gate: parseInt(h.slice(0, 8), 16) % 100,      // in the experiment when gate < percent
           bucket: parseInt(h.slice(8, 16), 16) % 100 }  // which arm, independent of gate
inExperiment:
  return draw.gate < percent && lo <= draw.bucket && draw.bucket < hi
```

*   **Two parts of one hash.** Whether a device is in the experiment and which arm it gets come from different bits of
    one SHA-256, so raising `percent` adds devices to every arm in proportion and moves none between arms (G1).
    GrowthBook and Statsig assign the same way: one hash per experiment, arms as bucket ranges.
*   **Salted by the experiment id.** A new experiment draws again, so the same devices are not always in arm 1. Pushy's
    unsalted hash gives the same early devices every time.
*   **`:x:`** makes the hash input differ from `inRollout`'s `installId:releaseId`.

`findTarget` in [launch.ts](../../packages/torq-server/src/launch.ts) keeps its one query, its order (newest `seq`
first) and its skip of failed releases. The query selects three more columns (`experiment_id`, `arm_lo`, `arm_hi`), and
the only change is the test on a row:

```text
draws = {}                                                     // one draw per experiment id seen
for row in rows (newest first):
  if row.id in failedUpdateIds: continue                       // unchanged
  matched = row.arm_lo is not null
              ? inExperiment(draws[row.experiment_id] ??= experimentDraw(installId, row.experiment_id),
                             row.rollout_percent, row.arm_lo, row.arm_hi)
              : inRollout(installId, row.id, row.rollout_percent)
  if matched: return row
return null
```

*   **Why no special failure rule.** A device has one bucket per experiment and the ranges do not overlap, so it passes
    the test for one arm at most. When that arm is skipped because the device failed it, no other arm matches, and the
    device gets the next older release that matches: what it would run outside the experiment (G2). The existing "never
    retried on that device" rule keeps it off that arm on later launches.
*   **A paused or stopped arm.** The query reads only unpaused, enabled rows, plus the device's current release. A
    device assigned to a paused arm that already runs it keeps it (the current-release read), as for any paused
    release. One that doesn't have it yet gets what it would run outside. Its share is not given to the other arms:
    that would move devices between arms.
*   **Cost.** The same query and index, and one hash per experiment id seen in the rows. The launch cost test
    (`test/cloudflare-only/launch-cost.test.ts`) adds a case with a running experiment and keeps its `rows_read` limit.

#### Store builds and the `min_seq` floor

A binary's `min_seq` is the newest release `seq` on the server (across all apps) when the server first saw that binary
version, and only releases above it are offered to that binary ([torq.md](torq.md) "Choosing the response"). Two
effects follow:

*   A binary first seen between two arm publishes sees only the later arms. Its devices in the earlier arm's range get
    what they would run outside. The split check (section 5) shows the skew, and Start warns about it (section 3).
*   A binary first seen after the last arm was published sees no arm and never gets the winner. The experiment is
    smaller, not skewed.

The docs say to publish all arms first and not to ship a store build while an experiment runs.

### 3. The experiment's life

Amended by [guarded-rollouts.md](guarded-rollouts.md): a running arm cannot get a ramp (`experiment_arm`).

#### Publishing an arm

An arm is an ordinary release published stopped: `torq publish --stopped` sends a new multipart field `stopped: "1"`
to `POST /v1/admin/releases`, and the release is stored with `enabled = 0` and `rollout_percent = 1`. A stopped
release is offered to no device, so publishing one is safe at any time. It gets a label, and `release.created` records
`{ percent: 1, stopped: true }`. `--stopped` with `--rollout` is a usage error (exit 1). A 0.4.0 server would ignore the
field and store a live release, so the CLI first checks the server's schema (below).

#### Every write guards itself

A D1 batch runs as one transaction, but a route reads before it writes, so another request can commit in between. Each
experiment write is one batch whose statements check their own conditions:

*   **The first statement claims the change.** It is the `experiments` write, with the state and values the route read
    in its `WHERE` (for Start, an `INSERT … SELECT … WHERE NOT EXISTS` on the running index), and it sets `op` to a new
    random token.
*   **The other statements apply only under that token:** `… AND EXISTS (SELECT 1 FROM experiments WHERE id = ? AND
    op = ?)`. If the first statement changed nothing, they change nothing, and the route answers 409 `conflict` after
    reading again to name what changed.

Two ordinary writes get guards too, so that no release can go live in front of the arms (G5):

*   **Publish.** The route reads for a running experiment on the release's framework id before it stores the bundle,
    so a refused publish stores nothing. The insert itself becomes `INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM
    experiments WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND state = 'running')`, unless
    the release is stopped. When a Start commits between the read and the insert, the insert writes nothing; the route
    keeps the bundle it stored (another publish of the same bytes may have skipped its own put) and answers `experiment_running`, not the `release missing after insert` error.
*   **Making a release live.** `changeRelease` with `enabled: true` (`torq rollout --resume`, the console's Resume)
    adds to its `WHERE`: no running experiment on the release's framework id has an arm with a lower `seq` than this
    release, unless this release is one of its arms. A refusal answers `experiment_running`. `rollback --to` is
    covered in the steps below.

To publish over an experiment, end it first (`torq experiment end --none`); in an emergency, `torq rollback` ends it.

#### The steps

| Step | CLI | Server rule |
|------|-----|-------------|
| Start | `torq experiment start <name> --arms v21,v22 [--split 50,50] [--percent 10]` | Two or three releases by id or label, all stopped, never in an experiment, on the same app, platform, channel and framework id, and never run by a device (no `downloaded` stats row). All arms' signed manifests agree on `critical` (else one arm would apply at once and another at the next launch). No running experiment on that framework id, and none with that name on the channel. No enabled release with a higher `seq` than the lowest arm on that framework id (it would take the arms' devices first). Weights: whole numbers from 1, one per arm, adding to 100; without `--split`, an even split with the remainder on the first arm, as the console's default. Percent 1 to 100, default 100. One guarded batch: the `experiments` row; each arm gets `experiment_id`, `arm_lo`, `arm_hi`, `rollout_percent = percent`, `enabled = 1`, `paused = 0`, `updated_at`; audit `release.enabled { percent }` per arm, recording the new percent, and `experiment.started`. The answer carries a warning when a binary's `min_seq` lies between the arms' `seq`s (below). |
| Raise | `torq experiment raise <name\|id> --percent 50` | Running. A higher percent: one guarded batch updates the experiment and every arm's `rollout_percent`, paused and stopped arms included, so a resumed arm is never behind; audit `release.rollout { from, to }` per arm and `experiment.raised`. An equal percent: 200, with nothing written. A lower one: `rollout_decrease`. |
| One arm | `torq rollout <arm> --pause`, `--unpause`, `--stop`, `--resume` | Allowed, as for any release. A paused or stopped arm keeps its range; devices assigned to it and not yet on it run what they would run outside. |
| Raise one arm | `torq rollout <arm> --percent n` | Refused for a running arm: `experiment_arm` ("v21 is an arm of experiment checkout. Raise the experiment instead."). |
| Ramp one arm | `PUT /v1/dash/releases/<arm>/ramp` | Refused for a running arm, like Raise one arm: `experiment_arm` ("v21 is an arm of experiment checkout. A running experiment owns its arms' percent: raise the experiment instead."), and nothing is written. An arm of an ended experiment can be ramped. |
| End with a winner | `torq experiment end <name\|id> --winner v22` | Running, and the winner is one of its arms, enabled and not paused (else `experiment_winner`; to pick a paused arm, unpause it first). One guarded batch: the winner gets `arm_lo = 0, arm_hi = 100` and keeps its `rollout_percent`; every other arm gets `enabled = 0, arm_lo = NULL, arm_hi = NULL`; the experiment gets `ended`, `outcome = 'winner'`, `winner_release_id`, `ended_at`, `ended_by`; audit `release.stopped` per loser and `experiment.ended`. |
| End with no winner | `torq experiment end <name\|id> --none` | Running. Every arm gets `enabled = 0, arm_lo = NULL, arm_hi = NULL`, whatever its state; `outcome = 'none'`; audit `release.stopped` per arm and `experiment.ended` (cause `ended`). `end` takes exactly one of `--winner` and `--none`; otherwise it is a usage error (exit 1). |
| Roll back | `torq rollback`, or the console's Roll back with its first option ("Stop the newest release") | The CLI and the console read the newest enabled release on the platform and channel, as today. When it is a running arm, they send End with no winner and `rollback: true` (cause `rolled_back`) instead of stopping that one release, and show its answer. Otherwise, as today: a `PATCH` that stops that release. |
| Roll back to a point | `torq rollback --to <id>` or `--embedded`, or the console's other two options | `<id>` must not be a running arm (`experiment_arm`: "v21 is an arm of experiment checkout. To keep it, end the experiment with v21 as the winner."). The rollback batch also ends, with cause `rolled_back`, every running experiment on the platform and channel that has an arm newer than the target or is on the target's framework id (with `--embedded`, every running experiment there). It stops all their arms and clears their ranges, whatever each arm's `seq`, so no arm stays live under a rolled-back channel and no target goes live in front of a running experiment. The answer adds `endedExperiments: { id, name }[]`. |

*   **Why the winner keeps its range at full width.** With `arm_lo = 0, arm_hi = 100`, the winner is tested with the
    experiment hash: devices already on it keep it (their gate is unchanged), devices from the losing arms move to it,
    and devices outside the experiment stay outside. Raising its `rollout_percent` with `torq rollout` then adds
    devices like any rollout, and at 100 it reaches every device. It never jumps from a tenth of the devices to all of
    them in one step.
*   **Why stopped arms lose their range.** A loser resumed later, or rolled back to, is an ordinary release: tested with
    `inRollout` at its own percent, not limited to its old slice.
*   **Why a rollback of an arm goes through End.** The console stops the newest release by naming it, so that a release
    published while the dialog is open is not the one stopped (`dialogs.tsx`). End with no winner is guarded on the
    experiment and stops every arm whatever its state, so it needs no check that the set of live arms is unchanged.
    The admin rollback route keeps refusing `newest`.
*   **The End answer** is `{ experiment, stopped: { id, label }[], next: { id, label } | 'embedded' }`, where `next` is
    the winner, or the outside release when there is none. The CLI and the console build their message from it: "Stops
    v21 and v22 and ends experiment checkout. Their devices go back to v20."
*   **Start's warning.** Start reads the binaries of the app, platform and framework id whose `min_seq` is at least the
    lowest arm's `seq` and less than the highest arm's. For each, the warning says: "Store build 2.3.0 was first seen
    after v21 was published: its devices can get v22 but not v21. The split check will show the skew."
*   The console offers the same steps on the Experiment screen and uses the same functions in `releases.ts` and the new
    `experiments.ts`, as `torq rollout` and the console's release actions share code today.

#### Why a control arm

Arms started together reach the same kind of devices at the same time: people updating from what they run now. The
outside release does not: its first launches during the experiment come only from fresh installs, which have no saved
data. A difference between an arm and the outside release can come from that, not from the code. So the verdict compares
arms with each other, and the docs say to test a change against the current code by publishing the current code again
as a control arm. The Experiment screen names the outside release and shows no numbers for it; the Compare screen
shows them, with this caveat.

#### `publish --check`

Amends [labels-check-reports.md](labels-check-reports.md) "2. `torq publish --check`". When the server's schema is
`0012` or later, `--check` also reads the running experiment for each platform's framework id
(`GET /v1/admin/experiments?…&running=1`):

*   With `--stopped`, or with no running experiment, the entry is as before and `experiment` is null.
*   Otherwise the entry has `ota` as the framework check found it and `experiment: { name, arms: [labels] }`.

The exit codes and `result` keep their 0.4.0 meaning: a running experiment is not an error and needs no store build.
The text output adds a line for each such platform ("ios: experiment checkout is running (v21, v22); publishing is
refused until it ends."). The docs' CI recipe reads `--json`, runs `torq publish --platform <p>` for each entry with
`ota: true` and `experiment: null`, and prints a notice for each skipped one (CUJ 4). A script that runs `torq publish`
without reading `--json` is refused with `experiment_running`, which names the experiment.

#### Errors

New codes in `ERROR_CODES` (`packages/torq-protocol/src/api.ts`). The CLI prints the message and exits 1 for each, as
it does for other refusals:

| Code | Status | When |
|------|--------|------|
| `experiment_running` | 409 | A live publish for a framework id with a running experiment; resuming a release that would go live in front of its arms; Start with one already running on that framework id, or with a name a running experiment on the channel has. The message names the experiment and its arm labels. |
| `experiment_arm` | 409 | `--percent` on a running arm; `rollback --to` a running arm. |
| `experiment_arms` | 400 | Start with arms that are not 2 or 3, not all stopped, already in an experiment, already run by a device, on different framework ids, different on `critical`, or older than an enabled release on that framework id. The message says which and why. |
| `experiment_split` | 400 | Weights that don't add to 100, aren't whole numbers from 1, or don't match the arms; a percent outside 1 to 100. |
| `experiment_not_found` | 404 | No experiment with that name or id on the app, platform and channel. |
| `experiment_winner` | 409 | `--winner` that is not an arm, or is paused or stopped. |
| `conflict` (existing) | 409 | A guarded write lost a race; Start or Raise from the console while the device Worker's schema is older than `0012` or can't be read ("The device Worker is older than this console. Run `torq deploy` first."). |
| `invalid_request` (existing) | 400 | A name outside `[a-z0-9-]{1,40}`; `/v1/dash/compare` with releases on different app ids, platforms or channels. |

### 4. Checks

*   **`regression`** compares a release with its previous release. For an arm, the previous release skips arms of the
    same experiment. `pickPrevious` gains that condition, and `previousRelease`'s two queries add
    `AND (experiment_id IS NULL OR experiment_id IS NOT ?)`, bound to this release's `experiment_id`. Bound to NULL,
    the condition keeps every row, so a release published after an experiment still finds the winner. The queries
    still walk `releases_target_v2` from the top, now past at most two other arms. `LIVE_SQL` in `checks/run.ts`
    selects `experiment_id` so the check can apply it. Without the rule, arm 2 would be compared with arm 1 every 15
    minutes and alert on the difference the experiment is meant to measure.
*   **`failure_rate`** and its opt-in auto-pause run on each arm as on any release (CUJ 2).
*   **`rollout_waiting`** (the reminder that a rollout has sat below 100% for days) skips running arms; `LIVE_SQL` joins
    the experiment's state for it. A winner is an ordinary release again and gets the reminder.
*   No new check. The experiment's verdict is never an alert (Non-Goals).

### 5. Comparison

**One function.** `compareReleases(a, b, minSample)` in `packages/torq-protocol/src/metrics.ts` takes each side's
failures and launches as `{ f, n }` (the shape of `counts()` in the dashboard's `lib/compare.ts`; the check maps its
`{ failed, n }` to it) and returns a `CompareResult`:

```text
{ verdict: 'higher' | 'lower' | 'same' | 'too_few_a' | 'too_few_b',
  points: number | null,     // |a's rate − b's rate| in percentage points; null unless higher or lower
  tiny: boolean }            // points rounds to 0.0, so the text says "less than 0.1 points"
```

The rule is D21's, unchanged: `too_few_a` when a has fewer than `minSample` launches (checked first), `too_few_b` when
b has; `higher` when a's 95% Wilson interval lies wholly above b's; `lower` when wholly below; otherwise `same`.
`minSample` is `MIN_SAMPLE` (20, moved from `lib/compare.ts` to `torq-protocol`) for the console and the CLI, and the
check's own `minSample` setting (default 50) for the `regression` check. `lib/compare.ts` and the `regression` check
both call `compareReleases`; `lib/compare.ts` keeps its tile text (nothing for `too_few_a`, "Too few launches on …" for
`too_few_b`), and its own `Comparison` type becomes `TileComparison` so the names don't clash.

**One window rule (G6).** Both sides of a comparison are summed over the same UTC days, `since` to `until` inclusive.
`until` is today, or the day an ended experiment ended; the Release page and the check count today already
(`stats.ts`):

| Where | `since` |
|-------|---------|
| Release page tile, `regression` check | 13 days before today, as now |
| Compare screen, `insights --compare` | 13 days before today by default; the console's range toggle and `--days` take 1 to 90 days, as the Release page's do |
| Experiment | the UTC day it started, or 89 days before `until` if that is later |

A tile and the Compare screen opened from it use the same days, so they show the same numbers and verdict. An
experiment's arms started together, so they have the same days by construction; today's partial day is included, so a
new experiment shows numbers within its first hour. An experiment that ran more than 90 days shows its last 90, and the
screen says so. No new read is needed for the tile or the check.

**One way to count.** `armCounts(rows, releaseId, since, until)` in `torq-protocol` turns per-day, per-release event
rows (the `/v1/admin/insights` shape, which the server's experiment and compare reads also return) into `ArmCounts`:
launches (`n`: `applied` plus failures other than `incompatible`, as `summarize` counts), failures (`f`), downloads
(`downloaded`), JavaScript errors (`js_error` events, not `summarize`'s `failedJsError`), active device-days (`active`)
and `not_marked`. `experimentData(experiment, releases, rows, today)` builds an `ExperimentData` from those parts and
finds the outside release with `pickPrevious`. The server's reads and the CLI both call these functions, so they count
the same way.

**What it shows**, per release: launches, failures, failure rate with its interval, JavaScript errors per 1,000 active
device-days (`js_error` × 1,000 ÷ `active`; "—" when `active` is 0), `not_marked`, and the verdict line. JavaScript
errors get no verdict: they count events, not devices, and an app's own `Torq.reportError` calls change them. Outside an
experiment, the Compare screen notes that a rollout compares people updating with people installing.

**Verdict lines.** "v22 fails more often than v21: 5.7 points higher." / "v22 fails less often than v21: 1.2 points
lower." / "No clear difference between v22 and v21." / "Too few launches on v21 to compare (12 of 20)." The Release
page keeps its tile text.

**Split check (G7).** `splitCheck(arms)` takes `{ label, weight, downloads, enabled, paused }` per arm and compares each
arm's downloads over the experiment's days with its weight, using Pearson's chi-squared statistic against the critical
value for p = 0.001 at k − 1 degrees of freedom (GrowthBook's sample ratio check uses the same p). Downloads, not
launches, because a bad arm loses devices to rollback, which is a result and not a split error. It returns
`{ ran: true, even, shares }`, where `shares` is each arm's share of downloads, or `{ ran: false, reason }` with one of
these reasons:

| Reason | When | Screen text |
|--------|------|-------------|
| `{ kind: 'arm_paused', label }` | an arm is paused | "Split check not run: v22 is paused." |
| `{ kind: 'arm_stopped', label }` | an arm is stopped while the experiment runs | "Split check not run: v22 is stopped." |
| `{ kind: 'too_few', expected }` | any arm's expected download count is below 8 | "Split check not run: too few downloads yet." |
| `{ kind: 'ended' }` | the experiment has ended | nothing |

When it runs and is uneven, the Experiment screen says "The split looks uneven: v21 has 61% of downloads for a 50%
weight. A store build first seen during the experiment can cause this.", naming the arm furthest from its weight, and
shows no verdict. When it doesn't run, the screen gives the reason and shows the verdict (CUJ 2).

**Experiment verdicts.** With two arms, one line: the later arm against the earlier (`v22` against `v21`). With three,
each later arm against the first, which the docs say should be the control. The outside release gets no numbers and no
verdict here ([Why a control arm](#why-a-control-arm)).

**How many launches.** The docs carry a table of the launches per arm needed before the intervals can separate (about
650 each to tell 1% from 3%, about 2,200 to tell 1% from 2%, from the prior-art notes), so a developer with a small app
knows to expect "no clear difference" and to decide by their own metrics.

### 6. Surfaces

**CLI.** `--channel` defaults to the channel in `torq.json` on every command, and `--platform` takes `ios` or
`android`.

*   `torq experiment list [--platform <platform>]`: both platforms unless one is named; newest first, with state,
    percent, arms and outcome.
*   `torq experiment status <name|id> --platform <platform> [--json]`: the arms and their numbers, the outside
    release's label, the split check and the verdict lines. `--json` prints an `ExperimentView` (below).
*   `torq experiment start <name> --platform <platform> …` and `torq experiment raise|end <name|id> --platform
    <platform> …`: section 3.
*   `torq insights --compare <a> [<b>] --platform <platform> [--days n] [--json]`: two releases by id or label. `<b>`
    defaults to `<a>`'s previous release, found with `pickPrevious` over the newest 100 releases that
    `/v1/admin/releases` returns. When there is none there, it stops with "v21 has no earlier release among the newest
    100 on production. Name one: torq insights --compare v21 <other>." (exit 1). `--json` prints
    `{ since, until, a: { id, label, counts }, b: { id, label, counts }, result: CompareResult }`. Exit 0 whatever
    the verdict; `torq insights --fail-if` stays the CI gate.
*   `torq publish --stopped` (section 3).
*   `torq rollback` ends an experiment whose arm is the newest release (section 3).
*   **Old servers.** The `experiment` commands, `publish --stopped` and `publish --check` read the server's schema with
    `readHealth` (`packages/torq-cli/src/health.ts`), as `publish` already does. Below `0012`, the first two stop
    before uploading or writing with "This server is too old for experiments. Run `torq deploy` to upgrade it, then
    try again." (exit 1), and `--check` reports no experiment.

The CLI builds every number from `GET /v1/admin/insights` rows with `armCounts`, `experimentData`, `experimentView` and
`compareReleases`, which it bundles from `torq-protocol`. It asks for the days from `since` to today (at most 90) and
drops the days after `until`. So `insights --compare` also works against a 0.4.0 server.

**Types** (`packages/torq-protocol/src/console.ts`, shared by the admin and console APIs):

```ts
interface Experiment {
  id: string; appId: string; platform: Platform; channel: string; frameworkId: string; name: string
  state: 'running' | 'ended'
  percent: number
  arms: { releaseId: string; label: number | null; weight: number; enabled: boolean; paused: boolean }[]
  outcome: 'winner' | 'none' | null; winnerReleaseId: string | null
  createdBy: string; startedAt: string; endedAt: string | null; endedBy: string | null
}
interface ArmCounts {
  f: number
  n: number
  downloads: number
  jsErrors: number
  activeDeviceDays: number
  notMarked: number
}
// What the server returns for one experiment.
interface ExperimentData {
  experiment: Experiment
  since: string; until: string                                   // UTC days, inclusive
  outside: { releaseId: string | 'embedded'; label: number | null }
  arms: { releaseId: string; counts: ArmCounts }[]
  days: { day: string; releases: Record<string, ArmCounts> }[]   // for the Activity charts
}
// What the CLI and the console show: the data plus what the shared functions compute from it.
interface ExperimentView extends ExperimentData {
  verdicts: { a: string; b: string; result: CompareResult }[]
  split: { ran: false; reason: SplitReason } | { ran: true; even: boolean; shares: number[] }
}
```

`experimentView(data, minSample)` in `torq-protocol` builds the view; the CLI and the console both call it. `outside`
is always set: devices outside the gate, or in a skipped arm, run it whatever the percent.

**Release rows.** `Release` (admin) and `DashRelease` (console) gain `experimentId`, `experimentName`, `armLo` and
`armHi`. `experimentName` comes from a join on `experiments` in `listReleases` (`admin.ts`) and in the release reads of
`dash-reads.ts`. `DashRelease` also gains `everRun: boolean` (a `downloaded` stats row exists), which the Start dialog
uses.

**Admin API** (metadata only; the numbers come from the insights rows):

| Method and path | Permission | Body and answer |
|-----------------|------------|-----------------|
| `GET /v1/admin/experiments?appId&channel[&platform][&name][&running=1]` | `read` | `{ experiments: Experiment[] }`, newest first, at most 50. `name` filters by name; `running=1` returns only running ones. |
| `GET /v1/admin/experiments/:id` | `read` | `{ experiment: Experiment }` |
| `POST /v1/admin/experiments` | `release.act`, as `torq rollout` | `{ appId, platform, channel, name, arms: string[], split?: number[], percent?: number }` → `{ experiment, warning: string \| null }` (Start) |
| `POST /v1/admin/experiments/:id/raise` | `release.act` | `{ percent: number }` → `{ experiment }` |
| `POST /v1/admin/experiments/:id/end` | `release.act` | `{ winner: string } \| { none: true, rollback?: true }` → the End answer (section 3) |

`/v1/admin/rollback` (`--to`, `--embedded`) keeps its body; its answer gains `endedExperiments`.

**Console API** (the console computes verdicts and the split check in the browser with the same functions, as the
Release page does today):

| Method and path | Role | Answer |
|-----------------|------|--------|
| `GET /v1/dash/experiments?appId&platform&channel` | viewer | `{ experiments: Experiment[] }`, newest first, at most 50 |
| `GET /v1/dash/experiments/:id` | viewer | `ExperimentData` |
| `POST /v1/dash/experiments`, `/:id/raise`, `/:id/end` | releaser | As the admin routes |
| `GET /v1/dash/compare?a=<id>&b=<id>&days=14` | viewer | `{ since, until, a: { release, counts: ArmCounts }, b: …, days }` |

Start and Raise from the console first read the device Worker's schema with `deviceWorker()` in `dash.ts`, which PR 3
exports. On Cloudflare, a schema below `0012` or a failed read refuses with `conflict`. On Docker, one process serves
both, and the check is skipped.

**Audit actions:** `experiment.started { name, arms, split, percent }`, `experiment.raised { from, to }`,
`experiment.ended { name, outcome, winner, cause }` with `cause` `ended` or `rolled_back` (absent for a winner).
`target` is the experiment id; `channel` is filled as for releases. Each arm also gets the `release.*` rows named in
section 3, so a release's own history explains every change to it.

**Console screens.** The screens use existing components and tokens. This section sets their content; PRs 5a and 5b
add the layouts to dashboard.md at that document's level of detail.

*   **Channel page.** A row above the release table while an experiment runs: "Experiment checkout · Running · 20% ·
    v21 50% / v22 50%", with the state badge, linking to the Experiment screen. Ended experiments are under a "Past
    experiments" disclosure: name, dates, outcome ("Winner v22", "No winner"). `Start experiment…` in the channel's
    actions opens a dialog. It lists the channel's stopped releases with `everRun` false, each with a weight field
    (default an even split, the remainder on the first), has a percent field (default 100), and shows Start's warning.
*   **Experiment (`/x/:experimentId`).** The header shows the name, the state badge, a RolloutMeter for the percent and
    "Devices outside the experiment run v20". Its actions are `Raise…` (a percent field above the current one) and
    `End experiment…`. `End experiment…` opens a radio list of the arms and "No winner"; paused or stopped arms are
    disabled with the reason. A sentence says what happens: "v22 takes over v21's devices and stays at 20%. Raise it
    from its Release page." or "Both arms are stopped. Their devices go back to v20." Under the header, one Panel has
    a column per arm, with rows for launches, failure rate and interval, JavaScript errors per 1,000 active device-days
    and `not_marked`. The verdict lines and the split check's message are under it, and the Activity charts (from
    `days`) have one line per arm.
*   **Compare (`/compare/:a/:b`).** The same Panel with two columns and the range toggle. `Compare…` on the Release page
    opens it with the previous release and the tile's days; a release picker changes either side.
*   **Roll back dialog.** When the newest enabled release is a running arm, the first option reads "Stop experiment
    checkout (v21, v22)", its confirmation says what End will do, and it sends End with `rollback: true`. The other
    two options name the experiments they will end.
*   Releases with an `experiment_id` carry an "Arm of checkout" tag wherever a release row is shown; running arms hide
    their rollout action.

### Compatibility

| Pair | Result |
|------|--------|
| CLI 0.4.1, server 0.4.0 | The `experiment` commands and `publish --stopped` stop before uploading or writing ("This server is too old for experiments…"). `insights --compare` works. `publish --check` reports no experiment. `rollback` works as in 0.4.0. |
| CLI 0.4.0, server 0.4.1, no running experiment | Unchanged. |
| CLI 0.4.0, server 0.4.1, running experiment | `publish` is refused with `experiment_running`; `--check` exits 0 first, so a 0.4.0 CI job fails at publish. Plain `torq rollback` stops only the newest arm, and the experiment keeps running on the others; `--to` and `--embedded` end it. `--percent` on a running arm is refused. The 0.4.1 changelog says to update the CLI everywhere before starting an experiment; the console's Roll back always ends it. |
| Any device, server 0.4.1 | No change in what a device sends or checks. A device's arm is decided on the server and arrives as an ordinary signed answer. |
| During `torq deploy` to 0.4.1 | `torq deploy` applies `0012` before either Worker. No experiment can run before the Workers are new: the admin routes run on the device Worker itself, and Start and Raise from the console check the device Worker's schema first (section 6). On Docker one process serves both. |
| Downgrading to 0.4.0 with a running experiment | A 0.4.0 device Worker tests each arm as an ordinary rollout at the experiment's percent, newest first, so at percent 100 every device gets the newest arm. The docs say to end every experiment before deploying an older version. |

### Sections of earlier designs this amends

*   [torq.md](torq.md):
    *   "Choosing the response": a row with `arm_lo` is tested with `inExperiment` instead of `inRollout` (section 2).
    *   "Publish pipeline": `stopped` and the guard against a running experiment (section 3).
    *   "Admin endpoints": the experiment routes; `/v1/admin/rollback` ends experiments and returns
        `endedExperiments` (sections 3 and 6).
    *   "CLI": `torq rollback` and running arms; the `experiment` commands; `publish --stopped`; `insights --compare`.
*   [dashboard.md](dashboard.md):
    *   "Terms" (previous release) and "Decisions" D21: the arm exception and the shared `compareReleases`. The window
        is unchanged.
    *   "Pause (PR 10)": Resume is refused in front of a running experiment; rolling back to a point ends experiments.
    *   "Background checks", "The checks": `regression` skips arms of the same experiment; `rollout_waiting` skips
        running arms.
    *   "Console API" (including "Audit actions") and "Screens" (including the Roll back dialog): section 6.
*   [labels-check-reports.md](labels-check-reports.md), "2. `torq publish --check`": `platforms[].experiment` and its
    text line; exit codes unchanged.

## Alternatives Considered

### Alternative A: Two ordinary rollouts with a shared hash

Hash every release at `installId:<channel>` instead of `installId:releaseId`, so a 50% and a 50% release would
complement each other.

*   **Pros:** no experiment object, no new table.
*   **Cons:** it changes which devices every existing rollout reaches, and the same devices would always go first.
*   **Reason for rejection:** each release has its own hash on purpose, and a newer publish would still take over
    silently.

### Alternative B: Arms in their own table

An `experiment_arms` table keyed by release id, instead of three columns on `releases`.

*   **Pros:** `releases` keeps its shape.
*   **Cons:** the launch query would need a join or a second read.
*   **Reason for rejection:** the launch cost test holds `rows_read`; three columns on rows the query already reads
    cost nothing.

### Alternative C: A split that can change (EAS branch rollout)

Let the weights, or the percent, move in either direction while the experiment runs.

*   **Pros:** a developer could shrink a bad arm without stopping it.
*   **Cons:** any change moves devices between arms, so neither group keeps only the devices it started with.
*   **Reason for rejection:** Firebase forbids it for the same reason, and Torq's rule that percentages only go up
    already says it. Pausing an arm covers the need.

### Alternative D: A random draw per request (Capgo 2023) or a cached draw (Capgo July 2026)

Pick the arm with `Math.random()` on each launch, or cache one draw per data centre.

*   **Pros:** no hashing.
*   **Cons:** a device changes arms between launches; Capgo's own fix commit says the cached draw "drifts above target".
*   **Reason for rejection:** G1 needs a device to keep its arm.

### Alternative E: The release that devices already run, as an arm

Let the current live release be one of the arms.

*   **Pros:** no need to publish the current code again.
*   **Cons:** it is already on most devices, so its group would hold devices from before the experiment, and ending
    would change a release the experiment did not create.
*   **Reason for rejection:** a control arm published again starts with the other arms and reaches the same kind of
    devices.

### Alternative F: The outside release as the control

Compare every arm with the release that devices run outside the experiment, with no control arm.

*   **Pros:** no extra arm, and the comparison is with code people know.
*   **Cons:** during the experiment that release's first launches come only from fresh installs, so the comparison
    mixes people updating with people installing.
*   **Reason for rejection:** G3. The Experiment screen names the outside release; its numbers are on the Compare
    screen, with the caveat.

### Alternative G: Act on the verdict (stop the worse arm automatically)

Have a check stop an arm whose interval lies above another's.

*   **Pros:** a bad arm would stop without anyone looking.
*   **Cons:** checked every 15 minutes, a fixed 95% rule reports a difference by chance; GrowthBook uses sequential
    tests for this.
*   **Reason for rejection:** the per-arm `failure_rate` auto-pause already stops an arm that fails badly on its own.

### Alternative H: A winner that jumps to 100%, or one that keeps the percent on its own rollout hash

End by setting the winner to 100%, or by leaving it at the experiment's percent under `inRollout`.

*   **Pros:** the winner is an ordinary release at once.
*   **Cons:** 100% takes the winner from a tenth of the devices to all of them in one step; its own rollout hash would
    send some devices that ran it during the experiment back to the outside release.
*   **Reason for rejection:** keeping the experiment hash at full width moves only the losing arms' devices and lets
    the winner roll out from there.

### Alternative I: Interval-free labels (Capgo "Healthy / Watch / At risk") or an absolute threshold (hot-updater)

Label each arm by the gap in points, or by a fixed failure rate.

*   **Pros:** simple to explain.
*   **Cons:** Capgo's labels call 2 failures in 20 launches "At risk" (`ReleaseLivePanel.vue`); hot-updater's "Roll
    back" compares nothing (`release-adoption.ts`).
*   **Reason for rejection:** a second rule would disagree with the console and the check, which use intervals.

### Alternative J: Refusing `torq rollback` during an experiment

Refuse plain rollback while an experiment runs, because "the newest release" is ambiguous with several arms.

*   **Pros:** no ambiguity.
*   **Cons:** rollback is the emergency tool, so the person on call would need to know about experiments.
*   **Reason for rejection:** stopping every arm is what "roll back the newest change" means during an experiment.

### Alternative K: Comparing over only the days both releases had events

Sum each comparison over the days both releases had events, so a 3-day-old release is compared with 3 days of its
predecessor.

*   **Pros:** two releases of different ages compare like with like in time.
*   **Cons:** the check and the tile read summed counts, not days, so they would need new per-day reads.
*   **Reason for rejection:** an experiment's arms share their days anyway, and the same calendar days for both sides,
    as D21 already does, is enough elsewhere.

### Alternative L: A staged experiment that arms join at publish

Publish each arm with `--experiment <name>`, which opens a staged experiment that later arms join, then start it.

*   **Pros:** the arms are grouped as they are published.
*   **Cons:** a staged state that publishes, rollouts and rollbacks must all handle; a race between two first arms;
    staged arms that an unpause or a resume would make live; a 0.4.0 CLI's rollback stopping a staged arm no device
    runs.
*   **Reason for rejection:** arms published stopped need none of that. Old CLIs, old Workers and `pickPrevious`
    already skip stopped releases, and Start names its arms in one guarded request.

### Alternative M: Fewer commands (no Raise; publish ending the experiment; forcing a paused winner)

Leave Raise out (start at the final percent), let `torq publish --end-experiment` end an experiment and publish in one
request, and let `end --winner --force` pick a paused arm.

*   **Pros:** leaving Raise out removes two routes, an action and an audit kind.
*   **Cons:** without Raise, a cautious developer has to start a whole experiment at its final percent. The other two
    save one command each.
*   **Reason for rejection:** Raise is kept because starting small and raising is how Torq's rollouts already work,
    and the hash makes it cost nothing in correctness. `--end-experiment` and `--force` are left out: CI should not
    end experiments by itself, `torq rollback` covers emergencies, and unpausing before ending covers a paused winner.

### Alternative N: A `newest` mode on the admin rollback route

Let `/v1/admin/rollback` accept `{ newest: true }` and end the experiment when the newest release is an arm.

*   **Pros:** the CLI sends one request whatever the newest release is.
*   **Cons:** the console stops the newest release by naming it, so a newest mode would need its own check that the set
    of live arms had not changed, and a 0.4.1 CLI would need a fallback for 0.4.0 servers.
*   **Reason for rejection:** End with no winner already stops every arm under the experiment's own guard.

## Risks & Mitigations

| Risk | Effect | Mitigation |
|------|--------|------------|
| A store build first seen during the experiment | An arm is missing for that binary, or all are | Start warns; the split check; the docs say to publish all arms first and not ship a store build mid-experiment. |
| No control arm | Arms compared only with each other; "is it better than today?" unanswered | Docs and the `experiment start` help make a control arm the recipe; the Experiment screen shows no numbers for the outside release. |
| Small apps never reach a verdict | "No clear difference" forever | The docs' launches table; "no clear difference" means "pick by your own metrics". |
| Someone picks the wrong outcome at End | The experiment's devices move at their next launch | The End dialog says what each group will get; a paused arm can't win; the audit rows record it; the winner stays at the experiment's percent and can be rolled back. |
| Two writes at once | Overlapping ranges, a live release over the arms, two outcomes | Every write guards itself (section 3); the loser gets 409 and changes nothing. |
| A newer release made live another way | It takes the arms' devices | Resume is guarded; `rollback --to` ends the experiments it would overshadow (section 3). |
| A 0.4.0 CLI during an experiment | CI fails at publish; plain rollback stops one arm only | The changelog says to update the CLI first; the refusal names the experiment; the console's Roll back always ends it. |
| Downgrading with a running experiment | Every device in it gets the newest arm | The docs say to end experiments before deploying an older version. |
| Many looks at the verdict | A chance "fails more often" | The rule is strict (non-overlapping 95% intervals) and nothing acts on it. |
| A device counted in two arms | Groups mix | One bucket per device per experiment and non-overlapping ranges; weights fixed and percent only up; stopped arms lose their ranges. |

## Non-Functional Requirements

*   **Cost:** launch `rows_read` and query count unchanged (cost test). Experiment and compare reads are console reads
    on pages people open, each at most two queries beside the existing summary reads.
*   **Size:** Start, Raise, End, their admin routes and the guards add about 19 KB to the device Worker
    (`worker.js`), which every launch loads. Its budget in `scripts/size-check.ts` rises by 20 KB, as it did by 7 KB
    for protocol v2. Moving the admin routes out of the launch path's bundle is a separate change.
*   **Correctness:** with 10,000 fixed install ids, a 50/50 experiment at 100% puts each arm within 48–52% (test), and
    raising 20 → 50 moves no id between arms (test).
*   **Security:** experiment writes need the same permission as rollouts; names are `[a-z0-9-]`, so no escaping issues
    in messages; nothing new reaches a device.
*   **Limits:** 2 or 3 arms; one running experiment per app, platform, channel and framework id; lists return at most
    50 experiments; comparisons cover at most 90 days.
*   **Compatibility:** any device, any 0.4.0 CLI and any 0.4.0 server keep working ([Compatibility](#compatibility));
    nothing changes for a deployment that never starts an experiment.
*   **Delivery:** server, CLI and console ship together at 0.4.1. Run `torq deploy` and update the CLI in every
    repository and CI image before starting an experiment.

## Additional Resources

*   In this repository: [torq.md](torq.md) ("Choosing the response", "Publish pipeline", "Admin endpoints", "CLI"),
    [dashboard.md](dashboard.md) ("Terms", D21, "Background checks", "Pause (PR 10)", "Console API", "Screens"),
    [labels-check-reports.md](labels-check-reports.md), and [AGENTS.md](../../AGENTS.md) "Rules that protect users".
*   eas-cli at [`95563a6`](https://github.com/expo/eas-cli/tree/95563a6/packages/eas-cli/src/rollout):
    `rollout/branch-mapping.ts`, `CreateRollout.ts`.
*   Capgo at [`5b5e844`](https://github.com/Cap-go/capgo/tree/5b5e844): `rollout.ts`, `release_live.ts`,
    `ReleaseLivePanel.vue`; [PR #3115](https://github.com/Cap-go/capgo/pull/3115).
*   hot-updater at [`b8403e9`](https://github.com/gronxb/hot-updater/tree/b8403e9): `release-adoption.ts`.
*   code-push-server at [`ff1d84c`](https://github.com/microsoft/code-push-server/tree/ff1d84c): `management.ts`.
*   react-native-update (Pushy) at [`1260b11`](https://github.com/reactnativecn/react-native-update/tree/1260b11):
    `updateFlowCore.ts`.
*   GrowthBook at [`cade847`](https://github.com/growthbook/growthbook/tree/cade847) (`sdk-js/src/util.ts`) and
    [`a0e1141`](https://github.com/growthbook/growthbook/tree/a0e1141) (`packages/shared/src/constants.ts`,
    `gbstats/utils.py`, `docs/features/safe-rollouts.mdx`).
*   Statsig node SDK at [`30a8209`](https://github.com/statsig-io/node-js-server-sdk/tree/30a8209): `Evaluator.ts`.
*   [Firebase A/B Testing concepts](https://firebase.google.com/docs/ab-testing/ab-concepts), read 2026-12-09.
*   The author's prior-art notes, `.egm/research/prior-art-ab.md`, outside the repository.

## Future Improvements

*   Sequential tests, so a verdict could act automatically.
*   Targeting by binary version.
*   An event from the app (`Torq.track`) for one business metric per experiment.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Seven pull requests after this design (PR 1), in two tracks. All need 0.4.0 (PRs #102 to #107) merged first.

*   **Comparison:** PR 2, then PR 4a and PR 5a. It needs no new table; its server changes are the check calling the
    shared rule (PR 2) and the read-only `/v1/dash/compare` route (PR 5a).
*   **Experiments:** PR 3 (after PR 2), then PR 4b and PR 5b. PR 6 lands with the last of them.

If the experiments track is not ready when the comparison track is, 0.4.1 ships the comparison (Open Questions).

### PR 1: The design

This document, and a one-line "Amended by experiments.md" note in each section listed under "Sections of earlier
designs this amends".

### PR 2: Shared maths and types (`torq-protocol`)

*   `packages/torq-protocol/src/metrics.ts`: `compareReleases`, `CompareResult`, `MIN_SAMPLE`, `splitCheck`,
    `SplitReason`, `armCounts`, `experimentData` and `experimentView`. Tests in `metrics.test.ts`: D21's cases moved
    over, both `too_few` sides, the `tiny` flag; chi-squared at the 2- and 3-arm critical values; each `ran: false`
    reason; `js_error` events counted apart from `failedJsError`; days after `until` dropped.
*   `packages/torq-protocol/src/console.ts`: `Experiment`, `ArmCounts`, `ExperimentData`, `ExperimentView`, and the new
    `Release` fields.
*   `packages/torq-protocol/src/rollout.ts`: `experimentDraw` and `inExperiment`. Tests with 10,000 fixed install ids:
    the split within 48–52%, raising 20 → 50 moves no id between arms, a device matches at most one arm.
*   `packages/torq-protocol/src/releases.ts` (new): `pickPrevious`, moved from the server. It takes rows with
    `{ id, seq, enabled, paused, framework_id, experiment_id? }` (the server's `Positioned`, with `experiment_id`
    optional until PR 3 adds the column), and the CLI maps its camelCase `Release` objects to that shape.
    `packages/torq-server/src/releases.ts` re-exports it.
*   `packages/torq-dashboard/src/lib/compare.ts`: calls `compareReleases`; `Comparison` renamed `TileComparison`; its
    tests stay green.
*   `packages/torq-server/src/checks/evaluate.ts`: `regression` calls `compareReleases`.

### PR 3: Experiments on the server (needs PR 2)

*   `packages/torq-server/migrations/0012_experiments.sql` and `test/migrations.test.ts`.
*   `packages/torq-server/src/experiments.ts` (new): Start (with its warning), Raise and End as guarded batches, the End
    answer, the running-experiment read and the audit statements, used by both Workers (like `releases.ts`, no sign-in
    imports).
*   `packages/torq-server/src/launch.ts`: the three columns and the row test in section 2; a case in
    `test/cloudflare-only/launch-cost.test.ts`.
*   `packages/torq-server/src/admin.ts`: `stopped` on publish; the read before the bundle is stored and the guarded
    insert; the admin experiment routes; `experimentName` in `listReleases`.
*   `packages/torq-server/src/releases.ts`: `experiment_arm` in `changeRelease` and `rollBack`; the Resume guard in
    `changeRelease`; `rollBack`'s `to` and `embedded` modes end experiments and return `endedExperiments`;
    `previousRelease`'s arm condition, with the parity test in `test/console-read.test.ts` extended to arms and a
    winner.
*   `packages/torq-server/src/checks/run.ts` (`LIVE_SQL`) and `checks/evaluate.ts`: the columns, the `regression` skip
    and the `rollout_waiting` skip.
*   `packages/torq-server/src/dash.ts`, `dash-reads.ts` and a new `dash-experiments.ts`: the console experiment routes,
    the exported `deviceWorker()` check on Start and Raise, and `experimentName` and `everRun` on release reads.
*   `packages/torq-protocol/src/api.ts`: the error codes in section 3.
*   `packages/torq-server/test/experiments.test.ts` (both targets): every row of the steps table, the error table, the
    launch rules in section 2 (assignment, failure, paused arm, current arm kept, a loser resumed after the end), each
    guarded write against a racing write, the publish and Resume guards, both `min_seq` cases and the Start warning,
    and the audit rows of each step.

### PR 4a: `insights --compare` (needs PR 2)

*   `packages/torq-cli/src/commands/insights.ts` (`--compare`, `--days`, `--json`, the no-previous message), its tests
    and help text, and the `insights.mdx` section.

### PR 4b: Experiment commands (needs PRs 2 and 3)

*   `packages/torq-cli/src/commands/experiment.ts` (new); `publish.ts` (`--stopped`, the schema check, the `--check`
    field and line); `rollback.ts` (End when the newest release is a running arm; `endedExperiments` in the output);
    `packages/torq-cli/src/api.ts`; `cli.ts` and help text; tests next to each.

### PR 5a: Compare screen (needs PR 2)

*   `packages/torq-server/src/dash-reads.ts` and `dash.ts`: `GET /v1/dash/compare`, with tests.
*   `packages/torq-dashboard/src/`: the Compare screen and `Compare…` on the Release page, copy, unit tests and
    Playwright specs; the `console.mdx` section; the screen in `docs/designs/dashboard.md`.

### PR 5b: Experiment screens (needs PRs 2 and 3)

*   `packages/torq-dashboard/src/`: the channel row and Start dialog, the Experiment screen, the arm tag, the Roll back
    dialog (`components/release-actions/dialogs.tsx`), copy in `copy.ts`, audit sentences; unit tests and Playwright
    specs.
*   `docs/designs/dashboard.md`: the screen layouts at the document's level of detail.

### PR 6: Experiment docs (with the last of PR 4b and PR 5b)

*   `apps/docs/content/docs/experiments.mdx` (new): when to use one, CUJs 1 to 5 as steps, the control arm, how arms
    are picked, ending, rolling back, reading the verdict, the launches table, the split check,
    `useTorq().currentLabel` with analytics events, and the limits (reinstalls, store builds during an experiment,
    small apps, a 0.4.0 CLI, downgrades).
*   `publishing.mdx` (`--stopped`, the `--check` field and the CI recipe), `rollouts-and-rollbacks.mdx`,
    `console.mdx`, `cli-reference.mdx`, `meta.json`, the changelog page and `CHANGELOG.md` for 0.4.1.

### Verification Plan

*   `bun run typecheck`, `bun run lint`, `bun run test`, `bun run --cwd packages/torq-server test:bun-target`, and
    `bun run --cwd packages/torq-server size` on each PR.
*   `bun run e2e` gains a scenario: 2,000 fixed install ids launch against a 50/50 experiment at 20%; each arm gets
    200 ± 70 devices (about 5 standard deviations; #304 widened it from ± 45, which failed by chance about once in
    160 runs) and the rest stay outside; one arm fails its health window on purpose and its devices go to the outside
    release, none to the other arm; `torq rollback` ends the experiment and
    every device returns; a second experiment ends with a winner, the losing arm's devices move to it, and devices
    outside stay outside. The same scenario with `--target docker`.
*   On the example app in a simulator: publish two stopped arms with visibly different text, start, check that a fresh
    install shows one of them and keeps it across launches, end with a winner, check it switches.
