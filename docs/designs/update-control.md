# Update control from the app

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.3.0: #97, #98 and #99 (release #100). The owner approved the design and its
    review on 2026-12-08; r5 resolves the review findings.
*   **Version:** r5
*   **Date:** 2026-12-08
*   **Amends:** [`docs/designs/torq.md`](torq.md): "JavaScript (`nitro-ui-torq`)", "Bundle format", "Cost model" and
    "Future Improvements" (this design replaces its `pendingUpdateId` item).
*   **Reviews:** nine fresh-context reviews (zoom-out twice, comprehension, design, structural, style twice,
    implementation readiness, codebase details), kept outside the repo in `.egm/update-control/`.

--------------------------------------------------------------------------------

## Overview

Today a Torq app has no say in when an update arrives. `TorqProvider` asks the server once per JavaScript runtime,
downloads and stages any update in the background, and the update runs at the next runtime start (a cold launch, or a
`Torq.reload()`). The app can read which update is running (`useTorq()`) and can restart (`Torq.reload()`), but it
cannot tell that an update is waiting, cannot ask for one, cannot wait for one at startup, and cannot learn that a
release is urgent.

This design adds four things:

1.  **Update state** in `useTorq()`: whether a check is under way, and whether a restart would run something new (a
    waiting update, or the embedded bundle after a server rollback).
2.  **Check and restart on demand**: `Torq.checkForUpdate()`, and `Torq.applyUpdate()` on top of a safer
    `Torq.reload()`.
3.  **Wait at startup**: an optional `TorqProvider` setting that holds the app for up to a set number of milliseconds
    (at most 10,000) at launch, and restarts into an update that arrives in that time.
4.  **Critical releases**: `torq publish --critical` marks a release in its signed manifest, and the app can read the
    mark and decide what to do.

Parts 1 and 2 ship in one pull request. Part 3 and part 4 each ship in their own pull request, stacked on the first
and independent of each other.
Parts 1 to 3 change only the JavaScript in `nitro-ui-torq`. Part 4 also changes the manifest format and the CLI, and
the server must be upgraded (`torq deploy`) before it accepts the new manifest key. Nothing changes the native module,
so all of it works on app store builds made with `nitro-ui-torq` 0.2.x as soon as the app publishes the new JavaScript
in an update. It changes none of the "Rules that protect users" in [`AGENTS.md`](../../AGENTS.md).

### Terms

