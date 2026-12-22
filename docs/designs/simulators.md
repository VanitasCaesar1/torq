# Sims: check an update on a real Android build, and watch it live

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented, not yet released. Approved by the owner on 2026-12-22 (A1 to A4). Spikes A and B are done; their results are in
    "Spikes".
*   **Version:** r5
*   **Revision log:**
    *   r1 (2026-12-22): first draft.
    *   r2 (2026-12-22): applies a review by nine reviewers. One loop replaces the separate download and first-run
        steps, which failed a good update in a `waitOnLaunch` app. The update is built and signed once, before the sim
        starts. No new package. Two kinds of host token. The wire formats and the pull requests of the host move to
        `sim-host.md`, written after the host's spike. A sim build no longer needs a change to the app's network
        config.
    *   r3 (2026-12-22): applies a second review by two new reviewers. A check stops when something covers the app,
        because React Native's timers stop then; `hook_miss` no longer blames the update; extras restore what they
        change; `--then` is local only.
    *   r4 (2026-12-22): writes in the results of spike A, and what building the check changed. An update is called
        bad only when its own JavaScript threw or when it failed in two runs, because React Native can crash by itself
        when it starts.
    *   r5 (2026-12-22): writes in the results of spike B and the changes that `sim-host.md` lists under "Changes to
        simulators.md". The first release of the host runs one sim.
*   **Date:** 2026-12-22
*   **Amends:** [torq.md](torq.md), [ship.md](ship.md) and [AGENTS.md](../../AGENTS.md). The exact text is in
    "Sections of earlier designs this amends".
*   **Inputs:** the sources in "Additional Resources", all read on 2026-12-22.

--------------------------------------------------------------------------------

## Overview

`torq sim` takes an Android build of the developer's app, puts an update on it the way a user's phone would get it,
and says whether the update holds up: it became healthy, it was rolled back, or the result could not be decided, and
why. It saves a video, screenshots, logs and a report. On the developer's own Linux server the same Android device can
be watched live in a browser, and driven by an agent or a person.

It is for AI agents, and for people who have no Mac and no powerful computer. Android comes first.

Two parts ship together:

1.  **The update check** (`torq sim check`). It runs on an emulator it starts itself (Linux with KVM, including
    GitHub's Linux runners), on any Android phone or emulator `adb` can see, or on a sim host.
2.  **Live sims** (`torq sim-host`, `torq sim open`). Docker containers on the developer's own Linux server run
    Google's Android Emulator. A web page shows the screen live, shows what the agent does, and lets a person take
    over.

The main decision (SD1): **a check never touches the developer's real Torq server.** It starts a private Torq server
beside the sim, makes throwaway keys, and publishes the update there. The app, the update code, the SDK, the release
signature check, the download, the 5-second health window and the rollback are the real ones. The server is the real
server code too, with one device on it. So a check needs no production key, no registered build and no channel of its
own, and two checks can't get in each other's way.

### Terms

Torq's own terms are defined in [torq.md](torq.md) and used here with the same meaning. The ones this document leans
on:

*   **Framework id:** a hash that says which native code a build has. An update runs only on a build with the same id.
    For React Native it is a fingerprint of the native project; for NitroUI it is a hash of the framework code in the
    bundle. Changing JavaScript does not change it. Adding a native module does.
*   **Health window:** the first 5 seconds of an update's first run. An error or a crash inside it makes Torq go back.
*   **`waitOnLaunch`:** an app setting. The app waits for the update check and restarts into a new update at once,
    instead of on the next launch.
*   **Signed answers:** a second signature, on the server's answer to a launch request, that a build can demand.

New terms:

*   **Sim:** the Android device a check or a session runs on: an emulator, or a phone connected by USB.
*   **Sim build:** a Release APK of the app that trusts only a throwaway key and asks only `127.0.0.1` for updates.
*   **Local server:** the Torq server a check starts for itself. It lives for one check.
*   **Update under test (R):** the update the check publishes to the local server.
*   **Check:** one run of `torq sim check`, with one result.
*   **Host:** the developer's own Linux machine running Torq's sim containers. **Slot:** the container that runs one
    emulator. **Gate:** the host's one web service, which checks who may do what, relays video and input, and keeps
    evidence. **Session:** one use of a slot, from claim to clean-up.
*   **Evidence:** the result file, report, video, screenshots and logs of a check or session.
*   **agent-device:** an open-source tool that lets an agent read and drive a phone's screen. **scrcpy:** an
    open-source tool that streams a phone's screen over `adb`. **KVM:** the Linux feature an emulator needs to run at
    a usable speed.

## The Problem

A developer who changes JavaScript can publish it with one command. What they cannot easily do is see it run on a real
build first, without a Mac, an Android Studio setup or a phone in hand. An AI agent that wrote the change can run unit
tests and nothing more.

*   Torq supports Release builds only, so Fast Refresh and dev clients do not show what an update does.
*   `torq publish --check` says whether an update *can* run on a store build. It does not run it.
*   Without a test phone or a tester, the first run of an update is on a user's phone. Guarded rollouts limit the
    damage; they do not prevent it.
*   Remote devices exist, hosted (Expo Simulators, Limrun, Appetize) and self-hosted (Simlock, tapflow). They give a
    screen to tap. None we read about answers "does this update survive on this build?".

## Goals

1.  **One command gives a result an agent can act on.** `torq sim check` prints one result from "Results", with the
    reason, as text or as one JSON object, with different exit codes for "the update is bad", "could not tell" and
    "your own test failed".
2.  **A good update passes and a bad one does not.** On 4 vCPU and 16 GB with KVM, of 200 checks of a good update at
    most 1 says `rolled_back` and at least 195 say `healthy`. Each bad update B1 to B6 in "Verification Plan" gives
    its expected result 20 times out of 20.
3.  **It needs no Torq credential.** A check reads no signing key and no admin token and sends nothing to the
    developer's Torq server. A pull request from a fork can run it.
4.  **It works with apps already using Torq**, on the SDK version they have, with no change to a tracked file.
5.  **It runs on what people have:** GitHub's Linux runners, a Linux machine with KVM, a phone on USB, or the
    developer's own host.
6.  **Every check that starts a sim leaves proof:** a report that opens offline, a video (unless `--no-video`), the
    screenshots in "Evidence", the app's log, and a crash trace when there is one.
7.  **It shows more than "it starts".** On request a check also shows the app offline, in dark mode, with large text
    and in landscape, and proves that a broken update rolls back in this app.
8.  **A person can watch and take over.** On a host, a link opens a page with the live screen. At most one of "the
    agent" and "one person" controls the sim at a time, and the page always says which.
9.  **An agent can use the sim.** It can read the screen as a tree, tap, type, scroll, take screenshots and read logs,
    on the session its check left open.
10. **A session on a host starts quickly and clean.** The first picture shows within 3 seconds of a claim that gets a
    sim which is ready, and nothing of the last session is on the sim.
11. **`torq publish` can require it.** `--require-check <result>` refuses code that differs from the code that passed.
12. **Nothing is open to the internet by default.** The host listens on its own loopback address until its owner sets
    up more.

## Non-Goals

*   **iOS.** Apple's simulator needs a Mac; vphone-linux runs patched Apple firmware against Apple's licence.
*   **A service run by Torq.** The owner hosts nothing. The developer's machine runs every sim.
*   **Checking the production setup.** A check proves the update on the build. It does not prove the real server's
    address or certificate, the production signing key, signed answers, or a rollout. `torq doctor` and `torq binaries
    register` cover the configuration.
*   **Building on the host.** Builds run where `torq sim build` runs. ship.md's Non-Goal "Build machines run by Torq"
    stays as it is.
*   **Recording results on the Torq server, or a console page for them.** The device Worker is close to its size limit
    (`packages/torq-server/scripts/size-check.ts`), and no user has asked. See Future Improvements.
*   **Live code editing.** Torq is off in debug builds.
*   **An interface for several emulator engines.** Google's emulator and real phones are both reached through `adb`;
    that is the only seam.
*   **A test language of our own.** `--then` runs the developer's own tool (Maestro, agent-device, a script).
*   **Phone hardware, Play purchases, Play Integrity.** An emulator cannot prove these.
*   **Windows.** Torq's docs support macOS and Linux.

## Open Questions

*   **Q1. Spike results.** Each item in "Spikes" has a planned path and a fallback. Both spikes' results are in
    "Spikes".
*   **Q2. A machine for the host.** The host's final proof needs one x86_64 Linux machine with KVM for about two days.
    First choice, at no cost: a Windows 11 laptop with Linux in WSL2, which can give Linux `/dev/kvm`; not checked
    yet, and WSL's memory limit may need raising. Otherwise a rented one (for example an AWS C8i or M8i with nested
    virtualization, or a bare-metal server), which the owner picks and pays for. Hetzner Cloud and Hostinger VPS plans
    have no nested virtualization. The final proof records a server's monthly price for the docs. The check (PRs 1 to
    6) does not wait for this.

## Owner Approvals

*   **A1. Torq gains a part that runs devices.** torq.md describes updates, builds and uploads. This adds checks and
    live sims on the developer's own machines. **Approved 2026-12-22.**
*   **A2. A new rule in "Rules that protect users", with one exception.** The rule "Signing keys and the admin token
    live in `.torq/`, which git ignores. Never commit, print or log them." stays for every key users' phones trust. A
    sim build's own throwaway key may also travel with that build, for example in a CI cache. It protects no user:
    only that APK trusts it, and that APK asks only `127.0.0.1` for updates. **Approved 2026-12-22.**
*   **A3. A second image to publish.** The owner's release steps gain `ghcr.io/vanitascaesar1/torq-sim:<version>`,
    made by the `image` workflow. It holds no Google software; each host downloads the emulator from Google after its
    owner accepts Google's licence. **Approved 2026-12-22.**
*   **A4. The host's detail and look, later.** `sim-host.md` and the mock-ups of the live page come to the owner after
    spike B, before the host is built. Both were approved on 2026-12-22.

### Sections of earlier designs this amends

PR 0 makes these edits. The one exception to an existing rule is A2's.

| Where | Change |
|---|---|
| torq.md, Overview | Adds: "Amended by simulators.md: `torq sim` checks an update on a real Android build, on the developer's own machines, before it is published." |
| torq.md, Non-Goals, "Crash reports or stack traces" | Adds: "Logs that `torq sim` saves stay on the machine that ran it and are never sent to the server (simulators.md)." |
| torq.md, Risks & Mitigations | Adds the row: "A sim build reaches users. / Its users would get no updates. / `register`, `submit` and `build` refuse a build with `dev.torq.SIM`." |
| ship.md, Non-Goals, "Several build profiles" | Adds: "Amended by simulators.md: a sim build is a second kind of build, for checks only." |
| ship.md, Non-Goals, "Build extras ShipDeck has" | Adds: "Amended by simulators.md: agents drive a sim through agent-device's own tools." |
| AGENTS.md, "Rules that protect users" | Adds: "A sim build trusts only the throwaway key made for it and asks only `127.0.0.1` for updates. `torq binaries register`, `torq submit upload` and `torq build` refuse one. Its key may travel with it; no `torq sim` command reads the developer's signing key or the admin token of their Torq server." |
| AGENTS.md, "Commands" | Adds the sim commands with the pull request that adds each one |

