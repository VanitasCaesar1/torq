# React Native support: Torq updates for React Native and Expo apps

*   **Author:** VanitasCaesar1
*   **Status:** Draft. Decision R9's counting rule (launches that show no screen are not counted as attempts) was
    **approved by the owner on 2026-12-11**. "The owner" in this document is the project owner, VanitasCaesar1. Two
    rules were **approved by the owner on 2026-12-12**: R9's headless rule (a launch that shows no screen never fails
    an update; its errors are reported) and R19 (in a React Native app an unhandled promise rejection is reported,
    never a failure). Implemented and shipped in 0.5.0 (#145 to #160). Since then R9 counts only a scene in the
    foreground (#240, 0.6.0), and [hardening-0.5.md](hardening-0.5.md) changes when a first run checks for updates
    (#286) and which failures enter the failed list (#293).
*   **Version:** r9: the re-audit's fixes to the implementation plan (PR 1's checks, the Android glue, the fatal-handler
    order); aligned with error reports and update-assets r9. Earlier revisions are listed
    in Additional Resources, "Revision history".
*   **Date:** 2026-12-12
*   **Release:** 0.5, the fourth of the five 0.5 features to be built (after binary registration, guarded rollouts and
    error reports). The fifth, assets in updates ([update-assets.md](update-assets.md)), ships in the same release.
*   **Pinned versions:** React Native 0.89.0 (latest, published 2026-12-09) and 0.88.2; Expo SDK 59.0.0 (npm tag
    `next`, bundles React Native 0.89.0) and SDK 58.1.2 (tag `latest`, bundles 0.88.2); `hermes-compiler`
    260318099.0.9 (React Native 0.89) and 260318099.0.5 (0.88), both Hermes bytecode version 99;
    `@expo/fingerprint` 0.22.0 (tag `latest`); `react-native-nitro-modules` and `nitrogen` 0.37.2;
    `@expo/config-plugins` 59.0.0; Metro 0.88.2.
*   **Amends:** [`docs/designs/torq.md`](torq.md), [`docs/designs/protocol-v2.md`](protocol-v2.md),
    [`docs/designs/binary-registration.md`](binary-registration.md),
    [`docs/designs/error-reports.md`](error-reports.md), [`docs/designs/guarded-rollouts.md`](guarded-rollouts.md),
    [`docs/designs/experiments.md`](experiments.md), [`docs/designs/labels-check-reports.md`](labels-check-reports.md),
    [`docs/designs/dashboard.md`](dashboard.md), [`docs/designs/update-assets.md`](update-assets.md),
    [`AGENTS.md`](../../AGENTS.md) (the R9 and R19 sentences, the map and the test commands) and
    [`CONTRIBUTING.md`](../../CONTRIBUTING.md). "Sections of earlier designs this amends" in the Technical Plan names
    each section.
*   **Inputs:** the owner's plan for 0.5, a prior-art pass over expo-updates, hot-updater and CodePush, two maps of this
    codebase at `2a5091f`, and the sources of the pinned React Native, Expo, Hermes and `@expo/fingerprint` releases,
    read from their npm tarballs. Four spikes ran (Additional Resources).

--------------------------------------------------------------------------------

## Overview

Torq ships JavaScript updates to NitroUI apps. The protocol already names a second framework, `react-native`
([protocol-v2.md](protocol-v2.md)), but nothing implements it. This design makes Torq work for React Native apps on
the new architecture, bare or Expo, with the same safety rules: signed bundles, a 5-second health window, and a
rollback that is never retried.

It adds:

1.  **`react-native-torq`**, a new published package: a Nitro module (on `react-native-nitro-modules`), an Expo config
    plugin, and a build step that writes the binary's identity into the app. Setup is the list in Goals: for a bare
    app, one edit per platform, one Gradle line and one Xcode build phase; for Expo, one `plugins` entry. Both also
    paste the config block `torq deploy` already prints (Expo's plugin writes it) and put `<TorqProvider>` around the
    root.
2.  **`torq-native-core`**, a private package that holds the device code both SDKs share: the Swift and Kotlin store,
    verification and config, and the framework-neutral TypeScript, which takes each SDK's runtime as an object. Both
    published packages carry a copy, and CI refuses copies that drift.
3.  **A React Native fingerprint** as the framework id: `@expo/fingerprint` 0.22.0, pinned and bundled, run with
    Torq's fixed options so that version bumps, JavaScript-only changes and common CI changes don't move it. The
    build and `torq publish` run the same code.
4.  **`torq publish` for React Native**: Metro (through the bundle command the store build runs) and `hermesc` with
    React Native's flags, with a composed source map in the format [error-reports.md](error-reports.md) stores. The
    bundle's images and fonts ship as [update-assets.md](update-assets.md) defines.
5.  **`torq binaries register`** for React Native builds, reading the identity resource this design defines and
    checking that the checkout reproduces the build.

### Terms

*   **NitroUI** ([margelo/nitro-ui](https://github.com/margelo/nitro-ui)): the React framework for native apps that
    Torq updates today, through the `nitro-ui-torq` SDK. Its Release build compiles the framework code into the app and
    ships the app code as Hermes bytecode; Torq replaces the bytecode.
*   **RN:** React Native. **Bare app:** an RN app whose `ios/` and `android/` folders are committed. **Expo CNG app:**
    an Expo app whose native folders `npx expo prebuild` generates (Continuous Native Generation) and `.gitignore`
    lists.
*   **Fingerprint:** the RN framework id: 64 hex characters, defined in section 3. It plays the role the NitroUI
    framework id plays: an update runs only on a binary with the same one.
*   **Engine:** the name of the code and options that compute the fingerprint, `expo-fingerprint@0.22.0+torq1`. Two
    machines agree on a fingerprint only if they use the same engine.
*   **Identity resource:** `torq-binary.json`, written into every RN Release build by Torq's build step (section 2).
*   **Embedded bundle:** the Hermes bytecode inside the build: iOS `main.jsbundle` in the `.app`, Android the asset
    `index.android.bundle`.
*   **Load:** one run of the JavaScript bundle in a process, from the moment native code asks for the bundle path
    (`Torq.bundleURL()`, `Torq.jsBundleFile()`) or a reload. **Counted load:** a load that counts as an attempt of the
    update it runs (section 1); an **uncounted load** is one that does not. **UI launch:** a load in a process that
    shows a screen; it is counted. **Headless launch:** a load in a process with no screen, such as an Android
    `HeadlessJsTaskService` started by a push. It is not counted unless a screen appears later in the same process.
*   **Background launch (iOS):** the system starts the process with no scene, as for a silent push. In the supported
    templates React Native does not load in it (section 4).
*   **Health gate:** the shared JavaScript `createHealthGate`, which starts the 5-second health window at
    `<TorqProvider>`'s first commit and calls `markHealthy`. **Launch gate:** `TorqLaunchGate`, Android native code
    that decides whether a load is counted (section 5).
*   **Variant:** an iOS app target or an Android product flavor. One fingerprint covers every variant of a project
    (section 3).
*   **Shared core:** `packages/torq-native-core`, private.
*   **Device Worker** and **console Worker:** Torq's two Cloudflare Workers. The device Worker answers devices (the
    launch request, bundle downloads) and the CLI's publish route (`/v1/admin/*`). The console Worker serves the
    dashboard and the CLI's reads (`/v1/dash/*`), such as the list of binaries.
*   **Reported** and **registered** binary ([binary-registration.md](binary-registration.md)): a build is reported once
    a device running it has sent a launch request, which carries its framework id. It is registered when someone ran
    `torq binaries register` on the build file, before or after any device launched it.
*   **Reach report:** the lines `publish` and `--check` print that list the app's other framework ids, which this
    update will not reach.
*   **`getsNow`:** a field of the console's binaries read: the release a device on that binary would be offered now.
*   **`torq publish --check` exit codes:** 0, a reported or registered binary has this framework id, so an update can
    reach it; 10, none has, so the change needs a store build; 1, an error.
*   **Framework pin:** NitroUI only. `torq pin` writes `src/torq-framework-pin.ts`, which keeps NitroUI's framework id
    stable across app-only changes ([torq.md](torq.md), "Framework pin"). RN has no such file; the fingerprint plays
    that role.
*   **Update banner:** the line `globalThis.__torqUpdateId="<id>";` that `publish` puts before the app code, so the
    running JavaScript knows which update it is (for `markHealthy`, error frames and `useTorq`).
*   **UA PR n:** pull request n of [update-assets.md](update-assets.md)'s Detailed Implementation Plan. **PR n** alone
    is this design's.
*   **Launch state** (`current`, `previous`, `pending`, `loaded`, attempts, confirmed, `not_marked`): section 1, "The
    launch state".

## The Problem

**React Native teams can't use Torq.** The SDK (`nitro-ui-torq`) hooks NitroUI's loader (`TorqLoader.swift` sets
`NitroUIAppDelegate.devLoader`; `TorqActivity.kt` subclasses `NitroActivity`), reads NitroUI's framework id from
`globalThis.__nitroUIFramework`, and reloads through NitroUI's `renderer.Application`. The CLI bundles with NitroUI's
private `splitStaticFramework` (`packages/torq-cli/src/bundle/split.ts`). None of that exists in an RN app.

**The protocol is ready, the rest is not.** `framework: 'react-native'` is a valid manifest and launch value
(`packages/torq-protocol/src/api.ts:36-37`, `manifest.ts:121-127`), and the server already offers a release only to
devices of its framework (`launch.ts:49-50`). But the CLI hardcodes `FRAMEWORK = 'nitro-ui'` (`publish.ts:81-82`),
the device code hardcodes it (`nitro-ui-torq/src/launch.ts:15`, `ios/TorqStore.swift:206`), and the console's "who
gets what" read assumes every binary is NitroUI (`packages/torq-server/src/dash-reads.ts:479-484`).

**An RN binary has no framework id.** NitroUI's id hashes compiled framework code that NitroUI writes into the app.
RN has no such value. What decides whether a JavaScript bundle can run on an RN binary is the native code in it: the
RN version and every native module and its version.

**RN loads, reloads and crashes differently.** The bundle URL comes from the app's `RCTReactNativeFactory` delegate
on iOS and from `getDefaultReactHost(jsBundleFilePath = ...)` on Android, where the path is read once per process.
A JavaScript fatal error ends in `RCTFatal` on iOS and in `ReactHostDelegate.handleInstanceException` on Android.
Push libraries load the bundle with no screen; counting those loads as attempts would roll back healthy updates
(hot-updater issue #1468).

**RN looks for images next to the bundle.** Once a bundle loads from a file outside the app, React Native resolves
every `require('./x.png')` in that file's folder (Additional Resources, "React Native asset facts"). An RN update
without its assets would show no images.

**A second copy of the device code would mean every fix lands twice.** The store and verification alone are about
1,000 lines of Kotlin (`TorqStore.kt` 815 lines, `TorqVerify.kt` 227 lines) with Swift twins and shared test vectors.
A second copy for RN would drift.

## Goals

*   An RN app on React Native 0.88 or 0.89 (new architecture), bare or Expo SDK 58 or 59, can install
    `react-native-torq`, publish with `torq publish`, and run updates in Release builds on iOS and Android.
*   Every rule in AGENTS.md "Rules that protect users" holds for RN: signature, SHA-256, Hermes bytecode version and
    fingerprint checks before a bundle runs; rollback and no retry after a failure in the health window; rollout
    percentages only go up; `publish` refuses an unknown fingerprint; keys stay in `.torq/`. The health-window rule
    has two exceptions, which the owner approved on 2026-12-12: R9 (a launch that shows no screen never
    fails an update) and R19 (an unhandled promise rejection is reported, never a failure). Their one wording is the
    AGENTS.md text in "Sections of earlier designs this amends".
*   Setup, bare app: change `bundleURL()` (iOS) and the `getDefaultReactHost(` call (Android); add one line to
    `android/app/build.gradle`, which writes the asset index, the SHA-256 of each asset in the Android build, so a
    device can tell which update assets its binary already has ([update-assets.md](update-assets.md) section 6); add
    one build phase to the iOS app target, which fails the build when the identity resource is missing (section 2);
    wrap the root in `<TorqProvider>`. Expo app: add `"react-native-torq"` to `plugins`, which makes the same changes
    at prebuild, and wrap the root. `npx expo prebuild` run twice gives the same files.
*   The fingerprint changes when the binary's native code can change and stays the same for JavaScript-only changes,
    version and build-number bumps, a move to another folder, and the files and settings CI adds or changes before a
    build (spike 4). The build and `torq publish` compute it with the same engine from the same checkout, and
    `torq binaries register` exits 1 when the two fingerprints differ, before the build reaches a store.
*   `torq publish` stores a source map that `torq symbolicate` and the console resolve, and RN devices send error frames
    with the same code and wire format as NitroUI devices.
*   `torq binaries register` records RN `.ipa`, `.app`, `.apk` and `.aab` builds.
*   NitroUI behaviour, manifests and signed bytes do not change.
*   No new Cloudflare product, no extra request per launch, and no device Worker change: this design adds 0 bytes to
    the device Worker. 0.5 as a whole needs a 3 KB raise of the size budget, which
    [error-reports.md](error-reports.md) adds; its "Device Worker size" has the table per design.

## Non-Goals

*   **How updates carry assets.** RN and assets in updates ship together in 0.5. [update-assets.md](update-assets.md)
    defines the manifest's asset field, the upload and the device checks for both frameworks. This design adds no
    asset field; Additional Resources lists the RN facts that design needs.
*   **The old architecture (bridge).** The React Native 0.88 and 0.89 templates are new-architecture only, and a
    second loading and error path would double the native work for apps the templates no longer make.
*   **Other React Native versions.** v1 supports 0.88 and 0.89 and their Expo SDKs; each new minor is added with its own
    `smoke:pack` run.
*   **A banner, feedback sheet or announcements UI.** Amended by [notifications.md](notifications.md): the SDK gains
    notification hooks (`useTorqInbox`, `useTorqPreferences`, `useTorqNotificationPermission`), still no UI. v1 is
    headless: `useTorq`, `checkForUpdate`, `applyUpdate`, `reload`, `reportError`, `getLastInstallReport` and
    `<TorqProvider>`, which renders nothing of its own.
*   **Expo Go and Debug builds.** In Debug the app loads from Metro and Torq changes nothing, as for NitroUI.
*   **Running beside another update system** (`expo-updates`, CodePush and its forks, hot-updater, Pushy,
    `react-native-ota-hot-update`; R16). Two systems would fight over the bundle URL. Torq's plugin, `torq init` and
    `torq doctor` refuse such a project.
*   **A fingerprint per variant.** One fingerprint covers every iOS app target and Android product flavor of a
    project (R17, section 3). A native change needs new store builds of every variant, and variants whose JavaScript
    differs publish to separate channels.
*   **Brownfield apps** (RN inside a native app) and **SwiftPM-only iOS projects.** CocoaPods only in v1.
*   **Windows as a publishing host.** As today, macOS or Linux x64.

## Open Questions

### Recorded decisions

*   **R9's counting rule, approved by the owner on 2026-12-11:** a launch that shows no screen does not count as an
    attempt. PR 2, which changes the behaviour, adds the AGENTS.md and torq.md text ("Sections of earlier designs this
    amends").
*   **Binding, decided by the author:** `react-native-nitro-modules` 0.37.2 (R4). Spike 1 generated the full spec; the
    generated code has not been compiled against React Native 0.89 yet. PR 5b does that first. If it cannot build,
    work stops and this design is amended before another binding is chosen.
*   **Owner decision 2026-12-12: Swift loader pod; sandboxed smoke build dropped (React Native's own bundle phase fails
    under sandboxing on the 0.89 template).** PR 5b's first Release build compiled the generated Nitro code, so R4
    stands. What failed was the app's `import ReactNativeTorq`: the Nitro module's public headers pull in NitroModules
    C++ headers (`HybridObjectPrototype.hpp` and the C++ standard library) that the app target cannot resolve. The app
    imports a small Swift-only pod, `ReactNativeTorqLoader`, instead (section 4). The second smoke build of PR 5b (the
    app target's user-script sandboxing on) is dropped: React Native's own "Bundle React Native code and images" phase
    fails under it with `EPERM` (`scandir ios/<App>`), before any Torq code runs.

### Approved by the owner on 2026-12-12

*   **R9's headless rule:** a headless launch never fails or confirms an update; its JavaScript errors are reported as
    `js_error` events (section 7). Alternative R, a bounded headless window, was declined.
*   **R19, rejections:** in an RN app an unhandled promise rejection is reported as a `js_error` event and never fails
    an update. Alternative Q (a rejection in the health window fails the update, as in NitroUI) was declined.

### Open

Each item could change what the design does. Each names its fallback and the PR that settles it.

*   **iOS scene at load:** whether the connecting scene is already in `connectedScenes` during
    `scene(_:willConnectTo:)`, and whether `applicationState` is `.background` there. Fallback: the load counts at
    `willEnterForeground` (section 4). **Settled by PR 11's iOS run (2026-12-13, simulator, iOS 26.5):** every cold
    launch logged `scenes=1 sceneConnecting=true applicationState=background`, so the connecting scene is in
    `connectedScenes` and the state is `.background`; the load counts at once through the scene check.
*   **Error frames on Hermes v99:** whether a v99 VM prints `address at <file>:1:<offset>` frames for `-g0` bytecode,
    as v96 does (error-reports.md). Fallback: RN failures are recorded without frames. **Settled by PR 11's iOS run
    (2026-12-13):** it does (`at Screen (address at …/main.hbc:1:493666)`), and the server mapped the failure of step 3
    to `App.tsx:27:54` and the rejection of step 5 to `App.tsx:8:66`.
*   **Metro output across machines:** whether one checkout bundles to the same bytes on two machines. Fallback:
    `register`'s bundle parity check becomes a warning, and `limitations.mdx` says so (section 8). Checked with PR 8
    (2026-12-13) on one Mac only: the same checkout bundled at two paths gives the same bytes, and two Xcode builds
    embed the same bundle. Not checked: a second machine. The check itself changed, because the compiled files differ
    by the input path hermesc records (see PR 8's note): `register` compares the header's source hash and bytecode
    version. A second machine remains open.
*   **User-script sandboxing:** whether the pod's script phase runs when the app's project turns sandboxing on.
    Fallback: the docs tell the app to turn it off for the Pods project. **Answered** by the owner decision of
    2026-12-12 (above): the sandboxed build was dropped, because React Native's own bundle phase fails under it.
*   **`NODE_ENV` in the store build:** what React Native's and Expo's build phases set. Fallback: `register`'s bundle
    parity check shows any difference. **Settled** by PR 7: `torq publish` bundles with `NODE_ENV=production`
    (`packages/torq-cli/src/bundle/rn/bundle.ts`).
*   **Workspace packages:** whether autolinking reports a workspace native package by its real path, which the library
    then hashes by folder. Fallback: `nativeSalt`, and the docs say so (section 3). Settled by PR 4's fixtures.

### Not checked in 0.5

*   Expo apps and iOS headless launches on a device, and phones (section 12).
*   Bare apps built by a service that drops `.git`: every file of the native folders then counts, and `register`
    catches a difference.

## Critical User Journeys (CUJs)

### CUJ 1: Set up an Expo app

*   **Given:** an Expo SDK 59 app with Continuous Native Generation (`ios/` and `android/` in `.gitignore`), no
    `expo-updates`, and a Torq server deployed with `torq deploy` from this app.
*   **When:** the developer runs `npx expo install react-native-torq react-native-nitro-modules`, `bun add -d torq-cli`,
    `bunx torq init`, adds `"react-native-torq"` to `plugins` in `app.json`, wraps the root layout in
    `<TorqProvider>`, and runs `npx expo prebuild` twice.
*   **Then:** `torq.json` says `framework: "react-native"`. `AppDelegate.swift`'s `bundleURL()` asks
    `Torq.bundleURL()` first in Release, `MainApplication.kt` passes
    `jsBundleFilePath = Torq.jsBundleFile(applicationContext)`, and `Info.plist` and `AndroidManifest.xml` hold the
    `Torq` config from `torq.json` and the public keys. `android/app/build.gradle` applies Torq's asset index script
    (Goals; [update-assets.md](update-assets.md) section 6), and the iOS app target has the build phase that checks
    the identity resource (section 2). The second prebuild changes no file. `bunx torq doctor` prints the fingerprint
    and engine for each platform and "react-native-torq: set up".

### CUJ 2: Set up a bare app

*   **Given:** an app made from `@react-native-community/template` 0.89.0.
*   **When:** the developer installs the two packages, runs `bunx torq init` and `bunx torq deploy`, pastes the
    printed config blocks, and makes the four printed changes: `SceneDelegate.swift`'s `bundleURL()`,
    `MainApplication.kt`'s `getDefaultReactHost(...)`, the one line in `android/app/build.gradle` that
    [update-assets.md](update-assets.md) section 6 adds, and the iOS app target's build phase that checks the
    identity resource (section 2). Then they wrap `App` in `<TorqProvider>`, run `pod install` and commit
    `ios/Podfile.lock`.
*   **Then:** a Release build carries `torq-binary.json`; on first launch the device reports its fingerprint with
    `framework: "react-native"`, and `torq publish --check` exits 0.

### CUJ 3: Publish an update

*   **Given:** CUJ 1 or 2, a store build out, and a JavaScript-only change.
*   **When:** CI runs `bunx torq publish --platform all`.
*   **Then:** for each platform the CLI computes the fingerprint (equal to the build's), runs the app's bundle command
    with the app's bundle settings, compiles with React Native's hermesc flags plus `-g0` (section 8), checks the
    bytecode version against the registered builds, composes the source map, prepares the assets as
    [update-assets.md](update-assets.md) says, signs a manifest with `framework: "react-native"`, and uploads it and
    the map. Devices download it on their next launch and run it on the one after, or at once after `Torq.reload()`.

### CUJ 4: A crashing update rolls back

*   **Given:** an update that throws during its first render.
*   **When:** a device runs it.
*   **Then:** iOS: Torq's error handler marks it failed and reloads React Native in place, which loads the previous
    bundle; the user sees a short blank frame. Android: the handler marks it failed and restarts the process into the
    previous bundle. Either way the update never runs again on that device, the next launch request names it in
    `failedUpdateIds`, and `torq insights` counts a `failed` event with reason `js_error` and its error frames.

### CUJ 5: A native change needs a store build

*   **Given:** the developer adds `react-native-mmkv` to the app.
*   **When:** CI runs `bunx torq publish --check --json`.
*   **Then:** it exits 10 without bundling: no reported or registered binary has the new fingerprint.
    `bunx torq doctor --platform ios` prints the fingerprint's sources, with
    `node_modules/react-native-mmkv/package.json` among them.

### CUJ 6: A push does not roll back a healthy update

*   **Given:** an Android app whose push library runs a headless JavaScript task, with a new update staged.
*   **When:** a push arrives while the app is closed, the system starts the process, the task loads the bundle (the new
    update) and the process is later killed; then the user opens the app.
*   **Then:** the headless launch did not count as an attempt, so the update runs, passes its window and is marked
    healthy. Without R9 it would have been rolled back as `not_marked`.

### CUJ 7: Register an RN build in CI

*   **Given:** an EAS or Xcode Release `.ipa`.
*   **When:** CI runs `bunx torq binaries register build/App.ipa --json`.
*   **Then:** the CLI reads `ReactNativeTorq.bundle/torq-binary.json`, reads the bytecode version and SHA-256 of
    `main.jsbundle`, and records the build with framework `react-native`, engine `expo-fingerprint@0.22.0+torq1`,
    bytecode version 99 and the bundle's SHA-256. If the checkout's fingerprint differs, it exits 1 and prints which
    sources differ. If the bundle it builds from the checkout differs from the embedded one, it exits 1 too
    (section 8). Either way CI stops before the build goes to a store.

## Technical Plan (Architecture)

### Decisions

| # | Decision | Choice | Reason | Alternatives |
|---|----------|--------|--------|--------------|
| R1 | Package | `react-native-torq`: native module, JavaScript API, Expo plugin (`app.plugin.js`) and build step, one npm package. | One install for bare and Expo; Expo resolves `app.plugin.js` by convention. | A separate Expo package (L) |
| R2 | Shared code | `packages/torq-native-core` (private) holds the store, verification, config and the framework-neutral TypeScript, which takes a `TorqRuntime` object. `scripts/sync-core.ts` writes a copy into each published package; CI and `pack.ts` fail when a copy differs. | A fix to the store or verification reaches both SDKs in one change. Committed copies keep Xcode, Gradle, nitrogen and Metro reading files inside each package. | Symlinks; a runtime dependency |
| R3 | Versions | React Native `>=0.88.0 <0.90.0`, new architecture, Hermes; Expo SDK 58 and 59. | The two newest minors and their SDKs; sources read for both. | |
| R4 | Binding | A Nitro HybridObject on `react-native-nitro-modules` 0.37.x. If its generated code does not build, work stops and the design is amended. | Spike 1: nitrogen 0.37.2 generates the whole spec, including `ArrayBuffer` for bundle bytes. | TurboModule (D) |
| R5 | Identity resource | `torq-binary.json` v1, written by a CocoaPods script phase (iOS) and a Gradle task (Android) in `react-native-torq` into every non-debug build. The device reads its fingerprint from it; `register` reads it from artifacts. | Needs no edit to the app's build files beyond section 2's check phase (the loader pod of section 4 is autolinked too). Binary registration no longer defines this resource; this design does. | Reading the fingerprint from `Info.plist`: Android has no such file, and the app's own build settings would have to be edited |
| R6 | Fingerprint | `@expo/fingerprint` 0.22.0, pinned exactly and bundled into the CLI and the build step, with Torq's fixed options (section 3): native folders by tracked files only, values CI sets removed, per-platform Expo config, install scripts and the lockfile entries of native packages from outside the registry hashed. Engine `expo-fingerprint@0.22.0+torq1`, hashed into the id. | Spikes 3 and 4 found it stable across version bumps, JavaScript changes, folder moves and common CI changes with these options, and it bundles with no runtime dependency. It is what EAS users already build on. | Torq's own (C); its default options (K); the bytecode version as an input (N); a declared runtime version (O) |
| R7 | iOS loading | The app's `bundleURL()` returns `Torq.bundleURL()` in Release when it is not nil. `Torq` comes from the Swift-only pod `ReactNativeTorqLoader` (section 4); the app imports only that pod. A reload re-reads it (`RCTHost._reloadWithShouldRestartSurfaces`). | One line, works with `RCTReactNativeFactory` and Expo's factory. Verified in RN 0.89 source. | An Expo module (E) |
| R8 | Android loading and reload | `getDefaultReactHost(jsBundleFilePath = Torq.jsBundleFile(context))`; new bundles apply at the next cold start; `Torq.reload()` restarts the process through a trampoline activity. | RN reads the path once per process (`DefaultReactHost.kt:74-87`). A restart depends on no RN internals. | A custom `ReactHostDelegate` (A); an in-place content swap (B) |
| R9 | Headless launches | **Counting rule** (**approved by the owner, 2026-12-11**): only UI launches count as attempts. iOS: counted when a scene is connected or `applicationState` is not `.background` at load, else at the first `UIScene.willEnterForegroundNotification` (section 4). **Narrowed 2026-12-18** (owner approval 4 in `notifications.md`, section 8): a connected scene counts only when it is `foregroundInactive` or `foregroundActive`, and `UIScene.didActivateNotification` counts too. Android: counted when a `ReactActivity` was created before the host asks for the bundle path (the launch gate, section 5), else when one is created. **Headless rule** (**approved by the owner, 2026-12-12**): an uncounted load never fails or confirms an update; its JavaScript errors are reported as `js_error` events (section 7). | hot-updater #1468: counting headless launches rolls back healthy updates whenever a push starts the app. A load or evaluation error also breaks the next UI launch, which fails the update as usual, so failing in the headless launch adds little for much machinery. | Count every load (I); a counter of uncounted loads (P); a bounded headless window (R) |
| R10 | Fatal errors | iOS `RCTSetFatalHandler` and `RCTSetFatalExceptionHandler`; Android `getDefaultReactHost(exceptionHandler = ...)` (bare only). In a counted load inside the window of an unconfirmed update: mark failed, and once the failure is saved, reload (iOS) or restart (Android; a plain kill when the app is not in the foreground) into the previous bundle. Otherwise hand the error on unchanged. | Catches load errors and fatals that never reach JavaScript; keeps crash reporters working. | |
| R11 | Health window | The health gate starts at `<TorqProvider>`'s first commit, as in NitroUI, and calls `markHealthy` 5 s later. When a load becomes counted after the window started, native calls `onCounted` and the gate starts the window again. | One start signal for both SDKs. React Native's content-appeared signal can fail to fire after a reload (hot-updater #1554). | A native-only timer (J) |
| R12 | Assets | None in this design. RN ships in the same release as [update-assets.md](update-assets.md), which defines the manifest's asset field, the resolver and the device checks. UA PR 3 (the RN first slice: resolver, binary check, every asset listed as `from: "binary"`) merges right after PR 7; UA PR 6 ships the files. | RN resolves images next to the bundle file (Additional Resources, "React Native asset facts"), so an update without its assets shows none. One field, defined once. | RN before assets (F); an interim `requires.assets` (G) |
| R13 | Bundling | The bundle command the store build runs, as a child process under Node (`react-native/scripts/bundle.js`, or `expo export:embed`), with the template defaults or the `torq.json` `bundle` override, and `NODE_ENV=production`; then hermesc with React Native's flags plus `-g0`. `doctor` warns when the build files mention custom bundle settings that `torq.json` does not give. `register` rebuilds the bundle and compares it with the embedded one. | Same transforms and compiler flags as the store build; a difference shows at `register`, before any update ships. Metro runs under Node, not Bun. | Metro's `runBuild` in process (M); reading the settings from Gradle and Xcode files (T) |
| R14 | hermesc and bytecode version | One finder in `bundle/hermes.ts`. RN: iOS `ios/Pods/hermes-engine/destroot/bin/hermesc` when it exists, else `hermes-compiler` resolved from `react-native`; Android `hermes-compiler`. The bytecode version is not hashed: `publish` and `--check` compare the compiler's bytecode version with the `bytecode_version` of the registered builds on the fingerprint, and refuse a difference. A build nobody registered is compared with the version its devices reported, and only warns ([reported-bytecode.md](reported-bytecode.md)). | The same order as RN's own build scripts. The device already refuses a wrong bytecode version (`TorqStore.swift:656`); hashing it would split fingerprints between machines with different compilers. | Bytecode version in the fingerprint (N) |
| R15 | Error frames and maps | Reuse `errorFrames.ts` and the stored map format from [error-reports.md](error-reports.md). | Hermes prints `address at <file>:1:<offset>` frames for `-g0` bytecode: proved on bytecode version 96 (error-reports.md); version 99 is not verified (Open Questions). | |
| R16 | Coexistence | The plugin, `torq init` and `torq doctor` refuse a project that depends on `expo-updates`, `react-native-code-push`, `@revopush/react-native-code-push`, `@code-push-next/react-native-code-push`, `@hot-updater/react-native`, `react-native-update` (Pushy) or `react-native-ota-hot-update`. | Two update systems would both choose the bundle. | |
| R17 | Variants | One fingerprint per project and platform, covering every iOS app target and Android product flavor; the identity resource is written into every non-debug build. A native change needs new store builds of every variant; variants whose JavaScript differs publish to separate channels. | The fingerprint already hashes every variant's native code (the Xcode project, the Gradle files and the flavor source folders). Naming one variant needed target and flavor detection, a field in two files, a device check and refusals in three commands. | Name one variant per project (S) |
| R19 | Unhandled promise rejections (RN) | Reported as a `js_error` event with frames, never a failure, in the health window and after. Torq sets its tracker once, when its module loads (section 6). **Approved by the owner on 2026-12-12.** | A rejection at start, such as an analytics call made offline, does not show that the update is broken; failing on it would roll back good updates on offline devices. | Fail on a rejection in the health window (Q); keep every caller's tracker (U) |

R18 and R20 are not used: r6's rules under those numbers are withdrawn, and R9's headless rule replaces them.

### Where the work happens

```text
store build (Xcode / Gradle, Release)
  react-native-torq pod script phase / Gradle task
    ──▶ node scripts/torq-binary.mjs ──▶ torq-binary.json in the app
  RN's own bundle phase ──▶ main.jsbundle / index.android.bundle (Hermes bytecode)

torq publish (per platform)
  torq-rn-fingerprint (@expo/fingerprint 0.22.0 + Torq options) ──▶ fingerprint (same code as the build step)
  GET /v1/dash/binaries (console Worker) ──▶ reported / registered? bytecode versions? reach report
  node <bundle command> (template defaults or torq.json bundle) ──▶ main.js + main.js.map + assets dir
  banner line + main.js ─▶ hermesc <RN's flags> -g0 -output-source-map ─▶ main.hbc + main.hbc.map
  compose maps (error-reports) ─▶ PUT /v1/dash/releases/:id/source-map
  assets dir ─▶ update-assets.md: entries in the manifest (UA PR 3: all from the binary; UA PR 6: shipped)
  manifest { framework: "react-native" } ─▶ POST /v1/admin/releases (device Worker, unchanged route)

device (Release)
  iOS bundleURL() / Android jsBundleFile() ─▶ Torq: beginLaunch(counted) ─▶ the update file or nil (embedded)
  JS: <TorqProvider> ─▶ launch check (shared launch.ts, framework "react-native") ─▶ stageUpdate (shared core)
  health gate: first commit + 5 s (again after onCounted) ─▶ markHealthy
  error in the window of a counted load ─▶ reportFailure ─▶ reload once it is saved
```

### 1. Packages and the shared core

```text
packages/
  torq-native-core/            private; the only place shared device code is edited
    ios/       TorqStore.swift TorqVerify.swift TorqConfig.swift TorqScreenshotMath.swift TorqBinary.swift
               TorqLaunchRule.swift
    android/   TorqStore.kt TorqVerify.kt TorqBase64.kt TorqConfig.kt TorqScreenshotMath.kt TorqBinary.kt TorqLaunchRule.kt
               (package com.margelo.nitro.torq)
    js/        runtime.ts core.ts provider.tsx useTorq.ts launch.ts updateStore.ts installReport.ts launchWait.ts
               reload.ts errors.ts report.ts types.ts errorFrames.ts, and the tests (*.test.ts, fakes.ts)
    tests/     swift/ kotlin/ vectors/          (moved from nitro-ui-torq/tests)
  torq-rn-fingerprint/         private; Torq's options around @expo/fingerprint;
                               bundled into torq-cli and react-native-torq
  nitro-ui-torq/               published; core copies at their current paths; NitroUI glue only
  react-native-torq/           published, new
```

#### The seam

Today `TorqProvider.tsx` imports `updateRuntime.ts` (`frameworkId`, `isRelease`, `updateStore`),
`reload.ts`'s `reloadNow`, `feedbackRuntime.ts`'s `flushFeedbackAtLaunch`, `useTorqFeedbackReplies.ts`'s
`feedbackRepliesStore`, `errors.ts`'s `installErrorCapture` and `report.ts`'s `setReportSink`; `useTorq.ts` imports
`updateRuntime.ts`. `updateRuntime.ts` reaches NitroUI's runtime: the `NitroModulesProxy` global (its `buildType`
says Release), the `__nitroUIFramework` global (the framework id), `nitroProxy()` (asks the binary for a hybrid class
or an image) and the announcement store. The core cannot import any of that. It takes it as one object instead:

```ts
// torq-native-core/js/runtime.ts
interface TorqRuntime {
  framework: 'nitro-ui' | 'react-native'
  native: TorqLaunchNative                    // the store methods launch.ts, updateStore.ts and installReport.ts call;
                                              // UA PR 3 adds an optional fetchAssets (getLoadedAssets and
                                              // readAssetFile are SDK methods, not core ones)
  isRelease(): boolean
  frameworkId(): string
  launchOptions(): Omit<LaunchCheckOptions, 'native' | 'frameworkId' | 'framework'>
                                    // fetch, hasHybridClass, hasImage, onAnnouncements
  reloadNow(): void
  installErrorCapture(sink: ErrorSink): void
  afterLaunchCheck?(): Promise<void>          // NitroUI: flushFeedbackAtLaunch,
                                              // then feedbackRepliesStore().refreshDue()
  onCounted?(restart: () => void): void       // React Native: called when countLaunch() counts this load (R11)
  errorFrames: boolean                        // the default of <TorqProvider errorFrames> (error-reports.md); true
  bundleFile(): string | null                 // the running bundle's file: bundleFileOf(new Error().stack)
                                              // UA PR 3 adds an optional assetSelfCheck
}

// torq-native-core/js/core.ts
function createTorqCore(runtime: TorqRuntime): {
  updateStore(): UpdateStore                  // the singletons updateRuntime.ts holds today
  checkForUpdate(): Promise<CheckResult>
  applyUpdate(): boolean
  reload(): void                              // createReload, wired as updateRuntime.ts does today
  reportError(error: unknown): void           // report.ts
  TorqProvider: ComponentType<TorqProviderProps>   // provider.tsx: TorqProvider's body today
  useTorq(): TorqInfo                         // useTorq.ts
}
```

Each SDK has one runtime file that builds the object and calls `createTorqCore` once:
`nitro-ui-torq/src/updateRuntime.ts` (its current helpers become the object's fields) and
`react-native-torq/src/runtime.ts`. Each `index.ts` exports from that instance. What stays NitroUI's own:
`TorqLoader.swift`, `TorqActivity.kt`, `TorqLoadHook.kt`, `HybridTorq.*`, `TorqScreenshot.*`, `proxy.ts`, `nativeUi.ts`,
announcements, feedback and the banner. PR 1 makes this split with no behaviour change, and lists which tests move to
the core and which stay in `nitro-ui-torq`.

#### How the copies work

`scripts/sync-core.ts` copies each core file to a fixed path in each published package, with a first-line comment
"Generated from packages/torq-native-core/<path>. Edit it there." The paths in `nitro-ui-torq` are the paths those
files have today (such as `ios/TorqStore.swift`, `android/src/main/java/com/margelo/nitro/torq/TorqStore.kt` and
`src/launch.ts`), so its `Package.swift`, nitrogen config and imports do not change. One exception: the core's
`useTorq.ts` replaces NitroUI's, and NitroUI takes the hook from its core instance. `sync-core --check` exits 1 and
names each file that differs. It runs in CI's `linux` job and at the start of `scripts/pack.ts`. The full table is in
the Detailed Implementation Plan. The Swift and Kotlin unit tests
and the e2e device programs build from the core folder. `TorqScreenshotMath` is NitroUI's (feedback screenshots), but
its tests sit in the shared Swift and Kotlin test packages (`TorqTests.swift`, `FeedbackTests.kt`), so it moves with
them; `sync-core` copies it into `nitro-ui-torq` only.

#### The launch state

The shared store keeps this in `state.json` (`TorqStore.swift:79-107`, `beginLaunch` at `:274-308`, failures at
`:311-363`; the Kotlin twin matches). R9 changes when a load counts as an attempt, and stops an uncounted load from
deciding anything.

| Field | Meaning |
|-------|---------|
| `pending` | A verified update `stageUpdate` wrote, waiting for the next launch. |
| `current` | The update a launch runs; nil means the embedded bundle. It carries `confirmed` and `attempts`. |
| `confirmed` | The update has passed its health window once on this device. **Unconfirmed** means not yet. |
| `attempts` | Counted launches of an unconfirmed `current`. |
| `previous` | The last confirmed update before `current`: where a rollback goes (nil: the embedded bundle). |
| `failed` | Update ids this device never runs again; the launch request sends them as `failedUpdateIds`. |
| `loaded` | The id this process loaded. In memory only. |

| Step | What it does |
|------|--------------|
| `beginLaunch(counted)` | If `pending` is set and `current` is unconfirmed with 1 or more attempts, `current` first fails with `not_marked`. Then `pending` becomes `current` (unconfirmed, 0 attempts), and a confirmed `current` becomes `previous`. If `current` is still unconfirmed with 1 or more attempts, the last counted launch never confirmed it, so it is marked failed with reason `not_marked`. Then, for a counted load of an unconfirmed `current`, `attempts += 1`. Sets `loaded`. If the save fails and `current` is unconfirmed, the confirmed `previous` (or the embedded bundle) loads instead, with nothing failed (torq.md step 8). |
| `countLaunch()` (new, R9) | For a headless launch that shows a screen later: `attempts += 1`, once, if `loaded` is still `current` and unconfirmed. From then on the load is counted. |
| `markHealthy` | Called by the health gate 5 s after the window starts with no error: confirms `current` when it is `loaded`, sets `attempts` to 0, and queues the `applied` event (the event that tells the server this device runs the update). New: during an uncounted load it does nothing and returns false. |
| `reportFailure(reason)` | Marks `loaded` failed with the reason (`js_error`, `load_error`) and returns whether the failure was saved. New: during an uncounted load it does nothing and returns false. When the save succeeded it sets `failureSaved` to `loaded` (in memory only; `markHealthy`'s `hook_miss` never sets it). |
| Marking failed (in `beginLaunch` and `reportFailure`) | Adds the id to `failed` and queues a `failed` event. If it is `current`, `previous` becomes `current` (confirmed), or the embedded bundle runs when there is none. Drops it from `pending`. |
| `save()` | Writes `state.json`. New: returns whether the write succeeded, so callers reload or restart only after a saved failure (sections 4 and 5). |
| `resetToEmbedded()` | Runs when the server's launch answer is `rollBackToEmbedded` (a developer rolled back to the store build): clears `current`, `previous` and `pending`. |

So an update fails with `not_marked` when a counted launch ran it and no `markHealthy` followed before the next
launch: the app crashed natively, was killed, or was left within 5 s. R9 keeps headless launches out of that count.

#### What the core gains (PR 2)

NitroUI behaviour stays unchanged.

*   The new steps in the tables above. `beginLaunch` takes `counted: Bool = true`, so NitroUI calls `beginLaunch()`
    as today and never has an uncounted load.
*   `TorqEnvironment.framework` (`"nitro-ui"` or `"react-native"`) replaces `static let framework`
    (`TorqStore.swift:206`, and the Kotlin twin). `stageUpdate` compares the manifest's framework with it. A manifest
    without `framework` counts as `nitro-ui`, the protocol default (`admin.ts:155`), so a React Native binary refuses
    it as `incompatible`.
*   `TorqLaunchRule`: the counting rule of each platform as a pure function, so the shared vectors test it: iOS
    (`scenesConnected`, `applicationState`) and Android (whether the created activity is a `ReactActivity`).
    iOS's file also holds `TorqFatalAction.decide`, the fatal handler's choice between the three cases of section 4 as a
    pure function of the store's state, which `TorqFatal` acts on and the test package covers case by case.
*   `TorqBinary`: reads and validates `torq-binary.json` (section 2) from a URL or stream; returns nil on any problem.
*   JavaScript: `launch.ts` takes `framework` from the runtime in `LaunchCheckOptions` and `HealthGateOptions` instead
    of the `FRAMEWORK` constant. The health gate asks for a reload unless `reportFailure` returned `false`. NitroUI's
    `reportFailure` returns nothing, so NitroUI reloads as today with no change to its spec, and so does an update
    that runs on an older binary. A `false` result sends the error as a `js_error` event instead.

New core test vectors, which Swift and Kotlin both run:

*   `begin-launch.json` gains headless-launch cases: a headless launch then a UI launch; two headless launches; a
    headless launch that crashes, then a UI launch; `markHealthy` and `reportFailure` during an uncounted load and
    after `countLaunch`. It also gains a `reportFailure` whose save fails, followed by the next counted launch.
*   A new `launch-rule.json` covers `TorqLaunchRule`. iOS: a scene connected while `applicationState` is
    `.background`; no scene and `.background`; no scene and `.inactive`. Android: a `ReactActivity`, and another
    activity created first in a headless process, such as a call screen.
*   `stage-update.json` gains `react-native` manifests, and a `nitro-ui` environment refusing a `react-native` manifest
    (the existing protocol-v2 case).

### 2. The identity resource, `torq-binary.json`

[binary-registration.md](binary-registration.md) no longer defines this file, because nothing writes it for NitroUI
0.5 builds. This design defines it for RN builds; a NitroUI writer can adopt the same `v: 1` shape later.

```json
{
  "v": 1,
  "framework": "react-native",
  "platform": "ios",
  "frameworkId": "<64 hex: the fingerprint>",
  "engine": "expo-fingerprint@0.22.0+torq1",
  "sources": [
    { "type": "dir", "id": "ios", "hash": "<64 hex>" },
    { "type": "package", "id": "node_modules/react-native/package.json", "hash": "<64 hex>" }
  ],
  "writer": "react-native-torq@0.5.0"
}
```

*   **`sources`** is `@expo/fingerprint`'s source list: each source's type, its path or contents id, and its hash, never
    file contents. `register` and `doctor` use it to name what differs (`diffFingerprints`).
*   **Where.** iOS: `ReactNativeTorq.bundle/torq-binary.json`, a resource bundle the pod declares empty and its script
    phase fills, as expo-updates does with `EXUpdates.bundle` (`ios/EXUpdates.podspec:148-166`, MIT). With
    `use_frameworks!` it sits under `Frameworks/ReactNativeTorq.framework/`. Android: the asset `torq-binary.json`,
    from a generated assets folder of the library module that the app's merge picks up. Every non-debug build of
    every variant gets it.
*   **No bundle hash, no bytecode version.** The step runs before RN's bundle phase, so the file cannot describe the
    embedded bundle. `register` reads the bundle's SHA-256 and bytecode version from the artifact.
*   **Who writes it.** `react-native-torq/scripts/torq-binary.mjs`, built from `torq-rn-fingerprint` at pack time, with
    `scripts/ExpoConfigLoader.js` beside it (section 3). iOS: the pod's script phase, before compiling, skipped when
    the configuration defines `DEBUG` (the condition `#if DEBUG` in `bundleURL()` reads), using the Node of the app's
    `.xcode.env` as RN's own phase does. Android: a Gradle task for each non-debug variant that adds the file as a
    generated asset. A failure stops the build with the script's message: a Release build without the resource would
    run with Torq off. PR 5 lists the build settings of both.
*   **Checks that it landed.** Android: no build-time check. A check inside the library's own build would see only the
    library's asset merge, which always holds the file; the app's merge would need wiring across projects. So
    `torq binaries register` is the Android check: it refuses an artifact without the file and compares its
    `torq-binary.json` with a fresh fingerprint of the checkout (section 8). iOS: a pod's phase runs before the app
    copies the pod's resources, so it cannot check the product; the Expo plugin adds a last app-target phase, "Torq:
    check identity resource", that fails the build when the `.app` lacks the file, and `torq init` prints the same phase
    for bare apps. `register` refuses an artifact without it in any case. The step reads the project tree outside the
    pod, so the podspec turns user-script sandboxing off for its target (not verified with the app's sandboxing on; Open
    Questions).
*   **Device.** `TorqBinary` reads it once per process. Missing, unparsable, or another framework or platform: Torq
    stays off, `Torq.bundleURL()` and `jsBundleFile()` return nil, `checkForUpdate()` returns
    `{ status: 'error', reason: 'unavailable' }`, and the app logs one line. The fingerprint is sent as `frameworkId`
    in the launch request and passed to `stageUpdate` and `markHealthy` by native code, not taken from JavaScript.

### 3. The fingerprint

`torq-rn-fingerprint` exports one function:

```ts
fingerprint({ root, platform, salt? }) -> { frameworkId, engine, sources }   // frameworkId: 64 hex
```

It calls `createFingerprintAsync(root, options)` of `@expo/fingerprint` 0.22.0 (MIT), pinned exactly in
`torq-rn-fingerprint/package.json`, with every option set by Torq:

| Option | Value | Why |
|--------|-------|-----|
| `platforms` | `[platform]` | One fingerprint per platform, as devices report one. |
| `hashAlgorithm` | `sha256` | 64 hex characters, the protocol's `frameworkId` format (`HEX64`). |
| `sourceSkips` | `ExpoConfigVersions`, `ExpoConfigRuntimeVersionIfString`, `ExpoConfigNames`, `ExpoConfigEASProject`, `ExpoConfigExtraSection`, `GitIgnore`, `EasJson`, `Easignore`, `AutolinkingConfigPaths` | None of these change native code: version and build numbers, names, EAS settings, `extra` and ignore files. `AutolinkingConfigPaths` drops absolute paths, so the hash does not depend on the folder. `PackageJsonScriptsAll` is not skipped: install scripts are hashed, and `fileHookTransform` keeps `preinstall`, `install`, `postinstall` and `prepare`. |
| `ignorePaths` | the library defaults; `**/android/local.properties`, `**/ios/*.xcworkspace/**/*`, `**/android/.idea/**/*`, `**/android/**/*.iml`, `**/android/.kotlin/**/*`; and every file under `ios/` and `android/` that git does not track (`git ls-files --others`), when the app root is in a git checkout | The native folders count by their tracked files only, so what CI copies in (`google-services.json`, `GoogleService-Info.plist`, a keystore, `xcuserdata`, `.xcode.env.local`) changes nothing (spike 4). Without git every file counts, and `register` catches a difference. |
| `fileHookTransform` | removes, before hashing: in `ios/*.xcodeproj/project.pbxproj`, the lines `MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`, `DEVELOPMENT_TEAM`, `CODE_SIGN_*` and `PROVISIONING_PROFILE*`; in `android/app/build.gradle(.kts)`, `versionCode` and `versionName`; in `ios/Podfile.lock`, the `COCOAPODS:` line; in the app's `Info.plist`, the `Torq` dictionary and literal `CFBundleShortVersionString` and `CFBundleVersion`; in `AndroidManifest.xml`, every `dev.torq.*` meta-data element; in the Expo config, the other platform's section (`android` for iOS, `ios` for Android); in the project's `package.json` scripts, everything but `preinstall`, `install`, `postinstall` and `prepare` | Version bumps, signing settings fastlane writes, the builder's CocoaPods version, Torq's own config (which `keys certify` changes after a key rotation) and the other platform's settings don't change this binary's native code. Install scripts can (a `postinstall` that patches native code). Spike 4 checked each. |
| `extraSources` | `contents` `torqEngine` = the engine string; `contents` `torqNativeSalt` = `torq.json` `nativeSalt` when set; for each autolinked package under `node_modules` whose lockfile entry is a git or tarball URL or names a patch, a `contents` source `torqLockEntry:<name>` holding the entry's resolved value (a git commit, a tarball URL and its integrity hash) and the identity of each patch (`patch <identity>`) from `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml` or `bun.lock`; for each `.yarn/patches` folder of the project, and each `patches` or `.yarn/patches` folder above it up to the workspace root, a `contents` source `torqPatches:<path from the workspace root>` holding the files git tracks in it | The engine makes a change of library or options a new id on purpose. The salt covers what no file shows. A package from outside the registry can change its native code without changing its version, but not without changing its resolved value. A patch changes a package's code without changing its version, wherever the patch file is kept. |
| `nativeModuleSourceType` | `'package'` | An autolinked registry package counts by `name@version`; a module whose path is not under `node_modules` (a workspace or `link:` package autolinking reports by its real path) counts by its whole folder (`sourcer/Utils.js:59-79`, `utils/Path.js:174`). |
| `configPluginSourceType` | `'package'` | Config plugins from `node_modules` count by `name@version`; plugins in the repository count by their files (`Fingerprint.types.d.ts:78-84`). Both values are the `balanced` preset's (`Presets.js:33-38`), written out so a library default can't move them. |
| `useRNCoreAutolinkingFromExpo` | `false` for an app that is not an Expo app (see the checks below); not set for an Expo app | A bare app gets React Native's autolinking from the React Native CLI even when the library finds an `expo` in a workspace root (there it would run Expo's command and write `rncoreAutolinkingConfig:<platform>`, which fails the guard). An Expo app keeps the library's default (or the project's `fingerprint.config.js`), so Torq's option never changes its id. |
| `silent` | `true` | Explicit options win over a project's `fingerprint.config.js`. Of the options Torq sets, only `ignorePaths` takes the config's additions; `useRNCoreAutolinkingFromExpo` (for an Expo app) and `enableReactImportsPatcher` stay the config's. |

**What it hashes**, from spikes 3 and 4 and the library source:

*   **Bare app:** the tracked files of `ios/` or `android/` minus the ignores, with the `fileHookTransform` removals (so
    `Info.plist`, `Podfile`, `Podfile.lock`, Gradle files, flavor source folders and native sources all count); the
    output of `npx react-native config`; the `package.json` of `react-native` and of each autolinked registry package,
    and the lockfile entry of each one installed from git or a tarball (the package is named by the folder after the last
    `node_modules/`, so pnpm's and Bun's isolated installs, and a package inside another package, count) and the
    identity of each patch the lockfile names for it (a Yarn `patch:` resolution's `hash=`, pnpm's `patchedDependencies`
    hash or the package's own `patch_hash`, not a peer's, the content of the file Bun's `patchedDependencies` names), which is how a patch kept in any
    folder counts; the project's install scripts; patch folders (the library hashes `<root>/patches` whole, with files git does not track and a lone `.gitkeep`; Torq adds the
    files git tracks in `.yarn/patches` of the project and in the `patches` and `.yarn/patches` folders of every folder
    up to the one with the lockfile (or the git checkout's top, when the lockfile is above it), each as a `torqPatches:` source named by its path from that folder; a folder
    with only `.gitkeep` adds nothing). A patch-package folder with another name counts only when the lockfile names its
    patches. For each platform's fingerprint, a dependency of `npx react-native config` with no code for that platform
    is taken out of the result, its package source and its entry in the config, and the hash is recomputed the way the
    library does. "No code" means the CLI reports none for the platform and the installed package folder has none either
    (for iOS no `.podspec`, `.xcodeproj`, `.xcframework`, `.framework`, `.a` or `.dylib`, and no `.m`, `.mm`, `.swift`
    or C-family `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hpp` file; for Android no Gradle file, `.aar`, `.jar`, `.so`, `.java`,
    `.kt` or C-family file, and no `CMakeLists.txt`; searched at most 8 folders down, skipping `node_modules`, `Pods`, `build` and `.git` and symlinked folders), so a
    package linked by hand with autolinking turned off for a platform, or a library with sources and no podspec that the
    app's own `ios/` folder links, still counts there; a workspace or `link:`
    package (its folder is outside `node_modules`), one whose folder cannot be found, and one the app's own `react-native.config.*` names (text match; it may be linked by hand from a file outside its folder), always count. A result with
    none to take out is left as it is. The patch folders count whole, so an edit to a patch of a JS-only package also
    moves the id; that is the safe direction, and a patch a lockfile names is also counted by the lockfile identity.
*   **Expo CNG app:** the Expo config as `npx expo prebuild` sees it, minus the skipped fields and the other
    platform's section; Expo's and RN's autolinking results; the `package.json` of each native package, `expo` itself
    included. The library reads `.gitignore` files directly to see that `ios/` and `android/` are generated, and then
    ignores them, so a build machine with generated folders and a CI job with none agree. A separate Expo SDK input
    is not needed: `expo`'s own `package.json` is a source.
*   **Left out:** JavaScript-only packages, JavaScript source, version and build numbers, the app's name, and the
    Hermes bytecode version (R14).

**Variants (R17).** One fingerprint per project and platform covers every iOS app target and Android product flavor:
the Xcode project, the Gradle files and the flavor source folders are all hashed. So an update reaches every variant
built from a checkout with that fingerprint. A native change gives a new fingerprint, and every variant needs a new
store build to get updates published after it; the reach report lists the old ids. Variants whose JavaScript differs
publish to separate channels. The docs say both.

**Checks Torq adds around the call:**

*   **Autolinking must have worked.** The library catches a failed `npx react-native config` and goes on without it:
    spike 3 lost every native package (4 sources became 2) when the RN CLI was missing. Torq fails unless the
    sources include the `react-native` package and the autolinking results the library should have computed:
    `rncoreAutolinkingConfig` for an app that is not an Expo app; with it `rncoreAutolinkingConfig:<platform>` (the library gets it
    from `expo-modules-autolinking react-native-config` and drops it without an error when that fails). Whenever
    `expo-modules-autolinking` resolves from the project root the way the library resolves it (`expo`, then
    `expo-modules-autolinking` from there, so a workspace root's counts), Torq also wants
    `expoAutolinkingConfig:<platform>`, because the library runs `expo-modules-autolinking resolve` and drops its result
    the same way. Torq decides Expo like this: the app is an Expo app when its `package.json` lists `expo`, or when
    `expo-modules-autolinking` resolves (so Expo's autolinking can run, as above) and, for the platform being
    fingerprinted, its native folder is missing (only `expo prebuild` makes it, unless the app's `react-native.config.*` sets a
    `sourceDir`, which moves a React Native CLI app's native project; such an app stays on the React Native CLI path) or holds Expo's hooks: `ios/Podfile` mentions `use_expo_modules` or `expo-modules-autolinking`, or
    `android/settings.gradle(.kts)` mentions `useExpoModules`, `expo-autolinking-settings` or `expo-modules-autolinking`.
    Config files such as `app.json` do not decide: a react-native-test-app bare app has `ios` and `android` keys in
    its flat `app.json`, and an Expo app can have a flat one with only a `scheme`. Without `expo-modules-autolinking`
    the library writes no Expo result to check, so nothing else counts then (an `expo` key left in `app.json` by an old
    bare template must not make every check fail). The build of an Expo app autolinks with Expo's command even when
    `expo` is hoisted to a workspace root, so such an app counts as Expo. For an app that is not an Expo app (the React
    Native CLI path) it sets `useRNCoreAutolinkingFromExpo: false`, so React Native's autolinking comes from the React
    Native CLI even when the library finds an `expo` in a workspace root. The Expo sources that root `expo` adds stay in
    that bare app's id. For an Expo app
    it leaves the option to the library and the project's `fingerprint.config.js`, and also accepts
    `rncoreAutolinkingConfig` there, which the library writes when the config turns the option off. The error names the command to run to see why.
*   **One engine on both sides.** `react-native-torq/package.json` carries
    `"torq": { "fingerprintEngine": "expo-fingerprint@0.22.0+torq1" }`. `doctor` and `publish` exit 1 when the app's
    installed `react-native-torq` names another engine than the CLI's, because the build would compute a different
    id.
*   **`Podfile.lock`.** `doctor` warns when a bare app has `ios/Podfile` but no tracked `ios/Podfile.lock`: the lock
    file then counts nowhere, and pods resolved differently on the builder go unseen.
*   **Expo config read with the build's environment.** An `app.config.js` that reads environment variables gives
    another fingerprint when they differ (spike 4: `API_HOST` unset against `prod` moved the iOS fingerprint). The docs
    say to run `publish` with the environment of the store build (for EAS, the build profile's `env`). `register`
    exits 1 when the fingerprints differ.

**Changing the engine.** A new `@expo/fingerprint` version or a change to Torq's options changes every RN app's
fingerprint. 0.5 has one engine, so a CLI with a new engine cannot compute the id of builds made with the old one:
devices on those builds get no updates it publishes, until users install a new store build. The pin moves only with a
Torq minor release whose notes say so, and `+torqN` counts option changes made after the first release with React
Native support; changes before it keep `+torq1`, because no store build carries an earlier engine. Until a team's old builds are gone, the team
publishes to them with the old CLI and `react-native-torq` versions (pinned in a second CI job) and to new builds with
the new ones. A later CLI that changes the engine must also compute every engine recorded on the app's binaries and
publish to each matching id (Future Improvements). 0.22.0 is used for SDK 59 too (whose `expo` asks for ^0.23.0,
published under `next`); PR 4's fixtures check it there.

**How it ships.** `@expo/fingerprint` spawns its config loader as `node <dir>/ExpoConfigLoader.js`, next to its own
file. `packages/torq-cli/build.ts` bundles `torq-rn-fingerprint` into `dist/bin.js` and builds the library's
`build/ExpoConfigLoader.js` as a second output, `dist/ExpoConfigLoader.js` (CommonJS, target Node); `package.json`
`files` lists it, and `@expo/fingerprint` is a dev dependency, so the published CLI keeps no runtime dependencies.
`react-native-torq`'s pack does the same for `scripts/torq-binary.mjs` (target Node). Spike 3 built both ways and got
the unbundled hashes under Bun 1.4.0 and Node from a folder with no `node_modules`. Minified, the bundled fingerprint
code (in `bin.js` or `torq-binary.mjs`) is about 181 KB and `ExpoConfigLoader.js` about 137 KB.

`nativeSalt` covers native inputs no file in the checkout shows, such as a Gradle dependency resolved from a moving
version range, or a `file:` or workspace package whose lockfile entry does not change with its code. A change the
fingerprint misses costs one failed launch per device only when the mismatch shows within the health window. When it
shows later (a screen that calls a missing native method), the update is already confirmed and breaks that screen on
every session until the next update or store build; nothing rolls it back. The hashing rules above exist to make such
misses rare; the docs list what they cannot see.

### 4. iOS integration

Bare (React Native 0.88 and 0.89 templates put the factory delegate in `SceneDelegate.swift`):

```swift
import ReactNativeTorqLoader
...
override func bundleURL() -> URL? {
  #if DEBUG
  RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
  #else
  Torq.bundleURL() ?? Bundle.main.url(forResource: "main", withExtension: "jsbundle")
  #endif
}
```

Expo SDK 58 and 59 put it in `AppDelegate.swift`'s `ReactNativeDelegate`; the plugin inserts
`#if !DEBUG if let url = Torq.bundleURL() { return url } #endif` as the first lines of `bundleURL()`.

#### The loader pod

`react-native-torq` has two pods on iOS. `ReactNativeTorq` is the Nitro module (`HybridTorq`, the generated code, the
identity-resource script phase). `ReactNativeTorqLoader` (`ReactNativeTorqLoader.podspec`, files under `ios/loader/`)
is Swift only, and nothing in its interface mentions C++ or Nitro. The app imports only the loader. It cannot import
the Nitro pod: that module's public headers include NitroModules' C++ headers, which the app target cannot resolve
(measured: `fatal error: 'HybridObjectPrototype.hpp' file not found`; with C++ interop on, still one more error in the
generated Swift header).

*   The loader owns everything needed at load time: the `TorqEnvironment` construction, the store queue, the store,
    `Torq.bundleURL()`, the launch counting hooks, the fatal handlers and the read of `torq-binary.json`. The core
    copies (`TorqStore` and the rest) are in `ios/loader/core/` and nowhere else, so no symbol is defined twice.
*   `ReactNativeTorq` depends on the loader (`s.dependency`) and calls it through `TorqModuleAPI`, a public enum of
    Foundation-typed functions meant for the module, not for apps.
*   The loader finds the resource in `ReactNativeTorq.bundle`, in the app's bundle or, with dynamic frameworks, in
    `Frameworks/ReactNativeTorq.framework` (section 2). The pod that writes the file stays `ReactNativeTorq`.
*   **Autolinking.** React Native's autolinking reads one podspec per package, and a podspec cannot point a dependency
    at a local path, so CocoaPods would not find the loader (`Unable to find a specification for
    ReactNativeTorqLoader`, measured). While autolinking reads `ReactNativeTorq.podspec` inside the Podfile, the
    podspec adds `pod 'ReactNativeTorqLoader', :path => <package folder>` to the current target, the same entry
    autolinking makes for the module. The Podfile needs no edit. This leans on how `use_native_modules!` evaluates the
    podspec (it checks that `autolinking.rb` is on the call stack, and does nothing in any other evaluation); the
    `smoke:pack` runs check it on each React Native version Torq supports.

`Torq.bundleURL()` (`ios/loader/Torq.swift`, main thread):

1.  On first call: load `TorqConfig` and `TorqBinary`; nil if either is missing. Build the store, on the store thread
    (end of section 5), with `framework: "react-native"`, `embeddedBytecodeVersion` from `main.jsbundle`, `hasFont`
    false. Install the fatal
    handlers (R10), observe `RCTTriggerReloadCommandNotification`, `RCTJavaScriptDidFailToLoadNotification` and
    `UIScene.willEnterForegroundNotification`. If `state.json` exists and cannot be read (a launch before the first
    unlock), the store is off for this call: return nil, delete nothing, install nothing, and build the store again on
    the next call (a reload after the unlock). Do not look at `isProtectedDataAvailable`: a background launch while the
    device is locked again still reads `state.json` and is handled by R9.
2.  If this call starts a load (the first call of the process, or the first after a reload command was posted), run
    `beginLaunch(counted:)` with `TorqLaunchRule`'s iOS answer: counted when `UIApplication.shared.connectedScenes` is
    not empty or `applicationState` is not `.background`. If not counted, `countLaunch()` runs at the first
    `UIScene.willEnterForegroundNotification`, and the native module calls `onCounted` (section 6). Other calls (any
    code may read `bundleURL`) return the same answer without a new `beginLaunch`.
3.  Return the update's file URL, or nil for the embedded bundle.

React Native reads `bundleURL()` when the host starts and again before each reload, and posts
`RCTTriggerReloadCommandNotification` before it reloads, so step 2 knows a new load is coming (Additional Resources,
"Source evidence").

#### Why the rule has two halves (R9)

Every template Torq supports starts React Native from `scene(_:willConnectTo:)`, and the host reads the bundle URL at
once (Additional Resources, "Source evidence"). So `bundleURL()` runs inside `willConnectTo`. There `applicationState`
is expected to be `.background` even on a normal cold start (not verified; Open Questions). A rule on
`applicationState` alone would leave every cold start uncounted until the app became active, and an update that
crashed natively before that would never be counted. A scene connecting means the system is putting up UI. A
background launch, such as a silent push, connects none, and in these templates does not start React Native.

The `applicationState` half is for apps upgraded from older templates that start React Native in
`application(_:didFinishLaunchingWithOptions:)`, with no scene. There a UI launch is expected to be `.inactive` and a
background launch `.background`.

Not verified: that the connecting scene is already in `connectedScenes` during `willConnectTo` (Open Questions). If
it is not, the load counts at `willEnterForeground`, which UIKit sends right after `willConnectTo` on a cold start.

#### Reload

HybridTorq's `reload()` posts nothing itself: it calls `RCTTriggerReloadCommandListeners("Torq")` on the
main thread. The shared `createReload` still defers it until an update's first run is healthy.

#### Fatal errors (iOS, R10)

In Release, a fatal JavaScript error goes `RCTInstance._handleJSError` →
`RCTExceptionsManager.reportFatal` → `RCTFatal` → the fatal handler, or an `NSException` when none is set
(`RCTAssert.m:122-150`); a bundle that fails to load goes `handleBundleLoadingError` → `RCTFatal`
(`RCTInstance.mm:519-533`). Torq's handler, the same for bare and Expo apps, takes the first case that applies:

1.  JavaScript already reported it and the failure was saved: the health gate called `reportFailure("js_error")`,
    which returned true, and asked for a reload. That call already rolled `current` back, so this case is checked
    first. Nothing more: the reload is on its way. The store keeps the id of such a failure in `failureSaved`, set only
    after the write to `state.json` succeeded. `failed` is not the test: `markFailed` changes it in memory before the
    save, so after a failed save it holds the id and no reload is coming. Then the error goes on to case 3.
2.  The load is counted and `loaded` is the unconfirmed `current`, so its window has not passed. Then:
    *   `RCTJavaScriptDidFailToLoadNotification` was posted for this load: `reportFailure("load_error")`.
    *   Otherwise: `reportFailure("js_error")`.

    If the failure was saved, Torq calls `RCTTriggerReloadCommandListeners("Torq rollback")` asynchronously on the
    main queue. It never calls it from inside the fatal path, so the instance is not torn down from within its own
    error handling; expo-updates' `ErrorRecovery.swift` does the same. The reload loads the previous bundle or the
    embedded one. If the save failed, a reload would load the same update again, so Torq logs one line, does not
    reload, and goes on to case 3. The next cold start fails the update with `not_marked`, since its attempt was saved
    at launch (an update whose attempt could not be saved at launch does not run; torq.md, `beginLaunch` step 8).
3.  Otherwise: call the previous handlers with the error, as if Torq were not there, with Torq's handlers taken out
    only for that call and put back after it. A previous handler that does not end the process (some crash reporters
    only record) leaves Torq installed for the rest of the process and after later reloads. With no previous handler,
    `RCTFatal`'s default raises. expo-updates' `ErrorRecovery.swift` saves and calls the previous handlers the same way
    (MIT). An uncounted load always ends here (section 7).

### 5. Android integration

Bare (`MainApplication.kt`):

```kotlin
import com.margelo.nitro.torq.reactnative.Torq
...
override val reactHost: ReactHost by lazy {
  getDefaultReactHost(
    context = applicationContext,
    packageList = PackageList(this).packages,
    jsBundleFilePath = Torq.jsBundleFile(applicationContext),
    exceptionHandler = Torq::handleInstanceException,
  )
}
```

Expo: the plugin adds `jsBundleFilePath = Torq.jsBundleFile(applicationContext),` as the first argument of
`ExpoReactHostFactory.getDefaultReactHost(` (it takes the parameter, `ExpoReactHostFactory.kt:102-108` in SDK 59). The
parameter is the same in SDK 58 (`ExpoReactHostFactory.kt:97-106` in `expo` 58.1.2: `jsBundleFilePath: String? = null`
after `jsBundleAssetPath`). `ExpoReactHostFactory` has no `exceptionHandler` parameter in either, so Expo apps on
Android rely on JavaScript's handler. Errors JavaScript never sees (a bundle that fails to load, an error while it
evaluates) are caught only by the next launch's `not_marked`.

`Torq.jsBundleFile(context)` (once per process; React Native reads the path once, `DefaultReactHost.kt:74-87`):

1.  Load config and `TorqBinary` from assets; null if missing or in a debug build. Build the store on the store thread
    (end of this section).
2.  Ask the launch gate, `TorqLaunchGate`, whether a `ReactActivity` of this process has been created.
    *   **Rule.** Only a `ReactActivity` counts. A push can start a process headlessly and then show a native call
        screen, a payment sheet or a notification trampoline. That shows no React Native and must not make the
        update's next launch a `not_marked` failure. An app whose launcher is a splash activity counts when its
        `ReactActivity` is created.
    *   **Registration.** The launch gate is a set of `Application.ActivityLifecycleCallbacks` that
        `TorqInitProvider`, a `ContentProvider` in the library's manifest, registers in its `onCreate`. Android
        creates a process's content providers before it calls `Application.onCreate`, so the launch gate sees every
        activity of the process. Registering the callbacks in `jsBundleFile` itself would be too late:
        `MainActivity`'s `onActivityCreated` has already been dispatched.
    *   **Order on a UI launch.** `ReactActivity.onCreate` calls `super.onCreate`, which dispatches
        `onActivityCreated`, before its delegate asks for the React host (`ReactActivity.java:60-62`,
        `ReactActivityDelegate.java:150-151`). So by the time the host asks for the bundle path, the launch gate has
        seen `MainActivity`, and the load is counted. A `HeadlessJsTaskService` asks with no activity: the load is a
        headless launch. When a `ReactActivity` is created later in the same process, `countLaunch()` runs and the
        native module calls `onCounted` (section 6).
    *   **Fallback.** If an app removes the provider from its merged manifest, the launch gate registers in
        `jsBundleFile` and every load counts, as NitroUI's do; the docs say not to remove it.

    hot-updater's `ActivityStartGate.kt` handles the same case (MIT; the idea, not the code).
3.  `beginLaunch(counted)`; return the update file's absolute path, or null so React Native uses the
    `index.android.bundle` asset.

#### Reload (R8)

HybridTorq's `reload()` starts `TorqRestartActivity`, which runs in a process of its own, with the app's launch intent,
the current pid and the id of the app's task. The pattern is hot-updater's `HotUpdaterRestartActivity` (MIT) and Jake
Wharton's ProcessPhoenix (Apache-2.0). The restart is a cold start: `beginLaunch` runs, and a staged update applies.
`TorqRestartActivity`'s process runs `MainApplication.onCreate` like any process; `Torq.isRestartProcess(context)` tells
the app so it can skip its SDK setup and analytics there, as ProcessPhoenix's `isPhoenixProcess` does, and the docs show
it.

The restart activity has a task of its own (`taskAffinity=""`, `NEW_TASK | MULTIPLE_TASK`). It shows the app's window
background, with no splash screen of its own and no page animation, so the user sees an empty page and then the app. It
keeps the screen's rotation (`screenOrientation="locked"`): an app with one orientation would otherwise turn twice. In
this order it:

1.  removes the app's old task and kills the pid;
2.  waits until Android no longer lists that process, in two looks in a row, and until it is itself in front (after
    3 seconds it goes on anyway);
3.  starts the launch intent, once;
4.  closes when the app covers it, or 10 seconds after the start.

So the screen is not without an activity while the app restarts, and the app does not start in a task that is being
emptied. Up to 0.6.2 both happened: the restart activity shared the app's task, cleared it and finished at once. While
the app was still opening, a transition of the home screen could take that in and send the area of all apps to the
back, and the restarted app's window stayed black until the user closed the app (seen on emulators with Android 15).
The decisions are in `TorqRestartSteps`, which the JVM tests. The two processes overlap for a moment, so
`TorqRestartProvider` gives WebView a folder of its own in the restart's process: Android stops a process that opens
WebView on a folder another process holds.

Two cases differ. On a kiosk device (lock task mode) the restart activity stays in the app's own task, because Android
ends the lock when the first locked task is removed. Android refuses to close the last activity of that task as well, so
a page that has to stay starts the app each time the page is in front; otherwise a screen that went off in the middle of
a restart would leave the kiosk on an empty page. On Android 7.0 to 8.0 the lock ends all the same: starting the app
clears that task, and before 8.1 Android then drops its lock. An app that calls `startLockTask()` in `onResume` is
locked again within half a second (4 of 4 restarts each on 7.0 and 8.0, with no home screen between), so the docs ask
for that. Keeping the lock there would leave a page under the app after each restart.

While the user has pinned the app to the screen, Android refuses any new task without an error, so `reload()` returns
`false` there and a rollback ends the process.

Removing the old task counts as the user swiping the app away: `stopWithTask` services stop and others get
`onTaskRemoved`. The kill already ended them, and only Android's own restart of a sticky service differs.

Android can refuse the start without throwing. After a rollback the old process therefore ends itself after 10 seconds,
if nothing has ended it: the failed update does not run on.

A rollback restarts only after the failure is saved, and only into the foreground:

*   **The save failed.** A restart would load the same update again, so Torq kills the process without a relaunch.
    The next cold start fails the update with `not_marked`, since its attempt was saved at launch (an update whose
    attempt could not be saved at launch does not run; torq.md, `beginLaunch` step 8).
*   **The app is not in the foreground.** Android limits activity starts from the background (Android 10 and later,
    tighter from 14), and a rollback can come when the user has already left: the update throws at 3 s, after the
    user went home at 2 s. So the rollback first asks the launch gate whether an activity of the app is resumed. If
    not, or if starting `TorqRestartActivity` throws, Torq kills the process without a relaunch. The failure is saved,
    so the next cold start runs the previous bundle.

An app's own `Torq.reload()` while no activity of the app is resumed does nothing, logs one line and returns `false`
(`Torq.applyUpdate()` returns `false` too). The staged update applies at the next cold start, or at a later call while an
activity is resumed.

`reload()` is a rollback only after a saved failure. The store keeps the id of such a failure in `failureSaved`, set
only by a `reportFailure` whose save succeeded, as on iOS, and `TorqRollback.loadedFailed` tests it. `failed` is not
the test: `markFailed` changes it in memory before the save, so after a failed save it holds the id and nothing is on
disk, and a `hook_miss` from `markHealthy` adds to it with no rollback asked for. In both cases a `reload()` that the
app starts itself (`holdApp`, for example) is an ordinary reload: it restarts when an activity is resumed and is
logged and skipped when none is, and it never kills the process.

#### Fatal errors (Android, R10)

`Torq.handleInstanceException(e)`, bare apps only: in a counted load, inside the window of an unconfirmed update,
report the failure (`js_error`) and restart, or kill, as above. Otherwise, uncounted loads included, rethrow `e`,
which is what `DefaultReactHostDelegate` does by default (`exceptionHandler: (Exception) -> Unit = { throw it }`).

#### The store thread (iOS and Android)

`TorqStore` is not thread-safe, and React Native reaches it from several threads: the main thread (`bundleURL()`,
`jsBundleFile`, scene notifications, the launch gate's lifecycle callbacks), the JavaScript thread (every `HybridTorq`
method) and the fatal handlers. So `react-native-torq` runs every `TorqStore` call on one store thread.

*   **iOS:** a serial `DispatchQueue(label: "dev.torq.store")`, owned by `ios/loader/Torq.swift`. A caller that needs a
    result uses `storeQueue.sync`; a call already on the queue (checked with `DispatchQueue.getSpecific`) runs
    inline, so a nested call never deadlocks.
*   **Android:** a single-thread executor, `Executors.newSingleThreadExecutor` with one thread named `torq-store`,
    owned by `reactnative/Torq.kt`. A caller that needs a result uses `submit { }.get()`; a call already on that
    thread runs inline.
*   **Who uses it:** every `HybridTorq` method; the launch hooks (`bundleURL()` and `jsBundleFile` with their
    `beginLaunch`, and `countLaunch` from the scene notification and the launch gate); the fatal handlers'
    `reportFailure`; the rollback's check of the saved state.
*   **One construction site per platform.** `TorqEnvironment` is built only in
    `packages/react-native-torq/ios/loader/Torq.swift` and
    `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/Torq.kt`, the first time the
    store is needed. update-assets.md's UA PR 3 adds `TorqEnvironment.onStoreThread: (() -> Void) -> Void`, which
    must return only after the block has run. RN passes the same synchronous, inline-when-already-there dispatch as
    above (`storeQueue.sync` on iOS; `submit { }.get()` on Android). UA PR 3 sets `binaryHas` at the same site.

### 6. JavaScript API and the health window

```ts
import { Torq, TorqProvider, useTorq } from 'react-native-torq'

<TorqProvider waitOnLaunch={0}>{root}</TorqProvider>     // renders only its children
Torq.checkForUpdate(): Promise<CheckResult>
Torq.applyUpdate(): boolean
Torq.reload(): boolean
Torq.reportError(error: unknown): void
Torq.getLastInstallReport(): InstallReport | null
useTorq(): TorqInfo                                     // as in nitro-ui-torq
```

The types and behaviour are `nitro-ui-torq`'s, from the shared core. `react-native-torq/src/runtime.ts` builds the
`TorqRuntime` (section 1):

*   `framework`: `'react-native'`. `isRelease()`: `!__DEV__` and native has a binary. `frameworkId()`: from
    `native.getBinary()`. Native does not take it on trust: on both platforms `markHealthy`, `stageUpdate` and
    `fetchAssets` ignore the id JavaScript passes and use the one in the binary's own `torq-binary.json`.
*   `launchOptions()`: `hasHybridClass` and `hasImage` always true (RN manifests have empty `classes` and `images`);
    no `onAnnouncements`.
*   `reloadNow()`: `native.reload()`, once per runtime; errors after it skip React Native's handler. Native `reload()`
    returns a boolean: whether a reload or restart started. iOS returns true. Android returns false when no activity
    of the app is resumed and when the restart throws, and true otherwise, a rollback's restart or kill included. JS
    treats only `false` as "did not start"; a binary from before this returned nothing, and that counts as started.
    On `false` the runtime goes on as before: `reloading` is cleared, so later errors reach the gate and React
    Native's handler again, `Torq.reload()` returns `false` and forgets that it scheduled a restart, and
    `Torq.applyUpdate()` returns `false`, so a later call can try again. When iOS's wait (below) ends in `false`, the
    schedule is cleared the same way. On iOS it first
    sends `fetch('data:,')` and waits for it to settle (at most 1 s): React Native builds an instance's networking
    handlers on the first request that instance handles, from its module registry, and when that first request is
    handled after the reload has torn the registry down, the app aborts (`RCTAppSetupUtils.mm` puts a nil `BlobModule`
    in an array). Found by PR 11's iOS run; see the note under PR 11.
*   `errorFrames`: `true`. `bundleFile()`: `bundleFileOf(new Error().stack)`, the self-probe, as in NitroUI.
*   `installErrorCapture`: `ErrorUtils.setGlobalHandler` wrapping the previous handler.
    *   `react-native-torq` installs the wrapper when its module loads, not when the provider mounts, so errors in a
        headless launch, which never mounts the provider, are reported too. The provider's call only connects the
        health gate as the sink.
    *   The timer wrappers of `errors.ts` are not installed. React Native already routes errors from timers to the
        global handler, and wrapping both would count each error twice.
    *   On an error the wrapper hands it to the health gate. Inside the window, the gate calls `reportFailure` and
        asks for a reload unless it returned `false` (an uncounted load, or a failed save). Otherwise, and on a
        `false` result, the error is reported as a `js_error` event with its frames (error-reports.md).
    *   During a rollback, the wrapper skips the previous handler, so `RCTFatal` does not crash the app during the
        reload. Otherwise it calls the previous handler.
    *   `ErrorCatcher` catches render errors, which never reach the wrapper. It hands each to the gate, and when the
        gate did not ask for a reload (`onError` returns false: healthy, the embedded bundle, a refused failure, or a
        reload that did not start, which the gate learns through the reload's `onNotStarted`) it calls
        `runtime.handOnFatal`. That marks the error, then calls the current global handler with `isFatal` true, so the
        whole chain runs and a reporter installed after Torq sees it once. Torq's wrapper recognises the marked error,
        however late a reporter calls on to it (after a flush), and only passes it on, so it is counted once. It does
        nothing while the runtime is being replaced. The app then ends as without Torq: on React Native the usual
        outcome is the fatal handler ending the app. NitroUI leaves `handOnFatal` out.
    *   A window whose `markHealthy` returned `false` is over: later errors are `js_error` events, never failures, and
        the update stays unconfirmed (the next cold start's `not_marked` rule is the safety net). `restart()` starts a
        counted window again, and when an error was refused while uncounted, or came after an uncounted window ended,
        the provider mounts the children again so a render error recurs inside that window. That matters only for an
        app whose fatal handler does not end the process; otherwise the next counted launch meets the error.
    *   `setErrorFrames(errorFrames)`: the provider passes its prop to the runtime at its first render, so the
        runtime's own events (rejections) follow it. An error before that render and a headless launch, which never
        mounts the provider, keep the default.
*   **Rejected promises (R19).** Torq sets its tracker once, with `HermesInternal.enablePromiseRejectionTracker`, when
    its module loads (React Native sets one only in `__DEV__`, `Libraries/Core/polyfillPromise.js:25-35`). An
    unhandled rejection is reported as a `js_error` event with its frames, and never fails an update. An unhandled
    rejection at start, such as an analytics call made offline, does not show that the update is broken. Failing on
    it would roll back good updates on offline devices. Hermes keeps one tracker. A crash reporter that sets its own
    after Torq takes over rejection reports, and one set before Torq's import is replaced. The docs say so and say to
    import `react-native-torq` first in `index.js`, which update-assets.md asks for already.
*   **The health window (R11).** The health gate starts its 5-second window at the provider's first commit, as in
    NitroUI. `onCounted(restart)`: the runtime registers one native callback when the module loads and calls each
    `restart` it was given. The native module calls that callback once, when `countLaunch()` counts this load (sections
    4 and 5); if the load was counted before JavaScript registered, it calls it at registration. If the window has
    started, the gate starts it again: the window that counts is one that runs while the load is counted. On iOS that
    call comes at `willEnterForeground`. On Android it comes at `onActivityCreated`, before anything renders; the window
    has usually not started then, and it starts at the provider's first commit.
*   `globalThis.__torqClient = 'react-native-torq'` when the module loads. `torq publish` refuses a bundle without this
    string: every device would roll such an update back, because no health window would ever start.
*   Assets: UA PR 3 adds Torq's source transformer (`src/assets.ts`), installed when the module loads, and the
    native methods `fetchAssets(manifest, signature, frameworkId): Promise<string>` and `getLoadedAssets()`. React
    Native gets no `readAssetFile`. Their behaviour, and the advice to import `react-native-torq` first in `index.js`,
    are [update-assets.md](update-assets.md)'s (its sections 4 and 6).

Error frames: `errorFrames.ts` (shared; error-reports.md's decision E19 keeps it pure functions with no imports, so
both SDKs can use it) finds the update's own file from its first stack frame. On RN that is the update file's path on
iOS and Android, so no change is needed.

### 7. Headless launches (R9)

A headless launch is not counted as an attempt (the counting rule, approved), and it never fails or confirms an update
(the headless rule, approved by the owner on 2026-12-12). In the store this is one rule: during an uncounted load,
`markHealthy` and `reportFailure` do nothing (section 1). Its JavaScript errors and unhandled rejections reach Torq's global handler and
tracker, which report them as `js_error` events with frames. Native fatal handlers pass its errors on unchanged
(sections 4 and 5). If a screen appears later in the same process, `countLaunch()` counts the load, the native module
calls `onCounted`, and the health window rules apply from then.

**Why.** A headless launch shows the user nothing, so it cannot tell whether the update works for the user; UI
launches decide that. An error while the bundle loads or evaluates breaks the next UI launch too, which then fails the
update as usual (on Expo Android, through the next launch's `not_marked`). Failing the update in the headless launch
would only act sooner, at the cost of a second failure path: an evaluation-end signal, a headless window, failure
reasons kept out of the failure rate, a console row and changes in guarded-rollouts.md (Alternative R).

**What a headless launch does not roll back,** which `limitations.mdx` and AGENTS.md say:

*   **Errors only in background code.** A headless task function that throws, while UI launches stay healthy, is
    reported and never rolled back by Torq. The developer sees the `js_error` events in `torq insights` and rolls back
    by hand.
*   **Native crashes and kills in a headless launch.** They are not counted, as R9 decided. An update that crashes
    natively only in background work (a push handler, say) keeps crashing it, push after push, while UI launches stay
    healthy. A user who reads notifications without opening the app can lose push-driven features until the next
    update or a manual rollback. A counter of uncounted loads could bound it, but only with a signal that a headless
    task finished well, which iOS does not have (Alternative P).

### 8. The CLI

**Project detection** (`src/config.ts`, beside `findAppRoot`). The app root is the nearest folder with `torq.json`,
then `app.json`, then a `package.json` that depends on `react-native`. The framework is `torq.json`'s `framework`
when present (`react-native`; absent means `nitro-ui`), else `react-native` when `package.json` depends on
`react-native`, else NitroUI. Expo is detected by an `expo` dependency. `TorqConfig` gains `framework`, `nativeSalt`,
`bundle` (below) and `publicKeys`, parsed strictly.

**Public keys for Expo.** Public keys are not secret, and an EAS or CI prebuild starts from a clean checkout without
the git-ignored `.torq/`. So for an Expo project, `torq init` also writes `publicKeys` into the tracked `torq.json`:
lines of `<keyId>:<base64 SPKI DER>`, the primary key first, then the backup. `torq deploy` and `torq keys certify`
rewrite the field from `.torq/public-key.txt` and its backup when they differ, which is how a key rotation reaches it.
The plugin reads `publicKeys` first, then `.torq/public-key.txt` and its backup for a local prebuild. Its output
equals `native-blocks.ts`'s.

**A prebuild the plugin cannot set up.** Expo calls the plugin every time it reads the app config, and makes `ios/`
and `android/` from its template before any mod runs; `expo run` then skips prebuild while the folders exist. So the
plugin body never throws, and the checks (no `torq.json`, no `appId`, `channel` or `server`, no public key, another
update system, R16) run in the mods. When one fails, the plugin writes no `Torq` dictionary, no `dev.torq.*`
meta-data and no loader edits; in place of the identity-check phase it writes a phase that fails a Release build with
the reason, and in `app/build.gradle` a line that fails any release task with it. Debug builds go on. The prebuild ends
with Expo's plugin warning, not an error: a throw in one platform's mods would stop the other platform's before its
guard is written. The next prebuild that passes replaces both guards (the same phase uuid and `@generated` tag).
Reading the config, including an introspection, checks nothing.

**`torq init`.** For RN: appId from `expo.slug` or `app.json` `name`, lowercased with invalid characters dropped;
`framework: "react-native"`; no framework pin. It refuses a project with another update system (R16), an RN version
outside R3, or `newArchEnabled=false` in `android/gradle.properties`. It prints the next steps: for Expo, the
`plugins` line and `npx expo prebuild`; for bare, the two edits from `native-blocks.ts`, naming the file that holds
`override func bundleURL()`, the `android/app/build.gradle` line that UA PR 3 adds to `native-blocks.ts` (it writes
the binary asset index; Goals, setup), and the app-target build phase that checks the identity resource (section 2).

**`torq deploy` and `torq keys certify`** print the same `Info.plist` and `AndroidManifest.xml` blocks as today. For an
Expo CNG app they print instead "The react-native-torq plugin writes these at prebuild.". Both also update `publicKeys` for
any Expo app that has the field or is CNG, and so does `torq deploy` on Docker.

**`torq doctor`** for RN prints, per platform, the fingerprint, the engine and the sources. It also prints the hermesc
path and its bytecode version, the bundle command and settings, whether `__torqClient` was found, the engine check, the
`Podfile.lock` warning, and the setup checks (bare: `Torq.bundleURL()` in a Swift file and `Torq.jsBundleFile(` in
`MainApplication.kt`; Expo: `react-native-torq` in the resolved `plugins`; both: `import 'react-native-torq'` as the
first import of the entry file, which headless error reports and the rejection tracker need, section 6).

**Bundle settings (R13).** `publish` and `register` use the template defaults: the entry file React Native's build
picks for bare apps (a non-empty `index.ios.js` on iOS, an `index.android.js` on Android, else `index.js`) and Expo's
own entry resolution for Expo apps, the project's default Metro config, and React Native's default hermesc flags. `torq.json` `bundle.<platform>` (`entryFile`, `config`, `extraArgs`, `hermesFlags`) overrides them for
an app that changed them in its build. Torq does not read Gradle or Xcode settings. `doctor` warns when
`android/app/build.gradle(.kts)`, `ios/*.xcodeproj/project.pbxproj` or `ios/.xcode.env` mention `entryFile`,
`ENTRY_FILE`, `bundleConfig`, `extraPackagerArgs` or `hermesFlags` (a plain text search) and `torq.json` has no
`bundle` block. `register`'s bundle parity check catches any drift that is left.

**`torq publish` and `--check`** for RN, per platform:

1.  Fingerprint (section 3) and the engine check. Read `GET /v1/dash/binaries` on the console Worker, as the 0.5 CLI
    does for every framework; the reach report lists only rows with `framework` equal to `react-native`. Find hermesc
    (R14) and read its bytecode version. If a registered build on this fingerprint has another `bytecode_version`,
    exit 1 naming the build and both versions. `--check` stops here, without bundling, and exits 0, 10 or 1 (Terms)
    with the wording of [binary-registration.md](binary-registration.md).
2.  Bundle with the command the store build runs: bare, `react-native/scripts/bundle.js` (the script RN's Xcode phase
    runs); Expo, `@expo/cli`'s `export:embed`, as Expo's Xcode phase does. The bundle settings above apply, and the
    child's environment is the CLI's with `NODE_ENV=production`, so a Babel config's `env.production` applies as in a
    production build. `EXPO_PUBLIC_*` values are inlined as in a store build, so CI runs `publish` with the store
    build's environment (section 3). PR 7 lists the command's flags and the Node it uses.
3.  Refuse a bundle without `__torqClient` (section 6).
4.  Prepend `globalThis.__torqUpdateId="<id>";\n` and compile with `bundle/hermes.ts` `compileBytecode`, which gains a
    flags argument: React Native's own flags for the platform, or `bundle.<platform>.hermesFlags`, plus `-g0` and
    `-output-source-map` (PR 7 lists them). `-output-source-map` leaves the bytecode unchanged, and `-g0` drops only
    debug information (spike 2). NitroUI's `-Xes6-block-scoping` and `-Xasync-generators` are not passed: React
    Native's build does not pass them, and they could compile the same source differently. The produced file's
    bytecode version must equal step 1's, else exit 1.
5.  Source map: Metro's map shifted down one line for the banner, composed with hermesc's map with
    `@jridgewell/remapping`, `x_hermes_function_offsets` kept, `sources` relative to the app root, never
    `sourcesContent`. The modes are error-reports' E5: `--source-map=paths` (the default) uploads this map,
    `--source-map=none` uploads none; there is no mode that stores source text. The stored format and upload are
    [error-reports.md](error-reports.md)'s.
6.  Assets: `<tmp>/assets` goes to [update-assets.md](update-assets.md)'s collector (its section 7). From UA PR 3
    every file is an entry with `from: "binary"`, so a device runs the update only when its binary holds every file;
    from UA PR 6 the files ship. This design's PR 7 only hands the folder on. Before UA PR 3 merges, the manifest lists
    no assets and no resolver exists, which is why nothing is released between the two (merge order in the Detailed
    Implementation Plan).
7.  Manifest: as today with `framework: "react-native"` and `requires: { classes: [], images: [], fonts: [] }`.

`torq pin` refuses RN projects: "the framework pin is for NitroUI; React Native uses a fingerprint (see torq doctor)".

**`torq binaries register`** gains an RN branch, chosen when the artifact holds `torq-binary.json`:

| Artifact | Identity resource | Embedded bundle |
|----------|-------------------|-----------------|
| `.ipa`, `.app` | exactly one `ReactNativeTorq.bundle/torq-binary.json`, where the device looks: the `.app`'s root or `Frameworks/ReactNativeTorq.framework/` (a copy in an App Clip, an extension or a Watch app is ignored) | `<App>.app/main.jsbundle` |
| `.apk` | `assets/torq-binary.json` | `assets/index.android.bundle` |
| `.aab` | `base/assets/torq-binary.json` | `base/assets/index.android.bundle` |

An Android artifact whose `<application>` has `android:debuggable="true"` is refused ("this build is debuggable, so Torq is off on its devices"): the SDK turns itself off in such a build, whatever its build type is called, so no device could launch it. A value the reader cannot resolve (an `@bool/` reference) is refused too, as Torq cannot tell.

It parses the resource strictly (`v` 1, `framework` `react-native`, an engine of the form
`expo-fingerprint@<version>+torq<n>`, matching `platform`, `frameworkId` 64 hex, `sources` a list of
`{type, id, hash}`), reads the config block and binary version as for NitroUI, requires the embedded bundle to start
with the Hermes magic, and records `framework`, `frameworkId`, `engine`, the bundle's `bytecodeVersion` and
`bundleSha256`. The identity resource is the proof that the build has this framework id. A NitroUI artifact keeps its
own proof: `register` rebuilds the app bytecode from the checkout and requires it to match the embedded bundle byte for
byte. Two checks make `register` the CI gate before a store upload:

*   **Fingerprint.** If the checkout's fingerprint differs from the resource's, `register` exits 1: "updates published
    from this checkout will not reach this build", with the sources that differ. Run it from the build's commit and
    environment. There is no warn-only mode: a build no checkout reproduces would get no updates for its whole life.
*   **Bundle parity, where it can run.** `register` bundles the checkout with the settings `publish` uses (step 2),
    without the banner, compiles it with React Native's flags exactly (no `-g0`), and compares the Hermes header's
    bytecode version and 20-byte source hash with the embedded bundle's (not the whole file: hermesc records the
    absolute path of its input in the bytecode, which differs between build folders; PR 8's note). Equal means the checkout, its bundle settings, its environment and its hermesc make the store
    build's bundle, so `publish` will bundle what the build runs. Different: exit 1 naming the likely causes (another
    commit, bundle settings missing from `torq.json`, environment such as `EXPO_PUBLIC_*`, another hermesc).
    `--skip-bundle-parity` records the build without the check, with a warning, for a build whose bundle step can't be
    repeated where `register` runs. Not verified: that Metro's output is byte-identical between two machines for one
    checkout (Open Questions). PR 8 checks it on the template apps; if it is not, parity becomes a warning and
    `limitations.mdx` says so.

### 9. Protocol and server

**Manifest.** No change. `framework: "react-native"` is already valid; the asset field is
[update-assets.md](update-assets.md)'s. PR 3 adds a signing vector for an RN manifest without assets; UA PR 2 adds
one with assets.

**Device Worker.** No route or query changes. The launch query already filters releases by the request's framework,
and binary registration's launch statement writes `binaries.framework` from it. No new failure reason.

**Console Worker.** `dash-reads.ts:478-490`: the binaries read uses `r.framework = b.framework` instead of
`'nitro-ui'` and drops the comment that every binary is NitroUI's; the response's rows already carry `framework` from
binary registration. Nothing else in either Worker names a framework (`launch.ts:50` `DEFAULT_FRAMEWORK` stays for
requests without the field; `admin.ts:155` already stores `manifest.framework ?? 'nitro-ui'`). Experiments and ramps
are keyed by framework id, which an RN fingerprint is, so they work unchanged; PR 3 adds tests.

No migration: binary registration's `0013` adds every column this design reads.

### 10. Console

*   Release page: a "Framework" row ("React Native" or "NitroUI") in the details list of every release. The Binaries
    table gets no framework tag: binaries of two frameworks never share a framework id, and the column title stays
    "Framework id", which the docs define for each framework.
*   No new screen, dialog or motion. The `/_kit` route (the console's page that shows every component with sample
    data) and the Playwright seed gain an RN binary and an RN release.

### 11. Docs

Each page changes in the PR whose behaviour it describes; the Detailed Implementation Plan assigns them. In all:

*   New `apps/docs/content/docs/react-native.mdx`, "React Native and Expo", after `client-setup` in `meta.json`: the
    two setups (CUJ 1, CUJ 2, with the `android/app/build.gradle` line, the iOS check phase and the import order that
    UA PR 3 documents), the fingerprint, what moves it and `nativeSalt`, committing `Podfile.lock`, what updates can't
    change (native code), the Android restart and `Torq.isRestartProcess`, headless launches (not attempts, never a
    failure, errors reported; not removing `TorqInitProvider`), the coexistence rule, and CI: run `register` before
    every store upload from the build's commit and environment, publish Expo apps with the store build's environment
    (for EAS, the build profile's `env`), give `torq.json` `bundle` when the build changes the bundle settings, rebuild
    every variant after a native change, and use one channel per variant whose JavaScript differs. Error reporting:
    import `react-native-torq` first in `index.js`, then Sentry or Bugsnag; a crash reporter that sets its own
    rejection tracker takes over rejection reports (section 6).
*   `index.mdx`: React Native in the first paragraph. `client-setup.mdx`: titled for NitroUI, with a link.
    `publishing.mdx`: the RN pipeline, `--check` without bundling, the bytecode check. `how-it-works.mdx`: framework id
    versus fingerprint, launch kinds. `cli-reference.mdx` and `args.ts` `commandHelp`: RN behaviour of `init`,
    `publish`, `doctor`, `pin`, `binaries register`. `limitations.mdx`: versions, CocoaPods only, Android reload
    restarts, Expo Android fatals that JavaScript never sees (caught only by the next launch's `not_marked`), headless
    launches (section 7), unhandled rejections (reported, not failures), native changes the fingerprint cannot see
    (section 3), and one engine per CLI (section 3). `framework-pin.mdx`: NitroUI only.

### 12. Proof on devices

The iOS and Android proofs run one after the other: one simulator run, then one emulator run, and Expo builds in CI.
The proof app is the RN 0.89 template with the packed `react-native-torq` and one small native test module of its
own (`crashNow()`, which aborts), against `wrangler dev --local`.

*   **iOS Simulator, one Release run:**
    1.  A cold start logs `counted=true`, whether the connecting scene was in `connectedScenes`, and the
        `applicationState` at the load (R9, section 4).
    2.  An update applies on the next launch, and `__torqUpdateId` shows it; `Torq.reload()` applies a staged update
        in place.
    3.  An update that throws on render is rolled back in place and never offered again (JavaScript crash). Its
        `js_error` event carries `address at <file>:1:<offset>` frames from bytecode version 99 (R15).
    4.  An update that calls `crashNow()` while its bundle evaluates is rolled back after one launch with
        `not_marked` (native crash).
    5.  An unhandled rejection arrives as a `js_error` event, and the update is confirmed (R19).
*   **Android emulator, one run on its own,** a Release APK of the same app:
    1.  A headless launch of the app's `HeadlessJsTaskService` that throws logs `counted=false` and sends a `js_error`
        event; then a UI launch counts, and the update is kept and confirmed.
    2.  The background-rollback case: the app goes home at 2 s and the update throws at 3 s. The process is killed
        without a relaunch, and the next cold start runs the previous bundle.

    PR 11's description labels this run "emulator, not a phone".
*   **Expo SDK 58 and 59, CI, build only:** for each SDK, `npx expo prebuild` twice on the bare-minimum app with the
    plugin, with no diff on the second, then a Release build per platform (`xcodebuild` on the macOS runner,
    `./gradlew assembleRelease` on Linux) and a check that the identity resource is in the product. No device run.
*   Not run on a device: Expo apps, iOS headless launches, phones (Open Questions, "Not checked in 0.5"). The
    machine, session and simulator details of each run go in PR 11's description.

### Sections of earlier designs this amends

Each section is written by the PR in brackets, the one that changes the behaviour. The Designs PR, which merges all
five 0.5 designs, adds an "Amended by react-native.md" pointer in each amended section of torq.md and dashboard.md. It
also writes the full torq.md text of R9 and R19, which the owner approved on 2026-12-12, because both relax a
protected rule; those items say "Designs PR".

*   [torq.md](torq.md):
    *   Overview "Terms", "Framework id": add "For React Native, the fingerprint (react-native.md)." (PR 4)
    *   Goals: the setup line gains the React Native setup (PR 6); the health-window line gains the AGENTS.md
        sentences below (Designs PR).
    *   "Compatibility" item 1: "For `react-native`, the framework id is the fingerprint." (PR 4)
    *   "Publish pipeline": the React Native branch (section 8) (PR 7).
    *   "Device" / "`beginLaunch()`" (R9, Designs PR): add "`beginLaunch(counted:)`: a React Native load with no
        screen passes `counted: false`, and `countLaunch()` adds the attempt when a screen appears. During an
        uncounted load, `markHealthy` and `reportFailure` do nothing (react-native.md R9). `save()` returns whether it
        wrote the state, and a rollback reloads or restarts only after a saved failure."
    *   "Device", step 1 "Installs error capture", after the `enablePromiseRejectionTracker` item (R19, Designs PR):
        add "In a React Native app, the tracker reports an unhandled rejection as a `js_error` event with its frames
        and never calls `reportFailure`, in the health window and after (react-native.md R19). A NitroUI app still
        fails the update on it."
    *   "Native verification": the framework comes from the environment. (PR 5b)
    *   "Risks & Mitigations", the row on iOS background launches (R9, Designs PR): append to its mitigation "React
        Native apps do not count such a launch as an attempt, and its errors are reported but never fail the update
        (react-native.md R9). NitroUI apps still count it."
    *   Alternative G "Full native-module fingerprint": rejected for NitroUI, adopted for React Native through
        `@expo/fingerprint`, where no framework code exists to hash. (PR 4)
    *   Future Improvements: the "React Native support in Torq 0.3" line is done. (PR 11)
*   [protocol-v2.md](protocol-v2.md): "React Native support itself" (Non-Goals) and the line at the Future work list
    are now this design. The test "a manifest with `framework: 'react-native'` fails `stageUpdate` with
    `incompatible`" stays true for a NitroUI binary. (PR 3)
*   [binary-registration.md](binary-registration.md): `torq-binary.json` is defined here (section 2), without
    `bundleSha256`; `register` accepts `framework: "react-native"` through the branch in section 8; `engine` holds
    `expo-fingerprint@0.22.0+torq1`; `bytecode_version` is read by `publish` and `--check` (R14); "Ready for React
    Native" is fulfilled. The reach report filters by framework. For React Native, `register` exits 1 when the
    checkout's fingerprint differs from the resource's and when its bundle parity check fails (section 8; flag
    `--skip-bundle-parity`). (PR 8)
*   [error-reports.md](error-reports.md): E19 "Device code shape" (`errorFrames.ts` is pure functions with no imports,
    so the RN adapter reuses it) is section 6, and PR 1 moves `errorFrames.ts` and its vectors into the shared core
    (PR 1); the map composition, with E5's two modes, is step 5 of section 8 (PR 7). E12: on RN, errors in headless
    launches and unhandled rejections are reported as `js_error` events only (sections 6 and 7) (PR 5a).
*   [guarded-rollouts.md](guarded-rollouts.md): "Terms", "Framework id": for React Native, the fingerprint; ramps,
    reference devices (the devices on a ramp's framework id that size its failure cap) and the one-current-ramp rule key
    on it unchanged. (PR 3)
*   [experiments.md](experiments.md): "Terms", "Experiment": the framework id of an RN experiment is the fingerprint;
    the per-framework-id lock works unchanged. (PR 3)
*   [labels-check-reports.md](labels-check-reports.md): `--check` for React Native computes the fingerprint and
    compares bytecode versions, and does not bundle; exit codes and JSON keys are unchanged. (PR 7)
*   [dashboard.md](dashboard.md): "Release page" details gain the Framework row (section 10). (PR 9)
*   [AGENTS.md](../../AGENTS.md):
    *   "Rules that protect users": the health-window line becomes the text below. This is the one canonical wording
        of R9 and R19; other sections point here. PR 2 writes its first two sentences (R9). PR 5a writes the last
        (R19), because that is where the rejection tracker lands. The torq.md text for both is in the torq.md list
        above and lands in the Designs PR.

        > An update that throws or dies within its 5-second health window is rolled back and never retried on that
        > device. In a React Native app, a launch that shows no screen does not count as an attempt and does not fail
        > the update; its errors are reported. In a React Native app, an unhandled promise rejection is reported and
        > never fails an update.

    *   "Map": `react-native-torq`, `torq-native-core`, `torq-rn-fingerprint` (PRs 1, 4 and 5a).
    *   "Commands": `bun run sync-core --check`, the RN `smoke:pack` runs, and the native test paths that move to the
        core: `swift test --package-path packages/torq-native-core/tests/swift` and
        `(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`. `(cd packages/nitro-ui-torq/tests/kotlin &&
        ./gradlew test)` stays, for `TorqLoadHook`. (PRs 1 and 11)
*   [CONTRIBUTING.md](../../CONTRIBUTING.md) (PRs 1, 4, 5a and 11): the package table gains `torq-native-core`,
    `torq-rn-fingerprint` and `react-native-torq`; the macOS test commands move to the same core paths; the note on
    the native `smoke:pack` run names `packages/torq-native-core/ios` and `android` as well as `nitro-ui-torq`'s;
    "edit shared device code in the core, then run `bun run sync-core`".
*   [update-assets.md](update-assets.md): section 4's cleanup rule. The store's `markHealthy` cleanup keeps
    `current`, `previous` and `pending` but not `loaded`, the file the runtime runs, and a `rollBackToEmbedded`
    answer can clear `current` while an update still runs. Deleting a running bytecode file is harmless (it is
    mapped), but deleting its asset folder is not (hot-updater #2059). update-assets.md adds `loaded` to the kept set
    (written by its own PR); this design relies on it.

The owner approved R9's headless rule and R19 on 2026-12-12, so Alternatives R and Q were declined.

## Alternatives Considered

### Alternative A: A custom `ReactHostDelegate` with a computed loader (Android)

expo-updates builds its own host delegate whose `jsBundleLoader` asks for the file each time
(`ExpoReactHostFactory.kt:59-85`), so an in-process reload picks up a new bundle.

*   **Pros:** no visible restart on `Torq.reload()`.
*   **Cons:** Torq would own the host factory: every app's `MainApplication` builds its host through Torq, which
    breaks other libraries that wrap `getDefaultReactHost` and Expo's own factory. In-process reload is where
    hot-updater met #1554 (no `CONTENT_APPEARED` after reload).
*   **Reason for Rejection:** a process restart gives the same result with no RN internals and no factory of Torq's.

### Alternative B: A fixed bundle path whose content Torq swaps before `reactHost.reload()`

*   **Pros:** no restart; works with the default host.
*   **Cons:** copying several megabytes on the main thread before a reload; a crash between copy and reload leaves a
    file that no state describes; `TorqActivity`'s copy-over-`main.js` hook is the most fragile part of the NitroUI SDK
    today (torq.md "Android activity").
*   **Reason for Rejection:** more state for a feature a restart already gives.

### Alternative C: A fingerprint of Torq's own (r1's design)

r1 hashed a chosen list: the RN version, the bytecode version, autolinked packages and versions, patches, native source
files by extension, and the native-relevant Expo config.

*   **Pros:** Torq controls every input; no Expo package in bare apps' tooling.
*   **Cons:** the largest new component of this design, with its own autolinking calls, Expo config reading and fixture
    suite; it would miss what the library already hashes (`Info.plist`, Gradle files, config plugin output).
*   **Reason for Rejection:** spikes 3 and 4 showed `@expo/fingerprint` stable with Torq's options, bundled with no
    runtime dependency, in about half a second per platform.

### Alternative D: A TurboModule instead of a Nitro module

*   **Pros:** no `react-native-nitro-modules` dependency; codegen built into React Native.
*   **Cons:** no `ArrayBuffer` in TurboModule specs, so `stageUpdate` would take the bundle as base64 (a 3 MB bundle
    becomes a 4 MB string); the Kotlin and Swift glue would differ in shape from `nitro-ui-torq`'s.
*   **Reason for Rejection:** spike 1 generated the Nitro spec with `ArrayBuffer` without changes. It is not a
    fallback: if PR 5b's Release build fails with Nitro 0.37.2, work stops and this design is amended.

### Alternative E: Make Torq an Expo module

Expo modules can provide an `ExpoReactDelegateHandler` (iOS) and a `ReactNativeHostHandler` (Android) that choose the
bundle without editing `AppDelegate` or `MainApplication`, as expo-updates does.

*   **Pros:** no source edits in Expo apps; Android fatals reach `handleReactInstanceException`.
*   **Cons:** two integrations to build and test, one of them a dependency on `expo-modules-core` that bare apps don't
    have; the config plugin is needed anyway for `Info.plist` and the manifest.
*   **Reason for Rejection:** one integration for both; the plugin's edits are two tagged lines.

### Alternative F: Ship React Native before assets

*   **Pros:** a smaller first release.
*   **Cons:** once a bundle loads from Torq's folder, RN looks for every image in that folder (Additional Resources,
    "React Native asset facts"), so an update
    would show no packager images, even ones the binary has.
*   **Reason for Rejection:** an RN update is not usable without its assets; the two ship together.

### Alternative G: An interim `requires.assets` field (r1's R12)

The manifest would list the update's asset files and the device would refuse an update when the binary lacks one.

*   **Pros:** a device check that works before the assets design lands.
*   **Cons:** the assets design redefines the field in the same release. The device check assumed images resolve from
    the app bundle, which they don't once the update loads from a file (Additional Resources, "React Native asset
    facts").
*   **Reason for Rejection:** one asset field, defined once in [update-assets.md](update-assets.md).

### Alternative H: Support the old architecture

*   **Pros:** apps not yet on the new architecture could use Torq.
*   **Reason for Rejection:** the React Native 0.88 and 0.89 templates do not offer it, and a second loading and error
    path would double the native work.

### Alternative I: Count every load as an attempt

*   **Pros:** keeps AGENTS.md's rule word for word.
*   **Cons:** every background push that starts the process would roll back a healthy update on the next UI launch
    (hot-updater #1468), so apps with push would rarely keep an update.
*   **Reason for Rejection:** a load with no screen says nothing about whether the update works for the user, and
    counting it rolls back healthy updates whenever background work starts the app (#1468). The owner approved R9's
    counting rule on that basis on 2026-12-11 ([Open Questions](#open-questions)).

### Alternative J: A native-only health timer, no `<TorqProvider>`

*   **Pros:** works without any JavaScript setup.
*   **Cons:** depends on React Native's content-appeared signal, which hot-updater found missing after an in-process
    reload (#1554) and which is unverified for bridgeless Android; error capture still needs JavaScript.
*   **Reason for Rejection:** `<TorqProvider>`'s first commit starts the window in NitroUI already, and it always
    happens. One start signal for both SDKs.

### Alternative K: `@expo/fingerprint` with its default options

*   **Pros:** no options of Torq's to maintain; the same fingerprint EAS users already see.
*   **Cons:** in a bare app it hashes `project.pbxproj` and `build.gradle` whole, so every version bump makes a new
    fingerprint and updates reach only the newest build; `local.properties` and the generated `.xcworkspace` make a
    built tree disagree with a clean checkout (spike 3).
*   **Reason for Rejection:** Torq's options (section 3) remove both problems.

### Alternative L: A separate `expo-torq` package for the plugin

*   **Pros:** the plugin could version apart from the native module.
*   **Cons:** two installs to keep in step.
*   **Reason for Rejection:** two installs, and the name is taken on npm.

### Alternative M: Call Metro's `runBuild` in the CLI process

*   **Pros:** the asset list with hashes comes back as data.
*   **Cons:** Metro under Bun is untested; Expo's `export:embed` sets transform options and environment that a direct
    call would have to copy.
*   **Reason for Rejection:** the bundle command is what the store build runs.

### Alternative N: The Hermes bytecode version as a fingerprint input (r1)

*   **Pros:** a compiler change shows as a new fingerprint, with no separate check.
*   **Cons:** the device already refuses a bundle of another bytecode version; a CI machine whose compiler differs from
    the build's would compute another fingerprint and report "store build needed"; every Release build would run
    hermesc to read its version.
*   **Reason for Rejection:** comparing the compiler's version with the registered builds' (R14) catches the same
    mistake at publish time without splitting fingerprints.

### Alternative O: A runtime version the developer declares

The main competing design: `expo-updates`' `runtimeVersion` (with its `appVersion` policy) and CodePush's target
binary version let the developer say which builds an update fits.

*   **Pros:** no hashing surprises: what CI changes and engine changes (section 3) cannot strand a build.
*   **Cons:** it is right only while people bump it on every native change. A forgotten bump sends an update to builds
    whose native code it doesn't fit, the failure the fingerprint exists to prevent, and the framework id would stop
    being a fact about the binary.
*   **Reason for Rejection:** Torq's rule is that a device runs only a bundle made for its binary. Future
    Improvements lists an opt-in declared version for teams whose builds can't be reproduced.

### Alternative P: A counter of uncounted loads

A persisted `uncountedLoads` count, reset by `markHealthy` or when a headless task ends well, failing the update after
N (say 5) uncounted loads in a row with no good end. It would bound crashes in background work (section 7).

*   **Pros:** keeps R9's "not an attempt" and still ends a crash loop in background work.
*   **Cons:** it needs a reliable "finished well" signal on both platforms. Android has one for headless JavaScript
    tasks (`HeadlessJsTaskEventListener.onHeadlessJsTaskFinish`, `jstasks/HeadlessJsTaskEventListener.kt:18-25`). iOS
    has none: a background launch runs the app's own code, and the system's completion handlers belong to the app.
    Without it, a process that the system ends normally after background work looks like a crash, and five background
    pushes would fail a healthy update, which is #1468 again.
*   **Reason for Rejection:** not adopted in 0.5 for lack of an iOS signal; the gap is documented (section 7,
    `limitations.mdx`). It may return for Android alone if `onHeadlessJsTaskFinish` proves reliable.

### Alternative Q: Fail on an unhandled rejection in the health window, as NitroUI does

*   **Pros:** one rule for both SDKs; an update whose start breaks only through a rejected promise is rolled back.
*   **Cons:** established apps often leave a promise unhandled at start in code the update did not touch, such as an
    analytics call made offline. Every offline device would then roll back a good update, and a rollback is never
    retried on that device.
*   **Reason for Rejection:** too noisy a signal for a permanent decision. Rejections still reach `torq insights` and
    the release page as `js_error` events with frames (R19). The owner declined it on 2026-12-12 and approved R19.

### Alternative R: A bounded headless window (r6's R20)

An uncaught JavaScript error in a headless launch fails the update when it comes while the bundle loads or evaluates,
or within 5 s after. Later errors are reported only.

*   **Pros:** catches a load or evaluation error in an app used only through background work, before its first UI
    launch.
*   **Cons:** it needs an evaluation-end signal, a store step that fails only uncounted loads, native handler branches
    on both platforms, two failure reasons kept out of the failure rate and the ramp numbers, a "Failed in background"
    row in the console and `torq insights`, and matching changes in guarded-rollouts.md. Expo Android still cannot
    catch an evaluation error, because its host factory takes no exception handler.
*   **Reason for Rejection:** a load or evaluation error breaks the next UI launch too, which fails the update as
    usual; the window only acts before that launch. The owner declined it on 2026-12-12 and approved R9's headless rule.

### Alternative S: Name one variant per project (r6's R17)

`torq.json` `variant` names one iOS app target and one Android flavor; only their builds carry the identity resource,
and the iOS resource carries the target's bundle id, which the device checks.

*   **Pros:** an update can never run on a variant the team did not name.
*   **Cons:** target detection in `project.pbxproj`, flavor detection in Gradle files, a field in `torq.json` and in the
    identity resource, a device check, and refusals in `init`, `doctor` and `publish`; the other variants run with Torq
    off.
*   **Reason for Rejection:** the fingerprint already hashes every variant's native code, so one id per project and
    platform is safe; separate channels cover variants whose JavaScript differs.

### Alternative T: Read the app's bundle settings from Gradle and Xcode files (r6)

`publish` would read the `react { }` block, the Xcode bundle phase's exports and `.xcode.env` for the entry file,
Metro config, extra arguments and hermesc flags.

*   **Pros:** an app that changed its settings needs no `torq.json` entry.
*   **Cons:** a reader per file format that sees only literal values; a variable or function call still needs
    `torq.json`.
*   **Reason for Rejection:** `doctor`'s text search and `register`'s bundle parity check catch the same mistake with
    no parser (R13).

### Alternative U: Keep every caller's rejection tracker (r6)

Torq would replace `HermesInternal.enablePromiseRejectionTracker` with a function that keeps each caller's callbacks
and installs one tracker that calls them all.

*   **Pros:** a crash reporter that sets a tracker after Torq and Torq both get every rejection.
*   **Cons:** a runtime patch of a Hermes global, not verified in Release builds; rejections never decide an update
    (R19), so the reports are a convenience.
*   **Reason for Rejection:** Torq sets its tracker once; the docs name the trade (R19, section 6).

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Effect | Mitigation |
|------|--------|------------|
| Generated Nitro 0.37.2 code does not build on RN 0.89 | PR 5 blocked | Built first in PR 5b; if it fails, work stops and the design is amended |
| The fingerprint misses a native change (a moving Gradle version range, a pod resolved without a committed lock file, a `file:` or workspace package changed in place) | An update runs on a binary it doesn't fit: one failed launch per device when it shows in the window; when it shows later, a confirmed update breaks that feature on every session until the next update or store build | Lockfile entries of git and tarball packages and install scripts hashed (section 3), `nativeSalt`, the `Podfile.lock` warning, docs |
| CI changes the tree before the build (secrets copied in, signing settings, `pod install`, environment for `app.config.js`) | A build no checkout reproduces, which no update reaches | Tracked files only and the `fileHookTransform` removals (section 3, spike 4); `register` exits 1 on a fingerprint or bundle difference before the store upload |
| A team rebuilds only some variants after a native change | The other variants' builds keep the old fingerprint and get no new updates | The reach report lists the old ids; the docs say to rebuild every variant (R17) |
| The scene rule does not hold on iOS (the connecting scene is not yet in `connectedScenes`) | Cold starts count at `willEnterForeground`, which UIKit sends right after `willConnectTo` | Section 12, iOS run step 1; Open Questions |
| The app changed its bundle settings and `torq.json` has no `bundle` block | An update is built differently from the binary's bundle | `doctor`'s warning; `register`'s bundle parity check |
| A crash reporter sets its own rejection tracker after Torq | Torq gets no rejection reports | The docs say so; rejections never decide an update (R19) |
| Autolinking fails on one machine and the library goes on without it | Fingerprints differ between build and publish | Torq refuses a result without the autolinking source (section 3) |
| The CLI and the installed `react-native-torq` use different engines | Every update is refused as an unknown fingerprint | The engine check in `doctor` and `publish`; both pins move together in one release |
| A newer `@expo/fingerprint` or Expo SDK needs a pin bump | Every RN app gets new fingerprints; builds made with the old engine get no updates from the new CLI | Pin moves only in a Torq minor release with a note; 0.22.0 kept while it works; fixtures per SDK; publish to old builds with the old CLI; Future Improvements: a CLI computes every engine its binaries record |
| CI's hermesc makes another bytecode version than the build's | Devices would refuse the update | `publish` and `--check` exit 1 against registered builds (R14); devices on builds that are reported but not registered refuse it as `incompatible` |
| The pod script phase or Gradle task fails on a build machine without Node | Release build fails | The step uses the same Node as React Native's bundle phase; its error names `NODE_BINARY` |
| Expo or RN templates move `bundleURL()` or `getDefaultReactHost(` | The plugin can't apply | The plugin throws with the file name and supported SDKs; it never skips silently; one `smoke:pack` run per SDK |
| `RCTSetFatalHandler` is replaced by another library after Torq | Torq misses fatals | The next launch's `not_marked` still rolls back; docs: crash reporters should chain handlers |
| A user leaves within 5 s of first opening an update | Counted as `not_marked` (same as NitroUI today) | Unchanged accepted risk (torq.md) |
| Saving a failure fails | A reload or restart would load the same update again | No reload or restart without a saved failure: Android kills the process, iOS logs; the next cold start fails the update with `not_marked` (sections 4 and 5) |
| A rollback's restart is blocked because the app is in the background | Broken JavaScript left running | Kill without relaunch (section 5); section 12, Android run step 2 |
| R9's headless rule: an update breaks only background work (a headless task that throws, a native crash in a push handler) | It is not rolled back while UI launches stay healthy | Errors arrive as `js_error` events in `torq insights`; the developer rolls back by hand; documented (section 7); the owner approved the rule on 2026-12-12 |
| R19: an update whose start breaks only through an unhandled rejection | It is confirmed and never rolled back; its rejections show as `js_error` events | `torq insights` and the release page show the errors; the developer rolls back by hand; the owner approved R19 on 2026-12-12 |
| Android restart is visible | A short relaunch on `Torq.reload()` | Docs; apply at next cold start is the default |
| The assets design slips | RN can't ship (R12) | RN's PRs merge on their own; UA PR 3 follows this design's PR 7 directly; the npm release waits for both designs |
| Device Worker size | Over budget | No device Worker change in this design (0 bytes); the 3 KB raise for 0.5 is error-reports.md's (its "Device Worker size") |
| An app removes `TorqInitProvider` from its merged manifest | Android counts headless launches again (#1468) | The launch gate falls back to counting every load, as NitroUI does; the docs say not to remove it |

## Non-Functional Requirements

*   **Security & Privacy:** no new device data. The identity resource holds source hashes and paths inside the project,
    no contents. Keys stay in `.torq/`; the Expo plugin reads only `torq.json` and the public key files. The build step
    never contacts the server, so build machines need no Torq credentials. The fingerprint runs the app's own
    `app.config.js` and `npx react-native config`, as prebuild and the RN build already do.
*   **Performance:** `Torq.bundleURL()` and `jsBundleFile()` add one state-file read and write before the first frame,
    as NitroUI's loader does. The build step adds about 0.3 to 0.5 s per Release build (spike 3, autolinking included).
    `--check` for RN does not bundle.
*   **Rollout & Rollback:** server, CLI and both SDKs ship as 0.5, with assets in updates. NitroUI apps see no
    behaviour change. An RN app that removes `react-native-torq` needs a store build, like any native change.

--------------------------------------------------------------------------------

## Additional Resources

### Sources read

From npm tarballs under the author's scratchpad, MIT unless noted, sorted by package:

*   `@expo/config-plugins@59.0.0`.
*   `@expo/fingerprint@0.22.0`: `build/Options.js`, `Config.js`, `ExpoConfig.js`, `ExpoConfigLoader.js`,
    `Fingerprint.types.d.ts`, `Presets.js`, `ProjectWorkflow.js`, `hash/FileHookTransform.js`, `hash/Hash.js`,
    `sourcer/Bare.js`, `sourcer/Utils.js`, `utils/Path.js`.
*   `@react-native-community/template@0.89.0` and `@0.88.2`: `SceneDelegate.swift`, `Info.plist`.
*   `@react-native/community-cli-plugin@0.89.0`: `commands/bundle/*`.
*   `@react-native/gradle-plugin@0.89.0`: `BundleHermesCTask.kt`, `GenerateEntryPointTask.kt`, `ReactExtension.kt`,
    `TaskConfiguration.kt`, `utils/PathUtils.kt`.
*   `expo@59.0.0` and `@58.1.2`: `ios/Expo/ExpoAppSceneDelegate.swift`,
    `android/src/main/java/expo/modules/ExpoReactHostFactory.kt`.
*   `expo-asset@58.0.21` and `@59.0.0`: `src/Asset.ts`, `Asset.fx.ts`, `PlatformUtils.ts`,
    `resolveAssetSource.native.ts`, `ios/AssetModule.swift`, `android/src/main/java/expo/modules/asset/AssetModule.kt`.
*   `expo-font@58.0.12` and `@59.0.0`: `src/FontLoader.ts`.
*   `expo-modules-autolinking@59.0.x`.
*   `expo-template-bare-minimum@59.0.0` and `@58.0.38`: `SceneDelegate.swift`, `AppDelegate.swift`, `Info.plist`.
*   `hermes-compiler@260318099.0.9` and `@260318099.0.5`.
*   `metro@0.88.2`: `src/Assets.js`.
*   `react-native@0.89.0`:
    *   iOS: `Libraries/AppDelegate/RCTReactNativeFactory.mm`, `RCTRootViewFactory.mm`,
        `ReactCommon/react/runtime/platform/ios/ReactCommon/RCTHost.mm`, `RCTInstance.mm`, `React/Base/RCTAssert.m`,
        `React/Base/RCTUtils.mm`, `RCTReloadCommand.{h,m}`, `React/CoreModules/RCTExceptionsManager.mm`,
        `React/Fabric/Mounting/ComponentViews/Root/RCTRootComponentView.mm`.
    *   Android, under `ReactAndroid/src/main/java/com/facebook/react/`: `defaults/DefaultReactHost.kt`,
        `defaults/DefaultReactHostDelegate.kt`, `ReactHost.kt`,
        `ReactHostImpl.kt`, `ReactActivity.java`, `ReactActivityDelegate.java`, `ReactRootView.java`,
        `runtime/ReactSurfaceView.kt`, `jstasks/HeadlessJsTaskEventListener.kt`.
    *   Shared: `ReactInstance.cpp`, `JsErrorHandler.cpp`, `ReactNativeFeatureFlagsDefaults.h`.
    *   JavaScript and scripts: `Libraries/Core/polyfillPromise.js`, `Libraries/Image/AssetSourceResolver.js`,
        `resolveAssetSource.js`, `Libraries/ReactNative/AppRegistryImpl.js`, `scripts/react-native-xcode.sh`,
        `scripts/xcode/asset-catalog.sh`.

Prior art: expo/expo at `0eec3061` (`expo-updates` `ErrorRecovery.swift`, `EXUpdates.podspec`,
`create-updates-resources-ios.sh`, `ExpoReactHostFactory.kt`); gronxb/hot-updater at `332f131`
(`ActivityStartGate.kt`, `HotUpdaterImpl.kt`, issues #1468, #1554, #2059); microsoft/react-native-code-push 9.0.1.

### Spikes

Four spikes ran, under the author's scratchpad.

*   **Spike 1, binding (`spike-rn/nitro`):** `nitrogen@0.37.2` and `react-native-nitro-modules@0.37.2` installed alone
    (`--legacy-peer-deps`, no React Native). An RN-style spec with the 24 methods of `nitro-ui-torq`'s `Torq.nitro.ts`
    as instance methods plus `hasAsset()`, `getBinary()` and `reload()` (27; r2 drops `hasAsset`) generated in 0.2 s:
    Swift protocol `HybridTorqSpec_protocol` (`stageUpdate(..., bundle: ArrayBuffer, ...)`), Kotlin `HybridTorqSpec`,
    C++ bridges, and the CocoaPods (`add_nitrogen_files(spec)`) and Gradle/CMake autolinking files. Not compiled. The 24
    include `readQueuedScreenshot(): ArrayBuffer`, the shape `readAssetFile` needs; no method returned a `Promise`,
    which `fetchAssets` does (UA PR 3).
*   **Spike 2, Hermes (`spike-rn/hbc`):** both pinned `hermesc` builds report `HBC bytecode version: 99`; a compiled
    file starts with `c6 1f bc 03 c1 03 19 1f` and `63 00 00 00` (99). `-O -g0` with and without `-output-source-map`
    gives byte-identical bytecode, as error-reports measured for v96 and v100. Without `-g0` the bytecode carries debug
    info (479 against 332 bytes on the sample); React Native's own build omits `-g0`, Torq's publish keeps it.
*   **Spike 3, fingerprint (`spike-rn/fp`):** `@expo/fingerprint@0.22.0` on `@react-native-community/template@0.88.2`
    (with `react-native@0.88.2` and the RN CLI 20.2.0 installed, scripts off) and on a minimal Expo SDK 58.1.2 CNG app
    (`expo@58.1.2`, `react-native@0.88.2`), then the same Expo app with `expo-template-bare-minimum@58.0.38`'s native
    folders committed. Torq's skips, ignore list and version hook, default `sha1`. "Same" means both platform hashes
    equal the baseline; a blank cell means the change was not run on that app.

    | Change | Bare RN 0.88 | Expo 58 CNG | Expo 58 bare |
    |--------|--------------|-------------|--------------|
    | Run again | same | same | |
    | Version and build numbers bumped | changes without the version hook; same with it | same | same |
    | App renamed (`expo.name`) | | same | |
    | JavaScript file edited | same | same | |
    | JavaScript-only dependency added | same | same | |
    | Native dependency added | changes (`@react-native-async-storage/async-storage@3.1.1`) | changes (`expo-haptics@58.0.8`) | |
    | That dependency removed | back to baseline | back to baseline | |
    | Project copied to another folder | same as the copied tree | same as the copied tree | |
    | `local.properties`, `.xcworkspace`, `.idea` created | changes without the ignore list; same with it | | |
    | `Podfile.lock` created | iOS changes (kept on purpose) | | |
    | `ios.infoPlist` key added in `app.json` | | changes, both platforms | |
    | Generated `ios/`, `android/` present and git-ignored | | same | |
    | RN CLI missing | 4 sources become 2, no error | | |

    Each run took 0.3 to 0.5 s per platform. Bundling: a small entry that imports the library, built with `Bun.build`
    (target `bun`, and again target `node`), plus `ExpoConfigLoader.js` as a second CommonJS output, copied to a folder
    with no `node_modules`, gave the unbundled hashes under Bun 1.4.0 and Node 26 (minified: 181 KB and 137 KB).
*   **Spike 4, CI changes (`spike-rn/fp5`, r5):** `@expo/fingerprint@0.22.0` with r4's options and with r5's (tracked
    files only, the `fileHookTransform` removals and the per-platform Expo config of section 3, default `sha1`), on the
    bare RN 0.88 tree of spike 3 in a fresh git repository with a `Podfile.lock` committed (no `node_modules`, so no
    autolinking source; the rows compare like with like), and on the Expo SDK 58 CNG app with its dependencies
    installed. Each change ran on a clean tree. "Same" means the platform's hash equals the baseline of the same
    options.

    | Change | r4 options | r5 options |
    |--------|------------|------------|
    | `android/app/google-services.json` added, untracked | Android changes | same |
    | `ios/HelloWorld/GoogleService-Info.plist` added, untracked | iOS changes | same |
    | `android/app/release.keystore` added, untracked | Android changes | same |
    | `xcuserdata` under `HelloWorld.xcodeproj` | iOS changes | same |
    | `ios/.xcode.env.local` added | same (a library default ignore) | same |
    | `DEVELOPMENT_TEAM`, `CODE_SIGN_STYLE`, `PROVISIONING_PROFILE_SPECIFIER` added to `project.pbxproj` | iOS changes | same |
    | `Podfile.lock` `COCOAPODS:` 1.16.2 to 1.17.0 | iOS changes | same |
    | `Info.plist` versions as literals (`2.3.4`, `57`) | iOS changes | same |
    | `Torq` dictionary added to `Info.plist` | iOS changes | same |
    | `dev.torq.minStatementSeq` meta-data added to `AndroidManifest.xml` | Android changes | same |
    | `postinstall` script added to `package.json` | same (scripts skipped) | both change |
    | A line added to `AppDelegate.swift` | iOS changes | iOS changes |
    | Expo: `ios.infoPlist` key added | both change | iOS changes |
    | Expo: `android.permissions` added | both change | Android changes |
    | Expo: `app.config.js` reads `API_HOST`, unset against `prod` | both change | iOS changes (the value is under `ios`) |

    The first version of the removals took out a line's text but left its line break, so the file still differed from
    one that never had the line. Every removal now takes out the whole line or element (`fp5.cjs`).
### Source evidence

Read in React Native 0.89.0 unless a line says otherwise.

*   **iOS loading and reload.** `RCTReactNativeFactory` passes a block that reads the delegate's `bundleURL` to
    `RCTRootViewFactory` (`RCTReactNativeFactory.mm:283-289`), which gives it to `RCTHost`
    (`RCTRootViewFactory.mm:202-213`). `RCTHost._reloadWithShouldRestartSurfaces` calls the provider again before it
    creates the new instance (`RCTHost.mm:634-640`). `RCTTriggerReloadCommandListeners` posts
    `RCTTriggerReloadCommandNotification` synchronously before it calls the listeners (`RCTReloadCommand.m:46-60`).
*   **iOS start from a scene.** Every template Torq supports starts React Native from `scene(_:willConnectTo:)`:
    `SceneDelegate.swift:10-32` in `@react-native-community/template` 0.89.0 and 0.88.2, and
    `ExpoAppSceneDelegate.swift` (`expo` 59.0.0 lines 37-74, 58.1.2 lines 33-66), whose `SceneDelegate` the
    bare-minimum templates of SDK 58 and 59 subclass. Each template's `Info.plist` declares
    `UIApplicationSceneManifest`. `startReactNative` builds the root view, whose factory creates the host and calls
    `[reactHost start]` (`RCTRootViewFactory.mm:130`, `:214`), which reads the bundle URL at once
    (`RCTHost.mm:384-387`).

### React Native asset facts

Read in React Native 0.89.0 and Metro 0.88.2 unless marked. The assets design decides what to do with them.

*   **What Metro records.** `require('./img/logo.png')` becomes a call to `registerAsset`
    (`@react-native/assets-registry`) with `httpServerLocation` (`/assets/src/img`), `name`, `type`, `scales`, `width`,
    `height` and `hash`, the MD5 of the asset's files (`metro/src/Assets.js`). The bundle command's `--assets-dest`
    writes iOS files as `assets/<path>/<name>@<scale>x.<type>` and Android files as `drawable-<density>/<id>.<type>` or
    `raw/<id>.<type>`.
*   **Where the JavaScript resolver looks.** `resolveAssetSource` takes the bundle's own URL from
    `NativeSourceCode.getConstants().scriptURL` and keeps its folder (`resolveAssetSource.js:57-78`); an Android
    `assets://` URL (the embedded bundle) gives none. `AssetSourceResolver.defaultAsset()`
    (`AssetSourceResolver.js:104-120`), with no dev server: iOS returns
    `<bundle folder>/<httpServerLocation>/<name>@<scale>x.<type>` (`scaledAssetURLNearBundle`); Android returns
    `<bundle folder>/drawable-<density>/<id>.<type>` (`drawableFolderInBundle`) when the bundle came from a file, else
    the resource name (`resourceIdentifierWithoutScale`). **So once a bundle loads from Torq's folder, every image is
    looked up in that folder, on both platforms, including images the binary already has.**
*   **Names.** `getAndroidResourceIdentifier` and `getAndroidResourceFolderName` come from `@react-native/asset-utils`:
    the path lowercased, `/` to `_`, other characters dropped; `drawable-mdpi` to `drawable-xxxhdpi` by scale, `raw`
    for non-image types.
*   **Redirecting.** `setCustomSourceTransformer` and `addCustomSourceTransformer` in `resolveAssetSource.js:91-107` let
    a library choose the URI for each asset before the default. `setCustomSourceTransformer` replaces every
    transformer added before it; `add...` appends. expo-asset uses `set...`, and only in the cases the Expo bullet
    names.
*   **iOS native lookup.** `RCTImageFromLocalAssetURL` (`React/Base/RCTUtils.mm:1118`): when `RCTUseAssetCatalog` is
    true in `Info.plist` (opt-in), a `png`, `jpg` or `jpeg` under the app's `assets/` is looked up only in
    `RNAssets.bundle`, the catalog `scripts/xcode/asset-catalog.sh` compiles, by a name built like
    `getAndroidResourceIdentifier`; a URL outside the app is never in the catalog. Otherwise `UIImage imageNamed:`
    relative to the main bundle, then the file system. `RCTIsLocalAssetURL` treats a `png`, `jpg` or `jpeg` under the
    app or the home folder as local.
*   **Expo** (read in `expo-asset` 58.0.21 and 59.0.0 and `expo-font` 58.0.12 and 59.0.0, the versions SDK 58 and 59
    pin; the files below are the same in both). `Asset.fromModule` (`src/Asset.ts:166-214`) calls `resolveAssetSource`
    (`src/resolveAssetSource.native.ts`, which is `Image.resolveAssetSource`) unless `IS_ENV_WITH_LOCAL_ASSETS`, which
    is true only in Expo Go or when `expo-updates` is installed, enabled and not on its embedded bundle
    (`src/PlatformUtils.ts:22-34`). Torq refuses `expo-updates` (R16) and runs only in Release builds, so
    `fromModule` goes through `resolveAssetSource` and **Torq's resolver hook applies**. In that case
    `src/Asset.fx.ts` installs no transformer of its own; when it does install one, it uses
    `setCustomSourceTransformer`, which replaces every other transformer. `expo-font`'s `loadAsync` and `useFonts`
    call `Asset.fromModule`, then `downloadAsync` (`src/FontLoader.ts:21-50`), and native `downloadAsync` returns a
    `file://` URL unchanged (iOS `ios/AssetModule.swift:24-27`; Android `AssetModule.kt:30`), which `expo-font`
    registers. Fonts the `expo-font` config plugin embeds stay in the binary.

The cleanup rule that follows from these facts is in "Sections of earlier designs this amends".

### Not verified elsewhere

Each item below is checked by the PR named; the items that could change the design are in Open Questions.

*   The generated Nitro code compiles on RN 0.89 (PR 5b and 5c) and 0.88 (PR 11's `rn-smoke` job; Open Questions,
    "Recorded decisions").
*   The resource bundle path with and without `use_frameworks!` (PR 5b's `smoke:pack` runs).
*   The Android Gradle Plugin's variant API in the library (PR 5c).
*   The fingerprint with `hashAlgorithm: 'sha256'`, with autolinking present, on RN 0.89 and Expo SDK 59, and inside
    an Xcode and a Gradle build (PR 4's fixtures, the `smoke:pack` runs of PR 5b, 5c and 11).
*   `expo export:embed`'s flags and entry resolution on SDK 58 and 59 (PR 7).
*   That nitrogen 0.37.2 generates `fetchAssets`'s `Promise<string>`: spike 1 covered an `ArrayBuffer` return, not a
    `Promise` (UA PR 3).

### Revision history

*   Consistency pass (2026-12-12): R19 gets AGENTS.md and torq.md wording and PR 5a writes its AGENTS.md sentence; every
    amends item is assigned to a PR or to the Designs PR; the 0-byte size share; the Gradle and import-order docs
    belong to UA PR 3; local-only notes removed.
*   **r9:** from the re-audit. PR 1 passes its own checks (`.prettierignore`, project references, `globals.d.ts`,
    the core fake's `setAnnouncements`). A manifest without `framework` counts as `nitro-ui`. `doctor` has no
    `--json`. The Android build check is dropped; `register` checks Android builds. The iOS fatal handler checks
    "already reported" first. PR 5c lists the Android glue a Nitro module needs. hermesc's path inside
    `hermes-compiler` is given. PR 3 adds the RN signing vector without assets. Aligned with update-assets.md r9.
*   **r8.1:** the React Native store thread: one serial queue on iOS and one executor thread on Android run every
    `TorqStore` call, and `TorqEnvironment` is built in one place per platform, which update-assets.md's
    `onStoreThread` and `binaryHas` use. UA PR 3 stacks on RN PR 1 to 7.
*   **r8:** from the implementation-readiness, codebase and style reviews. The plan names every file as Create,
    Modify or Delete, the `sync-core` table, the test moves, the Nitro spec, the store and CLI signatures, and the CI
    jobs; PR 5 lands as 5a, 5b and 5c; docs move into the PR of each behaviour. The health gate reloads unless
    `reportFailure` returns `false`, so NitroUI's spec stays as it is. The fixed 0.5 order puts error reports first,
    so PR 1 moves its frame code. Expo projects keep their public keys in `torq.json`. A failed Nitro build stops the
    work instead of falling back to a TurboModule. Aligned with update-assets.md r8.
*   **r7:** from the zoom-out review. A headless launch never fails or confirms an update, and its errors are
    reported; r6's R18 (headless failure reasons) and R20 (the headless window) are withdrawn, and R20 becomes
    Alternative R. One fingerprint covers every variant (r6's variant naming is Alternative S). The health window
    starts at the provider's first commit only, and `onCounted` restarts it. Torq sets its rejection tracker once. A
    rollback reloads or restarts only after the failure is saved, which replaces the restart-loop guard. Bundle
    settings are the template defaults plus `torq.json` `bundle`, with a `doctor` warning (r6's readers are
    Alternative T). The Android launch gate counts only a `ReactActivity`. Packages from git or a tarball count by
    their lockfile entry. Low-level command, environment and API detail moved to the PR plan.
*   **r6:** structure and wording: one definition per term, a section on headless launches, Open Questions split
    into decisions, open items and items not checked, and R19 and R20 submitted for approval.
*   **r5:** from the design review. The fingerprint ignores what CI adds or changes before a build, hashes install
    scripts and non-registry native packages, and names one `variant` in projects with several. `register` exits 1
    when the build's fingerprint or bundle differs from the checkout's. `publish` reads the app's own bundle settings
    and compiles with React Native's hermesc flags. iOS counts a load when a scene is connected. The Android launch
    gate counts only a React Native or main activity, and a rollback that can't restart kills the process. Headless
    failures are limited to the headless window, have their own reasons and leave the failure rate. Rejected promises
    never fail an RN update.
*   **r4:** the launch state model, the headless error table, `TorqLaunchGate`, new Terms and "UA PR n".
*   **r3:** aligned with [update-assets.md](update-assets.md) r2 (its first React Native slice and its file shipping,
    the Gradle line, three new native methods, the expo-asset and expo-font facts).
*   **r2:** adopted `@expo/fingerprint`, dropped the bytecode version from the fingerprint, moved assets to
    update-assets.md, defined the shared-core seam and recorded the R9 approval.

## Future Improvements

*   SwiftPM-only iOS projects; brownfield apps (a view check like hot-updater's `ActivityStartGate`).
*   `ApplicationExitInfo` on Android to tell a crash in a headless launch from a normal end, which would let headless
    launches count again without the #1468 problem.
*   Not counting background launches in NitroUI apps on iOS (torq.md's Risks row), with the same rule as R9.
*   Announcements and feedback APIs for RN, with no UI of Torq's own.
*   A native `exceptionHandler` for Expo Android, if Expo adds the parameter or Torq becomes an Expo module.
*   **Engines:** a CLI that changes the fingerprint engine must still compute every engine recorded on the app's
    reported and registered binaries, and publish to each matching id, so no build loses updates when the CLI is
    upgraded. Each previous engine it bundles adds about 320 KB minified (181 KB of fingerprint code and 137 KB of
    `ExpoConfigLoader.js`, section 3).
*   An opt-in declared runtime version (Alternative O) for builds that can't be reproduced.
*   A counter of uncounted loads on Android, if `onHeadlessJsTaskFinish` proves reliable (Alternative P).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Eleven pull requests. PR 5 lands as three, 5a, 5b and 5c, and "PR 5" elsewhere in this document means all three.
Each PR builds and passes the checks, updates the docs pages of the behaviour it changes (AGENTS.md), adds a line under
"Unreleased" in `CHANGELOG.md` (Modify), and states the measured size of the device Worker
(`bun run --cwd packages/torq-server size`). Every path below is from the repository root.

**Order across the 0.5 designs.** It is fixed, and [error-reports.md](error-reports.md) states the same order.

1.  All of [binary-registration.md](binary-registration.md) ("BR PR n"), then all of
    [guarded-rollouts.md](guarded-rollouts.md) ("GR PR n"), then all of [error-reports.md](error-reports.md)
    ("ER PR n") merge before RN PR 1. Each RN PR branches from `main` with them in.
2.  RN PR 1 to PR 7, in order. UA PR 1 and UA PR 2 may merge at any point before UA PR 3; UA PR 2 waits only for
    ER PR 2.
3.  UA PR 3, the React Native first slice, stacks on RN PR 1 to 7 and is the next PR merged after RN PR 7. Until it
    merges, RN PR 7 publishes
    manifests with no asset entries. Nothing is released in between.
4.  RN PR 8 to PR 11. RN PR 11's device proof runs with UA PR 3 in.
5.  UA PR 4 to UA PR 7, after RN PR 8 to 11. UA PR 7 needs RN PR 11 (`scripts/rn-device-proof.ts`, the React Native
    e2e device kind) and RN PR 6 (`smoke:pack -- --framework react-native --expo 59`).
6.  The npm release (`RELEASING.md`, PR 11).

**What each RN PR uses from those designs.** The other RN PRs use nothing beyond `main`.

| RN PR | Uses |
|-------|------|
| 1 | ER PR 7: `errorFrames.ts`, its test, the error-reason vectors, the provider's `errorFrames` prop and its `bundleFile` self-probe. ER PR 4: `packages/torq-protocol/test/vectors/stacks.json`. |
| 3 | BR PR 2: migration `0013` (`binaries.framework`) and `packages/torq-server/test/console-binaries.test.ts`. GR PR 3: `packages/torq-server/test/console-ramps.test.ts`. |
| 7 | BR PR 4: `BinariesApi.binaryFrameworks`. BR PR 5: `collectFindings` and the `--check` wording. BR PR 6: the reach report. ER PR 3: `compileBytecode(hermesc, code, { sourceMap })` and `composeMap` in `packages/torq-cli/src/bundle/maps.ts`. |
| 8 | BR PR 3: `readArtifact` in `packages/torq-cli/src/artifact/read.ts`, `artifact/zip.ts`, `artifact/plist.ts`, `artifact/android-manifest.ts`, and `hermesVersion` in `packages/torq-protocol/src/bytecode.ts`. BR PR 4: `proveArtifact` in `packages/torq-cli/src/commands/binaries.ts`, and `firstDifference` in `packages/torq-cli/src/bundle/compare.ts`. |

**The R9 and R19 approvals.** The owner approved R9's headless rule and R19 on 2026-12-12. PR 2 uses the text in
"Sections of earlier designs this amends". PR 5a writes R19's sentence in AGENTS.md.

### The `sync-core` table

Amended by [notifications.md](notifications.md): the table gains rows for the notification files
(`TorqNotifications`, `TorqPushPayload`, the `notifications` Kotlin folder and `js/notifications.ts`), copied into the
folders that design names (section 7, PR 9).

`scripts/sync-core.ts` holds this table. Each copy starts with the line
`// Generated from packages/torq-native-core/<path>. Edit it there.` The NitroUI folders are
`packages/nitro-ui-torq/ios/`, `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/` and
`packages/nitro-ui-torq/src/`. The React Native folders are `packages/react-native-torq/ios/loader/core/`,
`packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/` and
`packages/react-native-torq/src/core/`. Kotlin copies keep `package com.margelo.nitro.torq` in either folder; Kotlin
does not require a file's folder to match its package.

| Core file (`packages/torq-native-core/`) | `nitro-ui-torq` copy | `react-native-torq` copy | Row added in |
|------------------------------------------|----------------------|--------------------------|--------------|
| `ios/TorqStore.swift`, `ios/TorqVerify.swift`, `ios/TorqConfig.swift` | same name in the NitroUI iOS folder | same name in `ios/loader/core/` | PR 1; RN rows in PR 5b |
| `ios/TorqScreenshotMath.swift` | same name in the NitroUI iOS folder | none (feedback screenshots are NitroUI's) | PR 1 |
| `ios/TorqBinary.swift`, `ios/TorqLaunchRule.swift` | none (NitroUI reads no identity resource) | same name in `ios/loader/core/` | PR 5b |
| `android/TorqStore.kt`, `android/TorqVerify.kt`, `android/TorqBase64.kt`, `android/TorqConfig.kt` | same name in the NitroUI Kotlin folder | same name in the RN Kotlin folder | PR 1; RN rows in PR 5c |
| `android/TorqScreenshotMath.kt` | same name in the NitroUI Kotlin folder | none | PR 1 |
| `android/TorqBinary.kt`, `android/TorqLaunchRule.kt` | none | same name in the RN Kotlin folder | PR 5c |
| `js/launch.ts`, `js/updateStore.ts`, `js/installReport.ts`, `js/launchWait.ts`, `js/reload.ts`, `js/errors.ts`, `js/report.ts`, `js/types.ts`, `js/errorFrames.ts`, `js/runtime.ts`, `js/core.ts`, `js/provider.tsx`, `js/useTorq.ts` | same name in `src/` | same name in `src/core/` | PR 1; RN rows in PR 5a |

*   `js/useTorq.ts` replaces NitroUI's `src/useTorq.ts`. It keeps the `TorqInfo` type and gains `createUseTorq`;
    NitroUI's `useTorq` hook then comes from the core instance in `src/updateRuntime.ts` (PR 1, item 8).
*   `js/provider.tsx` lands as `src/provider.tsx`, a new file beside NitroUI's own `src/TorqProvider.tsx`, which
    becomes a re-export.
*   The core's tests, `js/fakes.ts`, `tests/` and the vector generators are never copied.
*   UA PR 3 adds the rows for `ios/TorqAssets.swift` and `android/TorqAssets.kt`, into both packages' folders above.

### PR 1: The shared core and its runtime seam (no behaviour change)

Commit subject `Core: move shared device code into torq-native-core`. Uses ER PR 7 and ER PR 4.

#### 1. The package

*   `packages/torq-native-core/package.json` (Create): name `torq-native-core`, private, `"type": "module"`.
    `devDependencies`: `torq-protocol` `workspace:*`, `react` `19.2.0`, `@types/react` `19.2.2` (as
    `packages/nitro-ui-torq/package.json`). Script `"test": "bun test js"`. Nothing imports this package at runtime;
    the published packages use the copies `sync-core` writes.
*   `packages/torq-native-core/tsconfig.json` (Create): `packages/nitro-ui-torq/tsconfig.json`'s settings with
    `"include": ["js"]`.
*   `packages/torq-native-core/js/globals.d.ts` (Create): declares `__torqUpdateId`, which `provider.tsx` and
    `useTorq.ts` read.
*   `packages/nitro-ui-torq/tsconfig.json` (Modify): `"references": [{ "path": "../torq-native-core" }]`, because its
    `test/fakes.ts` imports the core's fakes (as `packages/torq-cli/tsconfig.json` references `torq-protocol`).
*   `tsconfig.json` (Modify): a reference to `packages/torq-native-core`.
*   `.prettierignore` (Modify): `packages/nitro-ui-torq/tests/vectors` becomes `packages/torq-native-core/tests/vectors`
    (the generators keep their own style, and the JSON is generated).
*   `bun.lock` (Modify): the new workspace package.

#### 2. Native files moved

`git mv` to the core, content unchanged; `sync-core` then writes copies back to the old paths (item 7).

*   `packages/torq-native-core/ios/TorqStore.swift`, `TorqVerify.swift`, `TorqConfig.swift`, `TorqScreenshotMath.swift`
    (Create, moved from `packages/nitro-ui-torq/ios/`).
*   `packages/torq-native-core/android/TorqStore.kt`, `TorqVerify.kt`, `TorqConfig.kt`, `TorqScreenshotMath.kt`
    (Create, moved from `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/`).

#### 3. JavaScript files moved

`git mv` from `packages/nitro-ui-torq/src/` to `packages/torq-native-core/js/` (Create, moved): `launch.ts`,
`updateStore.ts`, `installReport.ts`, `launchWait.ts`, `reload.ts`, `errors.ts`, `report.ts`, `types.ts`,
`errorFrames.ts`. Changes on the way:

*   `types.ts`: `TorqNative` is replaced by a standalone interface with no import:

    ```ts
    /** The store methods the shared launch code calls. Each SDK's native module satisfies it. */
    export interface TorqLaunchNative {
      getState(): string
      markHealthy(ranUpdateId: string | undefined, frameworkId: string): void
      reportFailure(reason: string): void
      rejectUpdate(manifest: string, reason: string): void
      reportEvent(eventJson: string): void
      dropEvents(idsJson: string): void
      stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
      resetToEmbedded(): void
      /** NitroUI only: React Native v1 has no announcements. */
      setAnnouncements?(json: string): void
      /** Protocol v2. A binary built with an older SDK has none of these (see `runLaunchCheck`). */
      newLaunchNonce?(): string
      verifyLaunchAnswer?(requestBody: string, status: number, responseBody: string): string
      setInstallReport?(json: string): void
      getInstallReport?(): string
    }
    ```

    PR 2 changes the two `void` results to `boolean | void`. UA PR 3 adds an optional `fetchAssets`.
*   `launch.ts`, `installReport.ts`, `updateStore.ts`: `TorqNative` becomes `TorqLaunchNative`; `launch.ts` calls
    `native.setAnnouncements?.(json)`. NitroUI always has the method, so its behaviour is unchanged.
*   `reload.ts` keeps only `createReload`. `reloadNow` moves to `packages/nitro-ui-torq/src/updateRuntime.ts`.

#### 4. The seam

*   `packages/torq-native-core/js/runtime.ts` (Create): the `TorqRuntime` interface of section 1. `framework` is
    there from the start; nothing reads it until PR 2.
*   `packages/torq-native-core/js/core.ts` (Create): `createTorqCore(runtime)` of section 1.
*   `packages/torq-native-core/js/provider.tsx` (Create): `createTorqProvider(runtime, core)`, the body of
    `packages/nitro-ui-torq/src/TorqProvider.tsx` as ER PR 7 left it. Every NitroUI import becomes a runtime field:
    `reloadNow`, `installErrorCapture`, `afterLaunchCheck`, `frameworkId`, `isRelease`. The `errorFrames` prop
    defaults to `runtime.errorFrames`, and the health gate gets `bundleFile: runtime.bundleFile()`.
*   `packages/torq-native-core/js/useTorq.ts` (Create, from `packages/nitro-ui-torq/src/useTorq.ts`): `TorqInfo` and
    `createUseTorq(core, runtime)`.

#### 5. Core tests moved

`git mv`, content unchanged unless noted.

| From | To |
|------|----|
| `packages/nitro-ui-torq/test/launch.test.ts`, `launchWait.test.ts`, `installReport.test.ts`, `updateStore.test.ts`, `errorFrames.test.ts` | `packages/torq-native-core/js/` (imports change from `../src/` to `./`) |
| `packages/nitro-ui-torq/test/reload.test.ts`, the `createReload` cases | `packages/torq-native-core/js/reload.test.ts` |
| `packages/nitro-ui-torq/test/fakes.ts`, the launch fakes (everything but the feedback, font, device-info and screenshot methods, and the announcement methods other than `setAnnouncements`) | `packages/torq-native-core/js/fakes.ts`, typed on `TorqLaunchNative`; `fakeNative` keeps a recording `setAnnouncements`, which `launch.test.ts` asserts |
| `packages/nitro-ui-torq/tests/vectors/` (every `generate*.ts` and `*.json`, including ER PR 7's `generate-error-reasons.ts` and `error-reasons.json`) | `packages/torq-native-core/tests/vectors/`; each generator's `// Run:` line names the new path |
| `packages/nitro-ui-torq/tests/swift/Package.swift`, `Tests/TorqTests.swift`, `Sources/TorqCore/` (four symlinks to `../../../../ios/`) | `packages/torq-native-core/tests/swift/`; the symlinks resolve to the core's `ios/` unchanged |
| `packages/nitro-ui-torq/tests/kotlin/src/test/kotlin/VectorTests.kt`, `FeedbackTests.kt` | `packages/torq-native-core/tests/kotlin/src/test/kotlin/` |

*   `fakes.ts` is split, not copied. `packages/nitro-ui-torq/test/fakes.ts` (Modify) keeps only `fakeNative`'s NitroUI
    methods, built on the core's `fakeNative` imported from `../../torq-native-core/js/fakes`.
*   These stay in `packages/nitro-ui-torq/test/` and pass: `announcements.test.ts`, `banner.test.ts`,
    `feedback.test.ts`, `feedbackFakes.ts`, `feedbackReplies.test.ts`, `feedbackSheet.test.ts`, and `reload.test.ts`
    (Modify), which keeps only the `reloadNow` cases and imports `reloadNow` from `../src/updateRuntime`.
    `feedback.test.ts` (Modify) imports `runLaunchCheck` from `../src/launch`, which is now the copy.
*   `packages/torq-native-core/js/core.test.ts` (Create): `createTorqCore` with a fake runtime: one store per
    instance; `reload()` defers as `createReload` does; `afterLaunchCheck` runs after the launch check;
    `useTorq` reads the core's store and `isRelease`.
*   `packages/torq-native-core/tests/kotlin/build.gradle.kts` (Create): NitroUI's file with
    `androidSources = layout.projectDirectory.dir("../../android")` and
    `include("TorqStore.kt", "TorqVerify.kt", "TorqScreenshotMath.kt")`; the system properties are unchanged.
*   `packages/torq-native-core/tests/kotlin/settings.gradle.kts`, `gradlew`, `gradlew.bat`,
    `gradle/wrapper/gradle-wrapper.jar`, `gradle/wrapper/gradle-wrapper.properties` (Create, copied from
    `packages/nitro-ui-torq/tests/kotlin/`).
*   `packages/nitro-ui-torq/tests/kotlin/build.gradle.kts` (Modify): `include("TorqLoadHook.kt")` only, and the vector
    system properties removed. `LoadHookTests.kt` and the Gradle wrapper stay.
*   `packages/nitro-ui-torq/README.md` (Modify): the native tests and their vectors are in
    `packages/torq-native-core/tests`.

#### 6. `scripts/sync-core.ts` (Create)

*   The table above, with the NitroUI rows of PR 1.
*   `bun scripts/sync-core.ts` writes every copy. `--check` writes nothing, prints each copy that differs from its
    source plus header, and exits 1 when any does.
*   `package.json` (Modify): script `"sync-core": "bun scripts/sync-core.ts"`.

#### 7. NitroUI glue

*   `packages/nitro-ui-torq/ios/*.swift`, `android/src/main/java/com/margelo/nitro/torq/*.kt` and `src/*.ts` for each
    row of the table (Modify): rewritten by `sync-core` with the header line.
*   `packages/nitro-ui-torq/src/provider.tsx` (Create): the `sync-core` copy.
*   `packages/nitro-ui-torq/src/nitroNative.ts` (Create):
    `export type TorqNative = TorqLaunchNative & Pick<typeof Torq, 'hasFont' | 'getAnnouncements' | 'setAnnouncements'
    | 'dismissAnnouncement' | 'getDeviceInfo' | 'captureScreenshot' | 'queueFeedback' | 'getQueuedFeedback'
    | 'dropQueuedFeedback' | 'readQueuedScreenshot' | 'getSentFeedback' | 'recordFeedbackReplies'>`, and
    `const _fits: TorqLaunchNative = Torq`, a type check that NitroUI's module still fits the core.
*   `packages/nitro-ui-torq/src/announcements.ts`, `src/feedback.ts` (Modify): import `TorqNative` from
    `./nitroNative`.

#### 8. NitroUI's runtime

*   `packages/nitro-ui-torq/src/updateRuntime.ts` (Modify): `reloadNow` (moved from `reload.ts`); builds the NitroUI
    `TorqRuntime` from its current helpers (`framework: 'nitro-ui'`; `afterLaunchCheck` runs `flushFeedbackAtLaunch`,
    then `feedbackRepliesStore().refreshDue()`; `errorFrames: true`;
    `bundleFile: () => bundleFileOf(new Error().stack)`); calls `createTorqCore` once and exports the instance's
    `updateStore`, `checkForUpdate`, `applyUpdate`, `reload`, `TorqProvider` and `useTorq`.
*   `packages/nitro-ui-torq/src/TorqProvider.tsx` (Modify): `export const TorqProvider = core.TorqProvider` and the
    props type.
*   `packages/nitro-ui-torq/src/index.ts` (Modify): `useTorq` from `./updateRuntime`, `TorqInfo` from `./useTorq`. The
    exported names are unchanged.

#### 9. The e2e device programs

*   `e2e/device/swift/Sources/torq-device/TorqStore.swift`, `TorqVerify.swift`, `TorqConfig.swift` (Modify): the
    symlinks point at `../../../../../packages/torq-native-core/ios/`.
*   `e2e/device/kotlin/build.gradle.kts` (Modify): `androidSources` is
    `../../../packages/torq-native-core/android`.
*   `e2e/lib/bridge.ts` (Modify): the Gradle wrapper is `packages/torq-native-core/tests/kotlin/gradlew`.
*   `e2e/README.md` (Modify): the "Needs" line names that wrapper.

#### 10. CI and contributor docs

*   `.github/workflows/ci.yml` (Modify):
    *   `linux`: a step `bun run sync-core --check` after `bun run typecheck`.
    *   `macos`: `swift test --package-path packages/torq-native-core/tests/swift`; `./gradlew test` in
        `packages/torq-native-core/tests/kotlin`; `./gradlew test` in `packages/nitro-ui-torq/tests/kotlin`.
    *   `changes`: `console` gains `packages/torq-native-core/**`; `native` gains `packages/torq-native-core/ios/**`,
        `packages/torq-native-core/android/**` and `scripts/sync-core.ts`.
*   `scripts/pack.ts` (Modify): runs `bun scripts/sync-core.ts --check` first and stops if it fails.
*   `AGENTS.md`, `CONTRIBUTING.md` (Modify), the lines for this PR only: `torq-native-core` in the map and the package
    table; `bun run sync-core --check`; the core's Swift and Kotlin test commands and NitroUI's Kotlin one; the
    shared-code rule; the native `smoke:pack` note naming the core's `ios` and `android` folders. PR 4, 5a and 11 add
    their own lines (the text is in "Sections of earlier designs this amends").
*   `docs/designs/error-reports.md` (Modify): E19's note that `errorFrames.ts` moves to the shared core.

### PR 2: Core behaviour for a second framework, and the R9 rule

Commit subject `Core: count launches that show a screen`. R9 was approved by the owner on 2026-12-12.

#### 1. The store

*   `packages/torq-native-core/ios/TorqStore.swift`, `packages/torq-native-core/android/TorqStore.kt` (Modify):

    ```swift
    struct TorqEnvironment {
      // The existing fields, unchanged.
      var framework: String = "nitro-ui"            // or "react-native"; stageUpdate compares the manifest's
      var writeState: (Data, URL) throws -> Void = { data, url in try data.write(to: url, options: .atomic) }
    }
    func beginLaunch(counted: Bool = true) -> String?
    func countLaunch() -> Bool                       // true when this call made the load counted
    func markHealthy(ranUpdateId: String?, frameworkId: String) -> Bool
    func reportFailure(reason: String) -> Bool       // true when the failure was saved
    private func save() -> Bool
    ```

    Kotlin: the same, with `val framework: String = "nitro-ui"` and
    `val writeState: (File, ByteArray) -> Unit = ::writeAtomicallyDefault` as the last constructor parameters, so every
    existing call that builds a `TorqEnvironment` compiles unchanged:
    `e2e/device/swift/Sources/torq-device/main.swift:42`, `e2e/device/kotlin/src/main/kotlin/Main.kt:31`,
    `TorqTests.swift:80` and `:383`, `VectorTests.kt:89`, `FeedbackTests.kt:102`,
    `packages/nitro-ui-torq/ios/TorqLoader.swift` and `HybridTorq.kt`.
*   Rules, as in section 1's table:
    *   `countLaunch()`: in a counted load it does nothing and returns false. Otherwise it marks the load counted (in
        memory); if `loaded` is `current` and unconfirmed, `attempts += 1` and the state is saved; returns true.
    *   During an uncounted load, `markHealthy` and `reportFailure` change nothing (not `binaryFrameworkId` either),
        write nothing and return false.
    *   `reportFailure` returns `save()`'s result, and false when there is no loaded update. `markHealthy` returns
        `save()`'s result.
    *   `static let framework` (`TorqStore.swift:206`, and the Kotlin twin) is removed; `stageUpdate` reads
        `env.framework`. A manifest without `framework` parses as `"nitro-ui"`, the protocol default
        (`admin.ts:155`), not as the environment's framework (today `TorqStore.kt:786` reads "absent means this one").
    *   Swift: `save()`, `markHealthy`, `reportFailure` and `countLaunch` are `@discardableResult`. Kotlin's `save()`
        keeps catching only `IOException`, so a test `writeState` throws `IOException`.

#### 2. The counting rule and the identity resource

*   `packages/torq-native-core/ios/TorqLaunchRule.swift` (Create):
    `enum TorqLaunchRule { static func counts(scenesConnected: Int, applicationState: String) -> Bool }`, with
    `applicationState` one of `active`, `inactive`, `background`, so the test package needs no UIKit.
*   `packages/torq-native-core/android/TorqLaunchRule.kt` (Create):
    `object TorqLaunchRule { fun counts(activityIsReact: Boolean): Boolean }`.
*   `packages/torq-native-core/ios/TorqBinary.swift`, `packages/torq-native-core/android/TorqBinary.kt` (Create):
    `TorqBinary.parse(Data)` (Kotlin `ByteArray`) returns `TorqBinary?` with `framework`, `platform`, `frameworkId`
    and `engine`. It returns nil unless `v` is 1, `framework` is `react-native`, `platform` is this platform,
    `frameworkId` is 64 lowercase hex and `engine` is a non-empty string. The device does not read `sources` or
    `writer`.

#### 3. JavaScript

*   `packages/torq-native-core/js/types.ts` (Modify): `markHealthy` and `reportFailure` return `boolean | void`.
*   `packages/torq-native-core/js/launch.ts` (Modify):
    *   `framework` comes from `LaunchCheckOptions` and `HealthGateOptions`, not the `FRAMEWORK` constant.
    *   The health gate asks for a reload unless `reportFailure` returned `=== false`. NitroUI's `Torq.nitro.ts` keeps
        its `void` result (no regeneration), so NitroUI, and any update running on an older binary, reloads as
        today.
    *   A `false` result also sends the error as a `js_error` event with its frames, as an error outside the window
        does; `true` or no result sends none, because the `failed` event carries the reason.
    *   `HealthGate.restart()`: starts the window again if it has started.
*   `packages/torq-native-core/js/provider.tsx` (Modify): `createTorqProvider` passes the gate's `restart` to
    `runtime.onCounted`.
*   `packages/torq-native-core/js/launch.test.ts` (Modify): a `false` result neither reloads nor stays silent (one
    `js_error` event); `true` and `undefined` reload; `restart()` before the first commit does nothing, after it
    the window runs 5 s from the call.

#### 4. Vectors

*   `packages/torq-native-core/tests/vectors/generate.ts` (Modify): writes the new cases and files below.
*   `packages/torq-native-core/tests/vectors/begin-launch.json` (Modify, regenerated): steps gain
    `{ "op": "beginLaunch", "counted": false }`, `{ "op": "countLaunch", "returns": true }`, and a `returns` on
    `markHealthy` and `reportFailure`. A step with `"saveFails": true` runs with a `writeState` that throws. Cases:
    those of section 1, plus a `reportFailure` whose save fails, then the next counted launch (`not_marked`).
*   `packages/torq-native-core/tests/vectors/launch-rule.json` (Create, generated):
    `{ "ios": [{ "name", "scenesConnected", "applicationState", "counts" }], "android": [{ "name", "activityIsReact",
    "counts" }] }`, with section 1's cases.
*   `packages/torq-native-core/tests/vectors/binary.json` (Create, generated): `[{ "name", "platform", "text",
    "parsed" }]`, where `parsed` is null or the four fields; a good file per platform, each field wrong in turn, a
    wrong `v`, invalid JSON.
*   `packages/torq-native-core/tests/vectors/stage-update.json` (Modify, regenerated): `react-native` manifests; a
    `nitro-ui` environment refusing a `react-native` manifest; a `react-native` environment refusing a manifest with no
    `framework` (`incompatible`).
*   `packages/torq-native-core/tests/swift/Tests/TorqTests.swift` (Modify): runs `launch-rule.json` and `binary.json`
    and the new steps.
*   `packages/torq-native-core/tests/swift/Sources/TorqCore/TorqLaunchRule.swift`, `TorqBinary.swift` (Create):
    symlinks to `../../../../ios/`.
*   `packages/torq-native-core/tests/kotlin/src/test/kotlin/VectorTests.kt` (Modify): the same runs.
*   `packages/torq-native-core/tests/kotlin/build.gradle.kts` (Modify): the `include` list gains `TorqLaunchRule.kt` and
    `TorqBinary.kt`.

#### 5. NitroUI

*   `packages/nitro-ui-torq/ios/TorqStore.swift`,
    `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqStore.kt`,
    `packages/nitro-ui-torq/src/launch.ts`, `packages/nitro-ui-torq/src/types.ts`,
    `packages/nitro-ui-torq/src/provider.tsx` (Modify): rewritten by `sync-core`.
*   NitroUI's runtime already sets `framework: 'nitro-ui'` (PR 1). Its native files keep calling `beginLaunch()`,
    counted, and need no change.

#### 6. Rules and docs

*   `AGENTS.md` (Modify): the first two sentences of the health-window line (R9), exactly as in "Sections of earlier
    designs this amends". The torq.md text for R9 lands in the Designs PR.
*   `apps/docs/content/docs/how-it-works.mdx` (Modify): counted and uncounted launches.
*   `apps/docs/content/docs/limitations.mdx` (Modify): a launch that shows no screen never fails an update; its errors
    are reported.

### PR 3: Server

Commit subject `Server: React Native binaries get React Native releases`. Uses BR PR 2 and GR PR 3.

1.  `packages/torq-server/src/dash-reads.ts` (Modify): in `binaries()`, the `gets_now` subquery's
    `r.framework = 'nitro-ui'` becomes `r.framework = b.framework`. The comment's last sentence becomes "Binaries keep
    their framework (migration 0013), so only releases of the binary's framework count."
2.  Tests (Modify), each importing from `test/target.ts`, so they run on both targets:
    *   `packages/torq-server/test/console-binaries.test.ts`: an RN binary's `getsNow` names the RN release, not a
        NitroUI release on the same framework id and channel.
    *   `packages/torq-server/test/launch.test.ts`: a launch with `framework: "react-native"` is offered only RN
        releases.
    *   `packages/torq-server/test/experiments.test.ts`: an experiment on an RN release's framework id assigns devices
        on that id to its arms, and a device on another id gets no arm.
    *   `packages/torq-server/test/console-ramps.test.ts`: a ramp on an RN release counts as reference devices only
        the devices on its fingerprint.
3.  `packages/torq-protocol/test/manifest.test.ts` (Modify): a `framework: "react-native"` manifest with empty
    `requires` parses.
4.  `packages/torq-protocol/test/generate-vectors.ts`, `test/vectors/signing.json` (Modify): one case, a signed React
    Native manifest without assets (section 9). Its vector is appended to `signing.json`; the file is not regenerated,
    so the existing vectors keep their bytes. UA PR 2 adds the one with assets.
5.  `docs/designs/protocol-v2.md`, `guarded-rollouts.md`, `experiments.md` (Modify): the notes in "Sections of earlier
    designs this amends".

### PR 4: `torq-rn-fingerprint`, project detection and `doctor`'s fingerprint lines

Commit subject `CLI: fingerprint React Native projects`.

#### 1. The package

*   `packages/torq-rn-fingerprint/package.json` (Create): private. `dependencies`: `@expo/fingerprint` `0.22.0`.
    `devDependencies`: `expo-58` `npm:expo@58.1.2`, `expo` `59.0.0`, `react-native-088` `npm:react-native@0.88.2`,
    `react-native` `0.89.0`. Scripts: `"build": "bun build.ts"` and
    `"test": "bun test test && bun run build && node --test test-node"`.
*   `packages/torq-rn-fingerprint/tsconfig.json` (Create): `include` `src`, `test`.
*   `packages/torq-rn-fingerprint/src/index.ts` (Create): `fingerprint({ root, platform, salt? }) ->
    Promise<{ frameworkId: string; engine: string; sources: Source[] }>` with section 3's options; `ENGINE`.
*   `packages/torq-rn-fingerprint/src/options.ts` (Create): the options, the untracked-file list from
    `git ls-files --others --exclude-standard`, and the lockfile reader that turns git and tarball entries into
    `contents` sources.
*   `packages/torq-rn-fingerprint/src/checks.ts` (Create): the autolinking-source check; `diffSources(a, b)`, a
    wrapper around `@expo/fingerprint`'s `diffFingerprints`.
*   `packages/torq-rn-fingerprint/src/binary-cli.ts` (Create): the program that writes `torq-binary.json`.
    *   `node torq-binary.mjs --platform ios|android --root <app root> --out <folder>` writes
        `<folder>/torq-binary.json` (section 2's shape) and creates the folder. `writer` is
        `react-native-torq@<version>`, the package version that `packages/react-native-torq/build.ts` builds in.
    *   Exit 0 when written; 1 on any refusal, with one stderr line starting `react-native-torq:` (no autolinking
        source, an unreadable lockfile, a fingerprint error); 2 on a missing or unknown option, with the usage line.
*   `packages/torq-rn-fingerprint/build.ts` (Create): `bun build.ts --out <folder>` writes
    `<folder>/torq-binary.mjs` (`Bun.build`, target `node`, ESM, `@expo/fingerprint` bundled) and
    `<folder>/ExpoConfigLoader.js` (target `node`, CommonJS, from `@expo/fingerprint/build/ExpoConfigLoader.js`).
    Default `--out` is `dist`, which `packages/torq-rn-fingerprint/.gitignore` (Create) ignores.
*   `tsconfig.json`, `bun.lock` (Modify): the reference and the package. `packages/torq-cli/tsconfig.json`
    (Modify): a reference to `../torq-rn-fingerprint`, which the CLI imports.
*   `AGENTS.md`, `CONTRIBUTING.md` (Modify): `torq-rn-fingerprint` in the map and the package table.

#### 2. Tests

*   `packages/torq-rn-fingerprint/test/fingerprint.test.ts` (Create). Each case builds a temporary git repository from
    `test/fixtures/<name>/`, links `node_modules/react-native` to the installed `react-native-088` or `react-native`
    package and, for Expo fixtures, `node_modules/expo` to `expo-58` or `expo`, and puts a stub
    `react-native` CLI on `PATH` that prints a fixed `config` answer. Assertions:
    1.  Each change of spike 3 and spike 4 moves the platforms the table says, and no other.
    2.  A second Android flavor and a second iOS app target change nothing but their own files.
    3.  A `git` dependency whose commit changes moves the fingerprint.
    4.  A workspace native package is hashed by folder.
    5.  Without an autolinking source, `fingerprint` throws the section 3 message.
    6.  `ENGINE` is `expo-fingerprint@0.22.0+torq1`.
*   `packages/torq-rn-fingerprint/test/fixtures/bare-088/`, `bare-089/`, `expo-58-cng/`, `expo-59-cng/`,
    `expo-59-bare/` (Create): the tracked files of each template, without `node_modules`.
*   `packages/torq-rn-fingerprint/test-node/binary-cli.test.mjs` (Create): run under Node 22.11 or later, it runs
    `dist/torq-binary.mjs` on `bare-089` and `expo-59-cng` and checks that the file equals the Bun result, and each
    exit code.

#### 3. The CLI

*   `packages/torq-cli/src/config.ts` (Modify):
    *   `findAppRoot`: the nearest folder that holds `torq.json`, `app.json`, or a `package.json` depending on
        `react-native`, checked in that order in each folder. The message names all three.
    *   `detectFramework(root) -> { framework: 'nitro-ui' | 'react-native'; expo: boolean }` (section 8).
    *   `TorqConfig` gains, parsed strictly: `framework?: 'nitro-ui' | 'react-native'`; `nativeSalt?: string`;
        `bundle?: { ios?: BundleSettings; android?: BundleSettings }` with
        `BundleSettings = { entryFile?: string; config?: string; extraArgs?: string[]; hermesFlags?: string[] }`;
        `publicKeys?: string[]`, each `<keyId>:<base64 SPKI DER>`, primary first.
*   `packages/torq-cli/src/commands/publish.ts` (Modify): for an RN project, `doctor` prints per platform the
    fingerprint, the engine and the number of sources, then
    `React Native publishing is not in this build of torq yet; doctor stops here.` and exits 0. `publish` and
    `--check` exit 1 with `torq publish does not support React Native projects yet.` PR 7 removes both lines.
    Nothing is released between PR 4 and PR 7.
*   `packages/torq-cli/src/args.ts` (Modify): `doctor`'s help text names the fingerprint lines.
*   `packages/torq-cli/build.ts` (Modify): also writes `dist/ExpoConfigLoader.js` with
    `packages/torq-rn-fingerprint/build.ts`'s CommonJS step.
*   `packages/torq-cli/package.json` (Modify): `files` gains `dist/ExpoConfigLoader.js`; `devDependencies` gain
    `@expo/fingerprint` `0.22.0` and `torq-rn-fingerprint` `workspace:*`.
*   `scripts/pack.ts` (Modify): `MUST_HAVE['torq-cli']` gains `package/dist/ExpoConfigLoader.js`.
*   `packages/torq-cli/test/config.test.ts` (Create): `findAppRoot`'s order; `detectFramework` for NitroUI, bare RN and
    Expo; each new `torq.json` field accepted and refused (a string `extraArgs`, a malformed `publicKeys` line).
*   `packages/torq-cli/test/publish.test.ts` and `__snapshots__/publish.test.ts.snap` (Modify): `doctor` on an RN
    fixture prints the fingerprint lines and exits 0; `publish` exits 1.
*   `.github/workflows/ci.yml` (Modify): `linux` gains `actions/setup-node@v4` with `node-version: "22.11.0"` before
    `bun run test`.

#### 4. Docs

*   `apps/docs/content/docs/cli-reference.mdx` (Modify): `doctor`'s fingerprint lines.
*   `apps/docs/content/docs/react-native.mdx` (Create), "React Native and Expo": the fingerprint, what moves it,
    `nativeSalt`, committing `Podfile.lock`. `apps/docs/content/docs/meta.json` (Modify): the page after
    `client-setup`.
*   `apps/docs/content/docs/how-it-works.mdx` (Modify): framework id versus fingerprint.
*   `docs/designs/torq.md` (Modify): "Terms" ("Framework id"), "Compatibility" item 1 and Alternative G.

### PR 5a: `react-native-torq`, the package and its JavaScript

Commit subject `React Native: the react-native-torq package`.

#### 1. The package

*   `packages/react-native-torq/package.json` (Create):
    *   name `react-native-torq`, version `0.5.0` (`scripts/pack.ts` names the tarball from it), MIT,
        `"type": "module"`, `"exports": { ".": "./src/index.ts",
        "./package.json": "./package.json" }`, `"react-native": "./src/index.ts"`, `"types": "./src/index.ts"`.
    *   `peerDependencies`: `react-native` `>=0.88.0 <0.90.0`, `react-native-nitro-modules` `>=0.37.2 <0.38.0`,
        `react` `>=19`, `expo` `>=58.0.0 <60.0.0` (optional, `peerDependenciesMeta`).
    *   `devDependencies`: `react-native` `0.89.0`, `react-native-nitro-modules` `0.37.2`, `nitrogen` `0.37.2`,
        `react` `19.2.0`, `@types/react` `19.2.2`, `expo` `59.0.0`, `torq-rn-fingerprint` `workspace:*`.
    *   Scripts: `"specs": "bun run --bun nitrogen"`, `"build": "bun build.ts"`, `"test": "bun run specs && bun test"`.
    *   `files`: `src`, `nitrogen/generated`, `nitro.json`, `scripts`. PR 5b and 5c add theirs.
    *   `"torq": { "protocol": 2, "fingerprintEngine": "expo-fingerprint@0.22.0+torq1" }`.
*   `packages/react-native-torq/tsconfig.json` (Create): `packages/nitro-ui-torq/tsconfig.json`'s settings, `include`
    `src`, `test`.
*   `packages/react-native-torq/nitro.json` (Create): `cxxNamespace ["torq","reactnative"]`,
    `ios.iosModuleName ReactNativeTorq`, `android.androidNamespace ["torq","reactnative"]`,
    `android.androidCxxLibName ReactNativeTorq`, `autolinking.Torq` to Swift and Kotlin `HybridTorq`,
    `ignorePaths` `["**/node_modules", "test", "plugin"]`.
*   `packages/react-native-torq/build.ts` (Create): runs `packages/torq-rn-fingerprint/build.ts --out scripts`.
    `packages/react-native-torq/.gitignore` (Create): `scripts/`.
*   `packages/react-native-torq/README.md` (Create): one paragraph and a link to the docs page.
*   `packages/react-native-torq/src/globals.d.ts` (Create): declares `__torqUpdateId`, `__torqClient`, `__DEV__`,
    `ErrorUtils` and `HermesInternal`. The base config's `types: ["bun-types"]` keeps React Native's own globals out.
*   `tsconfig.json`, `bun.lock` (Modify): the reference and the package.
*   `AGENTS.md`, `CONTRIBUTING.md` (Modify): `react-native-torq` in the map and the package table. `AGENTS.md` also gets
    the last sentence of the health-window line (R19), as in "Sections of earlier designs this amends".
*   `docs/designs/error-reports.md` (Modify): E12's note on headless launches and rejections.

#### 2. The Nitro spec

*   `packages/react-native-torq/src/specs/Torq.nitro.ts` (Create):

    ```ts
    import type { HybridObject } from 'react-native-nitro-modules'

    /** Native side of react-native-torq. Store methods as in nitro-ui-torq; no feedback or announcements. */
    export interface Torq extends HybridObject<{ ios: 'swift'; android: 'kotlin' }> {
      getState(): string
      markHealthy(ranUpdateId: string | undefined, frameworkId: string): boolean
      reportFailure(reason: string): boolean
      rejectUpdate(manifest: string, reason: string): void
      reportEvent(eventJson: string): void
      dropEvents(idsJson: string): void
      stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
      resetToEmbedded(): void
      newLaunchNonce(): string
      verifyLaunchAnswer(requestBody: string, status: number, responseBody: string): string
      setInstallReport(json: string): void
      getInstallReport(): string
      /** The identity resource's text, or "" when the build has none (a Debug build). */
      getBinary(): string
      reload(): void
      /** Keeps one callback. Called each time countLaunch() counts this load, and at once if it already did. */
      onCounted(callback: () => void): void
    }
    ```

    UA PR 3 adds `fetchAssets(manifest, signature, frameworkId): Promise<string>` and `getLoadedAssets(): string`.
    Nothing adds `readAssetFile` to this spec.
*   `packages/react-native-torq/nitrogen/generated/` (Create): `bun run --cwd packages/react-native-torq specs`
    output, committed as in `nitro-ui-torq`.
*   `packages/react-native-torq/src/native.ts` (Create):
    `export const native = NitroModules.createHybridObject<Torq>('Torq')`.

#### 3. The runtime

*   `packages/react-native-torq/src/runtime.ts` (Create): `createRuntime(deps)` with
    `deps = { native, errorUtils, hermes, dev }`, which returns the `TorqRuntime` of section 6 and installs the
    global handler, the rejection tracker and `__torqClient`. `errorFrames` is `true` and `bundleFile()` is
    `bundleFileOf(new Error().stack)`. It imports neither `react-native` nor the spec, so tests
    run under Bun with fakes. `onCounted`: the runtime registers one native callback at creation and calls every
    `restart` given to `runtime.onCounted`.
*   `packages/react-native-torq/src/index.ts` (Create): calls `createRuntime` with `native`,
    `globalThis.ErrorUtils`, `globalThis.HermesInternal` and `__DEV__` when the module loads, then `createTorqCore`;
    exports `Torq`, `TorqProvider`, `useTorq` and the types of section 6.
*   `packages/react-native-torq/src/core/` (Create): the `sync-core` copies.
*   `scripts/sync-core.ts` (Modify): the React Native JavaScript rows.

#### 4. Tests

*   `packages/react-native-torq/test/runtime.test.ts` (Create), with a fake native, `ErrorUtils` and `HermesInternal`:
    1.  Release detection: `dev` true, or `getBinary()` empty, is not a release.
    2.  `framework` is `react-native`; `frameworkId()` is the resource's.
    3.  `__torqClient`, the global handler and the tracker are installed when `createRuntime` runs, once.
    4.  An error in an uncounted load is reported as one `js_error` event and fails nothing.
    5.  A reload is asked for only when `reportFailure` returned true.
    6.  During a rollback the previous handler is skipped; otherwise it is called.
    7.  The window starts at the first commit and again after `onCounted`.
    8.  A rejection is reported as one `js_error` event and fails nothing.

#### 5. Packing and the smoke run

*   `scripts/pack.ts` (Modify): `PACKAGES` gains `packages/react-native-torq`; the tarball-cleanup pattern gains
    `react-native-torq`; it runs `bun run --cwd packages/react-native-torq build` before staging; it checks that the
    package's `fingerprintEngine` equals `torq-rn-fingerprint`'s `ENGINE`. `MUST_HAVE['react-native-torq']`:
    `package/package.json`, `package/LICENSE`, `package/README.md`, `package/nitro.json`, `package/src/index.ts`,
    `package/src/specs/Torq.nitro.ts`, `package/src/core/launch.ts`, `package/scripts/torq-binary.mjs`,
    `package/scripts/ExpoConfigLoader.js`, `package/nitrogen/generated/shared/c++/HybridTorqSpec.hpp`.
*   `scripts/pack-smoke.ts` (Modify): `--framework react-native` unpacks the `template/` folder of
    `@react-native-community/template@0.89.0` (from `npm pack`) into the work folder, runs `npm install`, installs
    the packed `react-native-torq` and `react-native-nitro-modules@0.37.2`, adds `import 'react-native-torq'` as the
    first line of `index.js`, and runs
    `npx react-native bundle --platform ios --dev false --entry-file index.js --bundle-output <tmp>/main.js`.

### PR 5b: `react-native-torq` on iOS

Commit subject `React Native: the iOS module`. Its first Release build is the first compile of the generated Nitro
code. If that build fails, work stops and the design is amended before another binding is chosen (R4). That build
compiled; the app's import of the Nitro pod did not, hence the loader pod (section 4, owner decision 2026-12-12).

*   `packages/react-native-torq/ios/loader/Torq.swift` (Create): the store queue and the one place that builds
    `TorqEnvironment` (end of section 5); `Torq.bundleURL()` (section 4), its log line through
    `os_log` (subsystem `dev.torq`, category `launch`):
    `counted=<true|false> scenes=<n> sceneConnecting=<true|false> applicationState=<active|inactive|background>`.
*   `packages/react-native-torq/ios/loader/TorqModuleAPI.swift` (Create): the public, Foundation-typed calls the Nitro
    module makes into the loader (section 4, "The loader pod").
*   `packages/react-native-torq/ios/HybridTorq.swift` (Create): the spec; each method calls `TorqModuleAPI`, which runs
    it on the store queue; `onCounted`
    keeps one callback and calls it at once when the load was counted before registration; `reload()` (section 4).
*   `packages/react-native-torq/ios/loader/TorqFatal.swift` (Create): section 4's three cases, in order. Case 1,
    "JavaScript already reported it", is `failureSaved` equal to `loaded` (not `failed`, which changes before the save),
    checked first. Case 2, "the window has not passed", is a counted load whose `loaded` equals an unconfirmed
    `current`. Case 3 removes Torq's handlers, calls the previous fatal handlers and puts Torq's back afterwards. A
    failed save logs `rollback not saved; not reloading`.
*   `packages/react-native-torq/ios/loader/core/` (Create): the `sync-core` copies. `scripts/sync-core.ts` (Modify):
    the iOS rows.
*   `packages/react-native-torq/ReactNativeTorqLoader.podspec` (Create): Swift only, `s.source_files =
    "ios/loader/**/*.swift"`, `s.dependency "React-Core"`.
*   `packages/react-native-torq/ReactNativeTorq.podspec` (Create), from Nitro 0.37.2's module template:
    *   `s.platforms = { :ios => min_ios_version_supported }`, `s.source_files = "ios/*.swift"`,
        `add_nitrogen_files(s)`, `install_modules_dependencies(s)`, `s.dependency "ReactNativeTorqLoader"`.
    *   Before the spec, the autolinking hook of section 4 ("The loader pod") that adds the loader pod to the app target.
    *   `s.resource_bundles = { 'ReactNativeTorq' => [] }` (credit `EXUpdates.podspec`).
    *   `pod_target_xcconfig`: `ENABLE_USER_SCRIPT_SANDBOXING = NO`.
    *   The `script_phase` "Torq: write identity resource", `execution_position: :before_compile`,
        `always_out_of_date: '1'`:

        ```sh
        set -e
        flags=" $SWIFT_ACTIVE_COMPILATION_CONDITIONS $GCC_PREPROCESSOR_DEFINITIONS "
        case "$flags" in *" DEBUG "*|*" DEBUG=1 "*) exit 0;; esac
        [ -f "$PODS_ROOT/../.xcode.env" ] && . "$PODS_ROOT/../.xcode.env"
        [ -f "$PODS_ROOT/../.xcode.env.local" ] && . "$PODS_ROOT/../.xcode.env.local"
        export PATH="$(dirname "${NODE_BINARY:-$(command -v node)}"):$PATH"
        node "$PODS_TARGET_SRCROOT/scripts/torq-binary.mjs" --platform ios --root "$PODS_ROOT/../.." \
          --out "$CONFIGURATION_BUILD_DIR/ReactNativeTorq.bundle"
        ```
*   `packages/torq-cli/src/native-blocks.ts` (Modify): `rnCheckPhaseScript()`, the app-target phase "Torq: check
    identity resource", placed last:

    ```sh
    flags=" $SWIFT_ACTIVE_COMPILATION_CONDITIONS $GCC_PREPROCESSOR_DEFINITIONS "
    case "$flags" in *" DEBUG "*|*" DEBUG=1 "*) exit 0;; esac
    for f in "$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/ReactNativeTorq.bundle/torq-binary.json" \
      "$TARGET_BUILD_DIR/$FRAMEWORKS_FOLDER_PATH/ReactNativeTorq.framework/ReactNativeTorq.bundle/torq-binary.json"; do
      [ -f "$f" ] && exit 0
    done
    echo "error: Torq: torq-binary.json is not in the app. See https://torq.dev/docs/react-native"; exit 1
    ```

    The first path is a build without `use_frameworks!`, the second one with it.
*   `packages/react-native-torq/package.json` (Modify): `files` gains `ios`, `ReactNativeTorq.podspec` and `ReactNativeTorqLoader.podspec`.
*   `scripts/pack.ts` (Modify): `MUST_HAVE` gains `package/ReactNativeTorq.podspec`, `package/ReactNativeTorqLoader.podspec`,
    `package/ios/HybridTorq.swift`, `package/ios/loader/core/TorqStore.swift`, `package/nitrogen/generated/ios/ReactNativeTorq+autolinking.rb`.
*   `scripts/pack-smoke.ts` (Modify): `--framework react-native --native ios` applies section 4's `SceneDelegate.swift`
    edit and the check phase, runs `bundle install` and `bundle exec pod install` in `ios/`, builds Release with
    `xcodebuild -workspace ios/HelloWorld.xcworkspace -scheme HelloWorld -configuration Release -sdk iphonesimulator`,
    and checks that `torq-binary.json` is in the product. A second build adds `use_frameworks! :linkage => :static` to
    the `Podfile`. The `SceneDelegate.swift` edit imports `ReactNativeTorqLoader`. (Owner decision 2026-12-12: the
    build with the app target's user-script sandboxing on is dropped.)
*   `docs/designs/torq.md` (Modify): "Native verification".

### PR 5c: `react-native-torq` on Android

Commit subject `React Native: the Android module`.

*   `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/Torq.kt` (Create): the store
    executor and the one place that builds `TorqEnvironment` (end of section 5); `Torq.jsBundleFile(context)`,
    `Torq.handleInstanceException`, `Torq.isRestartProcess(context)` (section 5); the log line, tag `Torq`:
    `counted=<true|false> activity=<class name or none>`.
*   `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt` (Create): the
    spec, each method on the store executor; `onCounted` as on iOS; `reload()` (section 5).
*   `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/TorqLaunchGate.kt`,
    `TorqInitProvider.kt`, `TorqRestartActivity.kt` (Create): section 5. The rollback: if `reportFailure` saved the
    failure and an activity of the app is resumed, restart the app into the foreground through `TorqRestartActivity`;
    otherwise kill the process. Credit hot-updater (restart and activity gate) and ProcessPhoenix (`isRestartProcess`)
    in the file headers.
*   The folder `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/` (Create): the
    Kotlin `sync-core` copies. `scripts/sync-core.ts` (Modify): the Android rows.
*   `packages/react-native-torq/android/build.gradle` (Create), from Nitro 0.37.2's module template: `namespace
    "com.margelo.nitro.torq.reactnative"`, `compileSdk` and `minSdk` from `rootProject.ext` (36 and 24 when absent),
    Java and Kotlin target 17, `apply from: '../nitrogen/generated/android/ReactNativeTorq+autolinking.gradle'`.
    `torqWriteBinary<Variant>` for each non-debug variant, registered through `androidComponents.onVariants`:
    *   runs `node <package>/scripts/torq-binary.mjs --platform android --root <rootProject.projectDir/..>
        --out <task output folder>`, with Node from the Gradle property `torq.node`, else `NODE_BINARY`, else `node`;
    *   its output is added with `variant.sources.assets.addGeneratedSourceDirectory`;
    *   `outputs.upToDateWhen { false }`.

    No build-time check of the app's merged assets (section 2); `register` checks Android builds.

    The library runs on API 24 and 25, so the shared Kotlin uses nothing newer: no `java.nio.file` (`Files.move` and
    `Files.copy`) and no `java.util.Base64`, all API 26. Files move with `File.renameTo` (rename(2): atomic within a
    volume, replaces the target) and copy through a stream; base64 and base64url go through `TorqBase64.kt`, a small
    codec the JVM tests run too. `save()` catches every `Throwable`, and the JavaScript gate treats a throwing
    `markHealthy` as `false`, so a storage failure never reaches React Native's error handler. CI runs Android lint with
    `NewApi` as an error on the library (`rn-smoke`).
*   `packages/react-native-torq/android/CMakeLists.txt` (Create): the template's, with `ReactNativeTorq`; its sources
    include `src/main/cpp/cpp-adapter.cpp`.
*   `packages/react-native-torq/android/src/main/cpp/cpp-adapter.cpp` (Create), from Nitro 0.37.2's module template:

    ```cpp
    #include <jni.h>
    #include "ReactNativeTorqOnLoad.hpp"

    JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
      return margelo::nitro::torq::reactnative::initialize(vm);
    }
    ```
*   `packages/react-native-torq/android/src/main/java/com/margelo/nitro/torq/reactnative/ReactNativeTorqPackage.kt`
    (Create), from the same template. React Native's autolinking finds the module through it:

    ```kotlin
    package com.margelo.nitro.torq.reactnative

    class ReactNativeTorqPackage : BaseReactPackage() {
      override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? = null
      override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { HashMap() }
      companion object {
        init { ReactNativeTorqOnLoad.initializeNative() }
      }
    }
    ```
*   `packages/react-native-torq/android/src/main/AndroidManifest.xml` (Create): `TorqRestartActivity` and
    `TorqRestartProvider` with `android:process=":torq_restart"`; `TorqInitProvider` with `android:exported="false"` and authority
    `${applicationId}.torq-init`.
*   `packages/react-native-torq/package.json` (Modify): `files` gains `android/src`, `android/build.gradle`,
    `android/CMakeLists.txt`. UA PR 3 adds `android/torq-assets.gradle` here and in `MUST_HAVE`, with the file.
*   `scripts/pack.ts` (Modify): `MUST_HAVE` gains `package/android/build.gradle`,
    `package/android/src/main/cpp/cpp-adapter.cpp`,
    `package/android/src/main/java/com/margelo/nitro/torq/reactnative/ReactNativeTorqPackage.kt`,
    `package/android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt`,
    `package/nitrogen/generated/android/ReactNativeTorq+autolinking.gradle`.
*   `scripts/pack-smoke.ts` (Modify): `--native android` applies section 5's `MainApplication.kt` edit, runs
    `./gradlew assembleRelease` in `android/`, and checks that the APK holds `assets/torq-binary.json`.
*   Docs (Modify): `apps/docs/content/docs/react-native.mdx`, the bare setup on both platforms, the Android restart and
    `Torq.isRestartProcess`, headless launches and why `TorqInitProvider` stays;
    `apps/docs/content/docs/limitations.mdx`, versions, CocoaPods only, the Android restart on reload, Expo Android
    fatals that JavaScript never sees, unhandled rejections, and native changes the fingerprint cannot see.

### PR 6: The Expo config plugin

Commit subject `React Native: the Expo config plugin`.

*   `packages/react-native-torq/plugin/src/withTorq.ts` (Create), imports from `expo/config-plugins`:
    *   Throws, word for word:
        *   R16: `react-native-torq: this project uses <package>. Remove it first: two update systems would both
            choose the bundle.`
        *   No `torq.json`: `react-native-torq: torq.json not found. Run "torq init" first.`
        *   No `server`: `react-native-torq: torq.json has no server yet. Run "torq deploy" first.`
    *   Public keys: `torq.json` `publicKeys` first; else `.torq/public-key.txt` then `.torq/backup-public-key.txt`
        (a local prebuild); with neither, it throws
        `react-native-torq: no public keys. Commit torq.json with "publicKeys" (torq init writes it), or prebuild where
        .torq/public-key.txt exists.`
    *   `withInfoPlist`: the `Torq` dict; `withAndroidManifest`: the `dev.torq.*` meta-data. Both hold exactly what
        `infoPlistBlock` and `androidManifestBlock` in `packages/torq-cli/src/native-blocks.ts` print for the same
        `torq.json` and keys.
    *   `withAppDelegate` (Swift only): `mergeContents` tag `react-native-torq-bundle-url`, anchor
        `override func bundleURL() -> URL? {`, offset 1; tag `react-native-torq-import` for `import ReactNativeTorqLoader`.
    *   `withMainApplication`: tag `react-native-torq-bundle-file`, anchor `getDefaultReactHost(`, offset 1, inserting
        `jsBundleFilePath = com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext),` (fully
        qualified, so no import).
    *   `withXcodeProject`: the app-target phase "Torq: check identity resource" with `rnCheckPhaseScript()`'s text,
        last in the target, after an empty "[CP] Embed Pods Frameworks" that the plugin adds when the app target has
        none. `pod install` updates that phase where it stands (it appends one it cannot find, which would put it after
        the check; when ReactNativeTorq is built as a dynamic framework the resource arrives only through it), fills it
        when the app embeds any dynamic framework, and removes it otherwise. Only the app target's own phases are looked at. An embed phase
        already after the check (one `pod install` appended) moves in front of it, so a prebuild without `--clean`
        leaves one.
    *   An anchor not found throws `react-native-torq: cannot find "<anchor>" in <file>. Supported: Expo SDK 58 and
        59.` Applying the plugin twice gives the same
        output as applying it once.
    *   UA PR 3 adds a `withAppBuildGradle` step, tag `react-native-torq-assets`, anchor
        `apply plugin: "com.facebook.react"`, offset 1.
*   `packages/react-native-torq/app.plugin.js` (Create): `module.exports = require('./plugin/build/withTorq.js')`.
*   `packages/react-native-torq/build.ts` (Modify): also builds `plugin/build/withTorq.js` (`Bun.build`, target `node`,
    CommonJS, `expo/config-plugins` external). `packages/react-native-torq/.gitignore` (Modify): `plugin/build/`.
*   `packages/react-native-torq/package.json` (Modify): `files` gains `app.plugin.js`, `plugin/build`; `exports`
    gains `"./app.plugin.js": "./app.plugin.js"`, which Expo's plugin resolver needs.
*   `packages/react-native-torq/tsconfig.json` (Modify): `include` gains `plugin/src`.
*   `scripts/pack.ts` (Modify): `MUST_HAVE` gains `package/app.plugin.js`, `package/plugin/build/withTorq.js`.
*   `packages/react-native-torq/test/plugin.test.ts` (Create), on `test/fixtures/expo-58/` and
    `test/fixtures/expo-59/` (Create, the template files the plugin edits):
    1.  Output equals the checked-in expected files.
    2.  Applying twice equals applying once.
    3.  The `Torq` dict and the meta-data equal `native-blocks.ts`'s output, with keys from `publicKeys` and, without
        it, from `.torq/`.
    4.  Each refusal's message: R16, no `torq.json`, no `server`, no keys, an anchor not found.
    5.  `require.resolve('react-native-torq/app.plugin.js')` works from a fixture app.
*   `scripts/pack-smoke.ts` (Modify): `--expo 58|59` unpacks `expo-template-bare-minimum@58.0.38` or `@59.0.0`, adds
    the plugin to `app.json`, runs `npx expo prebuild --clean` twice and `git diff --exit-code` after the second; with
    `--native`, the Release build of 5b or 5c.
*   Docs (Modify): `apps/docs/content/docs/react-native.mdx`, the Expo setup and `publicKeys`; `docs/designs/torq.md`,
    the Goals setup line.

*   **Notes from the build (2026-12-12).** The spec's intent is kept; these details were not in it:
    *   `react-native-torq/package.json` loses `"type": "module"`. `app.plugin.js` uses `module.exports`, and Node
        reads a `.js` file in a package of that type as an ES module, where `module` is not defined. Nothing else in
        the package is a `.js` file (the build step writes `scripts/torq-binary.mjs` and `ExpoConfigLoader.js`, the
        second one CommonJS).
    *   The templates are `expo-template-bare-minimum@58.0.38` and `@59.0.0`; both exist. Both have
        `override func bundleURL() -> URL? {` and `getDefaultReactHost(` (SDK 58 also has `sourceURL(for:)`, which
        calls `bundleURL()`, so one edit covers both). The import goes after the line `import React`, tag
        `react-native-torq-import`.
    *   The check phase gets a fixed uuid (a hash of the target's uuid), because the `xcode` library's random one would
        make two `prebuild --clean` runs differ. The template already holds CocoaPods' phases, so ours is appended
        behind "[CP] Copy Pods Resources", where the check needs to be.
    *   Expo sorts the manifest's `meta-data` by name, so the `dev.torq.*` items come out sorted, not in the order
        `androidManifestBlock` prints them. The names and values are the same.
    *   The plugin also refuses a `torq.json` with no `appId` or `channel` (`react-native-torq: torq.json has no appId
        or channel. Run "torq init" first.`), and an `AppDelegate` that is not Swift or a `MainApplication` that is not
        Kotlin, with the anchor message.
    *   `--expo` with `--native ios` runs one Release build, the project as `prebuild` made it; the static-frameworks
        build of PR 5b is not repeated for Expo.

### PR 7: `torq init`, `doctor` and `publish` for React Native

Commit subject `CLI: publish React Native updates`. Uses BR PR 4, 5 and 6 and ER PR 3.

#### 1. Bundling

*   `packages/torq-cli/src/bundle/rn/bundle.ts` (Create):
    *   `rnBundleCommand({ root, platform, expo, settings, tmp }) -> { node: string; args: string[]; env }`, pure.
        Bare: `<react-native>/scripts/bundle.js`. Expo: `<@expo/cli>/build/bin/cli export:embed`, with `@expo/cli`
        found from `expo`'s folder by `findPackageDir`, and the entry from
        `node <expo>/scripts/resolveAppEntry.js <root> <platform> absolute`. Arguments:

        ```sh
        --platform <p> --dev false --minify false --entry-file <entry> [--config <config>] <extraArgs> --reset-cache \
          --bundle-output <tmp>/main.js --sourcemap-output <tmp>/main.js.map --sourcemap-sources-root <root> \
          --assets-dest <tmp>/assets
        ```

        `env` is the CLI's with `NODE_ENV=production`. Node is `NODE_BINARY`, else `node` on `PATH`.
    *   `runRnBundle(command) -> Promise<{ code: string; map: string; assetsDir: string }>`.
    *   If `node --version` is below 22.11, `publish` exits 1 naming the version found.
*   `packages/torq-cli/src/bundle/rn/build.ts` (Create):

    ```ts
    export interface RnBuildDeps {
      fingerprint: (input: { root: string; platform: Platform; salt?: string })
        => Promise<{ frameworkId: string; engine: string; sources: Source[] }>
      findHermesc: (root: string, platform: Platform) => string
      bytecodeVersion: (hermesc: string) => Promise<number>
      bundle: (command: RnBundleCommand) => Promise<{ code: string; map: string; assetsDir: string }>
      compile: (hermesc: string, code: string, options: { sourceMap: boolean; flags?: readonly string[] })
        => Promise<{ bytecode: Uint8Array<ArrayBuffer>; map?: string }>
    }
    export const realRnBuildDeps: RnBuildDeps
    export function buildRnBundle(
      input: {
        root: string; config: TorqConfig; platform: Platform; expo: boolean; releaseId: string; sourceMap: boolean
      },
      deps: RnBuildDeps,
    ): Promise<{ frameworkId: string; engine: string; bytecode: Uint8Array<ArrayBuffer>; bytecodeVersion: number;
      sourceMap?: Uint8Array; mapError?: string; assetsDir: string }>
    ```

    Section 8 steps 2 to 6; the map goes through ER PR 3's `composeMap` with `bannerLines: 1`. `assetsDir` is
    returned for UA PR 3's collector; until UA PR 3 the manifest lists no assets.

#### 2. The compiler

*   `packages/torq-cli/src/bundle/hermes.ts` (Modify):
    *   `findHermesc(hermesDir: string): string` stays NitroUI's.
    *   `findRnHermesc(root: string, platform: Platform): string`, R14's order:
        1.  iOS only: `<root>/ios/Pods/hermes-engine/destroot/bin/hermesc` when it exists.
        2.  `hermes-compiler`, found by `findPackageDir('hermes-compiler', <react-native's folder>)`, then
            `hermesc/<os-bin>/hermesc`, where `<os-bin>` is `osx-bin` on macOS and `linux64-bin` on Linux x64. That
            is React Native's own rule (`PathUtils.kt:192-196`, `:243`, and `react-native-xcode.sh:96`); the
            `hermes-compiler@260318099.0.9` tarball holds `hermesc/osx-bin/hermesc` (spike 2).
        3.  Another host, or no file: exit 1 with `hermes-compiler has no hermesc for <platform>-<arch>. Torq
            publishes React Native apps from macOS or Linux x64.`
    *   `compileBytecode(hermesc, code, options: { sourceMap: boolean; flags?: readonly string[] })` keeps ER PR 3's
        result `{ bytecode, map? }`. `flags` defaults to `HERMESC_FLAGS`; `-output-source-map` is added once when
        `sourceMap` is set and the flags lack it.
    *   `hermescBytecodeVersion(hermesc): Promise<number>` reads `HBC bytecode version: N` from `hermesc -version`.
*   React Native's flags (`packages/torq-cli/src/bundle/rn/build.ts`): iOS `-emit-binary -max-diagnostic-width=80 -O`
    (`react-native-xcode.sh:199-208`); Android `-w -emit-binary -max-diagnostic-width=80` plus `hermesFlags`, by default
    `-O -output-source-map` (`BundleHermesCTask.kt:187-194`, `ReactExtension.kt:127-128`). `publish` adds `-g0`, and
    `-output-source-map` if absent.

#### 3. `publish`, `--check` and `doctor`

*   `packages/torq-cli/src/commands/publish.ts` (Modify):
    *   The framework comes from `detectFramework`; the `FRAMEWORK` constant is removed.
    *   RN projects run `buildRnBundle`; PR 4's two stop lines are removed.
    *   `--check` stops after section 8 step 1, without bundling.
    *   The engine check; the bytecode-version check against the registered builds (`binaryFrameworks`).
    *   A bundle without `__torqClient` exits 1 with `The bundle has no __torqClient: import 'react-native-torq' in
        the app's entry file (torq doctor checks this).`
    *   The reach report lists only `/v1/dash/binaries` rows whose `framework` equals the project's.
    *   `doctor` for RN adds section 8's lines: hermesc and its bytecode version, the bundle command and settings,
        `__torqClient`, the engine check, the `Podfile.lock` warning, the setup checks and the first import, and the
        bundle-settings warning when any of `entryFile`, `ENTRY_FILE`, `bundleConfig`, `extraPackagerArgs` or
        `hermesFlags` appears and `torq.json` has no `bundle` block.
*   `packages/torq-cli/src/args.ts` (Modify): help text for `publish`, `doctor`, `init` and `pin`.

#### 4. The other commands

*   `packages/torq-cli/src/commands/init.ts` (Modify): RN `init` (section 8). Its refusals, word for word:
    *   R16: `torq init: this project uses <package>. Remove it first: two update systems would both choose the
        bundle.` `doctor` prints the same text.
    *   `torq init: React Native <version> is not supported. Torq supports 0.88 and 0.89.`
    *   `torq init: the new architecture is off (newArchEnabled=false in android/gradle.properties). Torq needs it.`
*   `packages/torq-cli/src/commands/init.ts`, further: for an Expo project it also writes `publicKeys` (primary, then
    backup) into `torq.json`. For a bare project it prints `rnSceneDelegateEdit()`, `rnMainApplicationEdit()` and the
    check phase.
*   `packages/torq-cli/src/commands/pin.ts` (Modify): refuses RN projects with section 8's message.
*   `packages/torq-cli/src/commands/keys.ts` (Modify): for an Expo CNG project, `printNativeConfig` prints
    `The react-native-torq plugin writes these at prebuild.` instead of the blocks, and rewrites `torq.json`
    `publicKeys` from `readPublicKeys(root)` when they differ, saying so (`refreshPublicKeys`). That rewrite also
    runs for an Expo app with native folders in git when `torq.json` already has the field. `torq deploy` (both
    targets) and `torq keys certify` call it, so a key rotation (a new key in `.torq/public-key.txt`, then either
    command) updates the field.
*   `packages/torq-cli/src/commands/deploy.ts` (Modify): nothing beyond calling `printNativeConfig` as today; listed
    because its output changes for Expo projects.
*   `packages/torq-cli/src/native-blocks.ts` (Modify): `rnSceneDelegateEdit()`, `rnMainApplicationEdit()`.

#### 5. Tests

*   `packages/torq-cli/test/rn-build.test.ts` (Create), with injected `RnBuildDeps`:
    1.  The banner moves every map line down by one.
    2.  Each refusal's message and exit code: no `__torqClient`, an engine mismatch, a bytecode mismatch, Node 22.10.
    3.  `findRnHermesc` on fixture trees: the Pods path wins on iOS; otherwise `hermesc/osx-bin/hermesc` on macOS and
        `hermesc/linux64-bin/hermesc` on Linux x64; a tree without the file gives the refusal.
    4.  `torq.json` `bundle` overrides each default.
    5.  The flags per platform, with `-output-source-map` passed once.
    6.  The child gets `NODE_ENV=production`.
    7.  The manifest bytes equal a checked-in file.
*   `packages/torq-cli/test/rn-publish.test.ts` (Create): `--check` exits without bundling; the reach report filter;
    the `doctor` warning for each of the five words.
*   `packages/torq-cli/test/init.test.ts`, `test/keys.test.ts`, `test/pin.test.ts` (Modify): `init` on bare and Expo
    fixtures, with `publicKeys` written only for Expo; `printNativeConfig` rewriting `publicKeys`; `pin` refused.
*   `scripts/pack-smoke.ts` (Modify): the RN run adds `torq init`, `torq keys certify`, `torq doctor` and
    `torq publish --dry-run` for both platforms against the local server; with `--native`, the identity resource's
    `frameworkId` equals `doctor`'s.

#### 6. Docs

*   `apps/docs/content/docs/publishing.mdx` (Modify): the RN pipeline, `--check` without bundling, the bytecode check.
*   `apps/docs/content/docs/cli-reference.mdx` (Modify): RN `init`, `publish`, `doctor`, `pin`.
*   `apps/docs/content/docs/self-hosting-and-costs.mdx` (Modify): "Signing keys, backup and rotation": Expo apps keep
    `publicKeys` in `torq.json`, rewritten by `torq deploy` and `torq keys certify`.
*   `apps/docs/content/docs/react-native.mdx` (Modify): publishing from CI with the store build's environment, and
    `torq.json` `bundle`.
*   `docs/designs/torq.md` ("Publish pipeline"), `docs/designs/error-reports.md` (the map composition) and
    `docs/designs/labels-check-reports.md` (`--check`) (Modify): the notes in "Sections of earlier designs this
    amends".

Note, 2026-12-12 (PR 7 as built). Deviations from the text above, each the smallest change that keeps its intent:

*   `@expo/cli` is found with `createRequire(<expo>/package.json).resolve('@expo/cli')`, which is `build/src/index.js`.
    `build/bin/cli` does not exist in SDK 58 and 59; this is what Expo's own Xcode phase resolves.
*   The grouped `GET /v1/dash/binaries?group=framework` answer has no per-build framework or bytecode version, and PR 7
    does not touch the server. `BinariesApi.binaryRows` reads the plain rows (newest 100) for React Native. The reach
    filter to one framework applies to React Native only; NitroUI keeps the grouped read.
*   The Expo entry file cannot be resolved by a pure function, so `RnBuildDeps` has an `entry` dep and `rnBundleCommand`
    takes the resolved `entry`.
*   `buildRnBundle` takes optional `identity` and `requireClient`, and returns `identity`, `hasClient`, `reportsFrames`,
    `command` and `tmp` besides the spec's fields, so `doctor` prints them without a second build.
*   `doctor` runs the checks leniently (no `torq.json` needed) and exits 1 with `N problem(s) with this React Native
    setup; see above` when one fails. `init`, `doctor` and `pin` refusals carry the command's name as a prefix.
*   The bundle-settings search (R13) skips comments in the Gradle files (`//`, `/* */`) and `#` lines in
    `ios/.xcode.env`. The templates' `build.gradle` names `entryFile`, `bundleConfig`, `extraPackagerArgs` and
    `hermesFlags` in commented-out examples, so a plain search warned four times on every fresh app.

### PR 8: `torq binaries register` for React Native builds

Commit subject `CLI: register React Native store builds`. Uses BR PR 3 and 4.

*   `packages/torq-cli/src/artifact/rn.ts` (Create): `readRnIdentity(entries) -> RnIdentity | null`, with section 8's
    table and strict parse; it reads entries through BR's `artifact/zip.ts`, and the embedded bundle's bytecode
    version with `hermesVersion`.
*   `packages/torq-cli/src/artifact/read.ts` (Modify): `readArtifact` calls `readRnIdentity`; when it finds the
    resource, `ArtifactInfo` carries `framework: 'react-native'`, `frameworkId`, `engine` and `sources`.
*   `packages/torq-cli/src/commands/binaries.ts` (Modify): `proveArtifact`'s RN branch: fingerprint the checkout and
    exit 1 on a difference, naming the sources from `diffSources`; rebuild the bundle with `buildRnBundle` (no banner,
    the store build's flags) and exit 1 when it differs from the embedded one, with `firstDifference`'s offset.
*   `packages/torq-cli/src/args.ts` (Modify): `binaries register` gains `--skip-bundle-parity` (boolean) and its note.
*   `packages/torq-cli/test/artifact-rn.test.ts` (Create), with zips built at test time by BR's
    `test/fixtures/artifacts/make-fixtures.ts` (Modify) from `test/fixtures/artifacts/rn/` (Create):
    1.  `.ipa` with and without `use_frameworks!`, `.apk` and `.aab` read the same identity.
    2.  Refusals: no resource, a non-Hermes bundle, a malformed resource, a fingerprint difference, a parity
        difference; `--skip-bundle-parity` skips only the last.
*   Docs (Modify): `apps/docs/content/docs/cli-reference.mdx`, `binaries register` for RN;
    `apps/docs/content/docs/react-native.mdx`, run `register` before every store upload, from the build's commit;
    `docs/designs/binary-registration.md`, the note on `register` for RN.

*   **Result of the parity check on real builds (2026-12-13).** One Mac, the community template 0.89.0 with
    `react-native-torq`, iOS Release for the simulator (`scripts/pack-smoke.ts --framework react-native --native ios`
    with `TORQ_SMOKE_KEEP=1`, which keeps each product). Not tested: a second machine, Android, a device build.
    1.  Two Xcode builds of one checkout (as the template has it, and with `use_frameworks!`) embed byte-identical
        `main.jsbundle` files (1,226,264 bytes).
    2.  The `store: true` rebuild of that checkout (`buildRnBundle`, no banner, React Native's flags) is **not**
        byte-equal. Two causes, one fixed here:
        *   Fixed: `rnBundleCommand` always passed `--sourcemap-output`, which makes Metro append
            `//# sourceMappingURL=main.js.map` to the bundle. Xcode's phase passes none, so the JavaScript differed and
            so did the source hash in the Hermes header (bytes 12 to 32). The store command now omits the map on iOS
            (on Android it names `index.android.bundle.packager.map`, as `BundleHermesCTask.kt` does; not checked
            against a Gradle build).
        *   Found (answered by item 4): with that fixed, the Hermes header's source hash is equal and the first differing byte is 32 (the
            file length). The only other difference is a string: hermesc records the **absolute path of its input
            file** in the bytecode, and Xcode's phase passes `$CONFIGURATION_BUILD_DIR/main.jsbundle`
            (`/…/DerivedData/Build/Products/Release-iphonesimulator/main.jsbundle`), so the embedded bundle is 92 bytes
            longer. Compiling Torq's Metro output at that exact path gives a file byte-equal to the embedded one, so
            nothing else differs (Metro, hermesc and its flags agree). Torq compiles in a temporary folder with a
            relative name, so the byte comparison of this section cannot pass for an Xcode build, on this machine or
            another: the build folder differs by machine, and Torq cannot create an arbitrary path to compile at.
    3.  A copy of the app at another path (with `node_modules`) rebuilds to bytes equal to the rebuild at the original
        path: Metro's output holds no absolute path, so the root folder does not matter.
    4.  Decision taken by the orchestrator 2026-12-13, for owner review: `register` compares the Hermes header's
        bytecode version and 20-byte source hash (bytes 12 to 32, the SHA-1 of the compiled JavaScript), not the whole
        file. `--skip-bundle-parity` is unchanged. The header layout (`magic`, `version`, `sourceHash`, `fileLength`) is
        Hermes' `BytecodeFileFormat.h`; that header is not among this repository's dependencies, so it was checked
        against real files instead (equal hashes for one source at two input paths, another hash after one more line).
    5.  Run on a fresh build of the same template (`.ipa` made from the `use_frameworks!` product, `register --dry-run`,
        no hand edits): the identity resource reads, the fingerprint equals the checkout's and the parity check passes
        although the files' bytes differ. After one JavaScript line is added to `App.tsx` it exits 1 and prints both
        source hashes; `--skip-bundle-parity` still passes. Not run: a registration request against a real console,
        an Android build, a second machine, an Expo app.

### PR 9: Console

Commit subject `Console: show each release's framework`.

*   `packages/torq-dashboard/src/routes/release.tsx` (Modify): `Details` reads `framework` from `release.manifest` as it
    reads `keyId`, absent meaning `nitro-ui`, and shows the row `copy.release.detailTerms.frameworkName` with
    `copy.release.frameworkNames[framework]`.
*   `packages/torq-dashboard/src/copy.ts` (Modify): `detailTerms.frameworkName: 'Framework'`;
    `frameworkNames: { 'nitro-ui': 'NitroUI', 'react-native': 'React Native' }`.
*   `packages/torq-dashboard/src/routes/kit/kit.tsx` (Modify): a release with an RN manifest in the sample data.
*   `packages/torq-dashboard/tests/fixtures/seed.ts` (Modify): an RN binary and an RN release.
*   `packages/torq-dashboard/tests/screens.ts`, `tests/kit.spec.ts` (Modify): the RN release page.
*   `packages/torq-dashboard/tests/__screenshots__/` (Modify): baselines refreshed with
    `bun run --cwd packages/torq-dashboard test:e2e:update`.
*   `docs/designs/dashboard.md` (Modify): the Release page's Framework row.
*   Note, 2026-12-13 (PR 9 as built): `kit.tsx` and `tests/kit.spec.ts` are unchanged. The kit page renders no
    release Details, so a React Native sample release there would show nothing new. The Framework row is covered by
    the `release-react-native` screen and a behaviour test that reads the row on a React Native and a NitroUI release.

### PR 10: Docs entry points

Commit subject `Docs: React Native in the overview pages`.

*   `apps/docs/content/docs/react-native.mdx` (Modify): error reporting with Sentry or Bugsnag, the coexistence rule,
    one channel per variant whose JavaScript differs. UA PR 3 writes the `android/app/build.gradle` line and the
    advice to import `react-native-torq` first in `index.js`.
*   `apps/docs/content/docs/index.mdx` (Modify): React Native in the first paragraph.
*   `apps/docs/content/docs/client-setup.mdx` (Modify): titled for NitroUI, with a link.
*   `apps/docs/content/docs/framework-pin.mdx` (Modify): NitroUI only.
*   `README.md`, `packages/react-native-torq/README.md` (Modify): link the page.

### PR 11: e2e, CI and the device proof

Commit subject `E2E: React Native devices, CI jobs and the device proof`.

#### 1. The e2e harness

*   `e2e/device/swift/Sources/torq-device/main.swift`, `e2e/device/kotlin/src/main/kotlin/Main.kt` (Modify): the
    request's `framework` builds the environment; `beginLaunch` takes `counted`; a `countLaunch` request.
*   `e2e/lib/bridge.ts` (Modify): `beginLaunch(counted)` and `countLaunch()`.
*   `e2e/lib/device.ts` (Modify): an RN device kind (`framework: react-native`, a fingerprint as its framework id) and
    the behaviours `headless` and `native_fatal`.
*   `e2e/lib/world.ts`, `e2e/run.ts` (Modify), on both targets:
    1.  An RN publish reaches RN devices and not NitroUI devices.
    2.  A headless launch, then a UI launch, keeps the update.
    3.  A JavaScript error in a headless launch sends one `js_error` event and does not fail the update.
    4.  An Expo Android error while the bundle evaluates rolls back after one UI launch (`not_marked`).
    5.  A `native_fatal` device rolls back once.
*   `e2e/README.md` (Modify): the RN device kind. `e2e/RESULTS.md` changes only through `--update-results`.

#### 2. Smoke runs and the device proof

*   `scripts/pack-smoke.ts` (Modify): `--rn 0.88` uses `@react-native-community/template@0.88.2`.
*   `scripts/rn-device-proof.ts` (Create): `bun scripts/rn-device-proof.ts --platform ios|android [--work <dir>]`
    (UA PR 7 adds `--assets`).
    *   Builds the proof app: the RN 0.89 template with the packed packages and a legacy native module `CrashNow`
        (`ios/CrashNow.m` with `RCT_EXPORT_MODULE`, calling `abort()`; `CrashNowPackage.kt`, calling
        `Process.killProcess(Process.myPid())`), which React Native 0.89 loads through its interop layer.
    *   Android only: `TorqProofTaskService`, a `HeadlessJsTaskService` that calls `startForeground` in
        `onStartCommand`, declared exported in the proof app's manifest, and started with
        `adb shell am start-foreground-service -n <applicationId>/.TorqProofTaskService`.
    *   Starts the local server with `e2e/lib/server.ts` and publishes `ok`, `throw-on-render`, `crash-on-load`,
        `throw-at-3s`, `reject-at-start` and `throw-in-task`.
    *   Prints the steps of section 12, including the `torq insights` command that shows each `js_error` event's
        frames (ER PR 10). It boots no device itself.

#### 3. CI and the release

*   `.github/workflows/ci.yml` (Modify):
    *   `changes`: a new output `rn`, with `packages/react-native-torq/**`, `packages/torq-native-core/**`,
        `packages/torq-rn-fingerprint/**`, `packages/torq-cli/src/bundle/rn/**`, `packages/torq-cli/src/artifact/rn.ts`,
        `scripts/pack.ts`, `scripts/pack-smoke.ts`, `scripts/sync-core.ts` and `.github/workflows/ci.yml`.
    *   `rn-smoke`: `needs: changes`, `if: needs.changes.outputs.rn == 'true'`, `ubuntu-latest`,
        `timeout-minutes: 75`. Steps: checkout; `oven-sh/setup-bun@v2` with `1.4.0`; `actions/setup-node@v4` with
        `22` (the newest 22; the local server's wrangler needs 22.12 or later); `actions/setup-java@v4` temurin `17`, `cache: gradle`; `bun install --frozen-lockfile`;
        `bun run smoke:pack -- --framework react-native --native android`;
        `bun run smoke:pack -- --framework react-native --rn 0.88 --native android`; the logs uploaded with
        `actions/upload-artifact@v4`. The Android Gradle Plugin installs the NDK the template names.
    *   `rn-ios`: same `needs` and `if`, `macos-26` (Xcode 26), `timeout-minutes: 90`. Steps: checkout; setup-bun;
        setup-node `22`; `ruby/setup-ruby@v1` with `3.3` (the template's `Gemfile` pins CocoaPods);
        `bun install --frozen-lockfile`; `bun run smoke:pack -- --framework react-native --native ios`; the logs.
    *   `rn-expo-builds`: same `needs` and `if`; matrix `sdk: [58, 59]` by `platform: [ios, android]`, iOS on
        `macos-26` and Android on `ubuntu-latest`; `timeout-minutes: 90`; the setup steps of the two jobs above per
        platform, then `bun run smoke:pack -- --framework react-native --expo ${{ matrix.sdk }} --native
        ${{ matrix.platform }}`.
*   `RELEASING.md` (Modify): publish `nitro-ui-torq`, then `react-native-torq`, then `torq-cli`.
    `react-native-torq` is first published in the release that ships update-assets.md (after UA PR 7).
*   `AGENTS.md`, `CONTRIBUTING.md` (Modify): the RN `smoke:pack` commands (`--framework react-native` with `--native`,
    `--expo` and `--rn 0.88`) and the three RN CI jobs.
*   `docs/designs/torq.md` (Modify): Future Improvements, the React Native line.

*   Notes from the build (2026-12-13). The spec's intent is kept; these details were not in it:
    *   **The `headless` behaviour** is an update that throws only in background code. The launch mode is
        `coldLaunch({ headless: true })` (and `showScreen()` for the screen that appears later), so the same update runs
        fine in a UI launch, as R9's "errors only in background code" case needs. Scenario 4 (an Expo Android error while
        the bundle evaluates) runs on Android only, as `startup_throw`, whose Kotlin outcome is a dead process with its
        attempt saved. The RN publisher is a `SyntheticWorld` with its own app id, because the harness builds no React
        Native app; the device programs return the booleans of `markHealthy` and `reportFailure`, which the RN module does
        too.
    *   **The device proof registers the build before it publishes.** `torq publish` refuses a framework id no device has
        reported, and the proof must publish before the device ever launches, so the script runs
        `torq binaries register` on the build first (and `--skip-bundle-parity` only when parity refuses, with a printed
        note). The six releases are published `--stopped`, so each step turns one on with `torq rollout <label> --resume`,
        raises it with `--percent 100` (a stopped release keeps the 1% it was stored with), and stops it again; a release
        that failed on the device stays failed there. The script keeps the server running
        until Ctrl-C, and a second run with the same `--work` starts a new server, certifies and registers again, and
        publishes the six again without rebuilding. The headless task raises its error from a timer, because a rejected
        headless task only reaches `console.error` and never Torq's global handler.
    *   **CI.** The `native` job no longer builds React Native: its path filter drops `packages/react-native-torq/**`
        (the new `rn` filter has it), and its React Native steps (PR 5c's Android build, PR 6's Expo prebuild and Expo 59
        Android build) became the three `rn-*` jobs, so nothing runs twice. In `rn-smoke` the second run passes
        `--no-pack`, to reuse the first's tarballs, and each run has its own `--work`, so both runs' logs are uploaded.
        `rn-expo-builds` is a 2 by 2 matrix of Release builds; the iOS legs and `rn-ios` use `macos-26` (Xcode 26), as
        specified. The three jobs use the newest Node 22, because the local server's wrangler needs 22.12 or later.
*   Notes from the Android device proof (2026-12-13, emulator, not a phone; Android 16 arm64 image, React Native
    0.89.0, Release APK; `register` passed bundle parity):
    *   The proof app's manifest also needs `WAKE_LOCK`: `HeadlessJsTaskService` takes a wake lock, and without the
        permission the service dies before the task runs.
    *   Step 1 passed. The headless launch logged `counted=false activity=none` and ran the update; its error then went
        on to React Native's own handler, which ends the process (as it does without Torq), and Android restarted the
        sticky service once. Both `js_error` events, kept in the queue, arrived on the next UI launch with frames
        (`App.tsx:20:22`); that launch counted, and the update was confirmed (applied 1, failed 0).
    *   Step 2 did not go as written. Android 16 froze the process once it was in the background, so the update's
        3-second timer ran only when the app came back to the front; it then threw, the failure was reported
        (`js_error:1`) and the app restarted into the previous bundle through `TorqRestartActivity`. The update was
        rolled back once and never retried; what differs is when: on return, as one visible restart, not in the
        background.
    *   The iOS steps' updates, run on Android as well: crash-on-load failed once with `not_marked`, reject-at-start was
        kept with one `js_error`. Throw-on-render was rolled back and never retried (the server log shows one bundle
        download), but its `downloaded` and `failed` counts read 2 each. The likely cause, not yet traced on the device:
        an update that fails as it starts ends its process before the launch request's answer drops the sent events,
        so the next launch sends them again. That is the known double count of torq.md's risks, made routine for this
        failure on Android; it needed an owner decision (server deduplication by event id was declined for its cost).
        Fixed in #299 (0.6.0), which shares the store code across platforms; the fix was seen on the iOS proof and not
        re-run on Android.
*   Notes from the iOS device proof (2026-12-13, simulator, not a phone; iOS 26.5, React Native 0.89.0, Release):
    *   Steps 1, 2, 4 and 5 passed as written. Step 3 rolled the update back in place, then the app aborted 10 ms
        later in `-[RCTNetworking prioritizedHandlers]`: React Native builds that list on the instance's first request,
        with `[moduleRegistry moduleForName:"BlobModule"]` as one element, and the failing instance's first request
        was handled after the reload had torn its registry down, so the element was nil. The update was still rolled
        back and never offered again, but the abort sent its failure twice (2 downloaded, 2 failed from one device).
        Any update that fetches at start and throws on its first render hits this, so `reloadNow` on iOS now waits for
        one `data:` request first (section 6). With that, step 3 stays in the same process and returns to the `ok`
        bundle, and the release shows 1 downloaded, 1 failed and one report.

### Verification Plan

*   **Compilation/Build:** `bun install`; `bun run typecheck`; `bun run sync-core --check`;
    `bun run --cwd packages/torq-server size`, its number recorded in each PR; `bun run --cwd apps/docs build`;
    `bun run --cwd packages/react-native-torq specs` and `bun run --cwd packages/nitro-ui-torq specs` leave no diff;
    after `bun run --cwd packages/torq-server build`, `docker build --tag torq-server:ci packages/torq-server`.
*   **Unit Tests:** `bun run test` (it runs each package's `test`, including `torq-native-core`, `torq-rn-fingerprint`
    and `react-native-torq`); `bun run --cwd packages/torq-server test:bun-target`;
    `swift test --package-path packages/torq-native-core/tests/swift`;
    `(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`;
    `(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)`; `bun run --cwd packages/torq-dashboard test:e2e`.
*   **Static Analysis & Linting:** `bun run lint`; `bun run format:check`.
*   **E2E/Integration:** `bun run e2e`; `bun run e2e --target docker`; `bun run smoke:pack`;
    `bun run smoke:pack -- --framework react-native`, then with `--native ios`, `--native android`,
    `--rn 0.88 --native android`, and `--expo 58` and `--expo 59` with each `--native`.
*   **Metro across machines (manual, with PR 8):** the PR 8 author runs `rnBundleCommand`'s command twice on one Mac
    and once on a second machine from the same commit of the template app, and compares the SHA-256 of the three
    `main.js` files; then registers a Release build made on the first machine from the second. PR 8's description
    records the hashes and which fallback of Open Questions applies.
*   **Device proof:** section 12, driven by `scripts/rn-device-proof.ts`. PR 11's description records where each run
    happened, says "simulator and emulator, not phones", and lists what was not run (Expo on a device; iOS headless
    launches; phones).
*   **Test Coverage Requirement:** every R9 case and every save-failure case in the shared vectors, run by Swift and
    Kotlin; every row of spike 3 and spike 4 as a fixture assertion in `torq-rn-fingerprint`.