*   **Runtime start**: native `beginLaunch()` followed by a fresh JavaScript runtime. It happens at a cold launch and at
    every reload, including the reload after a `js_error` failure ([torq.md](torq.md), "`beginLaunch()`: once per load,
    before any JavaScript").
*   **Launch check**: the request to `POST /v1/launch` and what JavaScript does with the answer (store announcements,
    roll back, or download and stage an update). Today it is `checkForUpdate` in
    `packages/nitro-ui-torq/src/launch.ts`. This design renames it `runLaunchCheck`, so it does not clash with the public
    `Torq.checkForUpdate()`.
*   **v1 and v2**: the launch protocol versions. A v2 device verifies the server's signed answer
    ([protocol-v2.md](protocol-v2.md)).
*   **Health gate**: `createHealthGate` in `launch.ts`. It starts the 5-second health window when the app's root
    commits, marks the running bundle healthy at the end of it, and turns an earlier uncaught error into
    `reportFailure('js_error')` plus a reload ([torq.md](torq.md), "JavaScript (`nitro-ui-torq`)").
*   **Staged, pending, waiting**: an update that native `stageUpdate` verified and saved as `pending` in `state.json`.
    The next runtime start promotes it to `current`. This doc says "waiting" in prose and `pending` for the native
    field.
*   **First run**: the runtime in which an update runs for the first time and has not yet been marked healthy.
*   **Update store**: the new `updateStore.ts` module that holds this runtime's update state. "App store" always means
    Apple's or Google's store.

## The Problem

`expo-updates` lets an app decide when to check for, download and apply an update, through `checkForUpdateAsync`,
`fetchUpdateAsync`, `reloadAsync`, the `useUpdates()` hook and `fallbackToCacheTimeout`. Apps use it for:

*   a "Restart to update" banner once an update is downloaded;
*   a "Check for updates" button, for apps that stay open for days;
*   a fix that must run before the person sees the app on this launch;
*   a settings screen that shows the running and waiting versions.

Separately, CodePush, the tool many React Native teams used before EAS, let a team mark a release mandatory, so the
app could ask the person to restart now. Torq has none of these, so a team moving to Torq loses behaviour its app
relies on, and an urgent fix waits for each person's next cold launch. The evidence is the founder's EAS gap list
(2026-12-08), where these were items 4, 5, 7 and 8; no user reports were collected.

One more problem came up in review: `Torq.reload()` today, called in an update's first 5 seconds, makes the next
`beginLaunch()` mark that update failed (`not_marked`), even though it never crashed. The docs tell apps to call
`Torq.reload()` to run a staged update at once, so this design fixes it.

## Goals

*   `useTorq()` reports `status`, `pendingUpdate`, `pendingRollback` and `lastCheckedAt`, and re-renders when they
    change.
*   `Torq.checkForUpdate()` runs the launch check on demand and resolves with one of four results. It needs
    `TorqProvider` to have started, so the health gate always exists.
*   `Torq.reload()` never restarts away from an update in its first run: it restarts once that update is marked
    healthy. `Torq.applyUpdate()` restarts when something is waiting, and returns `false` otherwise.
*   `<TorqProvider waitOnLaunch={ms} fallback={...}>` holds the app for up to `ms` milliseconds (at most 10,000) at
    each runtime start except an update's first run, and restarts into an update or rollback that arrives in time.
*   `torq publish --critical` marks a release, and `pendingUpdate.critical` exposes the mark. Torq never restarts on
    its own.
*   An app store build made with `nitro-ui-torq` 0.2.x gains all of this from an update that carries the new
    JavaScript.

## Non-Goals

*   Download progress. NitroUI's `fetch` does not support streaming response bodies, so there is no download state or
    percentage.
*   Restarting the app without the app asking. NitroUI 0.3 gives JavaScript no foreground or background events, so
    Torq cannot tell a safe moment (Alternative C).
*   Automatic checks on a timer or on foreground. The app calls `Torq.checkForUpdate()` when it wants one.
*   Downloading while the app is suspended (no iOS background fetch, no Android WorkManager).
*   Telling a device that it skipped a critical release on its way to a newer one (Alternative F).
*   Any change to verification, the 5-second health window, the attempt limit or rollback.
*   Forcing old binaries to upgrade. That belongs to app store releases, not to JavaScript updates.
*   Any console change, including a "Critical" tag (Future Improvements).

## Open Questions

None.

## Critical User Journeys (CUJs)

### CUJ 1: Restart to update

*   **Given**: an app with the new `nitro-ui-torq` JavaScript, running release A.
*   **When**: release B is published; the launch check (at startup, or a later `Torq.checkForUpdate()`) downloads and
    stages it; the app shows a banner while `useTorq().status === 'ready'`; the person taps "Restart".
*   **Then**: the app calls `Torq.applyUpdate()` and the runtime restarts into B in the same process. If A is still in
    its first run, the restart waits until A is marked healthy (at most 5 seconds). B's health window then runs as on
    any launch. If B throws or dies within 5 seconds, the device goes back to A and never retries B.

### CUJ 2: Check for updates on demand

*   **Given**: an app that stays open for days, with a "Check for updates" button in its settings.
*   **When**: the person taps it, and the app calls `Torq.checkForUpdate()`.
*   **Then**: one launch request is sent, an update is staged if offered, and the promise resolves with
    `{ status: 'ready', update }`, `{ status: 'none' }` or `{ status: 'error', reason }`. If the server answered less
    than 60 minutes ago, no request is sent and the app gets that answer again; it can show "Checked 12 minutes ago"
    from `lastCheckedAt`. A check that never reached the server (`network`) can be retried after 60 seconds.

### CUJ 3: A fix that must apply on this launch

*   **Given**: `<TorqProvider waitOnLaunch={3000} fallback={<Splash />}>` in the app's JavaScript, and a release
    published after the device last checked.
*   **When**: the person cold-launches the app.
*   **Then**: the provider shows `<Splash />` for up to 3 seconds. Torq downloads, verifies and stages the update within
    that time, then restarts into it, and the new runtime does not wait again. The person first sees the fixed app. If
    the time runs out first, the app renders as today, the check finishes in the background, and the update runs at the
    next runtime start. A server rollback works the same way: the provider restarts into the embedded bundle.

### CUJ 4: A critical release

*   **Given**: an app whose JavaScript shows a "Restart now" dialog when `useTorq().pendingUpdate?.critical` is true;
    release A running.
*   **When**: the team runs `torq publish --critical` for B, and a device stages B.
*   **Then**: the app shows its dialog and the person restarts into B. `torq releases` shows B as critical.

## Technical Plan (Architecture)

### Where the work happens

```text
torq publish --critical ──► manifest { ..., "critical": true } (signed) ──► server stores it as today
                                                                              │
device JS   runLaunchCheck(): request ─► update? ─► download ─► stageUpdate (native verify) ─► pending
              ▲                │                                                                   │
              │                └─► update store { status, pendingUpdate, pendingRollback, lastResult } ◄┘
              │                          │                     │                        │
 TorqProvider (startup, after start())   useTorq()     Torq.applyUpdate() ─►      waitOnLaunch:
 Torq.checkForUpdate()                   re-renders    Torq.reload(): restart     reload if this check
                                                       now, or after the health   staged or rolled back
                                                       mark on a first run
                                                              │
                                                              ▼
                                         native beginLaunch(): pending ─► current (unchanged)
```

### Why no native change is needed

*   The launch request, the download and the call to `stageUpdate` are already JavaScript (`launch.ts`).
*   Reloading already restarts the runtime, and each runtime start runs native `beginLaunch()`, which promotes
    `pending` to `current`. The `js_error` path relies on this today on both platforms.
*   The manifest details that `pendingUpdate` shows live in JavaScript memory. They are only needed until the next
    runtime start, which promotes `pending`. In the rare start where `beginLaunch()` did not run (torq.md,
    `hook_not_run`), `pending` survives, and the update store deliberately ignores it (see "The update store").
*   Native parsers read the manifest as a loose JSON object (`TorqStore.parseManifest` in `ios/TorqStore.swift` and
    `android/.../TorqStore.kt`), so a 0.2 binary accepts a manifest with `critical` and ignores the field.
*   Everything JavaScript needs from native already exists: `getState()` (with `current.confirmed` and `pending`),
    `stageUpdate`, `resetToEmbedded`, `markHealthy` and `reloadRuntime`.

### The update store

`updateStore.ts` holds one lazy singleton per runtime, built like `announcementStore()` in `useTorqAnnouncements.ts`.
It exposes `subscribe` and `getSnapshot` for `useSyncExternalStore`. Only one check runs at a time:
a call while one runs gets that check's promise, so no queue is needed. It holds `status`, `pendingUpdate`,
`pendingRollback`, `lastResult` and `lastCheckedAt`.

The launch options that `TorqProvider` builds inline today (`fetch`, `hasHybridClass`, `hasImage`, `frameworkId`,
`onAnnouncements`) move into a function in the same module, so the startup check and `Torq.checkForUpdate()` build them
the same way.

**`pendingUpdate` describes only an update this runtime staged.** The update store remembers the last update this
runtime staged successfully (a failed stage of C leaves an earlier B in `pending`). After every native call that can
change `pending`, it reads native `pending` again. If it is that update, `pendingUpdate` keeps that
update's details; otherwise `pendingUpdate` becomes null. This covers every way native clears or replaces `pending`: a
newer update staged over it, an `update` answer for the update already running (which clears `pending`), a rollback to
the embedded bundle, and a `hash` failure. A `pending` that is already set when the runtime starts (`beginLaunch()`
did not run) is never shown: restarting would not promote it either.

**`pendingRollback`** is true after a `rollBackToEmbedded` answer while the running bundle is an update. The next
runtime start runs the embedded bundle. A later check that stages an update clears it, because native then promotes
that update at the next start instead.

**`critical` lasts until the restart.** Once this runtime has staged a critical update, `pendingUpdate.critical` is
`true` for every update this runtime stages afterwards, even after a rollback or a cleared `pending` in between.
Restarting sooner into a later update is never worse than restarting into the critical one, and the rule needs no
ordering of releases.

**`status`** is derived, so it can never contradict the other fields:

| A check is running | `pendingUpdate` or `pendingRollback` | Last check result | `status` |
| --- | --- | --- | --- |
| yes | any | any | `checking` |
| no | set | any | `ready` |
| no | not set | `error` | `error` |
| no | not set | anything else, or no check yet | `idle` |

`error` lasts until the next check starts. A failed check that follows a successful one leaves `ready` in place,
because something is still waiting.

### Public API

Amended by [labels-check-reports.md](labels-check-reports.md): `useTorq()` gains `currentLabel`, `PendingUpdate` gains `label`, and `Torq.getLastInstallReport()` is added.

Amended by [error-reports.md](error-reports.md): `Torq.reportError` also records the error's frames, and `TorqProvider`
gains `errorFrames`.

```ts
export type TorqStatus = 'idle' | 'checking' | 'ready' | 'error'

export interface PendingUpdate {
  id: string
  /** The waiting update's manifest `message`, left out when it has none. */
  message?: string
  /** True when this update, or one it replaced in this runtime, was published with `--critical`. */
  critical: boolean
  /** The manifest's `createdAt`, ISO 8601 text as signed. */
  createdAt: string
  /** The release's label (`v13` is 13), from the answer that offered it. Null when the server gave none. */
  label: number | null
}

export type CheckResult =
  | { status: 'none' }
  | { status: 'ready'; update: PendingUpdate }
  | { status: 'rolled-back' }
  /** `detail` names the internal step that failed, for logs only; its values may change in any release. */
  | { status: 'error'; reason: 'network' | 'unavailable' | 'failed'; detail?: string }

export interface TorqInfo {
  currentUpdateId: string | null // unchanged
  isEmbedded: boolean // unchanged
  status: TorqStatus
  pendingUpdate: PendingUpdate | null
  pendingRollback: boolean
  /** Epoch milliseconds when the last check finished, or null before the first. */
  lastCheckedAt: number | null
  /**
   * The label of the release this runtime runs. Null on the embedded bundle, with a server that has no labels, and
   * until this runtime's first answered check.
   */
  currentLabel: number | null
}

export const Torq: {
  /** Restarts the runtime: now, or once the running update is marked healthy when it is on its first run. */
  reload(): boolean // false only when no restart started (React Native on Android with no activity resumed)
  reportError(error: unknown): void // also records the error's frames (error-reports.md)
  sendFeedback(input: FeedbackInput): Promise<FeedbackResult> // unchanged
  checkForUpdate(): Promise<CheckResult>
  /** `Torq.reload()` when an update or rollback is waiting, and its result (false when no restart started); otherwise false and nothing happens. */
  applyUpdate(): boolean
  /**
   * What happened to the last update the server offered this device, or null. Synchronous. Not in `useTorq()`: an app
   * reads it when it shows an error or a support screen. See labels-check-reports.md, "Install reports".
   */
  getLastInstallReport(): InstallReport | null
}

export function TorqProvider(props: {
  children: ReactNode
  /** Milliseconds to hold the app at startup for an update. 0 (the default) turns it off. */
  waitOnLaunch?: number
  /** Shown instead of the children while waiting. Default: nothing, which is a blank screen. */
  fallback?: ReactNode
  /** Record where an update's errors were thrown and send them as numbers. Default true (error-reports.md). */
  errorFrames?: boolean
}): JSX.Element
```

`useTorq()` reads the update store and works anywhere. `checkForUpdate()` resolves
`{ status: 'error', reason: 'unavailable' }` without a request, and `applyUpdate()` returns `false`, in two cases:
outside Release builds, and before `TorqProvider` has run its once-per-runtime start (error capture and the health
gate). An update staged with no health gate would never be marked healthy, and its next launch would mark it failed.

### `Torq.checkForUpdate()`

It calls `runLaunchCheck`, the same function the provider calls at startup. The request body, events, nonce,
signed-answer check, announcements and staging are unchanged. It does not touch the health gate.

*   While a check is running, a call returns that check's promise.
*   **Floor.** A call within 60 seconds of a check that ended in `network`, or within 60 minutes of any other check
    (one that got an HTTP response, including `failed`), resolves with that check's result without a request. The
    startup check counts. An `unavailable` call is not a check: it starts no floor and changes no field. A clock that
    went backwards ends the floor, as in `feedbackReplies.ts`.
*   The floor is kept in the runtime's memory. A restart starts a new runtime, whose startup check is one request, the
    same as any runtime start today.

Each outcome of the launch check maps to one result:

| What happened | Result | Update store afterwards |
| --- | --- | --- |
| No update offered, and this runtime staged an update that is still waiting | `ready`, with that update | unchanged |
| No update offered, otherwise | `none` | unchanged |
| Offered the update already running (native only clears `pending`) | `none` | `pendingUpdate` null |
| Offered an update, and it staged | `ready`, with it | `pendingUpdate` set |
| Told to roll back to the embedded bundle | `rolled-back` | `pendingUpdate` null; `pendingRollback` true if an update is running |
| The request or the download did not complete (offline, timeout, a body that stalled), or the download got an error status (torq.md counts that as a network error) | `error`, `network` | unchanged |
| Anything else that went wrong: an error status, a signed answer the device refused, a manifest it cannot read, an update this binary cannot run, or a bundle that failed verification | `error`, `failed` | per the `pendingUpdate` rule |

An app can act on `network` (try again later) and `unavailable` (not here), but not on the steps inside `failed`, so
those stay out of the public type.

### Restarting: `Torq.reload()` and `Torq.applyUpdate()`

`Torq.reload()` restarts the runtime at once, except when the running bundle is an update on its first run. Then it
restarts when the health gate marks that update healthy. If the update fails its window instead, the gate's own
reload runs, as today. The gate keeps using the immediate internal reload.

This protects two things. In `beginLaunch()` ([torq.md](torq.md), steps 2 and 3):

*   With nothing waiting, restarting an update on its first run makes step 3 mark it failed (`not_marked`), so a
    working update was rolled back for good. That is today's behaviour of `Torq.reload()`, fixed here.
*   With an update B waiting, restarting away from an unconfirmed A that already ran makes step 2 mark A failed
    (`not_marked`) before B is promoted, so A is never retried and the server hears of it. The first-run wait
    prevents this for a working A.

The wait is at most 5 seconds and only happens in an update's first run. A runtime schedules at most one restart:
a second `Torq.reload()` or `Torq.applyUpdate()` while one is scheduled does nothing, because two restarts in a row
would make the second `beginLaunch()` mark the just-promoted update failed. `Torq.applyUpdate()` is a thin wrapper:
`Torq.reload()` and its result when `pendingUpdate` or `pendingRollback` is set (so `false` if that restart did not
start), otherwise `false`. The native test vectors pin the `beginLaunch()` behaviour this relies on (the `not_marked`
before promotion cases).

### `waitOnLaunch` (second pull request)

```tsx
<TorqProvider waitOnLaunch={3000} fallback={<Splash />}>
```

**When it waits.** In Release builds, at every runtime start, except:

*   when the running bundle is an update on its first run;
*   when native `pending` is already set at startup, which means `beginLaunch()` did not run (torq.md,
    `hook_not_run`), so a restart would not promote anything.

So:

*   a cold launch on the embedded bundle, or on an update that has run before: waits;
*   the runtime the wait itself restarted into: does not wait, so the person never sees the fallback twice;
*   a cold launch whose `beginLaunch()` just promoted an update staged in the last session: does not wait;
*   the runtime after a `js_error` rollback, which runs the previous, confirmed bundle: waits once more;
*   the runtime after the wait restarted for a server rollback, which runs the embedded bundle: waits once more.
    JavaScript memory does not survive the restart, and native state after `resetToEmbedded()` looks like any
    embedded launch. The server answers `none` at once for the embedded bundle, so this second wait is usually one
    short request.

Those last two are the only cases with two waits.

**What it does.**

1.  The provider renders `fallback` inside its error boundary instead of the children. At that first commit it starts
    the startup check and a timer.
2.  If, before the timer fires, this check staged an update or rolled back a running update, the provider restarts at
    once. The running bundle is the embedded one or an update past its first run, so the restart never waits.
3.  When the check ends any other way, or the timer fires first, the provider renders the children. The check keeps
    running if it has not finished; what it stages waits for the next runtime start, as today.

**Health window.** The health gate's 5-second window starts at the children's first commit, not the fallback's, so it
measures the app. Errors thrown while waiting (from `fallback`, timers or module code) go to the gate as today: on an
update, `reportFailure('js_error')` and a reload. The time in which an early error rolls an update back therefore grows
by the wait, at most 10 seconds. That errs towards rolling back, which is the direction "Rules that protect users"
allows; the risk is listed below.

**Values.** A `waitOnLaunch` that is not a finite number, or is 0 or less, turns the wait off. Values above 10,000 are
treated as 10,000. The cap covers the whole wait (request, download and staging); the request and the download keep
their own 10-second timeouts and can run on after the wait ends. Worst case: one wait of `ms`; after a failing update or a
server rollback, two waits of `ms` plus a reload.

**No loop.** The runtime the wait restarts into for an update does not wait, and a restart happens only when this runtime's own
check staged something or rolled back, never because of a `pending` left from before. A release C published meanwhile
stages in the background of the restarted runtime and runs at the next runtime start.

**Limits the docs state.** A binary version the server has never seen gets no update on its first launch (torq.md,
`min_seq`), so `waitOnLaunch` does nothing on the first launch after an app store install or upgrade. The default
`fallback` is a blank screen. The restart time is measured on one device per platform during verification and written
into the docs.

### Critical releases (third pull request)

*   **Manifest:** an optional `critical` key whose only allowed value is `true`. The CLI sets the key only when
    `--critical` is given, the way `publish.ts` sets `message` only when there is one, so a manifest never contains
    `"critical": false` and every other manifest's bytes are unchanged. `parseManifest` in `torq-protocol` allows the
    key and refuses any other value. The key is signed with the release and cannot be changed afterwards.
*   **CLI:** `torq publish --critical` sets the key; `--dry-run` prints `critical: yes` when set and nothing otherwise.
    An older server refuses the upload with the 400 `manifest: unknown field "critical"` before it stores anything;
    the CLI turns exactly that error into "This server is too old for --critical. Run `torq deploy` to upgrade it
    (on Docker, then restart the container), then publish again." `torq releases` shows `live, critical` (or `paused, critical`, `stopped, critical`) in its `state`
    column, reading the `manifest` text the admin list already returns (`Release.manifest`).
*   **Server:** stores the manifest as today. Its bundled `parseManifest` accepts the key once the server is upgraded
    with `torq deploy`. No schema, query or answer change.
*   **Device:** `pendingUpdate.critical` comes from the staged manifest, with the "lasts until the restart" rule. There
    is no prop: the docs show the app-side pattern.

To withdraw an accidental mark, pause or stop the release; republishing (a separate design) can publish the same
bundle without the flag.

### Compatibility

| Device runs | Server | Result |
| --- | --- | --- |
| 0.2 JavaScript (any binary) | any | As today; a `critical` key in the manifest is ignored. |
| New JavaScript, 0.2.x binary | 0.2.x | Parts 1 to 3 work; no release can carry `critical` yet. |
| New JavaScript, 0.2.x binary | 0.3.0 | Everything works; no native call is new. |
| New JavaScript, new binary | either | Same as the rows above. |

| CLI | Server | `--critical` |
| --- | --- | --- |
| 0.3.0 | 0.3.0 | Works. |
| 0.3.0 | 0.2.x | Refused by the server before storing; the CLI prints the upgrade hint. |
| 0.2.x | any | The flag does not exist. |

**Framework id.** An update that carries the new JavaScript must not change the app's framework id ([torq.md](torq.md),
"Compatibility"). The new code uses only React exports `nitro-ui-torq` already imports (`useSyncExternalStore`,
`useState`, `useEffect`, `useMemo`, `useRef`, `Component`, `createElement`). Verification publishes the new JavaScript
to a 0.2.1-built app, pinned and with `--no-pin`, and checks that `torq publish` accepts it.