## Critical User Journeys (CUJs)

### CUJ 1: An agent checks its own change

*   **Given**: a React Native app that uses Torq; an agent on a Linux machine with KVM; a sim build made last week.
*   **When**: the agent edits a screen and runs `torq sim check --keep --json`.
*   **Then**: Torq sees that the native code is unchanged and reuses the sim build. It boots a clean emulator, runs
    the app as shipped, publishes the change to the local server, and restarts the app until the update has run. The
    command prints a JSON object with `"result": "healthy"` and the paths of the video and screenshots, and exits 0.
    The emulator stays on, so the agent taps through the new screen with its own tool. It attaches the report to its
    answer and runs `torq sim stop local`.

### CUJ 2: The update crashes on start

*   **Given**: the same setup, and a change that throws while the first screen renders.
*   **When**: `torq sim check` runs.
*   **Then**: the app starts the update, fails, and goes back to the shipped code, as on a user's phone. The command
    prints `Rolled back: js_error`, the message and stack from the sim's log, and "users would have seen one failed
    launch, then the version before it". It exits 2.

### CUJ 3: The change needs a store build

*   **Given**: a change that adds a native module.
*   **When**: `torq sim check --build ./sim-build` runs with the older sim build.
*   **Then**: it stops before starting a sim: "The native code changed, so users need a store build before this code
    can reach them." It exits 10, the code `torq publish --check` uses for the same answer.

Without `--build`, the check uses or makes a sim build that has the new native code, so it can say `healthy`. Torq
can't know from the checkout alone what store build users have. So such a check always adds: "This does not say
whether users need a new store build. `torq publish --check` does." The JSON says `"nativeCode": "unknown"`.

### CUJ 4: A pull request on GitHub, no server and no secrets

*   **Given**: a public repository with the example workflow; a pull request from a fork.
*   **When**: the workflow runs. It takes the sim build from the default branch's cache, or builds it, then runs `torq
    sim check`.
*   **Then**: the job summary shows the result, the timeline and the failure text; the report and video are an
    artifact. The job passes only on a healthy update. No secret was available to the job, and none was needed.

### CUJ 5: Watch the agent from a phone

*   **Given**: a developer with only a light laptop, and a host set up with `torq sim-host init --domain
    sims.example.com`. An agent works in a cloud sandbox with an agent token for the host.
*   **When**: the agent runs `torq sim check --host vps --keep`, which prints a watch link before the check starts,
    and sends the developer that link.
*   **Then**: the developer opens the link on their phone and sees the screen live, with the check's steps appearing
    beside it. After the result, the agent signs in and tries the new flow. Each tap shows on the screen and in the
    timeline. The link lets them watch, not touch.

### CUJ 6: Take over

*   **Given**: the session of CUJ 5. The developer has their own token for the host.
*   **When**: they run `torq sim open vps/7f3k`, which opens the page with control, and press **Take over**.
*   **Then**: the agent's next tap is refused with `person_in_control`, and its reads still work. The developer
    reproduces the problem by hand and presses **Hand back**. The agent goes on. The recording and the timeline show
    who did what.

### CUJ 7: No server at all, one old Android phone

*   **Given**: a developer on a small Linux laptop with no KVM, or on a Mac; a phone on USB with USB debugging on;
    `adb` on the machine; and a sim build made for `arm64-v8a` on GitHub Actions and downloaded.
*   **When**: they run `torq sim check --build ./sim-build --serial R58M…`.
*   **Then**: the same check runs on the phone, over the USB cable, with the same result, video and report. If a copy
    of the app that is not a sim build is installed, Torq stops first and says that installing would delete the app's
    data; `--replace-app` goes on. The sim build is removed at the end.

### CUJ 8: Publish exactly what passed

*   **Given**: a CI job that ran `torq sim check --out check`.
*   **When**: the next step runs `torq publish --platform android --require-check check/result.json --rollout 5`.
*   **Then**: `publish` builds the code, sees that its hash, assets and framework id equal the checked ones, and
    publishes. If anything changed in between, it refuses and names what differs.

## Technical Plan (Architecture)

### How a check works

```text
 developer's machine, CI runner, or slot on a host
 ┌────────────────────────────────────────────────────────────────────┐
 │  torq sim check                                                    │
 │    │ sim build + signed update, both ready before the sim starts   │
 │    ▼                                                               │
 │  request log ─► local Torq server     reads every request and      │
 │    ▲            (dist/server/bun.js,   answer ► decides the result │
 │    │             SQLite, one device)                               │
 │    │ adb reverse tcp:47187                                         │
 │  ┌─┴──────────────────────────────┐                                │
 │  │ sim: the app, a sim build      │──► scrcpy: video ─► recording  │
 │  │ SERVER=http://127.0.0.1:47187  │──► adb: screenshots, logs      │
 │  └────────────────────────────────┘                                │
 └────────────────────────────────────────────────────────────────────┘
          nothing here talks to the developer's real Torq server