**Behaviour change.** `Torq.reload()` called in an update's first run now restarts up to 5 seconds later instead of at
once. Before, that call made the update count as failed. The changelog says so.

## Alternatives Considered

### Alternative A: Store the pending manifest in `state.json`

*   **Pros**: `pendingUpdate` details would survive a runtime restart.
*   **Cons**: A native change, so it would need a new app store build; and `pending` does not survive a normal runtime
    start anyway, because `beginLaunch()` promotes it.
*   **Reason for Rejection**: Costs an app store release and buys nothing.

### Alternative B: Native wait at startup, before any JavaScript

*   **Pros**: Matches EAS's `fallbackToCacheTimeout` exactly: the new bundle is the first JavaScript that runs.
*   **Cons**: The launch request, the signed-answer check and the download are JavaScript today. Moving them to native
    doubles the protocol code in Swift and Kotlin and needs an app store build.
*   **Reason for Rejection**: The person sees the fallback and then the new bundle, at the cost of one extra runtime
    restart, with no native change.

### Alternative C: Torq restarts into critical updates itself

*   **Pros**: `--critical` would work with no app code. The first draft had this as a `criticalUpdates="apply"` prop.
*   **Cons**: Restarting an app the person is using loses their unsaved work. NitroUI 0.3 gives JavaScript no
    foreground or background events, so Torq cannot tell whether the app is on screen.
*   **Reason for Rejection**: Only the app knows its safe moments. Torq exposes `critical`; the app calls
    `applyUpdate()`.

### Alternative D: Let the app set any check interval

*   **Pros**: An app could check more often than hourly, for example during a live event.
*   **Cons**: One app bug (a check in a render loop) multiplies every device's server cost, and on the free tier it can
    use up the daily request limit for every app on that Cloudflare account.
*   **Reason for Rejection**: A fixed floor rarely limits an app that checks on user action, and caps a buggy one.

### Alternative E: Keep update state in `TorqProvider`'s React state

*   **Pros**: torq.md's Future Improvements planned it this way (`pendingUpdateId` from the provider's state); no new
    module.
*   **Cons**: `Torq.checkForUpdate()` is called from anywhere in the app, so the check, its queue and its floor cannot
    live in one component's state; a second mounted provider would hold a second copy.
*   **Reason for Rejection**: A module-level store, like `announcementStore()`, gives one copy per runtime that the
    provider, the hook and `Torq` share.

### Alternative F: The server tells a device it skipped a critical release

*   **Pros**: A device that was offline while critical B was newest, and is offered the later, unmarked C, would still
    learn the fix was urgent. The server already reads the releases between the device's and the target.
*   **Cons**: A new launch-answer field, rollout hashing for every skipped release, rules for skipped releases the
    device failed or that fall outside the 20 candidates, and in v1 an unsigned field.