```

The result is read from **the app's own requests to the local server**. Every launch request carries the events the
device has queued. When an update survives its health window the device queues `applied`; when it does not, the device
goes back and queues `failed` with a reason. So the check restarts the app until one of the two arrives for R, and
never has to look inside the phone. There is one device on that server, so every event is this sim's.

With Torq SDK 0.6.0 and later, an update's first run sends its request when the window ends
(`packages/torq-native-core/js/updateStore.ts`, `run()`), so the event arrives in that same launch. An older SDK sends
it one launch later. The loop below handles both.

### Decisions

| # | Decision | Why |
|---|---|---|
| SD1 | A check always uses a local Torq server with throwaway keys, not a `preview` channel on the real server. | The real server would need the production signing key in the job, a registered build, its own build number and a lock between two checks on one channel. Its counts mix in testers' phones. Alternative A has the full comparison. |
| SD2 | The result comes from the events the app sends to the local server. Android's exit records and logs explain a result; they never decide a healthy one. | Works on every Android version, on phones, and with SDKs already in apps. The device's own state file needs a rooted image and loses the reason within seconds. |
| SD3 | A sim build is a Release APK made with an overlay that lives outside the project and replaces `dev.torq.*`. | No tracked file changes, so the framework id is computed from the same files as the store build's. S1 confirms it for each framework. |
| SD4 | Each sim build has its own signing key pair, stored beside the APK in `sim.json`. | Only that APK trusts the key. It can travel as a CI artifact. |
| SD5 | Google's emulator, pinned, downloaded by Torq from Google after the user accepts the licence. Cold boot. | Google's terms forbid redistributing it, and Google says snapshots are unreliable with software rendering. |
| SD6 | Video is scrcpy's H.264 stream (v5.1, pinned by SHA-256), sent to the page over a WebSocket and decoded by the browser's own video decoder (WebCodecs). | Works through SSH, Tailscale and HTTPS proxies with no extra relay server, and on phones. |
| SD7 | On a host, agents drive the sim with agent-device 0.22.8, pinned, in the slot. Torq adds no tap or tree commands. | It already has the screen tree, taps, text, logs and an MCP server. |
| SD8 | Torq writes its own small host instead of building on Simlock. | Alternative B. |
| SD9 | The host gives access by tokens it makes itself, over SSH. It does not use the Torq server's accounts. | It works for Cloudflare and Docker users and with no Torq server. The host then holds no Torq credential. |
| SD10 | The live page's video, the recording and the check share one encoder. | A second encoder on a machine with no GPU slows the app, and a slow app can fail a good update. |
| SD11 | The code goes into `packages/torq-cli/src/sim/`, not a new package. The host's image is a second entry built from the same folder. | It needs `childEnv`, the secret masker, session records and the builders, which live in the CLI. A package beside it would need the CLI and be needed by it. |
| SD12 | Everything stayed behind `TORQ_EXPERIMENTAL_SIM=1` until the last pull request. Done: that pull request removed the switch. | Both parts are released together. |

### Results

| Result | When | Exit code |
|---|---|---|
| `healthy` | R ran and passed its health window | 0 |
| `healthy`, with a failed extra or `--then` | R is fine; something the developer asked for on top is not | 5 |
| `rolled_back` | R ran, and Torq went back | 2 |
| `refused` | This build can't run R, and the device said so | 2 |
| `broken_before_update` | The app as built did not work, so the update can't be judged | 4 |
| `needs_store_build` | Only with `--build`: the checkout's framework id differs from that build's. No sim is started | 10 |
| `inconclusive` | Anything else. `reason` holds the cause | 3 |

A usage or tool error exits 1, as every command does. Only 0 means "go on", and the docs and the text for agents say
it that way.

Every value of `FAILURE_REASONS` (`packages/torq-protocol/src/api.ts`) maps to one result. React Native and NitroUI
may add `@<frames>` to a reason; it is cut off first and kept for the report.

| Torq's reason | Result | Why |
|---|---|---|
| `js_error`, `not_marked`, `load_error` | `rolled_back` | The update ran, and users on this build would be sent back. `not_marked` means the process died or the app hung |
| `incompatible`, `bytecode` | `refused` | The update needs something this build lacks |
| `hook_miss` | `inconclusive`, `hook_miss` | The update never ran: Torq chose it, and the app loaded its built-in code. The fault is in how Torq is set up in this build |
| `signature`, `hash`, `invalid`, `failed_before`, and any reason not in this table | `inconclusive`, `device_refused` | On a local server with a new key these mean that the transfer or Torq failed, not the update |

Causes of `inconclusive`: `no_contact` (the app never asked for updates), `phone_locked`, `slow_machine`, `not_staged`
(R was never downloaded), `timeout`, `not_in_front` (something covered the app or the screen went off), `hook_not_run`
and `hook_miss` (Torq's Android hook did not work in this app), `device_refused`, `install_failed`, `sim_died`,
`unstable` (the update failed in one run and not in another), and on a host `stopped` (the session was ended first).

What a healthy result does **not** say: that every screen works, that production's server, key and signed answers are
set up right, that the app copes with a permission the user has not given, or that a slower phone will manage the
same. The report says so in one line. It is no security result either: an update that wants to can report itself as
healthy.

### The steps of a check

1.  **Prepare.** Find or make the sim build. Build the update's JavaScript, sign it with the sim build's key, and keep
    the signed package. If `--build` was given and the framework ids differ, stop with `needs_store_build`. All heavy
    work ends here, before the sim starts, so it can't slow the app down.
2.  **Baseline.** Start the sim, or wake the phone (a locked phone stops here with `phone_locked`). Uninstall the sim
    build if it is there, and install it with every permission granted (`adb install -g`), so no permission pop-up
    covers the app. Keep the screen on, and put that setting back at the end. Start the local server with no release
    on it. Start recording. Open the app. Its first request must arrive, and the process must live for 10 seconds
    after it. The time from opening the app to the first request is `T0`.
    *   No request within 60 seconds: with the process gone, `broken_before_update`; with it alive, `inconclusive`
        (`no_contact`), with the likely causes (no `<TorqProvider>`, or an app that starts without a screen).
    *   Something else is in front (a pop-up of another app, the lock screen): `inconclusive` (`not_in_front`), with a
        screenshot.
    *   `T0` above 10 seconds: `inconclusive` (`slow_machine`). A result from this machine could blame a good update.
3.  **Publish.** Upload the signed package to the local server at 100%, on channel `torq-sim`.
4.  **Run.** At most four times: close the app (`am force-stop`), open it, and watch until one of the rows below
    happens. **Nothing else touches the sim during this step:** no input, no screenshot, no `uiautomator`, no agent.

    | Seen | Then |
    |---|---|
    | An `applied` event for R | `healthy` |
    | A `failed` event for R | The result from the table of reasons |
    | A `hook_not_run` event | `inconclusive` (`hook_not_run`) |
    | The process has been gone for 10 seconds | Next launch |
    | `W` seconds with no request, no downloaded byte and no new process, where `W` is `5 + 6 × T0`, and at least 15 | First ask Android whether the app's screen is in front and the display is on. If not, stop: `inconclusive` (`not_in_front`), with a screenshot. If it is, and no request arrived in this launch, save a screenshot and note "the app hung". Next launch |
    | 3 minutes in one launch, and `W` seconds since the last new process | Next launch, after the same question |
    | Four launches used | `inconclusive`: `not_staged` when R was never downloaded, else `timeout` |

5.  **Doubt.** The check uninstalls the app and runs steps 2 to 4 once more, in the same sim, session and recording,
    when one run is not enough to go by:
    *   **The update failed, and its own JavaScript did not throw.** An error from the update's JavaScript names
        places in its code (`js_error@<frames>`), and one is enough. An error thrown while the bundle loads names
        none, so it takes two runs. A crash, a hang, a process that Android ended, or an error from native code is
        believed only when a second run rolls back too, whatever its reason: Torq reports one and the same crash as
        `js_error` or `not_marked`, by which of them it saw first. A run that ends any other way gives `inconclusive`
        (`unstable`).
    *   **The app as built did not stay open.** A second `broken_before_update` stands.
    *   **The transfer or the install went wrong:** `install_failed`, `not_staged`, `timeout`, or `device_refused` for
        a `hash`. The second result stands.

    There are at most three runs. An app that dies once as built and fails once with the update, in either order, gets
    a third: the run in which it died never tried the update. The report says that it ran more than once, and shows
    each result.

    This matters because React Native can crash by itself when it starts. It starts the app's JavaScript while its
    image library, Fresco, is still being set up on another thread (`ReactHostImpl.kt`), and an image drawn before
    that ends the app ([react-native#59701](https://github.com/react/react-native/pull/59701), open). Spike A saw it
    twice in about 470 checks of a good update: once in the app as built, and once in the update, which was blamed for
    it.
6.  **After.** With `healthy`: take the "after" screenshot, run the `--also` checks, then `--then`. With
    `rolled_back`: take a screenshot of the app after it went back. Then keep the sim (`--keep`) or stop it. On a
    phone, uninstall the sim build and remove the `adb reverse`; a run that was killed is cleaned up at the start of
    the next.

**Why the app is never closed early.** Closing an update inside its health window makes Torq mark it `not_marked`,
exactly as a crash does. `W` is longer than the time to the first screen plus the window, by the machine's own
measure, so a `not_marked` that follows is the update's and not the check's. That is also how a hang is found: the app
is closed after `W`, and the next launch reports it.

**Why the app must be in front.** The health window is a JavaScript timer, and React Native stops JavaScript timers
while its screen is paused (`JavaTimerManager.kt`). A pop-up over the app or a dark screen would therefore look like a
hang and fail a good update. Granting permissions removes the usual pop-up; the question before every close catches
the rest.

**A NitroUI build that was already broken.** In a NitroUI app an error in the first screen leaves a blank app that
still runs and still asks for updates, so it passes step 2. When the built-in code reported a `js_error` and R then
fails with one too, the result is `broken_before_update`, and the report shows both errors. When R is healthy, it
fixed the app. React Native needs no such rule: an error that would fail an update ends the app as built too, and the
errors it goes on to report, such as a rejected promise, fail nothing.

**One check at a time on a sim Torq did not start.** `~/.torq/sim/borrowed/` holds a lock for each such phone or
emulator, and the settings the check changed, so that the next check on it, from any project, puts them back after one
that was killed. Ctrl-C counts as that: there is no clean-up of its own.

**An emulator of another container or sandbox.** One that shares the home folder shares the records of the running
emulators, but not the processes they name, which look gone from there. So a record says whose pids it holds, by the
name of its pid namespace, and a Torq in another namespace:

*   never stops that emulator, and leaves its record and folder alone. `sim list` shows it and says that whether it
    runs can't be seen from here. `sim stop <serial>` refuses and says where to stop it, and `stop local` names it and
    passes it by.
*   counts its port as taken, whether the network is shared or not. A listener shows only on a shared network, and one
    `adb` server tells emulators apart by their port alone. The cost on a network of its own is one of 16 ports.
*   removes the record and the folder, and stops nothing, once nothing wrote to either for 3 days. Android writes to
    its disk all the time, so a kept emulator stays for as long as it runs. A container that starts again has a new
    namespace, so what a killed check left in it goes after those 3 days, not at the next check.

A record of an older Torq names no namespace. On the machine itself it counts as the machine's. In a container it is
the container's when one of its two processes is found there, and foreign otherwise.

The loop needs no special case for how an app takes its updates:

| App | Launch 1 | Launch 2 | Launch 3 |
|---|---|---|---|
| Ordinary | downloads R | runs R, `applied` | |
| Ordinary, SDK before 0.6.0 | downloads R | runs R | `applied` |
| `waitOnLaunch`, or `Torq.applyUpdate()` | downloads R, restarts into it, `applied` | | |
| R crashes the process | downloads R | runs R, dies | `failed` |
| R throws, React Native | downloads R | runs R, goes back by itself, `failed` | |
| R hangs | downloads R | runs R, closed after `W` | `failed` |

Crash facts come from `adb logcat -b crash`, `dumpsys activity exit-info` (read at step 2 and compared later) and the
app's own log. A React Native rollback ends the process with `SIGKILL` on purpose (`TorqRestartActivity.kt`), so an
exit record with signal 9 alone is not a crash.

### Extras

`--also` runs extra launches after a healthy result. Each has its own line in the report. A failed one leaves the
result `healthy` and makes the exit code 5. They run in the order of this table, whatever order they were given in,
and each puts back every setting it changed, also after a failure. The local server runs again before the next.

| Name | What it does | On a phone |
|---|---|---|
| `safety-net` | Publishes a second package, R with a line that throws when it loads, and checks that the app goes back to R by itself. It proves that Torq's rollback works in *this* app. Step 1 builds both packages | Yes |
| `looks` | Opens the app in dark mode, with large text and in landscape, with a screenshot of each. It must stay up for 5 seconds each time | Refused |
| `offline` | Turns on airplane mode, stops the local server and opens the app. It must stay up for 10 seconds | Refused |

`offline` and `looks` change the settings of the whole device, so they are for emulators only.

`--then "<command>"` runs a command of the developer's on the machine it was typed on, after a healthy result, with
`ANDROID_SERIAL` and `TORQ_SIM_RESULT` (the path of `result.json`) set and every other `TORQ_*` variable removed. Its
exit code is reported as `then`; anything but 0 makes the exit code 5. It is refused with `--host`: the sim is not
reachable from here, and a host must not run commands it is sent. An agent uses `--keep` there.

`--keep` leaves the sim running after the result. Locally it prints the serial; an agent uses it with any tool that
speaks `adb`, and `torq sim stop local` ends it. The local server is stopped by then: the update is already on the
sim. On a host the session stays open and has a live page. `--keep` is refused in GitHub Actions; `--then` covers
that.

### The sim build

`torq sim build` makes `.torq/sim/builds/<framework id, 12 characters>-<abi>/` with `app.apk` and `sim.json`. It needs
a JDK, the Android SDK and Gradle, as any Android build does. It first runs the project steps `torq build` runs
(`prepareProject` in `ship/project.ts`: `expo prebuild` for Expo, `nitro-ui prepare` for NitroUI), which may rewrite
files those tools generate. Torq itself changes no project file. Then it runs `:app:assembleRelease` with an init
script that:

*   adds an overlay manifest from the build's temporary folder with `variant.sources.manifests.addStaticManifestFile`,
    which has the highest priority in Android Gradle Plugin 8.7 to 9.2. It sets `dev.torq.SERVER`
    (`http://127.0.0.1:47187`), `CHANNEL` (`torq-sim`), `PUBLIC_KEYS` (the new key), `SIGNED_ANSWERS` (`false`,
    written out, so the app's own `true` does not survive the merge), and adds `dev.torq.SIM` = `true`;