*   **Reason for Rejection**: No evidence yet that it matters. It can be added later without breaking anything: the
    device would treat an answer field and the manifest key the same way.

### Alternative G: `critical` as a changeable release column

*   **Pros**: A team could mark a release critical after publishing, or clear an accidental mark.
*   **Cons**: A migration, a new admin endpoint and console control, and a flag outside the signed manifest.
*   **Reason for Rejection**: Not needed for the first version. Pausing or stopping a release withdraws it, and
    republishing can publish the same bundle with or without the flag.

### Alternative H: Fix restarts only inside `applyUpdate()`

*   **Pros**: `Torq.reload()` would keep its exact timing.
*   **Cons**: The docs already tell apps to call `Torq.reload()` to run a staged update, and today that call in an
    update's first run marks the update failed.
*   **Reason for Rejection**: One restart path, with the protection in it, is simpler to reason about and to test.

## Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| An app checks in a loop | Up to 24 on-demand requests per device per day, plus one per runtime start | The 60-minute floor; one in-flight check; docs say to check on user action. At 28 requests per device a day, the free tier serves about 3,500 devices. |
| Many apps on one server check often | The free tier's 100,000 requests run out; every device gets errors until 00:00 UTC and keeps what it runs | Same floor; torq.md's Cost model gains the on-demand line; the docs name the Workers Paid plan. |
| A staged update with no health gate | A good release is marked failed at its next launch | `checkForUpdate()` and `applyUpdate()` are unavailable until the provider's start has run. |
| `beginLaunch()` did not run and `pending` survives | A reload loop with a splash each time | `pendingUpdate` covers only updates this runtime staged; `waitOnLaunch` skips the wait when `pending` is set at startup and restarts only for its own check. |
| A restart in an update's first run | The update is marked failed, or a failing B falls back past A | `Torq.reload()` waits for the health mark, at most 5 seconds. |
| A failed check blocks the button | "Check for updates" returns a stale error | `network` failures are retried after 60 seconds; `lastCheckedAt` lets the app explain a cached answer. |
| Errors while waiting | The time in which an early error rolls an update back grows by up to 10 seconds | Accepted: it errs towards rollback. Docs recommend a short wait and a simple `fallback`. |
| Two waits | Up to 20 seconds of fallback | Only after a `js_error` rollback or a server rollback; capped at 10 seconds per wait; after a server rollback the second wait is one short request. |
| Two restarts in a row | The second `beginLaunch()` marks the new update failed | One scheduled restart per runtime. |
| A response body stalls | The check stays `checking` and later calls share its promise | The 10-second timeout covers reading the body, not just the headers. |
| An accidental `--critical` | Apps prompt people to restart | Pause or stop the release; republish without the flag. Documented under `--critical`. |
| A device skips a critical release | The urgent fix arrives without the mark | Accepted for now (Alternative F); the docs say to keep publishing with `--critical` while the issue lasts. |
| An update with the new JavaScript changes the framework id | `torq publish` refuses it for that app | Only React exports the SDK already uses; checked during verification, pinned and unpinned. |
| A server rollback while the app stays open | A withdrawn release keeps running for the session | `pendingRollback`; `applyUpdate()` and `waitOnLaunch` restart into it. |

## Non-Functional Requirements

*   **Security**: No verification step changes. `critical` is inside the signed manifest, so nobody but the publisher
    can add or remove it. A restart only ever runs an update that native `stageUpdate` verified.
*   **Availability**: When the server cannot be reached, checks resolve `network`, the wait ends at its timer, and the
    app runs what it has, as today.
*   **Rollback**: Unchanged on the device. `Torq.reload()` waits for the health mark so that a restart never fails a
    working update and `previous` stays the last good bundle.
*   **Cost**: torq.md's "Cost model" assumes 3 launch requests per device on a normal day and 4 on a release day, so
    the free tier serves about 25,000 daily devices. An app that restarts into an update with `applyUpdate()` or
    `waitOnLaunch` makes one more request on a release day (5: about 20,000 devices). On-demand checks add one request
    each, at most 24 per device per day; an app that checks on a button adds about 1. torq.md's "Cost model" gains
    these lines.
*   **Launch time**: `waitOnLaunch` is off by default, capped at 10 seconds, and skipped in the runtime it restarts
    into.
*   **Delivery**: `nitro-ui-torq`, `torq-cli` and the server ship at 0.3.0. Apps that do not use the new API see one
    change, the `Torq.reload()` timing above. Parts 1 to 3 need only a new `nitro-ui-torq` and a publish; part 4 also
    needs `torq deploy`.

## Additional Resources

*   [`docs/designs/torq.md`](torq.md): "`beginLaunch()`: once per load, before any JavaScript", "Native verification
    (`stageUpdate`)", "JavaScript (`nitro-ui-torq`)", "Choosing the response", "Compatibility", "Cost model".
*   [`docs/designs/protocol-v2.md`](protocol-v2.md): the signed launch answer.
*   [`AGENTS.md`](../../AGENTS.md): "Rules that protect users".
*   `expo-updates` API: https://docs.expo.dev/versions/latest/sdk/updates/

## Future Improvements

*   **Console**: a "Critical" tag on the release page and channel table.
*   **Download progress**, once NitroUI's `fetch` supports streaming bodies.
*   **Foreground checks and a safe-moment apply**, if NitroUI adds app-state events to JavaScript.
*   **Skipped critical releases** (Alternative F) and a **changeable critical mark** (Alternative G), if teams need
    them.
*   **Telemetry**: events for wait outcomes (restarted or timed out) and `applyUpdate` calls, so insights can show how
    fast critical releases are applied. Left out to keep the event set unchanged in this version.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Three pull requests. Pull request 1 merges first. Pull requests 2 and 3 each stack on 1, not on each other; whichever
merges second rebases its `CHANGELOG.md` line. Each one builds and passes the checks. Only
`bun e2e/run.ts --update-results` rewrites `e2e/RESULTS.md`, once per pull request that adds e2e checks.

### Pull request 1: update state, check, restart

#### 1. `packages/nitro-ui-torq/src/launch.ts` (Modify)

*   Rename the internal `checkForUpdate` to `runLaunchCheck` and the internal `applyUpdate` to `stageOffered`.
*   Add an internal result type. The update store alone turns it into a `CheckResult` and its own fields:

    ```ts
    export type LaunchOutcome =
      | { kind: 'none' }
      | { kind: 'sameAsRunning' } // `update` for the running id: native cleared `pending`
      | { kind: 'staged'; manifest: ParsedManifest } // this check's `stageUpdate` returned ''
      | { kind: 'rolledBack' }
      | { kind: 'network' }
      | { kind: 'failed'; detail: string }
    ```

*   Where each code path in `runLaunchCheck` lands:

    | Code path | Outcome |
    | --- | --- |
    | `fetchWithTimeout` rejects (launch or download), or reading a body rejects or stalls | `network` |
    | Download response not `ok` | `network` |
    | v1: launch status 400 or 413 (events dropped as today), any other non-2xx | `failed`, `server` |
    | v2: launch status other than 200 and 400 | `failed`, `server` |
    | v2: `verifyLaunchAnswer` result unreadable or `ok !== true` | `failed`, `answer` |
    | v2: verified 400 | `failed`, `server` |
    | Answer body unreadable (`JSON.parse` or `response.json()` throws) | `failed`, `answer` |
    | `getState()` throws or is unreadable | `failed`, `state` |
    | Manifest unreadable (`rejectUpdate(..., 'invalid')`) | `failed`, `invalid` |
    | Framework or requirements mismatch (`rejectUpdate(..., 'incompatible')`) | `failed`, `incompatible` |
    | `stageUpdate` returns a reason, or throws | `failed`, `staging:<reason>` |
    | `none` | `none` |
    | `update` for the running id | `sameAsRunning` |
    | `update`, staged | `staged` |
    | `rollBackToEmbedded` | `rolledBack` |

    Only the `fetchWithTimeout` calls and the body reads are wrapped as `network`; the outer `catch` returns
    `failed` with detail `unexpected`.
*   `fetchWithTimeout` keeps its timer until the caller has read the body: it takes a `read(response)` callback and
    clears the timer after it resolves.
*   The internal `parseManifest` also reads `message` (kept only when a non-empty string) and `createdAt` (a string,
    `''` when missing). Neither can make it return `null`, so no update is rejected for them.
*   `createHealthGate` gains `whenHealthy(callback)`: runs the callback when the gate calls `markHealthy`, or at once
    if it already has. If the update fails its window, the callback never runs; the gate's own reload runs instead.
*   No change to the request body, events, verification or staging calls.

#### 2. `packages/nitro-ui-torq/src/updateStore.ts` (Create)

*   Pure, with no `Torq.nitro` import, like `createAnnouncementStore` in `announcements.ts`:
    `createUpdateStore(deps)` with `deps = { native, now, runningUpdateId, runLaunchCheck, reload }`.
*   Returns `subscribe`, `getSnapshot`, `check(): Promise<CheckResult>`, `applyUpdate(): boolean`,
    `setStarted(gate)` and `isStarted()`.
*   `check` resolves `{ status: 'error', reason: 'unavailable' }` without a request until `setStarted` has run. Otherwise
    it shares the running check's promise, and applies the floor:
    `NETWORK_RETRY_MS = 60 * 1000` after `network`, `CHECK_FLOOR_MS = 60 * 60 * 1000` after anything else, with the
    `now() - last >= 0` guard.
*   Turns each `LaunchOutcome` into a `CheckResult` by the table in "`Torq.checkForUpdate()`". It keeps
    `stagedId` (the last id staged successfully) and `stagedDetails`; after every check it reads
    `getState().pending?.id` and sets `pendingUpdate` only when that equals `stagedId`. `pendingRollback` is set on
    `rolledBack` when `runningUpdateId` is defined. It sets `lastCheckedAt`, then derives `status` by the table in
    "The update store".
*   `applyUpdate()`: `false` before `setStarted` or when neither `pendingUpdate` nor `pendingRollback` is set;
    otherwise calls `deps.reload()` and returns `true`.

#### 3. `packages/nitro-ui-torq/src/reload.ts` (Modify)

*   Rename today's `reload` to `reloadNow`. The health gate keeps calling it.
*   Add `createReload({ getState, runningUpdateId, getGate, reloadNow })`, which returns the public `reload()`:
    *   if a restart is already scheduled in this runtime, it does nothing;
    *   if the gate exists and `getState().current` is the running update (`runningUpdateId`) and not confirmed, it
        schedules `reloadNow` with `gate.whenHealthy`;
    *   otherwise, including when `getState()` throws, it calls `reloadNow` at once.

#### 4. `packages/nitro-ui-torq/src/updateRuntime.ts` (Create)

*   The runtime singletons, like `useTorqAnnouncements.ts`: `isRelease()` and `frameworkId()` move here from
    `TorqProvider.tsx`; `launchOptions()` builds what `TorqProvider` builds inline today; `updateStore()` creates the
    store once with the real native module, `Date.now`, `globalThis.__torqUpdateId`, `runLaunchCheck` with
    `launchOptions()`, and `reload`; `reload` is `createReload(...)` with `getGate` reading the gate the store holds.
*   Dependency direction: `updateRuntime.ts` imports `updateStore.ts`, `reload.ts` and `launch.ts`;
    `TorqProvider.tsx`, `useTorq.ts` and `index.ts` import `updateRuntime.ts`. Nothing imports back.

#### 5. `packages/nitro-ui-torq/src/TorqProvider.tsx` (Modify)