*   adds one network security config that lets the app talk to `127.0.0.1` without HTTPS. It is a copy of the app's
    own config (`res/xml/…`, named in the app's main manifest) with one more `<domain-config>`, or a config with only
    that entry when the app has none. An app that allows clear text everywhere keeps doing so. Any other clear text
    the store build would refuse is refused here too;
*   signs with the first of: the keystore named in torq.json's `sim.keystore`; the project's own
    `android/app/debug.keystore`; a key made in the temporary folder. A fixed key matters for apps whose Google
    sign-in or map key is tied to the signing certificate. The upload key is never used;
*   builds one ABI, `x86_64` by default or `--abi arm64-v8a` for a phone, with `-PreactNativeArchitectures` or
    `-PnitroUIAbis`. With `--serial`, `torq sim check` asks the sim which one it needs. A build for another ABI is a
    usage error that names both.

A config edited by hand in the project would not do: for React Native it is part of the fingerprint, so it would
change the framework id and cut the app off from its own store build.

**Signed answers are off** in a sim build. The check that a build makes of them is native code in the APK
(`TorqStore.kt`), which an update can't change, so leaving it on would mostly test the store build's setup. The
report's line of limits names it.

The application id, version and build number stay as in the project.

`sim.json`: `{ v: 1, appId, applicationId, framework, frameworkId, abi, apkSha256, commit, dirty, codeSha256,
versionName, versionCode, publicKey, privateKey, madeAt, torqVersion }`. `privateKey` is masked in every output. After
the build Torq reads the APK back with `readArtifact`, which gains `sim`, `server` and `publicKeys`, and refuses one
whose values are not the ones it asked for. For React Native it also compares the framework id in the APK. A NitroUI
APK holds no id; there `proveArtifact` (`commands/binaries.ts`) compares the embedded bundle with the checkout's, as
registering does.

**A custom keystore.** `"sim": { "keystore": "…", "alias": "…" }` in torq.json, with the passwords in
`TORQ_SIM_STORE_PASSWORD` and `TORQ_SIM_KEY_PASSWORD`. They reach only Gradle, as project properties, the way
`gradleEnvironment` passes the upload key's. A debug keystore uses Android's published defaults.

**Reuse.** A sim build stays valid until the framework id changes, so an app needs a new one only when its native code
changes. `torq sim check` picks the folder that matches the checkout's framework id, else builds. An older sim build
is the better test: its built-in code is older than the update, as on users' phones. When both come from the same
commit the report says that the build already contained this code.

**Not for users.** `torq binaries register`, `torq submit upload` and `torq build` refuse an artifact that has
`dev.torq.SIM`. Another upload tool would not notice.

### The signed package

Publishing already consists of separate functions: `buildBundle` and `buildRnBundle`, `collectRnAssets` and
`collectNitroAssets`, `releaseManifest`, `signManifest`, `uploadAssets` and `AdminApi.createRelease`. A check calls
the same functions with the sim build's values and none of `publish`'s console reads, ramps or refusals. It makes the
update's source map too, which stays on the machine that builds: the app names an error by places in the compiled code,
and the CLI says in the result which file and line they are.
PR 1 exports the ones that are private today. The package:

```ts
interface SignedPackage {
  platform: 'android'
  releaseId: string
  manifest: string              // canonical text
  signature: string
  bytecode: Uint8Array
  assets: CollectedAssets | null
  frameworkId: string
  codeSha256: string
  assetsSha256: string | null
}
```

The project's torq.json gives `appId`, `framework`, `nativeSalt` and `bundle`, because they change the bundle or its
id. `server`, `console`, `channel`, `signedAnswers` and the keys come from the sim build. `torq publish` keeps its
behaviour.

A NitroUI app that publishes with `--no-assets` checks with `--no-assets` too; without it, a check lists the app's
fonts, as `publish` does.

### The local server

The CLI already ships the Docker server as `dist/server/bun.js`, and `torq move` already starts it in-process
(`commands/move-server.ts`). A check calls the same `start(config)` with `publicUrl: 'http://127.0.0.1:47187'`,
`hostname: '127.0.0.1'`, `port: 0`, `trustProxy: false`, `dev: false`, a data folder in the check's temporary folder,
a random admin token, auth secret and server key (in slot A), `timer: false`, a `log` that keeps the lines for a tool
error, and the CLI's own `migrationsDir` and `consoleDir`. One `Bun.serve` on `127.0.0.1` stands in front, passes each
request to `handle()`, and writes it and its answer to the **request log**: launch bodies, downloads, byte counts and
times. `adb reverse tcp:47187 tcp:<its port>` makes it reachable as `http://127.0.0.1:47187` on the sim. On a phone
this runs over the USB cable.

### Evidence

`--out <dir>` (default `.torq/sim/runs/<id>/`) gets:

| File | Content |
|---|---|
| `result.json` | The object `--json` prints |
| `report.html` | One file that opens offline: result, reason, timeline, video, screenshots, log lines |
| `summary.md` | The same in Markdown. In GitHub Actions it is also added to the job summary |
| `video.mp4` | The whole check, unless `--no-video`. Fragmented MP4, so a killed run keeps what it had |
| `shots/*.png` | `baseline`, then `after-update`, `rolled-back` or `hung`, and one per look |
| `app.log`, `crash.txt` | The app's own log lines (by its uid) and Android's crash record, masked |

```ts
interface SimResult {
  v: 1
  id: string
  appId: string
  result: 'healthy' | 'rolled_back' | 'refused' | 'broken_before_update' | 'needs_store_build' | 'inconclusive'
  exitCode: 0 | 2 | 3 | 4 | 5 | 10
  reason: string | null           // Torq's failure reason, or the cause of an inconclusive result; null when healthy
  explanation: string             // one plain sentence
  nativeCode: 'same' | 'changed' | 'unknown'  // as --build; differs from --build; --build was not given
  attempts: { result: string; reason: string | null }[]  // one to three, see "Doubt"; empty when no sim started
  update: { commit: string | null; dirty: boolean; codeSha256: string; assetsSha256: string | null; frameworkId: string }
  build: { commit: string | null; codeSha256: string; frameworkId: string; abi: string; apkSha256: string; versionName: string; versionCode: number }
  sim: { kind: 'emulator' | 'phone'; api: number; abi: string; image: string | null; emulator: string | null } | null
  timings: { bootMs: number | null; firstContactMs: number | null; downloadMs: number | null; healthyMs: number | null }
  steps: { at: number; what: string; detail: string | null }[]
  extras: { name: string; passed: boolean; detail: string | null }[]
  then: { command: string; exitCode: number | null } | null  // null while it runs
  files: string[]
  session: { host: string; id: string; watchUrl: string | null } | null  // the link ends with the session
  startedAt: string
  finishedAt: string
}

interface SimError { v: 1; error: { message: string } }
```

While a check runs, `result.json` holds a `SimError` that says it did not finish, so a killed one can't look like a
pass. While `--then` runs, `then.exitCode` is null and `exitCode` is 5.

`sim` is null for `needs_store_build`, and on a host when the session ended before the check had a result. With
`--json`, a check prints a `SimResult` for every result and a `SimError` when it fails after its options were read. A
mistyped option prints text, as everywhere in the CLI.

Video, screenshots and logs can hold private data, so they stay on the machine that ran the check. Nothing goes to the
developer's Torq server. Logs are limited to the app's own lines and pass through the CLI's masker (`ship/redact.ts`),
extended for bearer tokens and `torq_pat_` and `torq_svc_` values. Video can't be masked; the docs say to use test
accounts.

### Publishing what passed

Each publish puts a new random release id into the bytecode, so two publishes of the same code never have the same
bundle hash. Torq therefore records a **code hash**: the SHA-256 of the app's JavaScript before the release id line is
added (`split.app` in `buildBundle`, `bundle.code` in `buildRnBundle`).

`torq publish --require-check <result.json>` refuses unless the file has `v: 1`, `exitCodeOf(result)` (the function
that sets the check's exit code) gives 0, and the app id, `codeSha256`, `assetsSha256` and `frameworkId` of the
Android build it is about to publish are equal. The refusal names each difference.

| With | It does |
|---|---|
| `--platform all` | Checks Android, and prints that iOS was not checked |
| `--platform ios` | Refuses: a check covers Android only |
| `--force` | Still refuses. `--force` is about builds Torq does not know; leave the option out to publish unchecked |
| `--check`, `--dry-run` | Is a usage error: neither publishes |
| `--no-assets` | Works, when the check had it too |
| `--stopped`, `--rollout`, `--ramp` | Works as without it |

It is a guard against mistakes, not a security boundary: someone who can publish can also edit the file.

### Live sims: the host

This section fixes what the host is, whom it trusts and what it promises. [sim-host.md](sim-host.md) adds the rest:
message formats, database tables, every request and response, encoder settings, the page's layout and mock-ups, the
exact firewall rules and the file list of each pull request. The host is not built before the owner approves it (A4).

```text
   browser (watch / control)        agent (agent-device, MCP)       torq sim check --host
            │  WebSocket + HTTPS            │                               │
            └───────────────┬───────────────┴───────────────┬───────────────┘
                     ssh -L │ Tailscale Serve │ Caddy + domain
                            ▼
 host ┌──────────────────────────────────────────────────────────────┐
      │ gate   127.0.0.1:7788                                        │
      │   tokens, links, who is in control, relay, recorder, evidence│
      │        │ private Docker network, one secret per slot         │
      │   ┌────┴─────────────┐   ┌──────────────────┐                │
      │   │ slot sim-1       │   │ slot sim-2       │  /dev/kvm only │
      │   │ user A: emulator │   │ …                │  no privileges │
      │   │ user B: check,   │   │                  │  own data      │
      │   │  adb, local      │   │                  │  volume, wiped │
      │   │  server, agent-  │   │                  │  before every  │
      │   │  device          │   │                  │  boot          │
      │   └──────────────────┘   └──────────────────┘                │
      │ volumes: sdk (read-only in slots), evidence (gate only)      │
      └──────────────────────────────────────────────────────────────┘
```

One image, `torq-sim`, runs as either the gate or a slot.

**Setting one up**, on a Linux machine with KVM and Docker:

1.  `torq sim-host init` on the developer's machine writes `.torq/sim-host/` (compose file, `.env`) and prints the
    next two commands.
2.  Copy the folder to the server, as `torq deploy` does for Docker.
3.  On the server, `docker compose run --rm sdk` shows Google's licence, asks, and downloads the emulator. `docker
    compose up -d` starts the gate and the slots.
4.  `torq sim-host add vps user@server` on the developer's machine makes a token over SSH and saves it. It takes the
    folder on the server as `--dir`, with the same default as `torq deploy`.
5.  `torq sim doctor --host vps`, then `torq sim check --host vps --keep`.

An agent elsewhere gets its own token: `torq sim-host token vps --agent` prints one, and `torq sim-host add vps
https://sims.example.com` on the agent's machine asks for it at a hidden prompt, or reads `TORQ_SIM_TOKEN`.

**A check on a host.** The CLI builds the APK and the signed package on the developer's machine, uploads both, and
sends one request that starts the check. The slot runs the same code as a local check. The signing key never leaves
the developer's machine, and the slot's local server is reachable only from inside the slot.

**Life of a slot.** The container starts, wipes its data volume, sets its firewall, drops its privileges, boots an
emulator as soon as the gate has connected to it, and reports `ready`. If the wipe or the firewall fails it exits and
never reports ready. When a session ends the container exits and Docker starts it again. Docker keeps a restarted
container's files, so the slot's root is read-only, `/tmp` is in memory, and everything a session writes (the
emulator's data, the APK, the local server) is on that one volume.

**Session states:** `starting` → `checking` (nobody can touch the sim) → `open` (controller: nobody, the agent, or one
person) → `ended`. A session ends after 30 minutes without a viewer or a command, or after 2 hours. Both are settings.
A claim waits for a sim that is still starting. A new check ends the open session that the same token left, unless a
person drives. When somebody else's session has the sim, the claim is refused with the time that session ends at the
latest; `--wait <minutes>` tries again.

**One sim for each host**, in the first release. A booting emulator can slow the one beside it, and a slow sim can
fail a good update. S11, which measures that, needs a bigger machine than spike B had. A host with several sims
follows once it has passed. The slot is tied to 4 CPUs.

**Losing a piece.** The gate records video and logs as they arrive, so evidence survives a slot that dies. An emulator
that dies during a check gives `inconclusive` (`sim_died`); it is never restarted under the same session. A gate
restart ends open sessions and keeps evidence. `torq sim list` shows open sessions, to look at before an upgrade.

#### Access

*   **SSH, the default.** Every command opens `ssh -N -L` to the gate. `open`, `agent` and `check --keep` leave one
    tunnel behind, which ends with the sessions that need it. No port is open. The token is in `.torq/sim/hosts.json`
    (mode 0600, git-ignored).
*   **HTTPS.** `--domain sims.example.com` adds Caddy to the compose file. `--origin <url>` is for a server that
    already has a proxy (Traefik, Dokploy, Tailscale Serve). It is needed for links other people open. The docs do not
    describe a public Cloudflare Tunnel: Cloudflare's terms restrict video on it below the Enterprise plan.

**Tokens** for people and agents are made only on the host, over SSH, never over HTTP. Each has a name and an expiry
(90 days by default), and is stored as a hash. There are two kinds:

| | `person` | `agent` |
|---|---|---|
| Start a session, run a check | Yes | Yes |
| See and use sessions | All | Only those it started |
| Make a watch link | Yes | Yes, for its own sessions |
| Take over from the agent, open the page with control | Yes | No |
| Delete evidence | Yes | No |

An agent that was talked into something can therefore not pose as a person, touch another session or remove its
traces.

**Links only watch.** `torq sim share` and `--keep` print one. Several people can open it until the session ends,
`--for` passes (24 hours at most) or it is revoked. A watcher sees the screen, the timeline and the result, not the
log. The one exception is `torq sim open`, which gives the person who ran it a link that works once, within 10
minutes, and opens the page with control, on a phone too. The secret is in the part of the address after `#`, which
browsers do not send. The page posts it once, removes it from the address bar, and gets an HttpOnly, SameSite=Strict
cookie for that session. The person's cookie can open the report for 24 hours after the end.

The gate checks `Host` and `Origin` on every request and at every WebSocket upgrade, on localhost too. It drops and
logs input from a watcher.

#### Who is in control

The gate holds one value per session: nobody, the agent, or one person. It alone decides; no other part is asked.

*   An agent gets control by sending a command that changes something while nobody holds it.
*   A person presses **Take over**. From then on the gate refuses the agent's changing commands with agent-device's
    own code `DEVICE_IN_USE` and `person_in_control` in the message. Reads still work. A command that is already
    running gets 5 seconds to finish, then agent-device is ended, and reads stop too until the person hands back. The
    person has control only once nothing of the agent's is running, and the page says "Stopping the agent" until then.
*   **Hand back**, closing the page for 10 to 15 seconds, or 2 minutes without input gives control back.
*   Another person who presses **Take over** is told "Someone else is driving".
*   During a check nobody has control, and the page says "Checking. The sim is locked until the update has a result."

#### The live page

The host serves the page itself, from its own address. It is built from `packages/torq-dashboard`, with a second Vite
entry, so it uses the console's tokens, fonts, logo and components and adds nothing to the console's own files.

*   **The sim** stands on the page's background at its real shape, as large as fits. A tap shows as a ring where it
    landed, in blue for the agent and in ink for a person, for viewers too.
*   **The tape** is a strip along the bottom that is both the recording and the log. Torq's steps (installed,
    downloaded, first run, 5-second window, healthy), each agent action and each take-over appear on it as they
    happen. When the session ends its links end, and people with a token get the report, where a click on a mark plays
    that moment.
*   **The side panel** has the update (the result, what is running, the timings) and, for people with a token, the
    app's log with a filter. The person in control also gets home, back, rotate, dark mode, text size and network
    (normal, offline).
*   **The control bar** says who is in control in words ("Agent is driving", "You are driving", "Watching") and holds
    **Take over**, screenshot, share and stop.
*   **On a phone** the sim fills the width, the tape stays at the bottom, and the panel is a sheet.
*   **States:** sim starting, checking, live, connection lost, sim ended, link ended, and a browser that can't decode
    the video, which shows one screenshot a second instead.
*   Every control works from the keyboard and has a label and a visible focus. Reduced motion is respected.

#### Agents

`torq sim agent <session>` prints, and with `--json` returns, what an agent needs: the address, a token for that
session only (the gate makes it for whoever may use the session, and it ends with the session), the pinned
agent-device version, and ready commands and MCP configuration. The gate passes agent-device's requests to the slot
and puts one mark on the tape for each. agent-device starts only after the check has a result, because it installs
helper apps on the sim.

The docs give a short text to paste into an agent's instructions: run `torq sim check --json`, what each result means,
publish only after exit code 0, and send the report and the watch link.

#### Keeping a hostile app in

A sim runs code from pull requests and from agents. The host's rules:

*   **A separate machine.** The host does not belong on the machine that runs the Torq server, its database or
    anything else that matters. `torq sim-host init` says so, and the docs do.
*   **The slot** gets only `/dev/kvm`: no `privileged`, no Docker socket, no host network, no published port, and
    limits on memory, CPU and processes. The size of the emulator's data partition, which Torq writes in the
    emulator's own configuration, limits disk. The container may change the firewall and switch users only while its
    start script runs; then everything runs as two ordinary users with no capabilities and `no-new-privileges`.
*   **The network.** Inside the emulator `10.0.2.2` means the container's own loopback, so rules on the Docker network
    are not enough. The firewall blocks the emulator's user from loopback, private, shared, link-local and cloud
    metadata addresses, from the gate, and from all of IPv6. For IPv4 they are the ranges the server's own guard
    refuses (`packages/torq-server/src/adapters/guard.ts`), and a test checks that both agree. The internet stays
    reachable, because most apps need their backend. The emulator gets a public DNS server (`-dns-server`, a setting),
    since Docker's own is on a blocked address.
*   **`adb`** listens on a socket file only its own user can open, not on a port. The emulator starts with no `-grpc`
    flag, so its control service stays on loopback with its token check.
*   **The gate** holds token hashes, the slots' secrets and evidence. It holds no Torq credential, no store credential
    and no GitHub token.
*   **Evidence** is deleted after 7 days, or when it passes 10 GB in all, oldest first. A session that reaches 2 GB
    ends. `torq sim stop --delete` removes it at once. Text typed by a person or an agent is recorded as "typed 8
    characters". The page and the report show a "Recording" sign.
*   **On the developer's own machine** none of this containment exists. `torq sim check` without a host says once that
    the app can reach services on this machine, and that builds from strangers belong on a host or a CI runner.

### The emulator

`torq sim setup` downloads three packages from `dl.google.com` into `~/.torq/sim/sdk/`, after showing Google's licence
and asking, or with `--accept-android-licenses`. Versions and SHA-256 hashes are in one file: emulator 37.3.10,
platform-tools 37.0.3 and one x86_64 system image for API 35. It writes the emulator's two configuration files itself.
Google now marks `sdkmanager` and `avdmanager` as deprecated, and its new CLI does not document the options a check
needs.

*   **Two images of the same Android version:** `google_apis` (1.7 GB to download, 3.8 GB on disk) has Google Play
    services and is the default. `--image plain` (0.8 GB, 1.8 GB on disk) has none; it is for CI, where the disk is 14
    GB. A check uses the one that is installed, and `google_apis` when both are.
*   **Start:** no window, sound, boot animation, snapshot or metrics; `-accel on -gpu software -memory 4096 -cores 2`;
    its own port and a new data folder. S2 confirms the renderer. A sim host's slot draws in another way
    (sim-host.md, "Drawing").
*   **Needs:** x86_64 Linux, readable `/dev/kvm`, 4 vCPU, 8 GB of memory and 12 GB of free disk for one sim. `torq sim
    doctor` checks each and says how to fix it, before anything is downloaded. It says plainly when a server can't do
    it (no nested virtualization, as on Hetzner Cloud and Hostinger).
*   A private repository's GitHub runner has 2 vCPU and 8 GB. S4 decides whether that is supported.
*   On macOS Torq does not start an emulator; it uses one that is running, or a phone, through `--serial`.

GitHub's terms ban "use as a remote desktop or to provision remote desktop services headless or otherwise", with their
runners or your own. A scripted check of the repository's own app looks allowed to us; that is our reading, not
GitHub's statement. Live viewing is not allowed. So `torq sim open`, `--keep` and `--host` refuse to run when
`GITHUB_ACTIONS` is set.

### Commands

| Command | What it does |
|---|---|
| `torq sim doctor [--host <name>]` | Checks this machine or a host |
| `torq sim setup [--image google_apis\|plain] [--accept-android-licenses]` | Downloads the emulator and one image |
| `torq sim build [--abi x86_64\|arm64-v8a] [--out <dir>] [--key-only]` | Makes a sim build, or says that a matching one exists. `--key-only` prints the cache key `<framework id>-<abi>` and builds nothing |
| `torq sim check [--build <dir>] [--serial <id> \| --host <name>] [--also <list>] [--then <command>] [--keep] [--wait <min>] [--out <dir>] [--no-video] [--no-assets] [--replace-app] [--json]` | Runs the check. `--then` is not for `--host`, and `--no-assets` is for NitroUI |
| `torq sim list` | Open sims and sessions, here and on the hosts this checkout knows |
| `torq sim stop <session \| local> [--delete] [--force]` | Ends one, and with `--delete` removes its evidence. `--force` also while another person drives |
| `torq sim files <session> [--out <dir>]` | Downloads a session's evidence |
| `torq sim open <host>/<session>`, or `--host <name> [--build <dir>]` | Opens the live page with control, on an open session or a new one |
| `torq sim share <session> [--for <time>] [--revoke]` | A watch link; `--revoke` ends all of the session's links |
| `torq sim agent <session> [--json]` | How an agent connects |
| `torq sim-host init [--domain <name> \| --origin <url>] [--out <dir>]` | Writes the host's folder |
| `torq sim-host add <name> <ssh target \| https url> [--dir <folder>]`, `remove`, `list` | Hosts this checkout knows |
| `torq sim-host token <name> [--agent] [--expires <days>] [--list] [--revoke <token name>]` | Makes, lists or ends tokens, over SSH |
| `torq publish --require-check <result.json>` | See "Publishing what passed" |

`torq.json` gains an optional block: `"sim": { "keystore": "…", "alias": "…" }`.

### GitHub Actions example

```yaml
name: update check
on:
  pull_request:
  push: { branches: [main] }       # keeps a sim build in main's cache, which pull requests can read
permissions: { contents: read }
concurrency: { group: "sim-${{ github.ref }}", cancel-in-progress: true }
jobs:
  sim:
    runs-on: ubuntu-24.04          # pinned: a changed runner image made emulators slow in July 2026
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@<sha>
      - uses: oven-sh/setup-bun@<sha>
      - uses: actions/setup-java@<sha>
        with: { distribution: temurin, java-version: "17" }
      - run: bun install --frozen-lockfile
      - id: key
        run: echo "key=$(bunx torq sim build --key-only)" >> "$GITHUB_OUTPUT"
      - id: cache
        uses: actions/cache/restore@<sha>
        with: { path: .torq/sim/builds, key: "sim-${{ steps.key.outputs.key }}" }
      - if: steps.cache.outputs.cache-hit != 'true'
        run: bunx torq sim build
      - if: steps.cache.outputs.cache-hit != 'true'
        uses: actions/cache/save@<sha>     # before the check, so a bad update does not lose the build
        with: { path: .torq/sim/builds, key: "sim-${{ steps.key.outputs.key }}" }
      - if: github.event_name == 'pull_request'
        name: Let the runner use KVM
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm
      - if: github.event_name == 'pull_request'
        run: bunx torq sim setup --image plain --accept-android-licenses
      - if: github.event_name == 'pull_request'
        run: bunx torq sim check --out check
      - if: always() && github.event_name == 'pull_request'
        uses: actions/upload-artifact@<sha>
        with: { name: update-check, path: check, retention-days: 7 }
```

It uses `pull_request`, never `pull_request_target`, and has no secret. The job fails on every result but `healthy`.
An `inconclusive` one also fails it: it is rare after the repeat in step 5, and a check that could not decide has not
passed. The docs show the one-line change that turns exit code 3 into a warning. For CUJ 7 the docs add `torq sim
build --abi arm64-v8a` and an upload step.

### Spikes

A branch that is not merged, `spike/sims`. The results go into this document.

**Spike A**, before PR 2. It runs in GitHub Actions, with `scripts/pack-smoke.ts` for the versions in S1 (it gains
`--abi`) and `scripts/rn-device-proof.ts --platform android --abi x86_64` and one NitroUI app for the rest.

| # | Question | Passes when | If not |
|---|---|---|---|
| S1 | Does the overlay change `dev.torq.*` and the network config on NitroUI 0.3, React Native 0.88 and 0.89, Expo 58 and 59, with an equal framework id and no change to the git tree by Torq? Does it hold for an app with its own network config? | All six | A `MERGED_MANIFEST` transform; for the config, `usesCleartextTraffic="true"` and a clear stop for apps that have their own |
| S2 | Do NitroUI and React Native apps run on the x86_64 emulator with `-gpu software`, and does all of it fit GitHub's 14 GB disk? | Both draw and stay up; it fits | Try `swiftshader` and `lavapipe`; free disk by removing preinstalled software |
| S3 | Does the loop in step 4 give the expected result for B1 to B6, a `waitOnLaunch` app, an app on Torq SDK 0.5, and an app that a pop-up covers? | 20 of 20 each | Read the device's state file on emulator images that allow root |
| S4 | How often does a good update not come out `healthy`, on 4 vCPU/16 GB and 2 vCPU/8 GB, with and without recording? How long do boot and check take? | Goal 2 with recording, and 90 seconds | 10 frames a second; then no video during step 4; then say 2 vCPU is not supported |
| S5 | Does the emulator run with configuration files written by Torq and no `avdmanager`? | It boots | Download a JDK and `avdmanager` too |
| S6 | Are two builds of one commit in two folders and on two machines equal by code hash? | Equal for all three frameworks | `--require-check` compares within one machine only, and says so |

**What spike A found** (2026-12-22, on GitHub's `ubuntu-24.04` machines, 4 vCPU and 16 GB):

| # | Result |
|---|---|
| S1 | Passed for all six, and for an app with its own network config. The framework id is equal with and without the overlay, and the git tree stays clean |
| S2 | Passed. Both draw and stay up with `-gpu software`. The SDK takes 2.6 GB with the image without Play services, and more than 80 GB of disk is free after the builds. The emulator needs no extra system library |
| S3 | Every bad update B1 to B6 was caught: of 260 checks none said `healthy`, and 259 gave the expected result. The other one met React Native's own crash (step 5) in the app as built. `waitOnLaunch`, SDK 0.5 and a covered app gave theirs every time. A covered NitroUI app is `healthy`, because its timers go on |
| S4 | 4 vCPU: `healthy` 200 of 200 without video and 199 of 200 with it. 2 vCPU: 49 of 50. With Play services and video: 10 of 10. Both others were React Native's own crash; one of them was called `rolled_back`, which led to the rule "failed in two runs". Boot takes 21 to 30 s and a check 34 to 64 s. 2 vCPU is supported |
| S5 | Passed: it boots with the two files Torq writes |
| S6 | Equal in two folders for all three frameworks. Four GitHub machines gave one hash and one framework id each for React Native 0.89 and NitroUI; Expo was not compared across machines |

**Goal 2's numbers**, with the finished `torq sim check` (`sim-repeat.yml`, 2026-12-22, 4 vCPU, with video): a good
update was `healthy` 200 times out of 200, and each of B1 to B6 and O1 gave its expected result 20 times out of 20 on
each framework that ran it, 220 in all. With the start of the emulator and the build of the update, a check of a good
update took 38 to 94 s, and one of an update that has to fail twice 85 to 161 s.

**Spike B**, before `sim-host.md`, on the machine in Q2.

| # | Question | Passes when | If not |
|---|---|---|---|
| S7 | Does the emulator run in a container with only `/dev/kvm`, as an ordinary user, on a read-only root? After a session that wrote files and installed an app, does the next one find anything? | It boots; nothing is found | List what it needs and add only that; a small service on the host that recreates containers |
| S8 | With the firewall on, what can an app in the emulator reach: the slot's own ports, the Docker gateway, another slot, a private address, `169.254.169.254`, IPv6? | Nothing on the list; `adb reverse` works; a public host name loads | An extra network namespace for the emulator |
| S9 | Does scrcpy stream while agent-device drives, and does take-over stop a long scroll and a text entry that are already running? | Both | Drive through scrcpy's own input |
| S10 | Tap to picture through SSH and HTTPS, and CPU with 0, 1 and 5 viewers? | Under 300 ms on a 50 ms connection | Lower size and frame rate |
| S11 | Is a good update still `healthy` while a second slot boots and a third is being driven? | 50 of 50 | One slot per 6 CPUs; no boot during a whole check |

**What spike B found** (2026-12-22, on GitHub's `ubuntu-24.04` machines, 4 vCPU and 16 GB, instead of Q2's machine;
nothing was served outside the machine that ran it):

| # | Result |
|---|---|
| S7 | Passed. The emulator boots in 36 to 45 s as an ordinary user with no capability, now or later, on a read-only root. The next session, in the same container started again, finds no file, app or key of the last. It needs four small libraries from the image, and 4.3 GB of the slot's 6 GB. An emulator that finds `adb` in its SDK folder starts an `adb` server with a port, so it gets a folder without one |
| S8 | Passed. Without the firewall, the app in the emulator reached the slot's own ports, another container, the Docker gateway, the machine, cloud metadata and IPv6. With it, none of them, while a public name loads and `adb reverse` works. The slot's own user, `box`, reaches its own server and nothing else: no public address, not the machine, and it can't look up a name. Any other user reaches nothing. Without the right to set a firewall the slot ends and never says ready. Azure's service at `168.63.129.16` has a public address, so it stays reachable unless it is named |
| S9 | Passed with a change. scrcpy streams while agent-device drives. Ending only the agent's request does not stop what it started: a scroll went on for 9 s, and typing for more than 12. Ending agent-device's program stopped both within 0.3 s, and the agent could go on 2 to 3 s after it was started again |
| S10 | Passed with a simulated 50 ms connection of 20 Mbit/s, 60 taps each: through SSH half of the taps showed within 184 ms and the slowest after 253 ms; through HTTPS 175 and 223 ms; without the delay 134 ms, and 1 of 60 took longer than 300 ms. A new viewer saw a picture after 175 to 248 ms. The gate took under 1% of one CPU with 0, 1 and 5 viewers, and a viewer 2 to 3 Mbit/s. A still screen costs 8% of one CPU. One that always moves takes all four CPUs, with or without a stream, and 18 pictures a second reach the viewer. Not tried: a real connection, Safari, a phone |
| S11 | Not run: three sims need 12 CPUs. The first release has one sim for each host |

## Alternatives Considered

### Alternative A: Check through a `preview` channel on the real Torq server

*   **Pros**: also proves the real server, its address and the real key. Testers can get the same release.
*   **Cons**: the job needs the production signing key and a token that can publish to production (tokens have no
    channel limit). Fork pull requests can't run it. Every sim build needs registering before each publish, and its
    own build number. Two checks on one channel get each other's release. The result needs a rooted image, because the
    server's counts mix every phone on the channel.
*   **Reason for Rejection**: it costs users more and proves little more about the update.

### Alternative B: Build the host on Simlock

*   **Pros**: MIT; leases, queue, reset, tokens and workers behind a gateway already exist; its API can stream and
    take input.
*   **Cons**: its console has no live screen or input, and the requests for that were closed as not planned
    ([#156](https://github.com/callstackincubator/simlock/issues/156),
    [#160](https://github.com/callstackincubator/simlock/issues/160)). It has no link for one session only. It
    restarts a crashed device under the same lease, which would hide the crash a check looks for. Its CI never runs an
    emulator on Linux. An open report has leases ending 15 to 25 seconds after they start
    ([#2686](https://github.com/callstackincubator/simlock/issues/2686)). It adds Node 22 and a second protocol.
*   **Reason for Rejection**: what Torq needs most (the check's quiet step, one link per session, take-over from the
    page) is what it lacks. A sim leased from Simlock still works with `--serial`. Worth another look if a host must
    manage many machines.

### Alternative C: Run serve-emu or Expo's Device Hub behind the gate

*   **Pros**: far less video code. serve-emu's scrcpy client alone is 1,805 lines.
*   **Cons**: neither has a watch-only mode, serve-emu has no scroll and can't be imported as a library, Device Hub is
    a 40 MB package, and both offer routes that would have to be blocked (install, app data).
*   **Reason for Rejection**: watch-only, take-over and one shared recording are the core of the page. Torq reads
    scrcpy's packets with code of its own, written from scrcpy's documents.

### Alternative D: WebRTC

*   **Pros**: lower delay on poor networks; the emulator has a built-in service.
*   **Cons**: its video travels over UDP, which SSH, Tailscale Serve and Caddy don't carry, so it needs a relay
    server. The emulator's service doesn't exist on phones.
*   **Reason for Rejection**: access through one HTTPS or SSH connection matters more here.

### Alternative E: apksim, or Android in a container (redroid)

*   **Pros**: no KVM, so any cheap server works; apksim starts in under a second.
*   **Cons**: apksim 0.101.0 crashed on a NitroUI app in both runs we made on 2026-12-22, and an open issue says that
    React Native's `setTimeout`, which the health window uses, stalls in it
    ([#1055](https://github.com/aglose/apksim/issues/1055)). redroid needs a privileged container, which gives an app
    from a pull request a way to the host.
*   **Reason for Rejection**: a check on something that behaves unlike a phone can give wrong results. apksim is worth
    testing again when a Torq app runs on it; it would then be used through `adb` like any other sim.

### Alternative F: Read the result from the app's private state file

*   **Pros**: the most detailed source; answers a second sooner.
*   **Cons**: needs `adb root`, so no phones and no Play Store images. The failure reason is deleted once the app
    reports it. The file also holds an install secret.
*   **Reason for Rejection**: the requests say the same thing on every device. It stays the fallback for S3.

### Alternative G: Accounts from the Torq console for the live page

*   **Pros**: one sign-in; removing a member ends their access.
*   **Cons**: a new key on the server, a migration, routes, console screens and a revocation loop, and nothing for
    people whose agent only needs a token.
*   **Reason for Rejection**: SSH and expiring tokens answer "who is this" for a first release. See Future
    Improvements.

### Alternative H: Ship the check first and the live page later

*   **Pros**: a smaller first release that is out sooner. Three reviewers of an earlier outline advised it.
*   **Cons**: a check needs KVM, a phone or CI. Live sims are what serve a developer who has none of them at hand and
    wants to see and touch the app.
*   **Reason for Rejection**: that developer is one of the two groups this feature is for. The cost is a larger first
    release. The build order limits it: PRs 1 to 6 work without the host.

### Alternative I: Publish the exact bytes that were checked

*   **Pros**: no code hash and no need for two builds of one commit to be equal. `publish` would sign the checked
    bytecode with the production key.
*   **Cons**: the production key would sign code from a CI artifact that the person publishing did not build. An
    artifact from a fork's pull request could then reach users.
*   **Reason for Rejection**: comparing a code hash keeps the rule that you publish what you built. If S6 shows that
    builds differ between machines, this is the next thing to design, with rules for where an artifact may come from.

### Alternative J: One package of its own for the sim code

*   **Pros**: a clear boundary; the CLI's folder does not grow.
*   **Cons**: it needs `childEnv`, the masker, session records and the builders from the CLI, and the CLI needs it,
    which `tsc -b` refuses. Breaking the circle moves six files into `torq-protocol`, which is about the wire format.
*   **Reason for Rejection**: a folder does the job. It can be split later.

## Risks & Mitigations

| Risk | Mitigation |
|---|---|
| A slow machine fails a good update, and people stop trusting the check | The app is never closed inside its window, by the machine's own measure; `slow_machine` and `unstable`; a second run before a crash or a hang counts; nothing touches the sim in step 4; S4 sets the smallest supported machine; a nightly job counts wrong results |
| A pop-up or a dark screen stops the app's timers, and a good update looks like a hang | Permissions granted at install; the screen kept on; before every close the check asks whether the app is in front; G4 and G5 prove it |
| A check that says "could not tell" too often is useless in CI | Goal 2 sets a floor of 195 healthy in 200; the nightly summary counts each cause |
| `healthy` is read as "tested" | The report's one-line limit; `--then` for real flows |
| `healthy` on a change that needs a store build | `"nativeCode": "unknown"` and a line in the output and the job summary, on every check without `--build`; `torq publish` still refuses |
| The host is broken into through an app | A separate machine; two ordinary users; a firewall and a wipe that must succeed; S7 and S8 are release gates; a security review |
| A hostile app uses the host's internet access | Limits on CPU, processes and time per session; the docs say what an app can reach. An allow-list is in Future Improvements |
| Private data in video and logs | They stay on the machine; the masker; deletion after 7 days; test accounts; the "Recording" sign |
| A sim build's key leaks from a CI cache | Only that APK trusts it, and that APK asks only `127.0.0.1` |
| A host is too small for the people who use it | One session per slot; a clear refusal with a time; `--wait`; `torq sim doctor` says how many sims fit |
| scrcpy's protocol changes | The server file is pinned by hash and shipped with Torq; a recorded stream is a test fixture |
| agent-device changes fast (eight releases in eleven days) | Pinned on the host, and `torq sim agent` prints the matching version |
| Google retires the classic emulator | One folder (`sim/sdk/`) knows its flags and files; versions are pinned, and a new one goes through the 200 repeats before the pin moves |
| Small servers have no KVM | `torq sim doctor` before any download; phones and GitHub runners need no server |
| A leaked link | It only watches, belongs to one session, ends with it, and can be revoked |
| Someone uploads a sim build to a store with another tool | Its users would get no updates and lose nothing else; the docs say so |
| GitHub reads its terms more strictly than we do | The check also runs on any Linux machine and on phones; the docs link the terms |

## Non-Functional Requirements

*   **Speed.** From a booted sim and a ready build, a healthy check takes under 90 seconds on the reference machine.
    S4 measures the boot, and the docs state the whole time.
*   **Size.** `torq-cli` grows by at most 2.5 MB unpacked. The live page's first load is at most 250 KB of compressed
    JavaScript, the console's own limit.
*   **Security.** "Keeping a hostile app in" and "Access". The three host pull requests get a security review.
*   **Rollout.** Hidden behind `TORQ_EXPERIMENTAL_SIM=1` until the last pull request (SD12). Done.
*   **Costs.** No change to Cloudflare use: the real server is never called. A check in CI uses the runner's minutes:
    about one Android build per native change, then S4's time per pull request. A host costs a server with KVM (Q2).
*   **Compatibility.** NitroUI 0.3, React Native 0.88 and 0.89, Expo 58 and 59. The live page needs H.264 in
    WebCodecs: Chrome 94, Safari 16.4, Edge, and Firefox where it decodes H.264. Others get one screenshot a second.
*   **Rollback.** Nothing is stored on the Torq server and no migration is made, so an older CLI simply lacks the
    commands.
*   **Telemetry.** None. The emulator starts with `-no-metrics` and agent-device's update check is off.

## Additional Resources

*   Tools: [agent-device](https://github.com/callstack/agent-device) 0.22.8 at `9394a5f` (MIT);
    [scrcpy](https://github.com/Genymobile/scrcpy/releases/tag/v5.1) v5.1 at `3d624f8` (Apache-2.0);
    [serve-emu](https://github.com/jiunshinn/serve-emu) at `afb1766` (Apache-2.0);
    [Simlock](https://github.com/callstackincubator/simlock) at `ea1c3ea` (MIT);
    [Mediabunny](https://github.com/Vanilagy/mediabunny) 1.66.8 (MPL-2.0).
*   Google: [SDK terms](https://developer.android.com/studio/terms); [emulator release
    notes](https://developer.android.com/studio/releases/emulator); [acceleration and
    rendering](https://developer.android.com/studio/run/emulator-acceleration);
    [snapshots](https://developer.android.com/studio/run/emulator-snapshots); [emulator network
    addresses](https://developer.android.com/studio/run/emulator-networking-address); [`sdkmanager`, marked
    deprecated](https://developer.android.com/studio/command-line/sdkmanager).
*   GitHub: [Actions
    terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features);
    [KVM on Linux
    runners](https://github.blog/changelog/2024-04-02-github-actions-hardware-accelerated-android-virtualization-now-available/).
*   Hostinger: [nested virtualization is not
    supported](https://support.hostinger.com/en/articles/10429687-is-nested-virtualization-supported).
*   Cloudflare: [terms on video](https://www.cloudflare.com/service-specific-terms-application-services/).

## Future Improvements

*   Results on the Torq server and in the console, and a ramp that waits for one, using the code hash.
*   Update over an earlier update (`--from <release>`), as on a phone that already took one.
*   Knowing without `--build` that a change needs a store build, from a committed list of framework ids.
*   Several sims on one host, once S11 has passed, and then a line for those who wait.
*   A watch link that follows an agent from one session to its next.
*   Two builds side by side on the live page, and clicking the tape while the session is live.
*   More Android versions, language and location settings, an allow-list for the sim's internet access.
*   Opening any APK on the live page, such as a tester's build on the real preview channel.
*   iOS, on the developer's own Mac first.
*   Sign-in to the live page with the Torq console's accounts.
*   apksim as a sim for machines without KVM.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each pull request is one change with its own tests, `CHANGELOG.md` entry and draft docs in `apps/docs/drafts/`, and is
hidden behind `TORQ_EXPERIMENTAL_SIM=1` until the last. "Needs" lists what must be merged or, for a spike, answered.

| PR | Branch | What | Needs |
|---|---|---|---|
| 0 | `docs/sims` | This design and its amendments | |
| A | `spike/sims` | Spike A, S1 to S6. Not merged; results go into this document | 0 |
| 1 | `sim/code-hash` | `codeSha256`, and one extra line of code, in both builders | 0 |
| 2 | `sim/build` | `torq sim build`; `register`, `submit` and `build` refuse a sim build | 1, A |
| 3 | `sim/check` | The check on a connected phone or emulator, `result.json`, exit codes | 2 |
| 4 | `sim/emulator` | `setup`, `doctor`, starting an emulator, `--keep`; the KVM job in CI | 3 |
| 5 | `sim/evidence` | Video, screenshots, logs, report, summary, `--also`, `--then` | 4 |
| 6 | `sim/require-check` | `torq publish --require-check` | 3 |
| B | `spike/sims` | Spike B, S7 to S10. Not merged | 5 |
| 7 | `docs/sim-host` | `sim-host.md` and the mock-ups; A4 approved | B |
| 8 | `sim/host` | Gate, slots, image, firewall, tokens, `torq sim-host`, `check --host` | 7 |
| 9 | `sim/live-gate` | Video relay, control, links | 8 |
| 10 | `sim/live-page` | The page, `open`, `share` | 9 |
| 11 | `sim/agents` | agent-device in the slot, `torq sim agent` | 9 |
| 12 | `sim/release` | The variable goes, docs are published, the image workflow, the proof on Q2's machine | all |

### Target Files to Create/Modify

Every PR from 1 to 12 also modifies **`CHANGELOG.md`**, and from 2 on **`apps/docs/drafts/sims.mdx`** (created in PR
2).

#### PR 0: design

1.  **`docs/designs/simulators.md`** (Create). This document.
2.  **`docs/designs/torq.md`**, **`docs/designs/ship.md`**, **`AGENTS.md`** (Modify). The rows of "Sections of earlier
    designs this amends", except the commands, which come with their pull requests.

#### PR 1: code hash

1.  **`packages/torq-cli/src/bundle/build.ts`** (Modify). `BuildResult.codeSha256` from `split.app`; an optional input
    `prelude: string`, code placed after the release id line and not counted in the hash.
2.  **`packages/torq-cli/src/bundle/rn/build.ts`** (Modify). The same on `RnBuild`, from `bundle.code`.
3.  **`packages/torq-cli/src/commands/publish.ts`** (Modify). The React Native branch of `collectFindings` starts with
    an empty `codeSha256` and copies the real one with the bytecode. `signedRelease(item, fields, pem)`, the four
    lines that make, check and sign a manifest, becomes a function that a check can call too. `uploadAssets` is
    exported and takes `Pick<Built, 'platform'> & { assets: CollectedAssets }`, as `releaseManifest` already takes a
    part of `Built`.
4.  **`packages/torq-cli/test/{bundle,rn-build,publish}.test.ts`** (Modify). The hash is equal for two release ids,
    changes with the code, and ignores the prelude.

#### PR 2: sim builds

1.  **`packages/torq-cli/src/ship/gradle.ts`** (Create). `checkToolchain`, and `runGradleTask({ toolchain, task, args,
    env, outputDir, extension, run, log })`, which returns the one file made. Both come from `ship/build-android.ts`.
2.  **`packages/torq-cli/src/ship/build-android.ts`**, **`src/commands/build.ts`**, **`test/build-android.test.ts`**
    (Modify). Use the above; no change in what a store build does.
3.  **`packages/torq-cli/src/sim/build.ts`** (Create). `prepareProject`, the overlay manifest, the network config, the
    init script, keystore choice, `sim.json`, `findSimBuild(root, frameworkId, abi)`, the cache key.
4.  **`packages/torq-cli/src/commands/sim.ts`** (Create). The `sim` group, with `build`.
5.  **`packages/torq-cli/src/args.ts`** (Modify). The group; `hidden` on a command and on an option. A hidden one is
    left out of help and of the usage line in errors and, without the variable, answers as an unknown one does.
    `parseCommand(argv, { experimental })` gets the switch. **`src/cli.ts`** (Modify). Reads the variable; dispatch.
6.  **`packages/torq-cli/src/config.ts`** (Modify). The optional `sim` block.
7.  **`packages/torq-cli/src/artifact/read.ts`** (Modify). `sim`, `server` and `publicKeys` on `ArtifactInfo.config`.
8.  **`packages/torq-cli/src/commands/{binaries,submit,build}.ts`** (Modify). Refuse a sim build right after
    `readArtifact`: "This is a sim build. It trusts a throwaway key and can't be registered or uploaded."
    `proveArtifact` gets `allowSim`, which only `sim/build.ts` sets. `uploadFile` in `submit.ts` reads the file before
    it reads the console, a credential or the server.
9.  **`packages/torq-cli/test/sim-build.test.ts`** (Create); **`test/{args,artifact,binaries,submit,config}.test.ts`**
    (Modify). The exact Gradle call for each framework; the overlay with and without the app's own network config;
    keystore order; no upload key is read; a wrong channel, server or key in the APK is refused; the private key never
    appears in output.
10. **`scripts/pack-smoke.ts`** (Modify). `--abi`, and with `--native android` also a sim build: equal framework id,
    the overlay's values, and no change to a tracked file by Torq.
11. **`.github/workflows/ci.yml`** (Modify). The `native` and `rn` filters gain `packages/torq-cli/src/sim/**` and
    `packages/torq-cli/src/commands/sim.ts`.

#### PR 3: the check

All under **`packages/torq-cli/src/sim/`** (Create) unless a path says otherwise.

1.  **`types.ts`**. `SimResult`, `SimError`, `SignedPackage`, `exitCodeOf(result)`.
2.  **`adb.ts`**. One class per serial: `install`, `uninstall`, `reverse`, `start`, `stop`, `pid`, `exitInfo`,
    `logcat`, `screencap`, `unlockState`, `inFront`, `keepScreenOn`, `abi`. The serial is on every call, `childEnv` is
    used, and each call has a time limit.
3.  **`package.ts`**. `makeSignedPackage()` and `uploadPackage(server, package)`, from the functions in "The signed
    package".
4.  **`local-server.ts`**. `start()` from `bun.js`, through `move-server.ts`'s `StartServer` seam, so unit tests start
    the server from source; the request log in front of it.
5.  **`observe.ts`**. Turns the request log into `contact`, `downloaded`, `applied(R)`, `failed(R, reason)`,
    `hookNotRun`; cuts `@<frames>` off a reason.
6.  **`decide.ts`**. A pure function `(state, observation | processFact | clock) → next action | result`. Every rule
    in "Results" and "The steps of a check" is here.
7.  **`check.ts`**. Runs the steps over `Adb` and the local server.
8.  **`text.ts`**. Each result in plain words.
9.  **`packages/torq-cli/src/commands/sim.ts`**, **`src/args.ts`** (Modify). `check` with `--build`, `--serial`,
    `--out`, `--replace-app`, `--no-assets` and `--json`.
10. **`packages/torq-cli/test/{sim-decide,sim-observe,sim-check}.test.ts`** (Create). `decide`: every row of both
    tables in "Results", of step 4 and of the table of apps; a repeated event; a late request; a self-restart with
    signal 9. `check` with a fake `adb` and the real local server: every exit code and JSON shape, two runs after a
    doubt, clean-up after a kill, no credential file opened, no request to torq.json's server, nothing listening
    beyond loopback.
11. **`e2e/lib/sim.ts`** (Create), **`e2e/run.ts`** (Modify). `--only=sim`: the check with a fake `adb` whose "app" is
    the harness's compiled device, the real SDK code, so the check and the SDK can't drift apart. The check runs as a
    child process, as `CliWorld` runs commands, and the fake `adb` is a program on its `PATH` that talks to the
    harness: the harness's own thread waits for the device, so a server on that thread could not answer it. Part of
    the normal run.

#### PR 4: the emulator

1.  **`packages/torq-cli/src/sim/sdk/{pins,install,avd}.ts`** (Create). URLs, sizes and hashes; licence, download,
    check and unpack; the two configuration files. Spike A supplies the exact values.
2.  **`packages/torq-cli/src/sim/emulator.ts`** (Create). Start, wait for boot, watch, stop, delete its folder. A
    session record removes what a killed run left, and lets `--keep` and `stop local` find the emulator. It names the
    pid namespace it was made in, so that another container or sandbox leaves it alone ("The steps of a check").
3.  **`packages/torq-cli/src/sim/doctor.ts`** (Create).
4.  **`packages/torq-cli/src/commands/sim.ts`**, **`src/args.ts`** (Modify). `setup`, `doctor`, `list`, `stop`,
    `check` without `--serial`, `--keep`.
5.  **`scripts/lib/proof-app.ts`** (Create). Both apps, with the variants in "Verification Plan".
6.  **`scripts/sim-proof.ts`** (Create). Runs every row through `torq sim check` and compares; `--repeat <n>` counts
    results.
7.  **`.github/workflows/ci.yml`** (Modify). A `sim` job on `ubuntu-24.04`, modelled on `rn-smoke`. It uploads
    `result.json` and the logs; PR 5 adds the rest.
8.  **`.github/workflows/sim-repeat.yml`** (Create). Each night 50 repeats of the good update; red when more than 1
    says `rolled_back` or fewer than 47 say `healthy`. Started by hand it runs Goal 2's numbers: 200 repeats as 8 jobs
    of 25, and 20 of each bad update.
9.  **`packages/torq-cli/test/{sim-install,sim-avd,sim-emulator,sim-doctor}.test.ts`** (Create).

#### PR 5: evidence

1.  **`packages/torq-cli/vendor/scrcpy-server-v5.1`**, **`vendor/LICENSE-scrcpy`** (Create), copied to `dist/` by
    **`build.ts`** (Modify) and named in `files` of **`package.json`** (Modify) and in `MUST_HAVE` of
    **`scripts/pack.ts`** (Modify), which also gains a check that the package grew by at most 2.5 MB since 0.6.2. A
    test checks the SHA-256, `7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739`.
2.  **`packages/torq-cli/src/sim/scrcpy/{server,packets}.ts`** (Create). Start and stop, packet reader, written from
    scrcpy's own documents; recorded in **`src/sim/PROVENANCE.md`** (Create).
3.  **`packages/torq-cli/src/sim/{record,logs,extras}.ts`**, **`src/sim/report/{html,markdown}.ts`** (Create).
4.  **`packages/torq-cli/src/ship/redact.ts`** (Modify). Bearer tokens, `torq_pat_` and `torq_svc_` values.
5.  **`packages/torq-cli/THIRD_PARTY_NOTICES.md`**, **`package.json`**, **`bun.lock`** (Modify). scrcpy and Mediabunny
    (MPL-2.0, with its source link).
6.  **`packages/torq-cli/src/commands/sim.ts`**, **`src/args.ts`** (Modify). `--also`, `--then`, `--no-video`.
7.  **`packages/torq-cli/test/{sim-packets,sim-record,sim-report,sim-extras,sim-logs}.test.ts`** (Create), with a
    recorded stream in **`test/fixtures/sim/`**: text from the app is escaped, the report asks for no outside address,
    a token never reaches a file, an extra refused on a phone.

#### PR 6: publish guard

1.  **`packages/torq-cli/src/commands/publish.ts`**, **`src/args.ts`** (Modify). `--require-check`.
2.  **`packages/torq-cli/src/sim/result-file.ts`** (Create). Reads a `SimResult` and compares it.
3.  **`packages/torq-cli/test/publish-require-check.test.ts`** (Create). Each mismatch, the wrong app, a result whose
    exit code is not 0 (each kind), an unknown `v`, and every row of the table in "Publishing what passed".

#### PRs 7 to 11: the host

`sim-host.md` (PR 7) gives their file lists. What this document fixes about them: the code lives in
`packages/torq-cli/src/sim/host/`; its entry is built to `dist/sim-host.js`, which is not in the npm package; the
image is built from `packages/torq-cli` with `docker/sim/Dockerfile`; the page is a second Vite entry in
`packages/torq-dashboard`.

#### PR 12: release

1.  **`apps/docs/content/docs/{sims,sim-host,sims-for-agents}.mdx`** (Create), from the drafts.
2.  **`apps/docs/content/docs/meta.json`**, **`cli-reference.mdx`**, **`publishing.mdx`**, **`builds.mdx`**,
    **`limitations.mdx`**, **`self-hosting-docker.mdx`**, **`index.mdx`** (Modify).
3.  **`packages/torq-cli/src/args.ts`**, **`src/cli.ts`** (Modify). The commands are no longer hidden.
4.  **`.github/workflows/image.yml`**, **`RELEASING.md`** (Modify). The `torq-sim` image for linux/amd64, with the
    same version check, started once as a gate before it is tagged. A step fails the build if a Google package is in
    it.
5.  **`packages/torq-cli/src/sim/PROVEN.md`** (Create). Date, machine, commit, app and result for each row of the
    proof.
6.  **`packages/torq-cli/README.md`**, **`README.md`**, **`AGENTS.md`** (Modify).

### Verification Plan

*   **Build**: `bun run build`; from PR 8, the image in the CI `docker` job.
*   **Static checks**: `bun run typecheck`, `bun run lint`, `bun run format:check`.
*   **Unit tests**: `bun run test`. `decide.ts` has a test for every branch.
*   **End to end, no phone**: `bun run e2e --only=sim`, and in the full run.
*   **On an emulator, in CI** (`scripts/sim-proof.ts`), for React Native 0.89 and NitroUI 0.3. React Native 0.88 and
    Expo 58 and 59 are built by `pack-smoke.ts` and run once in spike A:

    | # | Update | Expected |
    |---|---|---|
    | G1 | Good | `healthy` |
    | G2 | Good, in an app with `waitOnLaunch` | `healthy` |
    | G3 | Good, in an app on Torq SDK 0.5 (spike A only: the CI job tests the packages of this checkout) | `healthy` |
    | G4 | Good, in an app that asks for the notification permission at start | `healthy` |
    | G5 | Good, with another app's window over it | React Native: `inconclusive`, `not_in_front`. NitroUI: `healthy`, since its timers go on under another app |
    | B1 | Throws while loading | `rolled_back` (`js_error` or `not_marked`, by framework) |
    | B2 | Throws on render | `rolled_back`, `js_error` |
    | B3 | Throws at 3 seconds | `rolled_back`, `js_error` |
    | B4 | Aborts in native code (`SIGABRT`) | Runs twice, then `rolled_back`, `not_marked`, with a crash trace |
    | B5 | Blocks the JavaScript thread | Runs twice, then `rolled_back`, `not_marked`, "the app hung" |
    | B6 | Needs a native class the build lacks (NitroUI) | `refused`, `incompatible` |
    | O1 | Its process is killed with `SIGKILL` | Runs twice, then `rolled_back`, `not_marked` |
    | O2 | A native change, checked with an older `--build` | `needs_store_build` |
    | O3 | A sim build that crashes by itself; for NitroUI also one whose first screen throws, with the same error in the update | `broken_before_update` |
    | O4 | Good, with `--also safety-net,looks,offline` and a `--then` that needs the network | `healthy`, exit 0, settings as before |

*   **Goal 2's numbers**: `sim-repeat.yml` started by hand before PR 12; the counts go into `PROVEN.md`.
*   **Without secrets**: the example workflow run once from a fork.
*   **On a phone**: CUJ 7, on one USB phone, with G1 and B2. The phone's settings and its other apps are unchanged
    after.
*   **On a host with KVM** (Q2's machine, recorded in `PROVEN.md`): CUJ 5 and 6 with a real agent; S7's leftovers and
    S8's reach as repeatable tests; ten sessions in a row; a slot killed during a check; two viewers, one on a phone;
    the first picture within 3 seconds; S10 with a real connection.
*   **Security review** of PRs 8, 9 and 11 by a reviewer who did not write them. No finding rated high stays open at
    PR 12.