*   `start()` passes `reloadNow` to `createHealthGate` and calls `updateStore().setStarted(gate)`.
*   The startup check calls `updateStore().check()`; `feedbackAtLaunch` still runs after it.

#### 6. `packages/nitro-ui-torq/src/useTorq.ts`, `src/index.ts`, `src/types.ts`, `src/feedback.ts` (Modify)

*   `useTorq()` reads `updateStore()` with `useSyncExternalStore`; outside Release builds it returns `status: 'idle'`,
    `pendingUpdate: null`, `pendingRollback: false`, `lastCheckedAt: null`.
*   `Torq.reload` becomes the public `reload`. `Torq.checkForUpdate()` returns `updateStore().check()`, or the
    `unavailable` result outside Release builds. `Torq.applyUpdate()` returns `updateStore().applyUpdate()`, or `false`
    outside Release builds.
*   Export `TorqStatus`, `PendingUpdate` and `CheckResult`. `PendingUpdate.critical` is `false` in this pull request.
*   Rename `checkForUpdate` to `runLaunchCheck` in the comments in `types.ts` and `feedback.ts`.

#### 7. Tests (Create or Modify)

*   `packages/nitro-ui-torq/test/fakes.ts` (Modify): a stateful fake native module that behaves like
    `TorqStore.swift`: `stageUpdate` sets `pending` or returns a reason; an empty buffer for `current.id` clears
    `pending`; a `hash` failure clears a matching `pending`; `resetToEmbedded` clears `current`, `previous` and
    `pending`; `markHealthy` confirms `current`. Move `launchHarness`, `json`, `reply`, `envelope` and `update` here
    from `test/launch.test.ts`.
*   `test/launch.test.ts` (Modify): the rename; one test per row of the code-path table in item 1; `whenHealthy` before
    and after the mark, and never on a failed window; a body that stalls past 10 seconds is `network`.
*   `test/feedback.test.ts` (Modify): follow the rename.
*   `test/updateStore.test.ts` (Create), one test each:
    *   each row of the status table in "The update store";
    *   each row of the outcome table in "`Torq.checkForUpdate()`";
    *   `pendingUpdate` becomes null after a newer stage replaces it, after an `update` for the running id, after a
        rollback, and after a `hash` failure; a failed stage of C keeps B;
    *   a `pending` already set at startup never shows as `pendingUpdate`;
    *   `pendingRollback` is set only when an update is running;
    *   a second call within 60 seconds of `network`, or within 60 minutes of anything else, sends no request; a clock
        that went backwards ends the floor;
    *   two calls during one check share its promise;
    *   `unavailable` before `setStarted`, with no field changed;
    *   `applyUpdate()` with and without something waiting, and before `setStarted`.
*   `test/reload.test.ts` (Create): `reload()` restarts at once on the embedded bundle and on a confirmed update; on a
    first run it restarts only after `whenHealthy`; a second call while one is scheduled does nothing; a throwing
    `getState()` restarts at once; `reloadNow` stays immediate.

#### 8. `packages/nitro-ui-torq/tests/vectors/generate.ts` and the three vector files (Modify)

*   Add one `withState(...)` case next to "pending is promoted over an unconfirmed current, previous stays":
    `current: cur(1, false, 1)`, `previous: ref(0)`, `pending: ref(2)`. Expected after `beginLaunch()`: `current` is
    `cur(2, false, 1)`, `previous` is still `ref(0)`, `failed` is `[id(1)]` with a `failed`/`not_marked` event (the
    update that ran and never became healthy fails before the staged one replaces it). The case for a confirmed
    `current` already exists.
*   Run `bun packages/nitro-ui-torq/tests/vectors/generate.ts`. It makes a new key pair, so `begin-launch.json`,
    `stage-update.json` and `operations.json` are all rewritten; commit all three.

#### 9. e2e (Modify)

*   `e2e/lib/device.ts`: follow the rename; build a store with `createUpdateStore` and the bridge-backed native, as it
    already does with `createFeedbackRepliesStore`.
*   `e2e/run.ts`: three checks, "on-demand check stages an update", "a second check within the floor sends no
    request" and "a server rollback sets pendingRollback".
*   `e2e/README.md`: follow the rename.

#### 10. Docs (Modify)

*   `apps/docs/content/docs/client-setup.mdx`: rewrite "Hook and reload" for the new `useTorq()` fields and the
    `Torq.reload()` rule, and add "Control updates from the app": the results, `applyUpdate()`, the floors and a
    "Restart to update" example.
*   `apps/docs/content/docs/publishing.mdx`: `Torq.reload()` in an update's first run waits for its health mark.
*   `apps/docs/content/docs/limitations.mdx`: Torq does not check when the app returns to the foreground, because
    NitroUI 0.3 has no foreground event in JavaScript.
*   `apps/docs/content/docs/self-hosting-and-costs.mdx`: on-demand checks (at most 24 per device per day) and the extra
    request after a restart (about 20,000 devices on a release day).
*   `docs/designs/torq.md`: "JavaScript (`nitro-ui-torq`)" lists the new API and the `Torq.reload()` rule, links this
    doc, and calls the gate's reload `reloadNow`; "Cost model" gains the two lines above; the `pendingUpdateId` Future
    Improvement points here.
*   `CHANGELOG.md`: under Unreleased, Added (update state, `checkForUpdate`, `applyUpdate`) and Fixed (`Torq.reload()`
    in an update's first run no longer marks it failed).

### Pull request 2: `waitOnLaunch` (stacked on 1)

#### 11. `packages/nitro-ui-torq/src/launchWait.ts` (Create)

*   `waitMs(value)`: not finite or ≤ 0 → 0; above 10,000 → 10,000.
*   `shouldWait(state, runningUpdateId)`: false when `state.pending !== null`, or when
    `state.current?.id === runningUpdateId` and `!state.current.confirmed`; true otherwise.
*   `onCheckEnd(outcome, timedOut, updateRunning)`: `'reload'` when the timer has not fired and the outcome is
    `staged`, or `rolledBack` with `updateRunning`; `'render'` otherwise.

#### 12. `packages/nitro-ui-torq/src/TorqProvider.tsx` (Modify)

*   Props `waitOnLaunch` and `fallback`.
*   During the first render, before the startup check starts, it reads `getState()` once and decides:
    waiting is on when the build is Release, `waitMs(waitOnLaunch) > 0` and `shouldWait(...)` is true.
*   While waiting it renders `fallback` inside `ErrorCatcher` and starts a `setTimeout` of `waitMs(waitOnLaunch)`. When
    the check ends or the timer fires, it calls `onCheckEnd`: on `'reload'` it calls `reloadNow()` (the running bundle
    is never on its first run here), and when no reload starts (`false`, or the later `onNotStarted`) it ends the
    wait and renders the children; on `'render'` it renders the children.
*   `gate.onCommit()` moves from the provider's effect to the effect of an inner `HealthStart` component rendered with
    the children, guarded by the same once-per-runtime flag as today. Without `waitOnLaunch` this is the same commit
    as today.
*   A `fallback` that throws goes to the gate like any error, and `ErrorCatcher` then renders nothing, as it does
    today for children.

#### 13. `packages/nitro-ui-torq/test/launchWait.test.ts` (Create)

*   `waitMs` for `NaN`, `-1`, `0`, `3000`, `20000`; `shouldWait` for each case in "When it waits", including `pending`
    set at startup and the embedded bundle after a rollback; `onCheckEnd` for each outcome, before and after the
    timer, with and without a running update. Where the health window starts is checked on the device (Verification
    Plan).

#### 14. Docs (Modify)

*   `client-setup.mdx`: `waitOnLaunch`, its cost to launch time, the blank default fallback, the second wait after a
    rollback, and the first launch after an app store install. The measured restart time is not in this pull request:
    it is written into `client-setup.mdx` after the device run (Verification Plan), once a device has measured it.
*   `docs/designs/torq.md` "JavaScript (`nitro-ui-torq`)": the wait, and that the health window starts at the
    children's first commit.
*   `CHANGELOG.md`: an Added entry.

### Pull request 3: critical releases (stacked on 1)

#### 15. `packages/torq-protocol/src/manifest.ts` and `test/manifest.test.ts` (Modify)

*   `Manifest` gains `critical?: true`; `parseManifest` allows the key and refuses any value but `true`.
*   Tests: `critical: true` round-trips through `canonicalManifest`; `false`, `"true"` and `1` are refused; a manifest
    without it has exactly the bytes it had before.

#### 16. `packages/torq-cli/src/commands/publish.ts`, `src/args.ts`, `test/publish.test.ts` (Modify)

*   `args.ts`: a boolean `--critical` option and the usage string. `publish.ts`: `PublishOptions` gains
    `critical: boolean`; the manifest gets `critical: true` only when it is set; each platform's `--dry-run` block
    prints `critical: yes` when it is set.
*   Around `createRelease`: an `HttpError` with status 400, code `invalid_request` and a message containing
    `manifest: unknown field "critical"` becomes the `CliError` "This server is too old for --critical. Run
    `torq deploy` to upgrade it (on Docker, then restart the container), then publish again."
*   Tests: the flag sets the key and leaves it out otherwise; the dry-run line; the old-server 400 gives the hint.

#### 17. `packages/torq-cli/src/commands/releases.ts` and `test/admin.test.ts` (Modify)

*   `releases.ts` reads `Release.manifest` loosely (`JSON.parse` in a `try`, then `=== true`), not with the strict
    `parseManifest`. When it is critical, it appends `, critical` to the `state` value; an unreadable manifest gets no
    suffix.
*   `admin.test.ts`: the `release()` fixture gains a `critical` option; one test per state (live, paused, stopped),
    with and without it.

#### 18. `packages/nitro-ui-torq/src/launch.ts`, `src/updateStore.ts` and their tests (Modify)

*   `launch.ts`: `parseManifest` reads `critical` as `value.critical === true`.
*   `updateStore.ts`: a `criticalStaged` flag, set when a `staged` outcome's manifest is critical and never cleared in
    the runtime; `pendingUpdate.critical` is `criticalStaged`.
*   Tests: a critical stage is critical; a non-critical stage alone is not; a non-critical stage after a critical one
    is critical; the same after a rollback in between; a manifest with `"critical": "yes"` is not critical and still
    stages.

#### 19. Server tests and e2e (Modify)

*   `packages/torq-server/test/helpers.ts`: `PublishOptions` gains `critical?: true`.
*   `packages/torq-server/test/admin.test.ts`: an upload with `critical: true` is stored; `launch.test.ts`: it is
    served unchanged. Both run on the Workers and Bun targets.
*   `e2e/lib/world.ts`: both `publish` methods take `critical?: boolean` (`--critical` for `CliWorld`, the key in the
    manifest for `SyntheticWorld`). `e2e/run.ts`: a check "a critical release reaches pendingUpdate".

#### 20. Docs (Modify)

*   `publishing.mdx` and `cli-reference.mdx`: `--critical`, that it needs an upgraded server, how to withdraw it, and
    the `, critical` state in `torq releases`.
*   `client-setup.mdx`: the app-side pattern for `pendingUpdate.critical`, and that a device skipping a critical
    release does not see the mark.
*   `docs/designs/torq.md` "Bundle format": the `critical` key.
*   `CHANGELOG.md`: an Added entry.

### Verification Plan

*   **Build**: `bun run typecheck`.
*   **Unit tests**: `bun run test`; `swift test --package-path packages/nitro-ui-torq/tests/swift`;
    `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)`.
*   **Server** (pull request 3): `bun run --cwd packages/torq-server test` and
    `bun run --cwd packages/torq-server test:bun-target`.
*   **Static analysis**: `bun run lint`, `bun run format:check`.
*   **E2E**: `bun run e2e` and `bun run e2e --target docker`, then `bun e2e/run.ts --update-results`.
*   **Package**: `bun run smoke:pack`.
*   **Device**, on an iOS Simulator and then an Android Emulator (never both at once on this Mac):
    *   Make two fresh apps, one with `torq init` and one with `torq init --no-pin`. Install `nitro-ui-torq@0.2.1`,
        make a Release build and install it.
    *   Pack the new packages with `bun run pack`, install the `nitro-ui-torq` tarball into each app without
        rebuilding native code, and `torq publish`. Expected: publish accepts it (framework id unchanged).
    *   A "Restart to update" banner appears after an update stages, and tapping it restarts into it.
    *   `Torq.reload()` within 5 seconds of an update's first run restarts only after its health mark, and the update
        is not marked failed (`torq insights` shows no `not_marked`).
    *   With `waitOnLaunch={3000}`, the first launch after publishing shows the published release, not the embedded
        bundle, and the restarted runtime does not wait again. With a server rollback, the app restarts into the
        embedded bundle.
    *   A crashing update applied with `applyUpdate()` rolls back to the previous good bundle.
    *   Measure the time from `reload()` to the children's first commit on each platform, and write it into
        `client-setup.mdx` after the device run, not before pull request 2 merges.
