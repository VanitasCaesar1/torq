# Torq: over-the-air updates and update health for NitroUI apps

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Approved for implementation (review findings resolved, see
    `.egm/goldfish_review_report.md`)
*   **Date:** 2026-12-03
*   **Version:** v4.1 (framework pin: `torq pin`, `torq init` pins by default,
    `torq doctor` checks it; measured in `e2e/RESULTS.md`). Protocol v2
    (`protocol-v2.md`: signed launch answers and a `framework` field) amends it,
    and shipped in Torq 0.2. The console, in `dashboard.md`, is part of the same
    design. v4 was the verified prior-art audit (per-event validation, binary
    version guard, 24 h hash-mismatch window, `Torq.reportError`, backup signing
    key, insights math, new risks; see `.egm/research/prior-art-audit.md`).
    v3 was the re-audit (`.egm/reaudit_design_report.md`,
    `.egm/reaudit_readiness_report.md`).

--------------------------------------------------------------------------------

## Overview

Amended by [react-native.md](react-native.md): the "Framework id" term is the fingerprint for React Native.

Amended by [update-assets.md](update-assets.md): a release that changes files costs a device extra requests (see "Cost
model").

Amended by [notifications.md](notifications.md): Torq has a fifth part, Torq Notifications: push notifications,
workflows and an in-app inbox, sent from the team's own server. It runs only on the Docker target and is off on
Cloudflare.

Amended by [simulators.md](simulators.md): `torq sim` checks an update on a real Android build, on the developer's own
machines, before it is published.

Torq ships JavaScript-only updates to NitroUI apps without a store release, and
counts how each update behaves on devices. It provides a subset of Expo's EAS
Update and Update Insights: JavaScript updates, percentage rollouts, rollbacks,
and per-update health counts. It targets apps built with NitroUI 0.3.x
(Margelo's native React framework, `nitro-ui-*` packages on npm). It numbers,
builds, signs and uploads store builds to testers with credentials kept on the
developer's machine ([ship.md](ship.md)).

The Torq Console (a web dashboard, team access, health checks, feedback, and a
Docker deploy target beside Cloudflare) is designed in
[dashboard.md](dashboard.md).

Torq is open source under the MIT license and hosts nothing. Each developer
deploys the Torq server to their own Cloudflare account with one CLI command.
The Cloudflare free tier covers an app with up to about 25,000 daily active
devices on a release day. The limit is 100,000 Worker requests a day (see "Cost
model"). That holds for releases that change no asset. A release that changes
files costs each device 1 request for its list and 1 per changed file it needs
(update-assets.md section 9).

Torq has four parts:

1.  `nitro-ui-torq`: a NitroUI native module that apps install. It verifies and
    stores updates, picks which bundle to load at launch, and goes back to the
    last good bundle when an update fails.
2.  `torq-server`: a Cloudflare Worker with a D1 database and an R2 bucket. It
    stores releases, answers update checks, and counts update events.
3.  `torq-cli` (command `torq`): deploys the server, builds and signs update
    bundles, publishes them, and controls rollouts, rollbacks and reports.
4.  A documentation site.

Prior art: Torq's design was checked against EAS Update, hot-updater, CodePush,
Pushy, Shorebird and Capgo (and Tauri and Sparkle for signing). The audit and
each verified recommendation are in `.egm/research/prior-art-audit.md`. Torq
borrows ideas that fit NitroUI and the free tier, and lists the rest under
Future Improvements and "Alternative L".

Terms used throughout:

*   **Binary version**: the store build's version. iOS:
    `CFBundleShortVersionString + "/" + CFBundleVersion`. Android:
    `versionName + "/" + versionCode`. The device sends it as `binaryVersion`.
*   **Framework id**: NitroUI release builds compile React and NitroUI's own
    JavaScript to native code with Static Hermes (Hermes's ahead-of-time
    compiler). The SHA-256 of that compiled JavaScript is the framework id. The
    binary exposes it at runtime as `globalThis.__nitroUIFramework.id`. For
    React Native, the fingerprint (react-native.md).
*   **App bytecode**: the app's own JavaScript, compiled by `hermesc` to Hermes
    bytecode (`main.hbc` on iOS; the asset `main.js` on Android, which holds
    bytecode despite its name). An update replaces only this file.
*   **Embedded bundle**: the app bytecode that shipped inside the binary.

## The Problem

Fixing a JavaScript bug in a NitroUI app today needs a full store release. React
Native and Expo developers use EAS Update or hot-updater for this. Neither works
for NitroUI:

*   NitroUI is not React Native. It has its own runtime, its own bundler (built
    on Rolldown), and its own release format, so React Native update clients
    cannot load its bundles.
*   App bytecode only runs on a binary with the same framework id. App bytecode
    throws at startup with "Rebuild the app and its bytecode with the same
    native framework." when the ids differ.
*   NitroUI has no update check, no runtime version and no rollback.

Developers also need to know whether an update is safe: how many devices got
it, how many run it, and how many went back because it failed.

## Goals

Amended by [error-reports.md](error-reports.md): per-release error groups and stored source maps.

Amended by [react-native.md](react-native.md): the setup line gains the React Native setup, and the health-window line
gains the R9 and R19 sentences.

*   Setup for an existing app: install one package, add one call in
    `AppDelegate.swift`, change the superclass of `MainActivity`, wrap the root
    component in `<TorqProvider>`, paste one generated config block into
    `Info.plist` and one into `AndroidManifest.xml`, and run `torq init` and
    `torq deploy`. A React Native app with Expo adds `react-native-torq` and
    its config plugin to `app.json` and runs `expo prebuild`; one without Expo
    makes the same edits by hand.
*   `torq publish` builds, signs and uploads an update for iOS and Android from
    macOS on Apple Silicon or Linux x64, in one command.
*   A device downloads a published update on one launch and runs it from the
    next cold launch, or right away when the app calls `Torq.reload()`.
*   An update causes at most one failed launch. A launch counts as healthy when
    the root component has committed, and no uncaught JavaScript error, and no
    error the app reported with `Torq.reportError`, has reached Torq in the first
    5 seconds. If an update loads with an error,
    crashes, or is not healthy, the device runs the last good bundle from the
    next launch on and never retries that update. In a React Native app, a launch
    that shows no screen does not count as an attempt and does not fail the
    update; its errors are reported. In a React Native app, an unhandled promise
    rejection is reported and never fails an update.
*   A device only runs bundles signed with one of the developer's keys, built
    for its app id, platform and channel, and for its binary's framework id.
*   Percentage rollouts, raising a rollout, stopping a rollout, rolling back to
    an earlier release, and rolling back to the embedded bundle.
*   Per-release daily counts of downloads, first healthy launches, active
    devices, failures by reason, and JavaScript errors.
*   Per-release error groups: where an update's errors were thrown, as numbers,
    counted per release and per first three frames, and a source map stored for
    each release to turn those numbers into source positions
    ([error-reports.md](error-reports.md)).

## Non-Goals

Amended by [error-reports.md](error-reports.md): the stack-trace Non-Goal is reversed for numeric frames and stored
source maps.

Amended by [update-assets.md](update-assets.md): the Non-Goal on shipping images, fonts and SVGs is narrowed.

Amended by [ship.md](ship.md): native builds, signing and uploads to testers are no longer Non-Goals.

Amended by [notifications.md](notifications.md): on a Docker server that runs notifications, the team's APNs key and FCM
service account are stored encrypted on the server (its Non-Functional Requirements, "Security"). Update and store
signing credentials stay off it.

*   Signing credentials on the Torq server, and production store releases.
*   A hosted Torq service, billing, or several teams on one deployment; member
    accounts live only on the developer's own server. One deployment serves the
    developer's own apps.
*   Shipping SVGs, Android vector drawables, or NitroUI images that are not
    already in the binary; see update-assets.md. The device rejects an update
    that needs one.
*   Crash reports or stack traces. Torq counts errors; it does not collect
    messages or stack text. It does store a source map for each release, and
    (error-reports.md) records where errors were thrown as numbers. Logs that
    `torq sim` saves stay on the machine that ran it and are never sent to the
    server (simulators.md).
*   Changes to NitroUI. Torq works with NitroUI 0.3.x as published. An upstream
    proposal is written separately and is not required.
*   Debug builds. In Debug, NitroUI loads from its dev server and Torq does not
    change which bundle loads.

## Critical User Journeys (CUJs)

### CUJ 1: Set up Torq for an existing NitroUI app

*   **Given**: a NitroUI 0.3.x app; a Cloudflare account with R2 enabled;
    `bunx wrangler@4.170.0 login` done; Bun 1.4 or later.
*   **When**: the developer
    1.  runs `bun add nitro-ui-torq` and `bun add -d torq-cli`;
    2.  runs `bunx torq init`, which writes `torq.json` and two signing key pairs
        (primary and backup);
    3.  runs `bunx torq deploy`, which creates the database, bucket and two
        Workers (device and console) and prints the config blocks for `Info.plist` and
        `AndroidManifest.xml`, filled with the server URL, app id, channel and
        both public keys;
    4.  pastes both blocks, adds `registerTorqLoader()` to `AppDelegate.swift`,
        changes `MainActivity` to extend `TorqActivity`, wraps the root in
        `<TorqProvider>`;
    5.  ships a store build.
*   **Then**: `GET <server>/v1/health` answers; the store build sends a launch
    request on start; `torq doctor` lists the build's framework id as seen on
    devices.

### CUJ 2: Ship a JavaScript fix

*   **Given**: CUJ 1 is done and devices run the store build.
*   **When**: the developer fixes a bug and runs `bunx torq publish`.
*   **Then**: for each platform the CLI builds the app bytecode, checks that its
    framework id has been reported by devices, signs it, uploads it and prints
    the release id. Devices download it on their next launch and run it from
    the launch after that.

### CUJ 3: A bad update is rolled back on the device

*   **Given**: an update that throws during startup reaches some devices.
*   **When**: a device launches the update and the launch is not healthy.
*   **Then**: from the next launch the device runs the previous good bundle (or
    the embedded bundle), never retries that update, and reports a `failed`
    event with its reason. If a JavaScript error reaches Torq in the first
    5 seconds, the app reloads at once instead of waiting for the next launch.
    `torq insights` shows the failures.
*   **On the embedded bundle**: there is no earlier bundle to go back to. An
    error in the first 5 seconds is only counted as a `js_error` event, and the
    app keeps running. It never reloads, so it cannot loop.

### CUJ 4: Staged rollout and manual rollback

Amended by [guarded-rollouts.md](guarded-rollouts.md): a ramp is the unattended form of the same steps.

*   **Given**: a new release.
*   **When**: the developer runs `torq publish --rollout 10`, checks
    `torq insights`, then runs `torq rollout <id> --percent 100`; or runs
    `torq publish --ramp 1,5,25,100 --dwell 2h` (or `torq rollout <id> --ramp ...`
    on a live release) and lets the checks raise it; or runs
    `torq rollback` (or `torq rollback --embedded`).
*   **Then**: about 10% of devices, chosen by a stable hash of their install id,
    get the release; raising the percentage only adds devices; with a ramp, the
    release is published at the first step and the 15-minute checks raise it to
    the next step only while the step is healthy, hold it (pausing the release)
    when a step fails, and never lower a percentage or roll back; `torq rollout
    <id> --status` shows the step and why it has not moved, and
    `torq rollout <id> --cancel-ramp` or `--resume-ramp` end or resume it; after
    `torq rollback`, devices go to the next older eligible release, or to the
    embedded bundle if there is none, on their next launch; after
    `torq rollback --embedded`, every device goes to the embedded bundle. A
    device that already downloaded the rolled-back release but has not run it
    yet drops it too.

### CUJ 5: Publishing an update that no binary can run

Amended by [binary-registration.md](binary-registration.md): a registered build counts as a build for the check.

*   **Given**: the developer upgraded NitroUI, or the app started using a NitroUI
    export the store build does not use.
*   **When**: they run `torq publish`.
*   **Then**: the CLI finds that no device has reported the new framework id and
    no build registered for the channel carries it, and refuses, saying a store
    build is needed (and, if one exists, to register it). `--force` publishes anyway; no
    device will receive it, because the server only offers a release to devices
    that report the same framework id. A missing native module is not caught at
    publish time; JavaScript finds it on the device and calls
    `Torq.rejectUpdate`. The device never stages the update, queues a `failed` event
    with reason `incompatible`, and skips the release for 24 hours (it goes into `rejected`, not `failed`).

## Technical Plan (Architecture)

```text
 developer machine or CI                       Cloudflare (developer's account)
 ┌───────────────────────────┐                 ┌───────────────────────────────┐
 │ torq CLI                  │  admin API      │ torq-server Worker            │
 │  build: NitroUI split +   │ ──────────────▶ │  /v1/admin/*  (Bearer token)  │
 │         hermesc           │                 │  /v1/launch   (public)        │
 │  sign: ECDSA P-256        │                 │  /v1/bundles/:sha256 (public) │
 └───────────────────────────┘                 │     D1: releases, binaries,   │
                                               │         stats                 │
                                               │     R2: bundle bytes          │
                                               └──────▲───────────────▲────────┘
 device                                               │ POST launch   │ GET bundle
 ┌────────────────────────────────────────────────────┴───────────────┴───────┐
 │ NitroUI app                                                                 │
 │  native  TorqLoader (iOS) / TorqActivity (Android): pick the bundle         │
 │          TorqStore: state file, staged updates, attempt counter             │
 │          TorqVerify: signature, hash, bytecode header, compatibility        │
 │  JS      TorqProvider: launch request, download, stage, health, errors      │
 └─────────────────────────────────────────────────────────────────────────────┘
```

### Compatibility

Amended by [react-native.md](react-native.md): for `react-native`, the framework id is the fingerprint.

An update can run on a binary only if all of these hold:

1.  **Same framework id.** For `react-native`, the framework id is the
    fingerprint (react-native.md). For NitroUI, the id is the SHA-256 of the framework code NitroUI's
    `splitStaticFramework` builds: the React and NitroUI packages
    (`react`, `nitro-ui-core`, `-navigation`, `-renderer`, `-runtime`), tree-shaken
    to what the app's entry reaches, with each module's path relative to the
    bundler's working directory in its comment. So it depends on the React and
    NitroUI versions, the lockfile layout, the working directory (the Xcode
    project's folder for iOS, the app root for Android, which is why the two
    platforms differ), which exports the app imports, and whether the React
    Compiler is on (compiled code imports `react/compiler-runtime`). An update
    targets exactly one framework id. The server only offers it to devices that
    report that id, and the device checks it again before staging.
    The **framework pin** (below) removes the last two dependencies.
2.  **Required native classes exist.** The publish step lists every
    `getHybridClass("<key>")` string in the app code, except framework classes
    (`HybridObject`, `NitroModulesProxy`, and keys starting with `core.`,
    `renderer.`, `navigation.`, `networking.`, `dev.`). JavaScript checks
    `NitroModulesProxy.hasHybridClass(key)` for each before staging.
3.  **Required assets exist.** NitroUI names bundled images and fonts by
    content hash (`nitro_image_<64 hex>`, `nitro_webp_<64 hex>`,
    `nitro_font_<64 hex>`). The publish step lists every such name in the app
    code. JavaScript checks images with `ImageFactory.hasResource(name)`; native
    checks fonts (iOS `NSDataAsset(name:)`, since NitroUI stores fonts as
    asset-catalog datasets; Android `resources.getIdentifier(name, "font",
    packageName)`). A font name is also satisfied by a file the update ships
    (update-assets.md).
4.  **Same Hermes bytecode version.** Native compares the update's bytecode
    header with the embedded bundle's header (see "Native verification").
5.  **Same framework.** A manifest may name its framework (`framework`, one of
    `nitro-ui` and `react-native`; it is left out for `nitro-ui`, so a NitroUI
    manifest's bytes do not change). A launch request names the binary's
    framework the same way, and absent means `nitro-ui`. The server offers a
    release only to devices of its framework, and JavaScript compares the manifest's
    framework with the SDK's own before downloading. It is unrelated to the
    framework id, which hashes the compiled framework code. An unknown value in
    a launch request matches no release and is not refused, so a future
    framework does not break an older server. (`docs/designs/protocol-v2.md`.)

Devices built with an older SDK keep working against a v2 server: a request
without a `nonce` gets today's answer, byte for byte, and a request without
`framework` is a `nitro-ui` request.

**Framework pin.** `torq init` and `torq pin` write `src/torq-framework-pin.ts`
into the app and import it first from the entry. The file imports, in the app's
own chunk, every entry point of the five framework packages (a namespace import
for CommonJS `react`, `react/jsx-runtime` and `react/compiler-runtime`; named
imports of every runtime export for the ES-module NitroUI packages, listed by
NitroUI's own bundler at pin time) and stores the references in a function that
is never called. The framework chunk then keeps every export of those packages,
so its code and cross-chunk exports no longer depend on what the app imports. Measured on
a `create-nitro-ui@0.3.0` app: 6 of 14 app-only changes changed the id without
the pin and none with it (`e2e/RESULTS.md`). Named imports are needed: the first
prototype used namespace imports only and still moved the id when the app
started using `TextInput`, because the app's direct named import adds an export
to the chunk boundary. Cost, measured on that app: the framework JavaScript grows 4.7%
(789,974 to 827,036 bytes), the compiled arm64 framework code by 179,248 bytes
on iOS and 153,312 bytes on Android (about 4.5%, or about 0.8% of the 22 MB iOS
Release executable, measured on one Release build), each update's bytecode by
about 2.4 KB, and the C compile and `torq doctor` times by noise. Adding the pin changes the id once, so the first pinned binary is a store build. The pin cannot fix a
React or NitroUI upgrade, a changed lockfile layout, a moved `node_modules`
(different relative path), or a new version that adds or removes an export (the
file is regenerated by `torq pin`; `torq doctor` reports it stale when the
installed versions differ from the ones named in its header). The function is
never called, but importing the file starts every framework module at launch,
`nitro-ui-runtime` first as in NitroUI's `registerApp`; startup time was not
measured on a device.

Torq's own JavaScript reaches NitroUI classes only through
`globalThis.NitroModulesProxy.getHybridClass(...)`, never through imports from
`nitro-ui-renderer` or other framework packages, so adding or upgrading Torq
does not change the app's framework id. The one exception is the
`Application.reloadRuntime()` call, which is reached the same way
(`getHybridClass("renderer.Application")`).

### Bundle format

Amended by [update-assets.md](update-assets.md): the manifest gains `assets`, and a font name can be satisfied by a
shipped file.

An update is app bytecode plus a manifest and a signature.

```text
manifest: canonical JSON (UTF-8, keys sorted at every level, no whitespace,
          optional fields left out when empty)
{
  "v": 1,
  "id": "<UUIDv7, from Bun.randomUUIDv7()>",
  "keyId": "<8 hex: first 4 bytes of SHA-256 of the public key's SPKI DER>",
  "appId": "<[a-z0-9-]{1,64}>",
  "platform": "ios" | "android",
  "channel": "<[a-z0-9-]{1,64}>",
  "frameworkId": "<64 hex>",
  "framework": "<optional: react-native; left out for nitro-ui>",
  "bundle": { "sha256": "<64 hex>", "size": <integer bytes> },
  "assets": "<optional: { sha256, size } of the asset list>",
  "requires": { "classes": [...], "images": [...], "fonts": [...] },
  "createdAt": "<ISO-8601 UTC>",
  "message": "<optional, at most 200 chars>",
  "critical": "<optional: true; any other value is refused>"
}
signature: base64url (no padding) of the 64-byte IEEE P1363 encoding (r || s,
           32 bytes each) of an ECDSA P-256 / SHA-256 signature over the exact
           UTF-8 bytes of the manifest string.
```

`framework` names the framework the release is for. It is left out for `nitro-ui`,
so a NitroUI manifest's bytes are the same as before the field existed. An
explicit `"nitro-ui"` and any value outside `nitro-ui` and `react-native` are
refused. Native parsers read the manifest as a loose JSON object, so older
devices ignore the field. See `docs/designs/protocol-v2.md`.

`assets` names the release's asset list, a stored object, by SHA-256 and size. It
is left out when the release lists no assets, so such a manifest's bytes do not
change. The list holds every file the update ships (update-assets.md section 1).

`critical` is `true` or left out. `torq publish --critical` sets it, so no other
manifest changes its bytes, and it is signed with the release. Torq does not act
on it: the app reads it as `pendingUpdate.critical`. A server from before the key
existed refuses it as an unknown field before it stores anything. See
`docs/designs/update-control.md`.

### Publish pipeline

Amended by [react-native.md](react-native.md): a project whose framework is `react-native` replaces steps 2 to 5 with the
fingerprint, the store build's own bundle command, hermesc with React Native's flags plus `-g0`, and a bytecode-version
check against registered builds. The manifest says `"framework": "react-native"` and lists no classes.

Amended by [experiments.md](experiments.md): `torq publish --stopped` stores a release switched off, and a live publish is refused while an experiment runs on its framework id.

Amended (failed bytes): a device keeps its failed list by release id, so publishing again the bytes of a release that
devices failed and that was then stopped (a CI re-run after a rollback, or "republish without `--critical`") offers
them to the same devices under a new id. After the framework id and checkout refusals and before any upload,
`torq publish` refuses, unless `--force`, when an earlier release on the app id, platform and channel is stopped
(`enabled = 0`), has the same bundle SHA-256 and has at least one `failed` event that is not `incompatible`. The message names
that release and says to change the code or pass `--force`. A matching release that is still enabled (an experiment's
control arm is the current code published again on purpose) or one with no failures does not refuse. `--stopped` does
not skip the check, because an experiment can start a stopped release as an arm.
`GET /v1/admin/releases` takes `bundleSha256` (64 lowercase hex) to list only releases of those bytes, each with
`failedCount`; an older server ignores it, and the CLI then prints a note and publishes.

Amended by [binary-registration.md](binary-registration.md): `publish` reads the console, and its rule for registered
framework ids.

Amended by [error-reports.md](error-reports.md): map capture, the source-map output, the map upload before the release,
and the refusal for a server that cannot read frames.

Amended by [react-native.md](react-native.md): the React Native branch of the pipeline.

`torq publish` runs these steps for each platform (`--platform` defaults to
`all`; `--channel` defaults to `torq.json` `channel`):

1.  Read `torq.json`, `app.json` (`entry` defaults to `src/index.tsx`,
    `reactCompiler` defaults to `true`, `ios.project` defaults to
    `ios/NitroUI.xcodeproj`), and the private key (`TORQ_PRIVATE_KEY` or
    `.torq/private-key.pem`).
2.  Resolve NitroUI from the app: `cliDir` = directory of
    `nitro-ui-cli/package.json` resolved from the app root; `bundlerDir` =
    directory of `nitro-ui-bundler/package.json` resolved from `cliDir`;
    `hermesDir` = directory of `nitro-hermes/package.json` resolved from
    `bundlerDir`. Refuse unless the `nitro-ui-cli` version satisfies
    `>=0.3.0 <0.4.0`.
3.  Generate the release id.
4.  In a child `bun` process whose working directory is the one the native
    build uses (the app root for Android; for iOS the directory that contains
    the Xcode project named by `app.json` `ios.project`), import
    `<bundlerDir>/src/staticFramework.ts` by absolute path and call
    `splitStaticFramework(join(root, entry), { mode: 'production', platform,
    reactCompiler, assetCatalog | androidAssetsDirectory: <new temp directory>
    })`. This is NitroUI's own, unexported split function, so the output matches
    what the native build compiles. The child writes the `app` string to a temp
    file and exits. The temp asset directory is deleted afterwards. With a
    source map wanted (the default), the child first redirects the one Rolldown
    import in `staticFramework.ts` to a wrapper that records each chunk's
    source map, and also writes the app string's index map; the app string is
    the same bytes either way (error-reports.md, E1 and E2).
5.  Read the framework id from the app code with the regex
    `/framework\?\.id !== "([0-9a-f]{64})"/` (the check NitroUI writes at the
    top of the app code). Fail if it does not match exactly once.
6.  Scan the app code for required classes
    (`/getHybridClass\(\s*["']([^"']+)["']\s*\)/g`) and asset names
    (`/nitro_(?:image|webp|font)_[0-9a-f]{64}/g`).
7.  Prepend `globalThis.__torqUpdateId="<id>";\n` to the app code, so the device
    can check which bundle ran.
8.  Compile with `<hermesDir>`'s `hermescPath` and NitroUI's flags: `-O -g0
    -Xes6-block-scoping -Xasync-generators -emit-binary -out main.hbc main.js`.
    These flags mirror `nitro-ui-bundler`'s private `compilerFlags`; the
    `NITRO_UI_EXAMPLE` test in Phase 3 item 22 guards against drift. With a
    source map wanted, `-output-source-map` is added; it leaves `main.hbc`
    byte-identical, and the CLI composes hermesc's map with the app's into one
    gzip map (error-reports.md, E3).
9.  Ask the console (`GET /v1/dash/binaries?group=framework`; with no console
    or a 0.4 one, `GET /v1/admin/binaries`) whether devices have reported this
    framework id for this app and platform, or a build registered for the
    channel carries it. If neither, stop with an error naming the id, unless
    `--force`. If a registered build of this id on this channel has no launch
    yet, stop unless HEAD contains its commit (the ancestry guard in
    binary-registration.md). `--dry-run` stops here and prints the id, the
    requirements, what the server knows of the id, and the signing keyId (from
    `keyIdOf` on the private key) with a note on whether
    `.torq/public-key.txt` has the same keyId; `torq doctor` is
    `publish --dry-run`.
10. Before any upload, when the app code contains `js_error@` (the bundle
    reports error frames) and `GET /v1/health` reports a `schema` below 16 (the
    error-groups migration), stop with exit code 1: "This bundle reports error
    positions, which this server (schema 12) would count as unknown failure
    reasons. Run `torq deploy` first, or publish with --force." An older server
    would store each encoded reason as a new `stats` row and miscount `failed`
    and `js_error`. `--force` skips the refusal; `--dry-run` and `torq doctor`
    print it as a warning (error-reports.md, CUJ 6).
    With a source map built, keep it in `.torq/maps/<id>.map.gz` and send it
    to the console (`PUT /v1/dash/releases/<id>/source-map`) before the
    release exists. A failure does not stop the publish unless
    `--require-source-map` is given (error-reports.md, E8).
11. Build the manifest, sign it, and send manifest, signature, bytecode and
    rollout percentage in one admin request.

### Server

Two Workers (`torq-server`) share one D1 database and one R2 bucket. The device
Worker (`<workerName>`) serves everything below; only the app and the CLI call
it, so it sends no CORS headers. The console Worker (`<workerName>-console`)
serves the Torq Console's static files and its own `/v1/*` routes, and today
answers only `/v1/health` (see `dashboard.md`). It reaches the device Worker
through a service binding, `DEVICE`. The device Worker has no runtime
dependencies and none of the console's code.

#### Public endpoints

Amended by [labels-check-reports.md](labels-check-reports.md): the launch answer gains `label` and `currentLabel`, and the current-release read no longer filters `enabled`.

Amended by [error-reports.md](error-reports.md): the `js_error@` reason form and how the server reads it.

*   `GET /v1/health` returns `{ "ok": true, "version": "<package version>",
    "schema": <n>, "protocol": 2 }`. `schema` is the highest migration number
    the Worker was built with. Both Workers answer it. A v4.1 server leaves
    `schema` out, which counts as 2, and a server older than protocol v2 leaves
    `protocol` out. The device Worker, and the Docker process (where the console
    answers for the one server), add the server key fields: `serverKey` (the
    current key as `"<keyId>:<base64 SPKI DER>"`, or null), `serverKeySlot`
    (`"A"`, `"B"` or null), `previousServerKeyId` and `previousServerKeySlot`
    (the other slot's key, or null), and `serverKeyError` (a short text, present
    only when a slot does not parse). An empty secret counts as unset. On
    Cloudflare the console Worker holds no keys, so its health has `protocol`
    and no key fields. `ok` stays true and the status 200.
*   `POST /v1/launch`: the update check and queued events in one request.
    Request:

    ```text
    {
      "appId": string, "platform": "ios"|"android", "channel": string,
      "installId": UUID string,
      "binaryVersion": string (at most 64 chars; see "Terms"),
      "frameworkId": 64 hex,
      "currentUpdateId": UUID string | null,     // pending?.id ?? current?.id;
                                                 // null: embedded bundle
      "failedUpdateIds": [UUID, ...]  (at most 50),
      "events": [ { "id": UUID, "type": "downloaded"|"applied"|"active"|
                    "failed"|"js_error"|"hook_not_run"|"answer_rejected",
                    "updateId": UUID | "embedded",
                    "reason"?: string, "day": "YYYY-MM-DD" }, ... ]
                    (the device sends its oldest 40; the server keeps the
                    first 40 of a longer array),
      "nonce"?: 22 base64url characters,   // protocol v2: makes this a v2 request
      "framework"?: string,                // matches SLUG; absent: "nitro-ui"
      "statementSeq"?: int 0..2^31-1,      // only from a binary with signed answers
      "bytecodeVersion"?: int 1..2^31-1    // the embedded bundle's Hermes bytecode version (reported-bytecode.md);
                                           // any other value is dropped, not refused
    }
    ```

    `answer_rejected` is an event of protocol v2: a device that checks answers
    sends it, with `reason` one of `unsigned`, `bad_statement`, `old_statement`
    and `bad_signature`, when it ignored an answer. An older server drops the
    type.

    **Error frames in a reason.** A `failed` or `js_error` event may carry a
    reason of the form `js_error@3217.3301` (error-reports.md, E12): `js_error@`
    and one to eight decimal integers, each one to ten digits, separated by
    dots. They are bytecode offsets, the top of the stack first. `stats` counts
    such an event as it always counted these: a `failed` event with the reason
    `js_error`, a `js_error` event with no reason, whatever the frames. A reason
    of this form on any other event type is stored as sent and never read. The
    server then reads the integers for the error groups (below, in "Handling a
    launch request"), which never changes the answer.

    The server answers 400 only when a top-level field is invalid. Each event is
    checked on its own and an invalid one is dropped, so an unknown event type
    from a newer SDK is dropped, not refused, and an older server still answers
    the update check.

    Response, with `Cache-Control: private, max-age=0`. Each form may also carry
    an optional `"eventsDropped": <count>` (events that failed validation,
    came after the first 40, or named an unknown release):

    ```text
    { "action": "none", "eventsAccepted": bool }
    { "action": "update", "manifest": "<exact manifest string>",
      "signature": "<base64url>", "bundleUrl": "/v1/bundles/<sha256>",
      "eventsAccepted": bool }
    { "action": "rollBackToEmbedded", "eventsAccepted": bool }
    ```

    Each form may also carry `"announcements": [ { "id": UUID, "title": string,
    "body": string, "url"?: string, "endsAt"?: ISO time }, ... ]`: the messages
    the developer published that match this device, newest first, at most 3.
    The field is left out when none match. `url` is an `https:` link and is left
    out when the announcement has none; `endsAt` is left out when it has no end.
    An older SDK ignores the field. An error while reading announcements is
    caught, and the answer simply leaves the field out: it never fails a launch.
    "Handling a launch request" says which announcements match.

    Two more optional fields carry release labels
    ([labels-check-reports.md](labels-check-reports.md)). `"label": <n>` is on an
    `update` answer: the offered release's label. `"currentLabel": <n>` may be on
    any answer: the label of the release the request names in `currentUpdateId`,
    when that id is a release on this server for the same app, platform, channel,
    framework id and framework, enabled or not. It is left out for the embedded
    bundle and for an unknown id. Protocol v2 signs both with the rest of the
    answer. The read of the current release is still one read by primary key. It
    no longer filters `enabled`: a stopped row is dropped from the candidates in
    JavaScript, so the target is chosen as before, and its label is still named.
    An older SDK ignores both fields.

    The device resolves `bundleUrl` against its configured server URL.

    **A v2 request** is one whose body carries a string `nonce`. Its answer, on
    200 and on the 400 below, is an envelope: `{ "answer": "<the answer JSON, as
    a string>", "sig": "<base64url r||s>", "statement": "<statement text>",
    "statementSig": "<releaseKeyId>.<base64url r||s>" }`. `sig` is an ECDSA P-256
    / SHA-256 signature, made with the server key that the app's statement names,
    over `M`: the 15 bytes `torq-launch-v2` and a line feed, the status as 3
    ASCII digits and a line feed, the raw SHA-256 of the request body bytes
    exactly as sent, and the UTF-8 bytes of `answer`. When the server does not
    hold the key the app's statement names (or the app has no statement), the
    envelope carries only `answer`, which a device with signed answers rejects.
    A request without `nonce` gets the unwrapped answer above, byte for byte.
    `Cache-Control: private, max-age=0` stays on the 200.

    **The 400.** The handler reads the body as bytes, hashes them and parses the
    same bytes. If they are not JSON there is no nonce and no app, and the answer
    is the plain 400. If they parse, `nonce` and `appId` are taken from the raw
    object before validation: a string `nonce` makes the request v2, and an
    `appId` that matches `SLUG` selects the statement. A v2 request that then
    fails validation gets its 400 in the envelope, signed when the server holds
    the statement's key; one with no usable `appId` gets an envelope with only
    `answer`.
*   `GET /v1/bundles/:sha256` streams the bytecode from R2 with
    `Cache-Control: public, max-age=31536000, immutable`,
    `X-Content-Type-Options: nosniff`,
    `Content-Disposition: attachment; filename="<sha256>.hbc"` and
    `Content-Security-Policy: sandbox`, or 404. The last three keep a browser
    from sniffing the bytes or running them as a page.

#### Choosing the response

Amended by [experiments.md](experiments.md): a release row with an arm range is tested with `inExperiment` instead of `inRollout`.

Amended by [binary-registration.md](binary-registration.md): the floor of a registered build is the newest `seq` at
registration.

A build that `torq binaries register` recorded before any device launched it already has its `min_seq`: the global
newest release `seq` at registration. The rule is the same, so a release published after registration is above the
floor and reaches the build from its first launch, and a release published before it never does. Registering a build
that devices have already launched fills in its facts and leaves its floor alone.

The **target** is the first eligible release among the 20 newest live releases
(enabled and not paused, highest `seq` first) for (appId, platform, channel,
frameworkId, framework). The request's `framework` (absent means `nitro-ui`)
filters both reads below, next to the framework id, so a device is offered only
releases of its own framework. A
release is eligible when it is not in `failedUpdateIds`, it is newer than this
binary version (`seq` greater than the `binaries` row's `min_seq`, the newest
release `seq` when the binary version was first seen; a binary version never
seen before gets no update on its first launch), and its rollout includes the
device. The device's own `currentUpdateId` is exempt from the `min_seq` rule:
while it stays enabled it remains a candidate, so the floor never rolls back an
update the device already runs. The `min_seq` rule stops a new store build whose framework id did not
change from being offered a release older than the code it shipped with. A
device is in a release's rollout when
`parseInt(sha256Hex(installId + ":" + releaseId).slice(0, 8), 16) % 100 <
rolloutPercent`. Hashing with the release id picks an independent subset of
devices for each release, and raising the percentage only adds devices.

A release is in one of three states. **Live** (`enabled = 1`, `paused = 0`) is
offered to the devices in its rollout. **Paused** (`enabled = 1`, `paused = 1`)
is offered to no new device, but a device whose `currentUpdateId` is that
release (running it, or having it staged) keeps it, because the second read
below does not look at `paused`. A newer live release still reaches every
device in its rollout, including the ones on the paused release. **Stopped**
(`enabled = 0`, with `paused` kept but without effect) is offered to no one, and
devices on it move on at their next launch. The decision table below is the same
for all three.

The device's `currentUpdateId` is the bundle it runs next: `pending?.id ??
current?.id`, or null for the embedded bundle. The server compares the target
with it.

| Target | Device's `currentUpdateId` | Answer |
| --- | --- | --- |
| none | null (embedded) | `none` |
| none | an update | `rollBackToEmbedded` |
| release X | X | `none` |
| release X | anything else | `update` with X |

This one rule covers every rollback. Stopping a rollout or rolling back
disables releases. A device that runs a disabled release, or has one staged,
then gets the next eligible release or the embedded bundle.

*   `rollBackToEmbedded`: native calls `resetToEmbedded()`, which clears
    `current`, `previous` and `pending`.
*   `update` with X when X is already `current` (the device had staged another
    release that was then disabled): `stageUpdate` clears `pending` and writes
    no files (see "Native verification").

The decision is the same for a v2 request. Only the wrapping differs: the
server signs the whole answer (action, manifest, `eventsAccepted`,
announcements), so a device with signed answers acts on nothing the server did
not write for that exact request.

#### Admin endpoints

Amended by [experiments.md](experiments.md): the `/v1/admin/experiments` routes, and `/v1/admin/rollback` ends the experiments a rollback to a point would overshadow.

Amended by [labels-check-reports.md](labels-check-reports.md): releases and insights rows carry `label`.

All need `Authorization: Bearer <token>`: the admin token (`TORQ_ADMIN_TOKEN`),
or a personal or service token made in the console. Cookies are never read
here. A personal or service token acts only within its role, and a route its
role cannot do answers 403 `forbidden`; the admin token can do every route. The
roles and each route's row are in [dashboard.md](dashboard.md) ("Permissions",
"Tokens and `torq login`"). The server compares the SHA-256 digests of the
given and expected admin tokens byte by byte without an early exit. Routes
that read a JSON body (`PATCH` and `POST /v1/admin/rollback`) also
need `Content-Type: application/json`, and answer 415 `unsupported_media_type`
otherwise, so a browser form or `text/plain` request cannot reach them.
`/v1/launch` does not check the content type.

*   `POST /v1/admin/releases`: multipart form fields `manifest` (text),
    `signature` (text), `bundle` (file), `rolloutPercent` (integer 1-100,
    default 100). The server parses the manifest, checks the bundle's SHA-256
    and size, puts the bundle in R2 under its hash if absent, and inserts the
    release, with the manifest's `framework` (`nitro-ui` when it is left out).
    It does not verify the signature: it does not hold the public key, and
    devices verify. The release gets its label (below) from a trigger, and the
    server reads the row back to return it. Only a repeated release id is
    `duplicate_release`; any other constraint error is a 500 `internal`.
*   `GET /v1/admin/releases?appId&platform&channel&limit&enabled` (limit default
    20, max 100), newest first. `enabled=1` keeps only enabled releases, so a
    live release behind more than 100 stopped ones can still be found; a server
    older than this change ignores it. Every release the admin API returns has `label`: its
    number within its app id, platform and channel (`v13`), counted from 1 in
    publish order. A label never repeats on a channel, and it is never reused
    after a release is stopped. There is no query by label: the CLI finds one in
    this list. With `bundleSha256=<hex>` it lists only the releases of those
    bytes, each with `failedCount`: its `failed` events over its life without
    the reason `incompatible`. A malformed hash is 400 `invalid_request`.
*   `PATCH /v1/admin/releases/:id` with `{ "rolloutPercent"?: int, "enabled"?:
    bool, "paused"?: bool }`. `rolloutPercent` may only increase: a raise is one conditional
    `UPDATE ... WHERE rollout_percent < ?`, so overlapping requests leave the
    largest value, and a lower value is refused with `rollout_decrease` even
    when it loses a race. An equal value is a no-op. `enabled: true` is allowed
    and re-enables a release: it sets `enabled = 1` and `paused = 0`, and does
    nothing to a release that is live. `enabled: false` stops it and keeps
    `paused`. `paused: true` pauses a live or paused release (on a paused one it
    does nothing and answers 200) and is refused with 409 `conflict` on a
    stopped one; `paused: false` unpauses any release and leaves `enabled`
    alone. A rollout raise never unpauses, and works in every state. A body with
    several fields is checked as a whole before anything is written (a lower
    `rolloutPercent`, or `paused: true` on a release that would be stopped, writes
    nothing), then its statements run in one batch: rollout, `enabled`, `paused`.
    A change sets `releases.updated_at`; a request that changes nothing leaves it
    alone.
*   `POST /v1/admin/rollback` with `{ appId, platform, channel, to?: releaseId
    }`. With `to`: disables every release on that channel and platform with a
    higher `seq` than `to` (paused or not), and makes `to` live (`enabled = 1`,
    `paused = 0`). Without `to`: disables every
    release on that channel and platform, so devices go back to the embedded
    bundle. Both forms set `updated_at` on each release they change. The CLI's
    `torq rollback --to <id>` sends `to`, and
    `torq rollback --embedded` omits it. Plain `torq rollback` does not use this
    endpoint: it disables only the newest enabled release with `PATCH` (see
    "CLI"). A body with `newest` is refused with 400: that field belongs to the
    console's `POST /v1/dash/rollback`, and ignoring it here would stop every
    release.
*   **Audit log.** `PATCH` and `POST /v1/admin/rollback` write rows to the
    `audit` table (migration 0004) in the same `batch` as the change, with the
    actor `admin-token` (`pat:<id>` or `svc:<id>` for a personal or service
    token) and the release id as `target`. A row is written only
    for a change that happens: a no-op or a refused request leaves none. Each
    row is an `INSERT ... SELECT ... FROM releases WHERE <the update's own
    conditions>` just before its update, so it records the value replaced
    (`release.rollout` `{ from, to }`) however requests race. `release.paused`,
    `release.unpaused` and `release.enabled` store `{ percent }`;
    `release.stopped` stores nothing; a rollback writes `release.rollback`
    `{ to, effect }` for each release it stops (`effect` `stopped`, and `to` the
    target or `embedded`) and for the target if it was stopped or paused
    (`enabled`). The console's `PATCH` and `POST /v1/dash/rollback` run the
    same rules and write the same rows as the member or token that called.
*   `GET /v1/admin/binaries?appId&platform` returns the framework ids devices
    reported, with the time first seen (the earliest `first_seen` across binary
    versions, an ISO-8601 UTC timestamp) and `signedAnswers`: true when any
    binary version of that framework id has `signed_answers = 1`, that is, its
    first request carried `statementSeq`.
*   `GET /v1/admin/server-statements` (the `read` row) lists each app's `appId`,
    `seq`, `keyId` and `uploadedAt`.
*   `PUT /v1/admin/server-statements/:appId` with `{ "statement": "<text>",
    "signature": "<releaseKeyId>.<base64url>" }` stores an app's statement, the
    short text the app's release key signed to vouch for a server key
    (`protocol-v2.md`, "The statement"). It takes the admin token only, through
    the `server.certify` row of `TOKEN_ROWS`, which no role and no service token
    holds. The server holds no release key and does not check the signature; the
    device does. It refuses (400 `invalid_request`) a statement that is not
    valid, names another `appId` than the path, has a malformed signature, or
    has a `seq` more than a day ahead of the server's clock; and (409
    `conflict`) one that names a key other than the server's current key, or
    has a `seq` lower than the stored one, or equal with different text. An
    upload of the same text again is accepted and replaces the signature. The
    row and its `server_statement.upload` audit row (`target` the app, `detail`
    `{ seq, keyId }`) are written in one `batch`.
*   `GET /v1/admin/insights?appId&platform&channel&days` (days default 14, max
    90) returns rows `{ releaseId, label, day, event, reason, count }` for the
    channel, including the synthetic embedded id below. `label` comes from a
    join on `releases` and is null for the embedded id. A server older than 0.4
    leaves it out.

Errors are `{ "error": "<code>", "message": "<text>" }` with status 400
(`invalid_request`, `hash_mismatch`, `size_mismatch`), 401 (`unauthorized`),
403 (`forbidden`), 404 (`not_found`), 405 (`method_not_allowed`), 409
(`duplicate_release`, `rollout_decrease`, `conflict`), 413 (`payload_too_large`),
415 (`unsupported_media_type`), 429 (`rate_limited`), 500 (`internal`), or 502
(`bad_gateway`). `forbidden` is a token whose role cannot do the action, and
`reauth_required` (403) is a console change that needs a passkey check in the
last 5 minutes. `conflict` is a state change the release's state does not allow,
such as pausing a stopped release. `payload_too_large` and `rate_limited` come
from the feedback routes. `bad_gateway` is an alert target that did not take a
message. The codes are listed in `packages/torq-protocol/src/api.ts`.

#### D1 schema (`migrations/0001_init.sql`, then `0002_binary_version.sql`, `0003_release_state.sql`, `0004_accounts.sql`, `0010_protocol_v2.sql`, `0011_release_labels.sql`, `0013_binary_registration.sql`, `0015_source_maps.sql` and `0016_error_groups.sql`)

Amended by [labels-check-reports.md](labels-check-reports.md): `0011_release_labels.sql` adds the `label` column, its trigger and its unique index.

Amended by [binary-registration.md](binary-registration.md): the new `binaries` columns, and when `min_seq` and
`first_seen` are set.

Amended by [error-reports.md](error-reports.md): `source_maps`, `error_groups` and `project_settings.error_reports`.
`0015` adds `source_maps`; `0016` adds `error_groups` and `project_settings.error_reports`.

`0002` recreates `binaries` with the v4 key and `min_seq`. It drops the v3 rows,
which had no binary version, so after a server upgrade each binary version is
first seen again on its next launch. A device running an update keeps it,
because its `currentUpdateId` stays a candidate, and releases published
afterwards reach it as usual.

`0003` adds `releases.updated_at` (TEXT, NULL until the release's rollout or
`enabled` flag first changes), `releases.paused` (INTEGER NOT NULL DEFAULT 0;
the launch query and the admin `PATCH` use it) and the index `releases_target_v2` on
`(app_id, platform, channel, framework_id, enabled, paused, seq)`. It only adds,
so a running Worker keeps working while it is applied.

`0004` adds the tables the console needs: `members`, `claims`, `invites`,
`audit`, `settings`, `project_settings`, and the built-in sign-in's `users`,
`passkeys`, `sessions` and `auth_challenges`. It touches no existing table and
seeds no row. The device Worker does not read any of them.

`0010` adds `releases.framework` (TEXT NOT NULL DEFAULT `nitro-ui`),
`binaries.signed_answers` (INTEGER NOT NULL DEFAULT 0, 1 when the first request
seen from that binary version carried `statementSeq`) and the table
`server_statements (app_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, key_id TEXT
NOT NULL, statement TEXT NOT NULL, signature TEXT NOT NULL, uploaded_at TEXT NOT
NULL)`, one row per app: the latest statement exactly as uploaded, its
signature, its `seq` and the keyId it names. It only adds, so a running Worker
keeps working while it is applied, and every existing row keeps its meaning.

`0013` adds nine columns to `binaries` and nothing else (binary-registration.md, "The binary record"): `launched`
(INTEGER NOT NULL DEFAULT 1, 0 while a registered build has no first launch), `registered_at`, `framework` (TEXT NOT
NULL DEFAULT `nitro-ui`), `engine`, `bytecode_version`, `bundle_sha256`, `registered_channel`, `registered_commit` and
`registration_id`. The default of 1 makes every existing row, and every row an old device Worker inserts while `torq
deploy` runs, launched, so the migration needs no backfill and an old Worker keeps working. `min_seq` is taken when
Torq first learns of a build, by a registration or a first launch, whichever comes first, and nothing changes it
after. `first_seen` is the first launch once `launched` is 1; a registration puts its own time there until then,
because the column cannot be NULL.

`0025` adds `binaries.reported_bytecode_version` (INTEGER, NULL) ([reported-bytecode.md](reported-bytecode.md)): the
Hermes bytecode version the first device to report one sent at launch. Launches are unsigned, so it is kept apart from
`bytecode_version`, which only `torq binaries register` writes and on which `torq publish` refuses. The console's
binary rows give it as `reportedBytecodeVersion`.

`0015` adds `source_maps` and nothing else (error-reports.md, "D1 schema"): `release_id` (TEXT, the primary key),
`sha256` and `bytes` (of the stored gzip map), `uploaded_at` and `uploaded_by`. The map is the R2 object
`maps/<release id>/<sha256>`, which only the console Worker reads. The table has no foreign key to `releases`, because
`torq publish` uploads a map before it creates its release, and neither the device Worker nor a 0.4 console Worker
reads it, so both keep serving while `torq deploy` applies it.

`0016` adds `project_settings.error_reports` (INTEGER NOT NULL DEFAULT 1: an app with no row, and every row that
exists, is on) and the table `error_groups` (error-reports.md, "D1 schema"): `release_id` and `key` (the first three
frames, as `3217.3301.40`) form the primary key, with `top` (the first frame), `sample` (up to eight frames of one
error), `reports` (launch requests that carried the key), `failed` (of those, the ones with a `failed` event), `err`
(the Space-Saving error bound), `first_day` and `last_day`. A release holds at most 100 rows, and the primary key is the
only index. Both changes are additive: an older Worker reads neither, so both keep serving while `torq deploy` applies
them.

`0011` adds `releases.label` (INTEGER, a release's number within its app id,
platform and channel), numbers the existing rows in the order they were
published (`ROW_NUMBER() OVER (PARTITION BY app_id, platform, channel ORDER BY
seq)`), adds the trigger `releases_label_assign` and the unique index
`releases_label` on `(app_id, platform, channel, label)`. The trigger runs after
an insert that names no label and sets it to the channel's highest label plus
one. It is there because `torq deploy` applies migrations before it deploys the
new Worker, so for a while the old Worker publishes into the new schema: the
trigger numbers its inserts too, whichever Worker made them. D1 runs one
statement at a time, and the Docker target's SQLite has one writer, so two
publishes never read the same maximum. Torq never deletes a release row
(rollback and pause only disable releases), so a number is never given twice
unless someone deletes rows by hand; the unique index is a backstop for that,
not a path the code handles. The column is nullable in SQL only because `ALTER
TABLE` cannot add a `NOT NULL` column without a default. This is the schema's
first trigger; later migrations should not take it as licence to move logic into
SQL. `releases.label` is not in the listing below.

The listing below is the shape after `0001` and `0002`. `0003` and `0004` are
described above. `0005` to `0009` add the console's checks, notifications,
tokens, feedback and announcements; their tables are in
[dashboard.md](dashboard.md) ("Data model"). `0010`, `0011`, `0013` and `0015` are described above.

```text
CREATE TABLE releases (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  app_id TEXT NOT NULL, platform TEXT NOT NULL, channel TEXT NOT NULL,
  framework_id TEXT NOT NULL,
  manifest TEXT NOT NULL, signature TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL, bundle_size INTEGER NOT NULL,
  rollout_percent INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  message TEXT, created_at TEXT NOT NULL      -- server time at insert
);
CREATE INDEX releases_target ON releases
  (app_id, platform, channel, framework_id, enabled, seq);
CREATE TABLE binaries (
  app_id TEXT NOT NULL, platform TEXT NOT NULL, framework_id TEXT NOT NULL,
  binary_version TEXT NOT NULL,
  first_seen TEXT NOT NULL,     -- server time, same ISO-8601 UTC format and
                                -- full precision as releases.created_at
  min_seq INTEGER NOT NULL,     -- global MAX(releases.seq) (0 if none) when
                                -- this row was first inserted, by a launch or
                                -- a registration
  PRIMARY KEY (app_id, platform, framework_id, binary_version)
);
CREATE TABLE stats (
  release_id TEXT NOT NULL, day TEXT NOT NULL, event TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL,
  PRIMARY KEY (release_id, day, event, reason)
);
```

Events for the embedded bundle are stored under the synthetic release id
`embedded:<appId>:<platform>:<channel>`, so they stay separate per app,
platform and channel.

#### Handling a launch request

Amended by [binary-registration.md](binary-registration.md): step 4 is an upsert in place of `INSERT OR IGNORE`.

Amended (the launch's round trips): the `binaries` upsert of step 4 and the known-ids read of step 4's event check are
sent with step 2 and 3's reads, because they need only the request. A launch with no event waits for one database round
trip, and a launch with an event that is kept waits for two: those reads, then one batch of `stats` writes. Before, it
waited for two and three. The upsert runs beside the candidate read, not after it, and the order cannot change the
read: its floor is `COALESCE(the row's min_seq, MAX(seq))`, the upsert inserts `COALESCE(MAX(seq), 0)`, and for a build
with a row it never writes `min_seq`, so the floor is the same whichever runs first.

1.  Read the body as bytes, hash them (a v2 request's signature covers the hash)
    and parse the same bytes. Validate the top-level fields (`appId`, `platform`, `channel`, `installId`,
    `binaryVersion`, `frameworkId`, `currentUpdateId`, `failedUpdateIds`, and
    `events` being an array, plus the optional `nonce`, `framework` and
    `statementSeq`). On failure, answer 400 (wrapped in the envelope for a v2
    request; see "Public endpoints"). Then validate each event
    on its own: `id` is a UUID, `type` is a known type, `updateId` is a UUID or
    `embedded`, `day` is `YYYY-MM-DD`, and `reason` is absent or a string of at
    most 128 characters. Drop the events that fail and keep only the first 40 of
    a longer array; neither case is a 400. The update answer is always computed
    from the valid top-level fields.
2.  Compute the answer with two reads on `releases`, run in parallel. The first
    is `FROM releases INDEXED BY releases_target_v2`: rows for (app_id,
    platform, channel, framework_id) and the request's `framework` (a filter on
    the rows the index returns) with `enabled = 1 AND paused = 0`, `ORDER BY seq DESC
    LIMIT 20`, and the extra condition `AND seq > COALESCE((SELECT min_seq
    FROM binaries WHERE app_id=? AND platform=? AND framework_id=? AND
    binary_version=?), (SELECT COALESCE(MAX(seq), 0) FROM releases))`, in the
    same statement. A binary version not seen before compares against the
    newest `seq`, so it reads about nothing and gets no update on its first
    launch. The Worker picks the first row that is not in `failedUpdateIds` and
    whose rollout includes the device. A release more than 20 live releases
    back is never served. The `seq` bound sits last in the index
    `releases_target_v2`, which the query names, so a paused release costs
    nothing extra, so the query reads at most 20 release rows plus the one
    `binaries` row, for a known and an unknown binary version alike, and the
    read cost of a launch does not grow as releases pile up. The second reads the device's `currentUpdateId` by primary key (with the
    same app, platform, channel, framework id and framework, and no check of
    `paused`), so a running update below the floor, or a paused one, stays a
    candidate. It reads the row whether or not it is enabled: a stopped row is
    left out of the candidates in JavaScript, and the read also supplies
    `currentLabel`. Together they read at most about
    22 rows.
3.  In parallel with those two reads, read the app's announcements:
    `SELECT id, platform, channel, min_binary_version, title, body, url,
    starts_at, ends_at FROM announcements WHERE app_id = ? AND ends_at > now
    AND starts_at <= now ORDER BY starts_at DESC, id LIMIT 10`. The index
    `announcements_live` on `(app_id, ends_at)` serves it, so announcements that
    have ended are never read, however many there are. The Worker keeps the rows
    that match the device and sends the first 3 in the `announcements` field. An
    announcement matches when its `platform` is null or the device's, its
    `channel` is null or the device's, and its `min_binary_version` is null or
    not newer than the device's `binaryVersion`. Binary versions are
    `<version>[/<build>]`, such as `2.3.0/41`: the version parts are compared
    number by number (a missing part is 0); if they are equal and both sides
    have a build, the builds are compared as integers; a minimum without a
    build compares the version only; anything that is not digits and dots never
    matches. An error in this read is caught and the field is left out.
    A third read, also in parallel, takes the app's `server_statements` row by
    primary key (one row, so the launch adds no round trip). An error in it is
    caught and gives no statement. When the request is v2, the answer is wrapped
    in the envelope and signed with the key the statement names, if the server
    holds it.
4.  In the same round trip as the reads of steps 2 and 3, one statement: `INSERT INTO binaries ... SELECT ..., now, COALESCE(MAX(seq), 0), <1 if the request carries
    statementSeq, else 0>, <the request's framework, or nitro-ui> FROM releases WHERE true ON CONFLICT (app_id,
    platform, framework_id, binary_version) DO UPDATE SET launched = 1, first_seen = excluded.first_seen,
    signed_answers = excluded.signed_answers WHERE binaries.launched = 0` (exported as `BINARY_UPSERT_SQL`). A new
    build is inserted with `first_seen` = now, `min_seq` = the global newest release `seq` and `launched` at its default
    of 1. A launched build matches the conflict, the `WHERE` fails and nothing is written. A build that
    `torq binaries register` recorded is updated once, at its first launch: it becomes launched and `first_seen` the
    launch time, and `min_seq` stays as registered, because it is not in the `SET` list. The framework, engine,
    bytecode version, bundle hash and registration time are left alone. Since `0025` it also writes the request's
    `bytecodeVersion` to `reported_bytecode_version` once: when it inserts the row, or at the first launch that
    carries one for a row that has none, without moving a launched row's `first_seen` or `signed_answers`
    (`BINARY_UPSERT_SQL` holds the exact statement).
    Then, in one `DB.batch` once the upsert and the check below have answered, one
    upsert into `stats` per distinct (release, day, event, reason) group in the
    valid events, adding the group's count; with no group the batch is not sent.
    The check is one read, `SELECT id FROM releases WHERE app_id = ? AND id IN (...)`,
    sent with the reads of step 2 and skipped when no event names a release. Events whose `updateId` is neither
    `embedded` nor a release of this app are dropped. Events whose `day` is before
    today (UTC) minus 90 days, the longest window the console reads, or after tomorrow (clock skew) are dropped too,
    so one request cannot write rows on any day from 0000 to 9999. A `reason` that is not one a device sends
    (`FAILURE_REASONS`, `ANSWER_REJECTED_REASONS`, `assets:resolver`; frames are folded as before) is stored as
    `other`, so a stranger cannot multiply rows by inventing reasons. Embedded events are not checked against a
    release: a binary can launch before its first release, so their rows still exist for an app with none. The response carries
    `eventsDropped` when any event was dropped. When the request carries
    `statementSeq` and the device will reject the answer (the app has no
    statement, the server does not hold the key it names, or the statement's
    `seq` is below `statementSeq`), only the `binaries` insert is written:
    the device keeps those events and sends them again with a launch that
    verifies, and the answer says `eventsAccepted: false`. An `answer_rejected`
    event is counted in `stats` against the bundle in its `updateId`, as
    `failed` is. A `failed` or `js_error` event whose reason starts with
    `js_error@` is counted under the plain reason (`js_error` for `failed`, none
    for `js_error`) and, unless its release is `embedded`, goes on a list for
    the error groups.
5.  If the upsert, the check or the batch fails, no `stats` row is written, and answer anyway with `eventsAccepted: false`; the device
    keeps the events and sends them again.
6.  After a successful `stats` batch, when the list is not empty, run the error
    group write (`recordErrorGroups`, error-reports.md "In the device Worker"):
    parse each reason (`^js_error@\d{1,10}(\.\d{1,10}){0,7}$`, numbers below
    2^31, the key being the first three frames), keep one report per release and
    key (`failed` keys first, at most five), take one call of the per-IP limit
    `ERRORS_IP_LIMIT` (20 requests with frames a minute per IP, IPv6 per /64),
    read which keys exist, and run one batch of guarded writes: a report added to
    an existing group, a new group while the release has fewer than 100 and its
    budget lasts, or the group with the fewest reports replaced by the new key
    (which inherits its count as `err`). New and replaced groups are charged to
    the `usage` counters `eg:<release id>`: 100 a UTC day per release, and the
    `error_daily` setting (2,000) for the deployment. A project with
    `error_reports = 0` stores nothing. On Cloudflare the work runs in
    `ctx.waitUntil` after the answer; without an execution context (the Docker
    entry, the server tests) it is awaited. Its errors are ignored, and the
    answer, including `eventsAccepted`, depends only on the `stats` batch.

#### Cost model

Amended by [binary-registration.md](binary-registration.md): registration writes happen on the console.

Amended by [error-reports.md](error-reports.md): the paragraph under Cost gains error frames and maps.

Amended by [update-assets.md](update-assets.md): a release that changes files costs each device 1 request for its list
and 1 per changed file it needs.

Per launch: 1 Worker request. Per device per new update: 1 more request for the
bundle download.

An app that restarts into an update with `Torq.applyUpdate()` makes one more
launch request on a release day (5, so about 20,000 devices). Each
`Torq.checkForUpdate()` that reaches the server adds one request, at most 24 a
device a day (the floor is 60 minutes, 60 seconds after a network failure); an
app that checks on a button adds about 1. See [update-control.md](update-control.md).

D1 rows written per device per day:

*   An upsert that only raises `count` writes 1 row. The index entry is written
    only when the row is first inserted, and that cost is shared by all devices
    in the same group.
*   `active`: 1 row (native queues it once a day, see `reportEvent`).
*   Each state-change event (`downloaded`, `applied`): 1 row.
*   `binaries`: nothing after the first launch ever. The upsert writes a row only for a new build or for the first
    launch of a registered one, and registration writes happen on the console, never on a launch. It reads the
    existing row to test `launched`, so a launch reads one more row than `INSERT OR IGNORE` did (measured: 2, not 1).
*   A normal day costs 1 row per device. A release day costs 3 rows.

Error frames (error-reports.md, "Cost") add no request from the device. A launch whose events carry frames also
runs, after its answer, one rate-limit call, one D1 read and one D1 batch: 3 more subrequests, against 50 on the free
plan. An update to an existing group writes 1 row (at most 5 a launch); a new group writes 2 rows, and 3 when it
replaces another, plus 1 for the release's charge, or 2 on its first charge of the day. At most 2,004 new or replaced
groups a day (the 2,000 budget plus the 4 that a request crossing it can add) put the writes at about 10,000 rows a
day, 10% of the free plan. A launch without frames runs exactly as before. The device Worker's size budget grows by
3 KB for it (`scripts/size-check.ts`).

Protocol v2 adds one D1 row read per launch, the app's `server_statements` row by
primary key, in parallel with the other reads and with no new write. Signing a
1.7 KB answer takes about 30 µs. The device Worker's budget grows by 7 KB of
minified code for it (`scripts/size-check.ts`).

D1 rows read per launch: the `releases` query reads at most 20 rows, the
`binaries` lookup folded into the same statement reads 1 (the same count as
before, so the totals below do not change; a never-seen binary version reads
about 1 row on its first launch), and each upsert reads about 1. With 3 launches
and a release day's upserts, that is about 66 rows per device per day in the
worst case.

The announcements read costs about 2 rows when no announcement is current or one
is, 4 when two are (the usual case), and about 2 more for each further current
one (21 when ten are). It returns at most 10 rows but reads every current
announcement of the app, so the cost follows the number showing at once, not the
number made. Ended announcements add nothing: an app with 100 of them reads the
same 2 rows. That is under 7% of the 66 rows in the usual case, so the totals
below do not change.

Free-tier limits: 100,000 Worker requests, 100,000 D1 rows written and
5,000,000 D1 rows read per day. With 3 launches per device per day:

*   Requests: 3 per device on a normal day (about 33,000 devices), 4 on a
    release day (25,000 devices). A release that changes files adds 1 request per
    device for its list and 1 per changed file it needs.
*   Writes: 3 per device on a release day (about 33,000 devices).
*   Reads: about 66 per device (about 75,000 devices).

Requests are the limit, so the safe ceiling is about 25,000 daily active devices
on a release day. Above the limit, Cloudflare answers with errors until 00:00
UTC. Devices treat that like any network error and keep running what they have.
The Workers Paid plan ($5 a month) raises the limits beyond any app this design
targets.

### Device

#### Native configuration

Each platform carries one config block that `torq deploy` prints. It is part of
the signed binary, so an update cannot change it.

*   iOS `Info.plist`: key `Torq`, a dictionary with `Server` (URL), `AppId`,
    `Channel`, and `PublicKeys` (array of strings `"<keyId>:<base64 SPKI DER>"`).
    Two more keys are optional: `SignedAnswers` (a Boolean) and
    `MinStatementSeq` (an integer).
*   Android `AndroidManifest.xml` `<application>`: `<meta-data>` entries
    `dev.torq.SERVER`, `dev.torq.APP_ID`, `dev.torq.CHANNEL`, and
    `dev.torq.PUBLIC_KEYS` (comma-separated `"<keyId>:<base64 SPKI DER>"`).
    Two more are optional: `dev.torq.SIGNED_ANSWERS` (`true`) and
    `dev.torq.MIN_STATEMENT_SEQ` (an integer; the native code reads every
    meta-data value as text, so a 10-digit value stays exact).

`SignedAnswers` makes the binary act only on launch answers that its server
signed (see "Signed launch answers" under "Native verification").
`MinStatementSeq` is the oldest server key statement a fresh install accepts:
`torq deploy` and `torq keys certify` print the `seq` of the app's latest
statement, so a binary built after a rotation refuses the old key from its
first launch. Without `SignedAnswers` the binary checks no answer, and
`MinStatementSeq` has no effect. The full design is `protocol-v2.md`.

Several keys allow key rotation: ship a binary with the old and new key, then
sign with the new one. `torq init` creates a primary and a backup key pair, and
`torq deploy` prints both public keys, so every binary trusts both from the
first store build (see "CLI"). A binary can carry any number of keys; the
device picks one by `keyId`.

#### Storage

Amended by [labels-check-reports.md](labels-check-reports.md): `state.json` gains an optional `installReport` string.

Amended by [update-assets.md](update-assets.md): `torq/assets/` and the placement record.

Files live in `Application Support/torq/` (excluded from iCloud backup) on iOS
and in `noBackupFilesDir/torq/` on Android, so a restored backup does not copy
the install id or updates to another device.

```text
torq/state.json            written as a temp file, then renamed
torq/updates/<id>/main.hbc written as a temp file, then renamed; never changed
                           after that
```

Update-assets.md adds an asset store and a placement record per update folder:

```text
torq/assets/<sha256>.json             an asset list, as downloaded
torq/assets/<sha256>.<ext>            an asset file; <ext> is its key's extension, lowercased
torq/assets/.tmp-<uuid>               a download in progress
torq/updates/<id>/.torq-assets.json   the placement record: { "v": 1, "list": "<sha256>",
                                      "placed": { "<key>": "<sha256>.<ext>", ... } }
```

```text
state.json
{
  "v": 1,
  "installId": "<UUID v4>",
  "binaryKey": "<see below>",
  "binaryFrameworkId": "<64 hex> | null",
  "current":  { "id": "<id>", "frameworkId": "<64 hex>", "confirmed": bool,
                "attempts": int } | null,
  "previous": { "id": "<id>", "frameworkId": "<64 hex>" } | null,
  "pending":  { "id": "<id>", "frameworkId": "<64 hex>" } | null,
  "failed":   ["<id>", ...],          // at most 50, oldest dropped
  "rejected": [ { "id": "<id>", "at": <epoch ms> }, ... ],
                                      // hash mismatches only; at most 10,
                                      // oldest dropped; JS counts an entry for
                                      // 24 h, see "Native verification"
  "events":   [ <event>, ... ],       // at most 200, oldest dropped
  "lastActiveDay": "YYYY-MM-DD" | null,  // set when native queues `active`
  "statementSeq": <int>,                 // left out while 0; the highest statement seq a verified
                                         // launch answer carried, see "Signed launch answers"
  "announcements": [ <announcement>, ... ],      // left out while empty; at most 3
  "dismissedAnnouncements": [ "<id>", ... ],     // left out while empty; at most 50, oldest dropped
  "feedbackQueue": [ <queued report>, ... ],     // left out while empty; at most 5, oldest dropped
  "sentFeedback": [ <sent report>, ... ],        // left out while empty; at most 20, oldest dropped
  "installReport": "<JSON text>"                 // left out while none; the last install report, as JavaScript
                                                 // wrote it. Native never parses it. See labels-check-reports.md
}
```

An `<announcement>` is `{ id, title, body, url?, endsAt? }`, as in the launch response. The two announcement fields are
kept apart from the update fields: see "Announcements on the device". The two feedback fields are too: see
"Feedback on the device". `installReport` is too: a value that is not text reads as none and never decides whether the
update fields load, and `getState()` leaves it out, as it leaves out feedback.

Two values live in process memory only and are never written to `state.json`:

*   `launchRan`: false until `beginLaunch()` finishes in this process.
*   `loaded`: the id native loaded in this process, or null for the embedded
    bundle. It is null until `beginLaunch()` runs.

`binaryKey` identifies the installed binary: on iOS
`CFBundleShortVersionString + "/" + CFBundleVersion + "/" + <modification time
of the executable, seconds>`; on Android `versionCode + "/" +
PackageInfo.lastUpdateTime`. Including the file time or install time catches a
new binary that reuses a build number.

A missing `state.json`, or one whose bytes do not decode or whose version is unknown, is replaced by a fresh
state with a new `installId`, `updates/` is deleted, and the embedded bundle loads.

Amended by the locked-device fix: a `state.json` that exists but cannot be read (iOS data protection before the first
unlock) says nothing about what it holds, so the store replaces nothing and deletes nothing. The store is off for that
process: `beginLaunch()` returns null, `save()` writes nothing, and the loaders treat it as Torq off, so the embedded
bundle runs and the JavaScript calls answer as they do when Torq is off. The loaders do not look at
`isProtectedDataAvailable`: `state.json` has the default protection class, which stays readable after the first unlock,
so a background launch while the device is locked again still reads it and runs Torq as usual (R9 applies). Only a read
that fails turns the store off. The React Native loader builds the store again on a later `bundleURL()` call (a reload
after the unlock); NitroUI's loader holds its store for the process. Android: app storage is unavailable until the first
unlock, and Torq's process does not start in direct boot unless the host app declares `android:directBootAware`. The
library does not control that; Kotlin keeps one reset path, and a directBootAware host is an open item (a guard with
`UserManager.isUserUnlocked` would give Android the same rule).

#### `beginLaunch()`: once per load, before any JavaScript

Amended by [labels-check-reports.md](labels-check-reports.md): a binary change also clears `installReport`.

Amended by [react-native.md](react-native.md): `beginLaunch(counted:)` for a React Native load with no screen.

Amended by [update-assets.md](update-assets.md): a new binary also deletes `assets/`, and `beginLaunch` deletes
temporary downloads.

1.  If `binaryKey` differs from the running binary: delete `updates/` and `assets/`, set
    `current`, `previous`, `pending`, `binaryFrameworkId` to null and `failed`
    and `rejected` to empty, `installReport` to none (it describes an update of the old binary), store the new key.
    Keep `installId`, `events`, `lastActiveDay`, `statementSeq`, `announcements`,
    `dismissedAnnouncements`, `feedbackQueue` and `sentFeedback`.
2.  If `pending` is set and `current` is unconfirmed with `attempts >= 1`, apply **mark failed** with reason
    `not_marked` to `current` first (step 3's rule), so that promoting `pending` does not overwrite an update that ran
    and never became healthy without recording it. Then, if `pending` is set: if `current` is confirmed,
    `previous = current`. Then
    `current = pending` with `confirmed = false`, `attempts = 0`; clear
    `pending`.
3.  If `current` is unconfirmed and `attempts >= 1`: the last launch of this
    update was not healthy. Apply **mark failed** with reason `not_marked`.
4.  If `current`'s `updates/<id>/main.hbc` does not exist (a failed delete, a cleaned folder): the update cannot run.
    After step 3 it has not run on this device (attempts 0, or confirmed), so it did nothing wrong. Set `current` to
    `previous` (confirmed, `attempts = 0`) when its file exists, else to null, and `previous` to null. Queue no
    `failed` event and leave `failed` alone, so the server is not told a healthy release failed. Never-retry is intact:
    it covers updates that ran and failed on this device, and step 3 has already failed those. The server's next answer
    offers the release again and the device downloads it afresh.
5.  If `current` is set and `binaryFrameworkId` is known and differs from
    `current.frameworkId`: apply **mark failed** with reason `incompatible`.
6.  If `current` is unconfirmed: `attempts += 1`.
7.  Set the in-memory `loaded` to `current.id` or null and `launchRan` to true,
    save, and return the file to load: `updates/<current.id>/main.hbc`, or the
    embedded bundle.
8.  If that save failed and `current` is unconfirmed, its attempt (or its promotion) is not on disk, so the next
    start would load it again whatever it did. Do not run it in this process: set `current` to `previous` (confirmed,
    `attempts = 0`) when its file exists, else to null, `previous` to null, `loaded` to match, and return that file.
    Mark nothing failed and queue no event, since nothing was recorded. The update is dropped in memory; any later
    save in this process that succeeds writes the fallback state, so it leaves `state.json` too. It is not failed,
    so a later check can offer and stage it again. A confirmed `current` loads as usual.

`beginLaunch(counted:)`: a React Native load with no screen passes `counted: false`, and `countLaunch()` adds the
attempt when a screen appears. During an uncounted load, `markHealthy` and `reportFailure` do nothing
(react-native.md R9). `save()` returns whether it wrote the state, and a rollback reloads or restarts only after a
saved failure.

Accepted gap: `countLaunch()` does not act on a failed save. It matters only when the disk fills between the
headless `beginLaunch`, whose own save succeeded, and `countLaunch`: the screen's load records no attempt and keeps
running the unconfirmed update, because the bundle cannot be swapped at that point. If it crashes, the next start
repeats this once. A launch from the icon is counted in `beginLaunch`, where step 8 applies.

`beginLaunch` also deletes the temporary files in `torq/assets/`. It runs when the process loads its bundle, before
any download can start in that process (update-assets.md section 4).

**Mark failed (id, reason)**: add id to `failed`; queue a `failed` event with
the reason; if `current.id == id`, set `current = previous` as confirmed with
`attempts = 0` (or null if there is no `previous`) and `previous = null`; if
`pending.id == id`, clear `pending`.

The attempt limit is 1. If the OS kills the app in the first seconds for an
unrelated reason, a good update is rolled back with reason `not_marked`. Torq
accepts this to avoid repeated failed launches.

#### Native verification (`stageUpdate`)

Amended by [react-native.md](react-native.md): the framework comes from the environment.

On iOS, `react-native-torq` builds the environment once, in `ios/Torq.swift`, with framework `react-native`. The
embedded bundle's Hermes version (check 5) is read from `main.jsbundle`, and it runs every store call on one serial
queue (`dev.torq.store`). The iOS fallback `loadFailed` follows the headless rule: during an uncounted load it fails
nothing, and that load runs the embedded bundle.

Amended by [update-assets.md](update-assets.md): `checkOffer`, the presence check, the font rule, the placement record
and `fetchAssets`.

`stageUpdate(manifest, signature, bundle, frameworkId)` first handles one
special case: if the manifest parses and its `id` equals `current.id`, it clears
`pending`, saves, and returns an empty string. It writes no files, queues no
event and ignores the bundle (JavaScript passes an empty `ArrayBuffer`).
Otherwise it checks, in order, and returns an empty string on success or the
first failing reason:

1.  The manifest parses and has `v == 1` (`invalid`).
2.  `keyId` matches a configured key and the signature verifies over the exact
    manifest bytes (`signature`). iOS: CryptoKit
    `P256.Signing.PublicKey(derRepresentation:)` and
    `P256.Signing.ECDSASignature(rawRepresentation:)`. Android:
    `KeyFactory.getInstance("EC")` with `X509EncodedKeySpec`, and
    `Signature.getInstance("SHA256withECDSA")` after converting r || s to DER
    (each integer as unsigned, with a leading 0x00 when its high bit is set,
    leading zeros trimmed). Both are available on NitroUI's minimums (iOS 16,
    Android API 26).
3.  `appId`, `platform` and `channel` equal the native config, and
    `frameworkId` equals the `frameworkId` argument, which JavaScript reads
    from `globalThis.__nitroUIFramework.id`. The manifest's `framework` must
    also be `nitro-ui`, which is what a manifest without the field means
    (`incompatible`). A value that is not text counts as another framework.
4.  The bundle's size and SHA-256 equal the manifest (`hash`). The server checks
    both at upload, so a mismatch on the device almost always means the transfer
    failed, not that the release is bad. This reason is handled differently
    from the others (see below).
5.  The bundle starts with the Hermes magic `C6 1F BC 03 C1 03 19 1F` and its
    32-bit little-endian version at byte offset 8 equals the embedded bundle's
    (`bytecode`).
6.  Every `requires.fonts` name exists in the binary, or is a shipped entry whose
    key is `fonts/<name>.<ext>` in the release's asset list (`incompatible`).
7.  The id is not in `failed` (`failed_before`).

Update-assets.md changes this list in three ways. Checks 1 to 3 move into one helper, `checkOffer(manifest,
signature, frameworkId)`, which a new native method, `fetchAssets`, also calls before the bundle is downloaded. When the
manifest has `assets`, a presence check follows check 5: the list is in the asset store, and every entry is held by the
binary or is shipped and its file exists (`incompatible`, or `write_failed` when a file vanished after its download).
On success `stageUpdate` also writes the placement record, as a temp file and a rename.

Amended by [hardening-0.5.md](hardening-0.5.md), change 1b: native code downloads the bundle, so the checks that need no
bytes come first. A new native method, `downloadUpdate(manifest, signature, url, frameworkId, deadlineMs)`, runs
`beginBundleDownload` (the running release answers `same` and clears `pending`; then `checkOffer` and the `failed_before`
check, so check 7 now comes right after check 3), then writes the bundle to `updates/.tmp-<uuid>` through a request
that stops at the manifest's signed `size` (counted after gzip is undone) and checks the size and SHA-256 as it
streams (check 4, `hash`, with no retry), then `stageFile` runs checks 5 and 6 on the file and the placement. A bundle that
fails a check is deleted, and a staged one is renamed into `updates/<id>/main.hbc`. `stageUpdate` keeps its arguments and
answers and uses the same steps, so an id that is already `failed` is `failed_before` whatever its bytes are. It is the
fallback for a binary whose native module has no `downloadUpdate`. `downloadUpdate` answers `''`, `same`, `missing` (a
404), `server:<status>`, `network` (any read error, and the deadline), `storage`, `hash` and the other reasons above.

If every check passes but writing the file fails, it returns `write_failed`.
That is not a reason in the list above: it changes no state, queues no event and
marks nothing failed, so the server offers the release again at the next launch.

On success it writes `updates/<id>/main.hbc` as a temp file and renames it (iOS
`Data.write(options: .atomic)`; Android: write a temp file, call
`FileOutputStream.fd.sync()`, then rename), then sets `pending`, stores
`binaryFrameworkId = frameworkId`, and queues `downloaded`. On failure it
applies **refuse** with the reason (below). Only an update that ran on this device and failed enters `failed`: an
offer the device refuses is skipped for 24 hours and checked again.

**Refuse (id, reason)**: add `{ id, at: <epoch ms> }` to `rejected` (at most 10 entries, oldest dropped, replacing any
entry with the same id), except for `failed_before`, whose id is already in `failed`; queue a `failed` event with the
reason, unless a `failed` event with the same reason and day is already queued, whatever its id (the id comes from the
server, so a hostile server cannot fill the event queue with refusals). A refusal never changes `failed`, `pending` or
`current`.

`hash` and a file the server lacks (`missing`) also go into `rejected`. For `hash` it:

1.  queues a `failed` event with reason `hash`;
2.  adds `{ id, at: <epoch ms> }` to `rejected` (at most 10 entries, oldest
    dropped, replacing any entry with the same id).

A `hash` or `missing` rejection leaves `pending` as it is.

The `hash` rule covers asset files too: a file whose size or SHA-256 differs is downloaded once more, and a second
mismatch is recorded as above (update-assets.md section 4).

JavaScript builds `failedUpdateIds` as `failed` plus the `rejected` ids whose age
satisfies `0 <= now - at < 24 h`, capped at 50. When the total is over 50, the
newest 50 are kept and the oldest `failed` ids drop first. A later successful
stage of an id does not remove its `rejected` entry; the entry expires or is
pushed out by the cap. Storing `at`, not an expiry, means an entry with a
negative age (the clock went backwards) counts as expired. Step 7
(`failed_before`) checks only `failed`, so when the window ends the id can be
served and staged again. A bad download therefore costs at most one download a
day, and a good release is not lost for good. The same holds for every refusal:
`invalid`, `signature`, `incompatible` and `bytecode` are skipped for 24 hours and then checked again. The permanent
reasons are run outcomes only: `load_error`, `not_marked`, `hook_miss`, `js_error`, the other `reportFailure` reasons,
and `incompatible` found at launch when the binary's framework id changed under a running update.

#### Signed launch answers (`verifyLaunchAnswer`)

Protocol v2 (`protocol-v2.md`). `newLaunchNonce()` returns 16 fresh random bytes as
22 base64url characters (iOS `SecRandomCopyBytes`, Android `SecureRandom`) and
keeps nothing. `verifyLaunchAnswer(requestBody, status, responseBody)` is called
for a status of 200 or 400. `requestBody` is the exact body JavaScript sent. It
returns JSON: `{"ok":true,"answer":"<string>"}` or
`{"ok":false,"reason":"<reason>"}`.

Without `SignedAnswers` nothing is checked. The answer is the envelope's `answer`
string, or the whole body when it is not an envelope (a v1 server). With it, the
checks run in this order and the first failure is the reason. `statementSeq` is the
higher of the stored `statementSeq` and `MinStatementSeq`.

1.  `unsigned`: the body is not a JSON object, or it lacks a string `answer`,
    `sig`, `statement` or `statementSig`.
2.  `bad_statement`: `statementSig` (`<keyId>.<base64url r||s>`) names no key in
    `PublicKeys`; or its signature over `"torq-server-key-v1\n"` followed by the
    statement's UTF-8 bytes does not verify; or the statement is not a JSON
    object with exactly `appId`, `key`, `seq`, `server` and `v`, with `v` equal
    to 1, `appId` and `server` equal to the native config's (`Server` with
    trailing slashes trimmed), `seq` a whole number from 1 to 2^31 - 1, and
    `key` a P-256 SPKI whose point is on the curve.
3.  `old_statement`: the statement's `seq` is below `statementSeq`.
4.  `bad_signature`: `sig` does not verify with the statement's key over `M`,
    which is `"torq-launch-v2\n"`, the status as 3 digits and a line feed, the
    SHA-256 of the UTF-8 bytes of `requestBody`, and the UTF-8 bytes of `answer`.

The verifications use the same platform crypto as release signatures. A key off
the curve is a `bad_statement` on both platforms: CryptoKit refuses to load it,
and the Android code checks the curve equation itself, because the JDK does not.
The reference is `verifyLaunchEnvelope` in `torq-protocol`, and the three
implementations share `torq-protocol/test/vectors/launch.json`.

When the check passes, native stores the statement's `seq` as `statementSeq` if it
is higher than the stored one. That is what retires a leaked server key on this
device. When it fails, native queues an `answer_rejected` event whose `updateId`
is the bundle running now (a release id, or `embedded`) and whose `reason` is the
reason, unless an `answer_rejected` with the same reason, day and `updateId` is
already queued. A hostile network cannot fill the queue. A rejection reads and
changes no other state.

#### iOS loader

Amended 2026-12-18: from `nitro-ui-torq` 0.7.0, `registerTorqLoader()`
sets `NitroUIAppDelegate.otaBundleProvider` to a `TorqBundleProvider` instead of
`devLoader`. NitroUI asks it for the bundle on a cold launch and every
`reloadRuntime()` (`resolveBundle` runs `beginLaunch()`), and tells it when a
load fails (`handleLaunchFailure` runs the `load_error` fallback below and
answers the next file or nil). A failure of the embedded bundle still ends the
app, as NitroUI's own `fatalError`.

NitroUI also calls `handleLaunchFailure` when a scene that connects later fails
to mount (a second iPad window, or a scene the system discarded and restored).
The 5-second health window of this launch runs from the first foreground
activation of the runtime, at the first of two signals: NitroUI's
`notifyForegroundLaunch` (once per runtime boot, never for a background launch
such as a silent push, and never in a prewarmed process, where NitroUI's
`ActivePrewarm` variable stays set for the life of the process), or a
`UIScene.didActivateNotification` for a scene whose `activationState` is
`foregroundActive`, which the provider observes for the process. When a runtime
starts while a scene is already foreground active (a reload, a fallback), the
provider checks the scenes once after NitroUI mounts it. A mount that fails
before any activation is the launch's own, however late: it runs `load_error`.
A fallback starts its own runtime and gets its own window. Only a failure
within the window runs `load_error`, and none once `markHealthy` has confirmed
the running update in this runtime (the uptime clock stops while the device
sleeps, so the clock alone could not tell). A later one fails nothing: the store queues
a `js_error` event for the update, sets `loaded` to nil and makes the load
uncounted (`loadIgnored`), and the provider answers nil. NitroUI then runs the
embedded bundle in every scene for the rest of the process, and the embedded
bundle's `markHealthy` neither confirms nor fails the update. A confirmed update
is left alone and loads again at the next launch. An unconfirmed one has
`attempts` 1 and never finished its health window, so the next `beginLaunch()`
fails it as `not_marked`. Rule: outside its health window an error never fails
an update in that process, and an update that did not finish the window is
judged by the next launch.
Android calls the provider only when the activity starts the bundle, so it has
no such case. The text below describes the earlier
`DevLoader` loader.

`registerTorqLoader()`, called from the app's `AppDelegate` in Release builds
only, sets `NitroUIAppDelegate.devLoader = TorqLoader.shared`. `DevLoader` is a
public NitroUI protocol meant for dev tools, with four members
(`showLauncher(onAppLoaded:)`, `handleMemoryPressure()`, `bind(to:)`,
`unbind(from:)`). When it is set, NitroUI sends cold launch and every
`reloadRuntime()` through `showLauncher`.

`showLauncher(onAppLoaded:)`:

1.  Release the current `JSRuntime` (a Static Hermes compiled unit can belong
    to one runtime at a time).
2.  Call `beginLaunch()`.
3.  Create a `JSRuntime` and run the returned file with
    `runJavaScript(fromFileURL:sourceURL:)`.
4.  If that throws and the file was an update: release the runtime, apply
    **mark failed** with `load_error`, set `loaded` to the bundle that loads
    next (`current?.id` after mark failed, or null for the embedded bundle),
    save, and go back to step 3 with the new `current` (which is `previous` or
    the embedded bundle).
5.  If the embedded bundle throws, call `fatalError`, as NitroUI does.
6.  Call `onAppLoaded()`.

`handleMemoryPressure` forwards to the live runtime; `bind` and `unbind` do
nothing. Loading stays synchronous inside `didFinishLaunching`, as NitroUI's own
Release path is, so the launch screen stays up.

Risk: NitroUI may rename or restrict `DevLoader`. Torq declares the NitroUI
versions it supports and `torq publish` checks them.

#### Android activity

Amended 2026-12-18: from `nitro-ui-torq` 0.7.0, a `TorqInitializer`
that NitroUI's CLI lists from `nitroUI.android.activityInitializer` in
`package.json` creates the store and sets `NitroActivity.otaBundleProvider`.
`resolveBundle` runs `beginLaunch()` and returns the update's file, and
`handleLaunchFailure` runs the same `load_error` fallback as on iOS, so an
update that throws while evaluating is rolled back in the same launch. The call
order hook, `TorqLoadHook` and the `bundleAsset` override are gone, and
`MainActivity` extends `NitroActivity`; `TorqActivity` stays for one release as
an empty subclass. The text below describes the earlier hook.

`NitroActivity.startBundled()` is private. It reads the `bundleAsset` property
twice, copies the asset `main.js` to `filesDir/main.js`, creates a `JSRuntime`,
and evaluates the copy. `JSRuntime`'s constructor calls
`context.applicationContext` (through `HybridNetworking.initialize`) after the
copy and before the evaluation. `TorqActivity : NitroActivity` uses that order:

*   The arm/hook logic lives in a plain Kotlin class, `TorqLoadHook`, with no
    Android dependency, so the JVM can test it. `TorqActivity` delegates to it:
    *   `onBundleAssetRead()` sets `armed = true`. The `bundleAsset` getter calls
        it and returns `"main.js"`. It has no other effect, so reading the
        getter twice is harmless.
    *   `shouldInstall(stack: Array<StackTraceElement>): Boolean` returns true,
        and sets `armed = false`, only when `armed` is true and the stack
        contains `com.margelo.nitroui.runtime.JSRuntime.<init>` (NitroUI's
        ProGuard rules keep that name). Otherwise it returns false.
*   `getApplicationContext()` calls `shouldInstall(Thread.currentThread()
    .stackTrace)`. If it returns true, `TorqActivity` calls `beginLaunch()`
    once, and if an update should load, writes its bytes over `filesDir/main.js`
    (temp file, then rename). Otherwise it does nothing.
*   If NitroUI changes this order, the hook does not fire, `beginLaunch()` does
    not run, and the embedded bundle loads. The update is not applied, and
    nothing is marked failed. `markHealthy` sees that `beginLaunch()` did not
    run in this process, skips the `hook_miss` check and queues one
    `hook_not_run` event. The `binaryKey` check is skipped for that launch too.
*   If the hook fires at the wrong moment, JavaScript detects that the running
    bundle is not the one native loaded (see `markHealthy`) and native marks
    the update failed with `hook_miss`.
*   An error from `evaluateFile` cannot be caught from outside NitroUI, so it
    ends the process. The attempt counter rolls the update back on the next
    launch.
*   `beginLaunch()` runs only from `TorqActivity`'s hook: a process started with
    no Activity (FCM, WorkManager) loads nothing and counts no attempt. It runs
    only where `TorqActivity` starts a `JSRuntime`; other processes (services,
    receivers) never call it, so they cannot touch the attempt counter. Docs say
    to declare `TorqActivity` in a single process.

Torq's Kotlin compiles into NitroUI's runtime module, as every Nitro module's
Kotlin does. It references no `internal` NitroUI symbols, so renaming them does
not break compilation. It does depend on the private call order above.

#### JavaScript (`nitro-ui-torq`)

Amended by [error-reports.md](error-reports.md): `TorqProvider` and `Torq.reportError` record the error's frames.

Amended by [react-native.md](react-native.md): in a React Native app, the rejection tracker reports an unhandled
rejection and never fails the update.

```text
<TorqProvider waitOnLaunch?={ms} fallback?={node}><App/></TorqProvider>
useTorq(): { currentUpdateId, isEmbedded, status, pendingUpdate, pendingRollback, lastCheckedAt }
useTorqAnnouncements(): { items: Announcement[], dismiss(id: string): void }
<TorqAnnouncementBanner scheme?="light" | "dark" />   // optional
Torq.sendFeedback({ message, email?, screen?, screenshot? }): Promise<{ number: number | null }>
useTorqFeedbackReplies(): { threads, unread, refresh(), markSeen(number) }
<TorqFeedbackSheet scheme? screen? labels? onClose? onSent? />   // optional
Torq.reload(): boolean   // reloadRuntime(), but waits for the health mark on an update's first run; false only when no restart started (React Native on Android, no activity resumed)
Torq.checkForUpdate(): Promise<CheckResult>   // the launch check on demand; see update-control.md
Torq.applyUpdate(): boolean   // Torq.reload() when an update or rollback waits
Torq.reportError(error: unknown): void   // for the app's own error boundaries
```

[update-control.md](update-control.md) defines the update state in `useTorq()`
(`status`, `pendingUpdate`, `pendingRollback`, `lastCheckedAt`), `Torq.checkForUpdate()`
and `Torq.applyUpdate()`. The update store (`updateStore.ts`) holds that state per
JavaScript runtime, and `Torq.checkForUpdate()` runs step 3 to 6 below on demand
(the code calls it `runLaunchCheck`), at most once in 60 minutes, or in 60 seconds
after a network failure.

When the running bundle is an update on its first run, every launch check waits
until its health window has ended before it sends its request: the provider's
startup check and `Torq.checkForUpdate()` alike, which resolves only then (the
store's status is `checking` meanwhile, and a second call joins the first). The
window ends when the gate marks the bundle healthy, when native does not mark it
(NitroUI only, see below), or when a failure was reported and no reload starts. If the gate's reload replaces
the runtime, the check never sends, and the next runtime checks at once. Whether
the bundle is on its first run is read once, when the provider starts: an update
that throws on its first render is rolled back before the startup check runs, and
if that check then sent the queued events, the next runtime would send them again
and the server would count them twice. On
React Native a load can be counted late, which starts a new window, so a
`markHealthy` or `reportFailure` that native refused does not end the window
there. A first run whose load is never counted (no screen), or whose counted save
fails, never sends its check in that runtime; the next launch checks. NitroUI has
no late count, so a refused mark there is a failed save and ends the window.

The reason: a memory kill inside the window, caused by
what the server sent, would fail a good update. The embedded bundle and a
confirmed update check at startup, as before. Held feedback and the reply refresh
follow the check, so they also come after the window. A report sent and replies read
while the window is open (`Torq.sendFeedback`, `useTorqFeedbackReplies()` mounted on
the first screen) wait for its end too, through the update store's
`afterFirstRunWindow()`; a flush with an empty queue does not wait. The notification
registrations the code makes by itself (at launch, on a new push token, before it
reports a tap) wait the same way. Calls the app makes, and the inbox and preference
reads a screen starts as it mounts, do not yet.

`Torq.reload()` restarts the runtime at once, except when the running bundle is an
update on its first run (`current` is the running update and is not confirmed).
Then it restarts once `markHealthy` has run, so `beginLaunch()` does not mark a
working update `not_marked`, and so a failing update that replaced it falls back
to the last confirmed bundle. A runtime schedules at most one restart. The health
gate's own reload on `js_error` is `reloadNow()`, which is immediate. Before this
change `Torq.reload()` was always immediate.

`waitOnLaunch` (update-control.md, "`waitOnLaunch`") holds the app at launch, in
Release builds, for at most `min(waitOnLaunch, 10000)` milliseconds and shows
`fallback` (default: nothing) inside the error boundary meanwhile. The provider
starts the step 3 to 6 check at the fallback's first commit. If that check stages
an update, or rolls back a running update, before the timer fires, the provider
calls `reloadNow()`; otherwise it renders the children. It does not wait when the
running bundle is an update on its first run, or when native `pending` is already
set at startup. The health window of step 2 starts at the children's first commit,
not the fallback's, so the wait does not use up the 5 seconds. Without
`waitOnLaunch` that commit is the same one as before.

`Torq.reportError` calls the same capture handler as step 1, so it does exactly
what an uncaught error does. Before `markHealthy` with an update running:
`reportFailure("js_error")`, then `reloadNow()`. Before `markHealthy` with the
embedded bundle running: a `js_error` event, and `markHealthy` is skipped for
this run. After the launch is healthy: a `js_error` event. When an update is
running, the error has frames in the update's own file, and `errorFrames` is on
(the default), the reason is `js_error@<frames>` instead of `js_error`, on the
failure and on the event after `markHealthy` (error-reports.md, E11). The
embedded bundle sends plain reasons. It does nothing
outside Release builds and before `TorqProvider` has installed capture. In a
NitroUI app that includes a callback scheduled before capture was installed (a
`setTimeout` at module scope), because only callbacks scheduled through the
wrapped functions are guarded; React Native routes timer errors to the global
handler, so it has no such gap. It is JavaScript only: no native, server or
cost change.

In Release builds (`NitroModulesProxy.buildType === 'release'`), `TorqProvider`
does this once per JavaScript runtime:

1.  Installs error capture: an error boundary around its children, guards on
    timers, `requestAnimationFrame` and microtasks, and
    `HermesInternal.enablePromiseRejectionTracker` for unhandled rejections,
    following `nitro-ui-harness/src/uncaught.ts`. It does not wrap
    `console.error`: errors that the app or NitroUI already handled and logged
    do not count. Only uncaught errors do, or errors the app passes to
    `Torq.reportError`, for example from its own error boundary's
    `componentDidCatch`. In a React Native app, the tracker reports an unhandled
    rejection as a `js_error` event with its frames and never calls
    `reportFailure`, in the health window and after (react-native.md R19). A
    NitroUI app still fails the update on it.
2.  After the first commit and 5 seconds with no captured error, calls
    `markHealthy(globalThis.__torqUpdateId ?? undefined, frameworkId)`. Nitro's
    optional converter accepts `undefined` and rejects `null`, so it never
    passes `null`. A `markHealthy` that throws (a native storage failure)
    counts as `false`: the update is not marked healthy, and the throw never
    reaches the app's fatal error handler. If an error is captured first,
    what happens depends on the running bundle:
    *   An update is running (`globalThis.__torqUpdateId !== undefined`): calls
        `reportFailure("js_error")`, then `reloadNow()` (the immediate reload,
        not the app's `Torq.reload()`), which loads the previous good bundle.
    *   The embedded bundle is running: calls `reportEvent` with a `js_error`
        event and keeps running. It does not reload, because that
        would run the same bundle again and loop. It skips `markHealthy` for
        this run.

    Errors after the launch is healthy are counted as `js_error` events without
    a reason, through `reportEvent`.
3.  Reads native config and state with `getState()` and calls
    `reportEvent({ "event": "active" })`. Native ignores it if `lastActiveDay`
    is already today (UTC).
4.  Sends `POST /v1/launch` with a 10-second timeout that also covers reading the
    response body. A native module with `fetchLaunch` makes this request itself: native code sends the POST, cancels it
    at the 10-second deadline whether the response head has arrived or not, and reads at most 1 MiB of the body,
    counted after gzip is undone. It resolves `{"status", "body"}` for any status, or `{"error": "timeout"}` and
    `{"error": "network"}`, which are network errors, or `{"error": "too_large"}`: an answer over 1 MiB is ignored as
    an answer that is not JSON is (the events stay and no install report is written). A module without `fetchLaunch`
    uses `fetch` as before. It sends
    `currentUpdateId` as `pending?.id ?? current?.id ?? null` from the state,
    `failedUpdateIds` as `failed` plus the `rejected` ids younger than 24 h (age
    `0 <= now - at < 24 h`, at most 50 in all), and the oldest 40 queued events;
    the rest go on later launches. On a response with `eventsAccepted: true`, or
    an HTTP 400 or 413, calls `dropEvents` with the ids it sent (and keeps the
    current state). On a network error or a 5xx it keeps the events.

    JavaScript ships inside updates, so this code can run on a binary built with
    an older SDK. It decides inside a `try` whether the native module is v2:
    `typeof native.newLaunchNonce === 'function'` (and the same for
    `verifyLaunchAnswer`). A throw, or `undefined`, counts as v1.
    *   **A v1 native module:** the request and the handling are exactly the
        ones above. That is safe, because a v1 binary has no signed answers.
    *   **A v2 native module:** the request body is built as one string and gains
        `nonce` (from `newLaunchNonce()`), `framework: "nitro-ui"` and, when
        `getState().config.signedAnswers` is true, `statementSeq` (the config's
        value). The response is read with `response.text()`. For a status of 200
        or 400, JavaScript calls `verifyLaunchAnswer` with the exact body it sent,
        the status and the text. Then:
        *   `ok: true` and 200: it parses `answer` and goes on with the steps
            below.
        *   `ok: true` and 400: it drops the events it sent.
        *   anything else: the device ignores the answer. No event is dropped, no
            announcement changes, and nothing is rolled back, staged or marked
            failed.
        *   Any other status keeps the events. A 413 is the one change from
            today's rule, and only with signed answers: a forged one must not
            drop the events. Without signed answers a 413 still drops them.
5.  On `update`:
    *   If the manifest's id equals `current.id` in the state, calls
        `stageUpdate` with an empty `ArrayBuffer`, which only clears `pending` (or `downloadUpdate`, which answers `same`
        before any request).
    *   Otherwise checks the manifest's `frameworkId` and `framework` (absent
        means `nitro-ui`), required classes and
        required images. If a check fails, calls
        `rejectUpdate(manifest, "incompatible")` and stops.
    *   Otherwise downloads the bundle with `fetch` and calls `stageUpdate`. A
        non-2xx response from `GET /v1/bundles/:sha256` counts as a network
        error: nothing is staged and `stageUpdate` is not called.
        A native module with `downloadUpdate` does both in native code instead (hardening-0.5.md, change 1b): it checks
        the manifest first, with no download for an offer it refuses, then writes the bundle to disk and stops at the
        manifest's signed size, then runs the remaining checks. JavaScript maps its answer: `''` is staged, `same` is the
        running release, `missing` and `server:<status>` are network errors with that status, `network` is a network
        error, `storage` is `staging:storage`, and a staging reason is `staging:<reason>`. Each of `fetchLaunch` and
        `downloadUpdate` falls back to today's path on its own when the module lacks it.

    On `rollBackToEmbedded`: calls `resetToEmbedded()`.
6.  Ignores network errors.

Before step 5, on any answer, JavaScript calls `setAnnouncements` with the
response's `announcements` as JSON, or `[]` when the field is left out (so
announcements that ended, and answers from a server older than announcements,
clear the stored ones). A field that is present and not a list is ignored. A
request that fails stores nothing, so the last announcements stay. This call has
its own try/catch: an error in it cannot change step 5.

#### Announcements on the device

Amended by [update-assets.md](update-assets.md): the cleanup in native `markHealthy` follows update-assets.md section 4.

Native keeps the announcements of the last launch response in `state.json`, and
the ids the user dismissed. This code does not read or write any update field,
nothing in it throws, and an error in it never changes an update check, a
verification or a rollback.

*   `setAnnouncements(json)` parses a JSON array. An item is kept when `id`,
    `title` and `body` are non-empty strings (`url` and `endsAt` are kept when
    they are strings); other items are skipped, a repeated id keeps its first,
    and at most 3 are kept. Text that is not a JSON array changes nothing. The
    list is replaced, and a dismissed id whose announcement is not in the new
    list is dropped, so an announcement that stops being sent and comes back
    shows again.
*   `dismissAnnouncement(id)` adds the id (ignored when empty or already there),
    keeping at most 50, oldest dropped.
*   `getAnnouncements()` is the stored list minus dismissed ids, as JSON, in the
    order the server sent (newest first). It reads nothing from the network.
*   A `state.json` whose announcement fields cannot be read, or that has more
    than 3 announcements, is read as empty (or its first 3) instead of being
    replaced: the update fields still load. The fields are left out of the file
    while empty, so a file that never had announcements is unchanged.
*   `useTorqAnnouncements()` reads `getAnnouncements()` and hides the ones whose
    `endsAt` has passed (the device clock, read when the list is read: when the
    hook mounts, after a launch response and after a dismissal). `dismiss(id)`
    calls `dismissAnnouncement`. `TorqProvider` refreshes the hook's list after
    storing a launch response's announcements.
*   `<TorqAnnouncementBanner />` shows the first item. Its look is the values in
    `src/banner-style.ts`, which the console's preview imports as
    `nitro-ui-torq/banner-style`. It is built from NitroUI's host elements by name
    and reaches its native classes through `NitroModulesProxy`, as the rest of
    Torq does, so it adds no NitroUI import.

Native `reportEvent(eventJson)`: JavaScript sends `{ "event": <type>,
"updateId"?: string, "reason"?: string }`. Native fills `id` (a new UUID) and
`day` (today, UTC), and writes `event` as the queued event's `type`. If
`updateId` is absent it uses `loaded`, or `embedded` when `loaded` is null. If
the event is `active` and `lastActiveDay` is already today, native ignores it;
otherwise queuing `active` sets `lastActiveDay` to today.

Native `markHealthy(ranUpdateId, frameworkId)`: stores `binaryFrameworkId`. If
`launchRan` is false (`beginLaunch()` did not run in this process), it queues
one `hook_not_run` event for `embedded` and returns. Otherwise, if
`ranUpdateId` (with `undefined` counting as null) differs from `loaded`, it
applies **mark failed** to `loaded` with `hook_miss`. Otherwise, if `current` is
unconfirmed, it sets `confirmed = true`, `attempts = 0`, and queues `applied`.
It then deletes update directories other than `current`, `previous` and
`pending`. It also deletes every asset store file that no kept placement record
names, that no download in progress holds, and whose modification time is more
than 48 hours before now. When a placement record cannot be read, it deletes no
asset store file in that run (update-assets.md section 4, "Cleanup").

Native `reportFailure(reason)`: if `launchRan` and `loaded` is an update,
applies **mark failed** to `loaded`; otherwise does nothing. JavaScript calls it
only when an update is running.

Native `rejectUpdate(manifest, reason)`: parses the `id` from the manifest and
applies **refuse** to it with `reason`, so the id goes into `rejected`, a
`failed` event is queued (once per reason a day), and `pending` stays as it is. It never
rolls back what is running: if the id equals `current.id`, or the manifest does
not parse, it does nothing.

Native `resetToEmbedded()`: sets `current`, `previous` and `pending` to null.
The running session keeps its bytecode; the next load uses the embedded bundle.

#### Feedback on the device

An app user's report, with a screenshot if they choose, waits in a queue in `state.json` until the server has it. The
server side is in the console design (`dashboard.md`, "Feedback"). Like the announcements, this code reads and writes no
update field, nothing in it throws, `runLaunchCheck` never calls it, and an error in it never changes an update check, a
verification or a rollback. A message, an email address and a screenshot are the user's: nothing logs them.

*   **`feedbackQueue`** holds `{ id, at, report, screenshot }`: `at` is epoch milliseconds, `report` is an object of
    text fields, and `screenshot` says a file waits in `<torq dir>/feedback/<id>.jpg`. At most 5: the 6th drops the
    oldest with its file. A report that has waited 30 days is dropped, with its file, when the queue is read (a
    server with feedback off would otherwise keep it for ever). Nothing else of the report is kept after it is sent.
*   **`sentFeedback`** holds `{ number, replyToken, state, seen, checkedAt }`: the report's number and reply token,
    its state (`open`, `acknowledged`, `resolved`, or `gone` when the server no longer knows it), how many team replies
    the user has seen, and the epoch milliseconds of the last read of its replies (0 for never). At most 20. The
    replies themselves are not stored: JavaScript reads them from the server and holds them in memory.
*   **Reading.** Both fields are left out of the file while empty. A value that cannot be read counts as empty, one
    malformed entry is skipped, and when there are too many the newest are kept, so the update fields still load.
    `getState()` leaves both out, so update code never sees them.
*   **`queueFeedback(reportJson, screenshotPath)`** keeps only the fields `appId`, `platform`, `channel`, `installId`,
    `binaryVersion`, `currentUpdateId`, `message`, `email`, `screen`, `locale`, `os` and `model`, and only as non-empty
    text within the server's limits (message 4,000, email 254, screen 128, locale 35, os and model 64, in UTF-16
    units; an optional field over its limit is left out). The message must not be blank. It returns the queue id, or
    an empty string when the report is refused. A screenshot is taken only from `feedback/capture.jpg`, the one file
    `captureScreenshot` writes: it moves to the queue, and any other path is ignored. Unused files in `feedback/` are
    deleted whenever the queue changes or is read.
*   **`captureScreenshot(maxEdge, quality)`** draws the key window (iOS: `UIGraphicsImageRenderer`) or the activity
    window (Android: `PixelCopy`, with a view draw before API 26 or when the copy fails), scaled to at most `maxEdge`
    pixels on its long edge, and writes a JPEG of at most 1,500,000 bytes (under the server's 1.5 MiB) to
    `feedback/capture.jpg`. It tries the asked quality, then lower ones down to 0.3, then four smaller sizes, each 0.75
    of the one before. It returns "" with no window, with a window that sets `FLAG_SECURE`, or when nothing fits. It runs
    on the main thread; on Android it waits for the copy for at most 2 seconds.
*   **`getQueuedFeedback()`** is `[{ id, report, screenshot }]`, oldest first. **`readQueuedScreenshot(id)`** is the
    file's bytes, or an empty buffer for an unknown id, a report with no screenshot or a missing file: only the
    queue's own files are read. **`dropQueuedFeedback(id, number, replyToken)`** removes the report and its file; a
    positive `number` and a token also record it in `sentFeedback` (once per token). **`recordFeedbackReplies(replyToken,
    state, seen, checkedAt)`** updates one sent report; an unknown token, a state that is not one of the four or a
    negative count changes nothing. **`getDeviceInfo()`** is `{ os, model, locale }`: "iOS 18.2" and the model
    identifier ("iPhone17,1"); "Android 15" and the maker and model; the language tag.
*   **`Torq.sendFeedback(input)`** checks the message (1 to 4,000 characters, not blank), builds the report from
    `getState()`, `getDeviceInfo()` and the running update id, takes the screenshot when asked, queues the report, and
    sends the queue. It resolves with the report's number, or `{ number: null }` when the report could not be sent
    now. It rejects with `TorqFeedbackError` (`invalid_message` or `unavailable`) when nothing was queued.
*   **Sending** builds a multipart body by hand (a `report` part of ASCII JSON, every character above U+007E a `\u`
    escape, and a `screenshot` part with the file's bytes), because the runtime's `FormData` is not relied on. It posts
    to `<server>/v1/feedback` with a 30 second timeout, oldest report first, one run at a time. On 200 it calls
    `dropQueuedFeedback` with the number and token. A 400 or 413 with a screenshot is tried again without it; without
    one it is final and the report is dropped. A 200 with an answer that has no number and token also drops the
    report, so it is not sent twice. 404, 429, any other status and a network error keep the report and stop the run.
    On an update's first run, a run with reports to send, and a read of replies, wait until the health window has
    ended (see the launch check), so `sendFeedback` can take up to 5 seconds longer then.
    `TorqProvider` runs the queue at each launch, after the update check, in its own try/catch.
*   **Replies.** `useTorqFeedbackReplies()` reads `GET /v1/feedback/replies` with `X-Torq-Reply` for each sent report
    that is not `gone`, newest first, with a 10 second timeout, when the hook mounts (at most once in 30 seconds
    between mounts). At launch `TorqProvider` reads only reports that are not `resolved` or `gone` and were last read
    over an hour ago (a clock set back counts as due). A 404 marks the report `gone`; any other failure stops the run.
    `unread` is the team replies minus `seen`; `markSeen(number)` stores `seen`.
*   **`<TorqFeedbackSheet />`** is a card with a text field, a screenshot switch (off until the user turns it on) and
    Send. With the screenshot on, the sheet is not drawn for 120 ms while the window is captured. It is built from
    NitroUI's host elements by name, as the banner is.

#### Native module spec (`src/Torq.nitro.ts`)

Amended by [labels-check-reports.md](labels-check-reports.md): `setInstallReport` and `getInstallReport`.

A static Nitro class, the same form as `nitro-ui-dev`'s `DevBundles`
(`export declare class X extends HybridObject` with `static` methods, Swift
`static func`, Kotlin `companion object`), registered as `torq.Torq`:

```text
static getState(): string                      // state.json plus native config, as JSON; the config
                                                // includes signedAnswers and statementSeq
static markHealthy(ranUpdateId: string | undefined, frameworkId: string): void
static reportFailure(reason: string): void
static rejectUpdate(manifest: string, reason: string): void
static reportEvent(eventJson: string): void   // { event, updateId?, reason? }
static dropEvents(idsJson: string): void
static stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer,
                   frameworkId: string): string
static fetchLaunch(url: string, body: string, deadlineMs: number): Promise<string>
                                                // {"status","body"} | {"error":"timeout"|"network"|"too_large"}
static downloadUpdate(manifest: string, signature: string, url: string, frameworkId: string,
                      deadlineMs: number): Promise<string>   // '' | same | missing | server:<n> | network | ...
static resetToEmbedded(): void
static newLaunchNonce(): string                 // 22 base64url characters, 16 random bytes
static verifyLaunchAnswer(requestBody: string, status: number, responseBody: string): string
                                                // {"ok":true,"answer":"..."} | {"ok":false,"reason":"..."}
static hasFont(name: string): boolean
static getAnnouncements(): string               // stored, not dismissed: a JSON array
static setAnnouncements(json: string): void     // the launch response's list; at most 3 kept
static dismissAnnouncement(id: string): void
static getDeviceInfo(): string                  // { os, model, locale }
static captureScreenshot(maxEdge: number, quality: number): string   // a path, or ""
static queueFeedback(reportJson: string, screenshotPath: string): string   // the queue id, or ""
static getQueuedFeedback(): string              // [{ id, report, screenshot }], oldest first
static dropQueuedFeedback(id: string, number: number, replyToken: string): void
static readQueuedScreenshot(id: string): ArrayBuffer
static getSentFeedback(): string                // [{ number, replyToken, state, seen, checkedAt }]
static recordFeedbackReplies(replyToken: string, state: string, seen: number, checkedAt: number): void
static setInstallReport(json: string): void     // stores the text as `installReport`; "" clears it
static getInstallReport(): string               // the stored text, or "" when there is none
```

All methods run on the main thread. `stageUpdate` hashes and verifies the
bundle synchronously; for a 1-3 MB bundle this is estimated at under 20 ms.

### CLI

Amended by [experiments.md](experiments.md): the `torq experiment` commands, `publish --stopped`, `insights --compare`, and `torq rollback` ending an experiment whose arm is newest.

Amended by [labels-check-reports.md](labels-check-reports.md): `torq publish --check`, `v<N>` labels wherever a release id is taken, `rollout --platform/--channel`, and labels in the output.

Amended by [binary-registration.md](binary-registration.md): `torq binaries`, `publish` reading the console, and the
reach report.

Package `torq-cli`, command `torq`, runs on Bun. `torq.json`:
`{ "appId": string, "channel": string, "server": string | null, "workerName":
string, "console"?: string, "target"?: "cloudflare" | "docker", "signedAnswers"?:
boolean, "minStatementSeq"?: number }`. `console` is the console's URL, which
`torq deploy` writes. `target` is where the server runs; a missing `target` means
`cloudflare`. `signedAnswers` says that the app's binaries accept only launch
answers the server signed, and `minStatementSeq` is the `seq` of the last
statement the app signed, 0 before the first (protocol v2; see
[protocol-v2.md](protocol-v2.md), "CLI"). Both are committed with the app, and
an app set up before 0.2 has neither.

*   `torq init [--no-pin] [--no-install] [--target cloudflare|docker --server-url <url>]`: runs
    without prompts. After every refusal and before Torq writes `torq.json` or the keys, it installs what
    the app lacks (`nitro-ui-torq`, or `react-native-torq` and
    `react-native-nitro-modules`, and `torq-cli` as a dev dependency) with the package manager of the `packageManager` field,
    else the nearest lockfile, else Bun (an Expo app's SDK goes through
    `npx expo install` with the same manager's flag). The lockfiles it reads are
    `bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`,
    `npm-shrinkwrap.json` and `package-lock.json`, in the app folder or above it.
    At a Yarn Classic workspace root (a `workspaces` field, `packageManager`
    `yarn@1.x` or no Berry marker: no `.yarnrc.yml`, and a `yarn.lock` without `__metadata:`) the add gets `-W`, and at a pnpm workspace
    root (`pnpm-workspace.yaml`) `-w`; Yarn Berry and child workspaces get
    neither. `react-native-nitro-modules` takes `react-native-torq`'s peer range
    (read at build time), while the SDKs and `torq-cli` take `^<CLI version>`.
    The package manager is a child process started without Torq's secrets. A
    failure throws a CliError that names the command, and Torq writes no
    torq.json or keys (the package manager may already have changed
    package.json and the lockfile). Torq checks again after the install that
    torq.json and the keys still do not exist, and creates them without
    overwriting. `--no-install` prints the commands instead. Then writes `torq.json` (`appId` from
    `app.json` `name` in lowercase, `channel: "production"`, `server: null`,
    `workerName: "torq"`, `signedAnswers: true`, `minStatementSeq: 0`).
    Generates two P-256 key pairs: the primary into
    `.torq/private-key.pem` and `.torq/public-key.txt`, and the backup into
    `.torq/backup-private-key.pem` and `.torq/backup-public-key.txt`. It prints a
    warning to move the backup private key offline (a password manager or offline
    storage) and delete the local copy. Adds `.torq/` to `.gitignore`. Then runs
    `torq pin` (skipped with `--no-pin`; if the dependencies are not installed,
    it prints a note instead of failing). With `--target docker` and `--server-url
    <https URL>`, it also writes `"target": "docker"` and that address as
    `server` and `console`; `--server-url` is refused without it. The Docker
    target is in [dashboard.md](dashboard.md) ("Docker").
*   `torq pin`: finds `react`, `nitro-ui-core`, `-navigation`, `-renderer` and
    `-runtime` from the app root, lists the entry points in their `exports` maps
    (not `./package.json` or `jsx-dev-runtime`), asks NitroUI's bundler (a child
    `bun` process, the same plugins and settings as a release build, both
    platforms) which runtime names each ES-module entry point exports, and
    writes `<entry folder>/torq-framework-pin.ts` (importing `nitro-ui-runtime`
    first, as `registerApp` does) with a
    `// pinned: react@19.3.0 nitro-ui-core@0.3.0 ...` header. Adds
    `import './torq-framework-pin'` as the first line of the entry unless it is
    there. Run it again after upgrading React or NitroUI.
*   `torq deploy [--domain <host>] [--force] [--rotate-admin-token] [--move-server]`: runs
    `bunx wrangler@4.170.0` with these steps, failing with the wrangler output on any error.
    Before step 1 it stops when `server` in `torq.json` is not a `*.workers.dev`
    address and `--domain` is missing or names another host, because a device checks
    that the signed statement names the server address compiled into its binary;
    `--move-server` allows the change. A `torq move` keeps the address and changes the target
    ([move-to-docker.md](move-to-docker.md)):
    1.  If `torq.json` has a `server`, `GET <server>/v1/health`. If its `schema`
        is higher than the highest migration number the CLI carries (a missing
        `schema` counts as 2), stop: older code must not replace newer code.
        If the request fails or is not 2xx, stop and name `--force`. `--force`
        skips this step. A first deploy has no `server` and skips it.
    2.  `whoami` (exit code only).
    3.  `d1 list --json`; if there is no `<workerName>` database,
        `d1 create <workerName>`. Read its `uuid` from `d1 list --json`.
    4.  `r2 bucket list`; if `<workerName>-bundles` is missing,
        `r2 bucket create <workerName>-bundles`. If wrangler says R2 is not
        enabled, print how to enable it in the dashboard.
    5.  Write `.torq/server/wrangler.jsonc` (name, `main: "worker.js"`,
        `compatibility_date: "2026-11-01"`, D1 binding `DB` with
        `migrations_dir: "migrations"`, R2 binding `BUNDLES`, and three
        `ratelimits` bindings for the feedback and replies routes) and copy the
        bundled `worker.js` and `migrations/` next to it. Write
        `.torq/console/wrangler.jsonc` (name `<workerName>-console`,
        `main: "console.js"`, `compatibility_flags: ["nodejs_compat"]`, the same
        D1 and R2 bindings, the service binding `DEVICE` to `<workerName>`, and
        `assets` with `binding: "ASSETS"`, `not_found_handling:
        "single-page-application"` and `run_worker_first: ["/v1/*"]`, the
        `AUTH_LIMIT` ratelimit for `/v1/auth/*`, and `triggers.crons:
        ["*/15 * * * *"]` for the background checks) and copy
        `console.js` and `assets/` next to it. Both configs come from
        `packages/torq-cli/src/wrangler-config.ts`, which has the exact bindings
        and limits. With `--domain <host>` each also gets a `routes` entry with `custom_domain: true`: `<host>` for the
        device Worker and `console.<host>` for the console Worker.
    6.  `d1 migrations apply DB --remote`, in `.torq/server`.
    7.  `deploy` in `.torq/server`, then `deploy` in `.torq/console`. Read each
        URL with `/https:\/\/\S+\.workers\.dev/`; with `--domain` they are
        `https://<host>` and `https://console.<host>`.
    8.  The admin token. The console Worker's secret names are read with
        `secret list --format json` (names only), and the device Worker's too
        when this folder has no token. The token is `TORQ_ADMIN_TOKEN` or
        `.torq/admin-token`, and deploy keeps it. Before step 1 (and before a Docker deploy
        writes anything), when both exist and differ, deploy stops, saying that the environment's
        `TORQ_ADMIN_TOKEN` differs from `.torq/admin-token` (it prints neither value), unless
        `--rotate-admin-token` is given: the variable would otherwise put an old token over a rotated one.
        If this folder has none and either Worker already
        has a `TORQ_ADMIN_TOKEN` secret, deploy stops with "Copy
        .torq/admin-token from the repo that deployed this server, or run with
        --rotate-admin-token", because a new token would lock out every other
        checkout and CI setup. If no Worker has one, deploy generates 32 random
        bytes as hex and saves it. With `--rotate-admin-token` it always
        generates a new one. It pipes the token to `secret put TORQ_ADMIN_TOKEN`
        in both directories, the device Worker first.
    9.  `secret list --format json` in `.torq/console`. If `TORQ_AUTH_SECRET` is
        missing, pipe 32 random bytes (base64url) to `secret put
        TORQ_AUTH_SECRET`. It is created once and is never printed or saved to
        disk.
    10. The server key (protocol v2). `secret list --format json` in
        `.torq/server`. With no key slot (`TORQ_SERVER_KEY_A` or `_B`), deploy
        makes a P-256 key, writes its public half to `.torq/server-key.pub` as
        `<keyId>:<spki>`, and pipes the PKCS #8 DER (base64) to `secret put
        TORQ_SERVER_KEY_A` and `A` to `secret put TORQ_SERVER_KEY_CURRENT`. It
        never replaces a key that is there. With one slot set and no
        `TORQ_SERVER_KEY_CURRENT` (an earlier deploy stopped halfway), it sets
        that one. With both slots set and none current it stops with the two
        commands that fix it. With a key already there it stops with "Copy
        .torq/server-key.pub from the repo that deployed this server" when the
        file is missing or is not the key `/v1/health` reports as `serverKey`.
    11. Wait up to 30 seconds for `/v1/health` to report the key, then certify
        the app as `torq keys certify` does (below).
    12. Save the device URL as `server` and the console URL as `console` in
        `torq.json`, set `signedAnswers` to `true` when `torq.json` has none (an
        explicit `false` is an opt-out that stays), and print the `Info.plist`
        and `AndroidManifest.xml` blocks. Both blocks list both
        `"<keyId>:<spki>"` entries (the `PublicKeys` array and
        `dev.torq.PUBLIC_KEYS`); the backup one is read from
        `backup-public-key.txt`, which stays local. With `signedAnswers` they
        also carry `SignedAnswers` and `MinStatementSeq` (`dev.torq.SIGNED_ANSWERS`
        and `dev.torq.MIN_STATEMENT_SEQ`).

    [dashboard.md](dashboard.md) ("CLI changes") lists the same changes to
    `torq deploy`: two Workers, `console` in `torq.json`, the kept admin token
    and the Docker target. With `"target": "docker"` in
    `torq.json`, `torq deploy` runs none of the steps above. It writes
    `.torq/docker/` (`compose.yaml`, `Caddyfile` and a `.env` with mode 0600),
    sets `server` and `console` to the address in `server`, and prints the
    commands to copy the folder to the host and run `docker compose up -d`.
    `--domain` is refused: on Docker the domain is the host of `server`. The
    admin token comes from `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`, then the
    last `.env`. With none of them, deploy makes a new one only if no Torq server
    answers `/v1/health` at the `server` address; if one does, it stops with the
    same "Copy .torq/admin-token ..." message. `--rotate-admin-token` makes a new
    one, which the server uses once the folder is copied and restarted. Every value is
    worked out first, and `.torq/admin-token` is written after `.env`, so a deploy
    that stops changes neither. The
    folder's contents are in [dashboard.md](dashboard.md) ("Docker"). The
    server key slots are in `.env` as `TORQ_SERVER_KEY_A`, `_B` and
    `_CURRENT`. A `.env` with no slot stops when `.torq/server-key.pub` exists
    ("Copy .torq/docker/.env from the checkout that deployed this server, or
    delete .torq/server-key.pub to start a new server on purpose"). Otherwise it
    gets a key in slot A, unless a server already answers `/v1/health` with a `serverKey`: then deploy stops with
    "Copy .torq/docker/.env and .torq/server-key.pub from the repo that deployed
    this server". A `.env` with a slot keeps its slots, and `.torq/server-key.pub`
    follows what `.env` holds. Deploy ends with "Start the container, then run
    `torq keys certify`" and exits 0, because nothing is running to sign for.
*   `torq keys certify`: signs this app's statement for the server's current key
    and uploads it with the admin token (`readAdminTokenOnly`).
    1.  `/v1/health` must report a key equal to `.torq/server-key.pub`. Otherwise
        it refuses: "The server signs with another key: copy the current
        .torq/server-key.pub".
    2.  The statement is canonical JSON (`appId`, `key`, `seq`, `server`, `v`),
        signed with the primary release key. `seq` is the larger of the local
        clock (Unix seconds) and `minStatementSeq` plus 1. The CLI signs only the
        local `.torq/server-key.pub`, takes nothing from the network, and never
        signs in `publish`.
    3.  It writes `seq` to `minStatementSeq` and prints the native config.
    4.  When health reports a previous slot and no stored statement names that
        key, it deletes the slot: `wrangler secret delete` on Cloudflare; on
        Docker it rewrites `.env`, only when the local `.env` holds the current
        key, and otherwise says what to remove by hand. It ends with "restart the
        container" on Docker. With no previous slot it makes no `wrangler` call.
*   `torq keys rotate-server`: replaces the server key after a leak. It refuses
    while both slots are set ("certify the remaining apps first", naming them).
    On Cloudflare it writes a new key into the empty slot, makes that slot
    current, writes `.torq/server-key.pub`, waits for health to report the key,
    certifies this app, and lists the apps still on the old key: each copies
    `.torq/server-key.pub` and runs `torq keys certify`. The old key stays in its
    slot until `certify` finds that no statement names it. On Docker it rewrites
    `.env` and stops: "Copy the folder, restart, then run `torq keys certify`".
*   `torq publish [--platform ios|android|all] [--channel <c>] [--rollout <1-100>]
    [--message <m>] [--critical] [--force] [--dry-run]`.
*   `torq publish --check [--platform ios|android|all] [--channel <c>] [--json]`:
    builds each platform, reads `/v1/admin/binaries` and runs the signed-answer
    rules, without the signing key, and signs and uploads nothing. It exits 0
    when every platform can take the code as an update, 10 when a platform needs
    a store build (no device of the app and platform has reported the framework
    id, and no build registered for the channel carries it), and 1 when it
    cannot answer (no server or credential, a network or server error, an
    unreadable console, a failed build, a signed-answer problem, or a release
    older than a registered build no device has launched). 1 overrides 10.
    `--json` prints one object with `result`, `platforms` and `error`. It and
    `publish` and `doctor` also print the reach report: the other framework ids
    known for the app and platform, newest first, at most five a platform, then
    "and N more" (`otherFrameworkIds` in the JSON). It is a note, never an
    error, and it covers every channel.
    `--rollout`, `--message` and `--critical` are ignored; `--force` and
    `--dry-run` with it are usage errors. Details in
    [labels-check-reports.md](labels-check-reports.md).
*   `torq doctor`: same as `torq publish --dry-run`. It also prints
    `framework pin:` current, missing, not imported by the entry, or stale (the
    `// pinned:` header names other versions than the installed ones).
*   `publish` and `doctor`, when `torq.json` has `signedAnswers`, refuse (naming
    the fix) when: (1) the server's health has no `protocol` or one below 2;
    (2) the server holds no current key, or health reports `serverKeyError`;
    (3) the app's statement is missing or names a key the server does not hold
    (`torq keys certify`); (4) `GET /v1/admin/binaries` reports binaries with
    signed answers for the app and the installed `nitro-ui-torq` does not say
    `"torq": { "protocol": 2 }` in its `package.json` (a package that is not
    installed is a note, not a refusal). `--force` skips none of them.
    `doctor` prints every problem and exits 1; with no server or no credential
    it says so and exits 0. Neither signs a statement. A NitroUI release's
    manifest carries no `framework`.
*   Release labels ([labels-check-reports.md](labels-check-reports.md)).
    `torq publish` prints `Published ios release v13 (<full id>) on channel
    production, rollout 100%` when the response has a `label`, and the line it
    always printed (`Published ios release <id> (channel ..., rollout ...%)`)
    when it has none. Output that can span platforms names the platform with the
    label. A release argument is `v<N>` (`^v[1-9][0-9]*$`) or an id; anything else
    is an id. A label needs one platform and one channel, so `rollout` has
    `--platform` and `--channel` (the channel defaults to `torq.json`), and a
    label with no `--platform`, or with `all`, is a usage error that names the
    flag. The CLI finds a label in `GET /v1/admin/releases?limit=100` for that
    app, platform and channel (`src/releaseRef.ts`). Rows with no `label` field
    mean a server older than 0.4: the CLI refuses with "this server is too old for
    labels; run `torq deploy`" and never falls back to another row. A label below
    the lowest of 100 rows is "not among the newest 100 releases; pass the
    release id"; any other miss is "no release v13 on ios/production". An id is
    passed through without a lookup.
*   `torq binaries register <artifact> [--dry-run] [--json]` and `torq binaries
    unregister --platform ios|android --version <v> [--framework-id <id>]`: record
    a store build before any device launches it, or remove one no device has
    launched. `register` reads the `.ipa`, `.app`, `.apk` or `.aab`, builds the
    bundle again from the checkout and accepts the build only when its embedded
    bundle is byte-equal, which proves the framework id; then it posts to the
    console. The steps, the output and the refusals are in
    [binary-registration.md](binary-registration.md), "The two commands, step by step".
*   `torq releases [--platform] [--channel] [--limit 20]`: a table of label
    (`v13`, empty when the server sends none), id, platform, created, rollout,
    state (live, paused or stopped, then `, critical` when the manifest says so),
    message.
*   `torq rollout <releaseId|vN> [--platform] [--channel] (--percent <n> |
    --pause | --unpause | --stop | --resume)`: `--pause` and `--unpause` send
    `paused`; `--stop` and `--resume` keep their meaning, and `--resume`
    re-enables a stopped release.
*   `torq rollback --platform <p> [--channel <c>] [--to <releaseId|vN> | --embedded]`:
    *   With no flag, disables the newest enabled release for the channel and
        platform (`PATCH` with `enabled: false`), so devices fall to the next
        eligible release, or to the embedded bundle if there is none.
    *   `--to` calls the admin rollback with `to`, the release id (a label is
        resolved first).
    *   `--embedded` calls the admin rollback without `to`, which disables every
        release on the channel and platform.
*   `torq insights [--platform] [--channel] [--days 14] [--release <id|vN>]`: one
    table per release, headed `ios v13 <id>` from the rows' `label` (the id alone
    when it is null: the embedded bundle, or a server older than 0.4), with
    columns day, downloaded, applied, active, failed, js_error, and a
    failure-reason summary. `--release v13` needs one `--platform`; it takes the
    id from the rows already loaded, so it is not limited to the newest 100
    releases, and when no row in the window has that label (a release with no
    events yet) it asks the releases list. `--fail-if` results are headed the
    same way, and `--json` gate results gain `label` (null when unknown). A release that has `answer_rejected` events also gets
    a `rejected reasons` column, beside the failure reasons. Over the window it also prints, per release:
    *   **failure rate** = failed (excluding reason `incompatible`) / (applied +
        failed excluding `incompatible`). The `incompatible` count is shown on a
        separate line.
    *   **not yet run (approx.)** = max(0, cumulative downloaded - cumulative
        applied - cumulative failed with reasons `not_marked`, `hook_miss`,
        `js_error`). A download cleared by a rollback, by `resetToEmbedded` or by
        a newer release is not subtracted, so this is an upper bound.
    *   **adoption %** from the latest complete UTC day: active(release) / the
        sum of active over every release id plus
        `embedded:<app>:<platform>:<channel>` on that day.
    *   Summed `active` across days is labelled "device-days", never "users".
    *   A warning when `not_marked` >= 5 and `failed` with reason `js_error` is
        0: "Many launches ended before the 5 s health check with no JavaScript
        error caught. Either the update crashes early (a top-level module error,
        an evaluate error, a native crash) or TorqProvider isn't running. Check
        hook_not_run and test the release on a device before raising the
        rollout." It shows `hook_not_run` on embedded next to it, since that
        event is the real signal for a broken integration.

    `--json` includes the same derived fields.
*   Calls to the server send the first credential found: `TORQ_TOKEN`, then
    `.torq/token` (a personal or service token, which `torq login` writes), then
    the admin token (`TORQ_ADMIN_TOKEN`, then `.torq/admin-token`). `torq deploy`,
    `torq console claim` and `torq console recover` use the admin token alone.
    Publish reads `TORQ_PRIVATE_KEY` or `.torq/private-key.pem`. If the primary key is lost,
    set `TORQ_PRIVATE_KEY` to the backup key (no new flag) and ship the next
    binary with a fresh backup key.

### Documentation site

`apps/docs`: Next.js with fumadocs, the same stack as NitroUI's own docs site,
statically exported and served at https://torq.vestapowered.in by an assets-only
Worker (it was GitHub Pages under `/torq`, which now redirects there). Pages, in the
order `content/docs/meta.json` lists them: getting started (`index.mdx`), client
setup, publishing, framework pin, rollouts and rollbacks, insights, console,
checks and notifications, feedback, self-hosting and costs, self-hosting on
Docker, how it works, CLI reference, limitations. Every page
footer says Torq is not affiliated with Margelo. Visual tokens live in the docs
app's theme file. The pages must also say:

*   **Client setup**: an error boundary inside `TorqProvider` hides render errors
    from Torq, so call `Torq.reportError(error)` in its `componentDidCatch` or
    `onError`. Report only errors that mean the bundle is broken, not
    recoverable ones such as network or data errors, because a failed update is
    never retried. Declare `TorqActivity` in a single Android process.
*   **Client setup and self-hosting**: every binary's `PublicKeys` /
    `dev.torq.PUBLIC_KEYS` must contain the signing keyId that `torq doctor`
    prints; a mismatch shows up as reason `signature` in `torq insights`. Move
    the backup private key offline. Rotation: ship a binary with the old and new
    key, then sign with the new one. The backup key helps only against key loss,
    not a leak: a leaked key stays trusted until a binary without it ships.
*   **Publishing**: a fix published while a store build is in review must be
    republished after that build ships, because releases created before a binary
    version's first launch (at or below its `min_seq`) are not offered to it. A
    hotfix for an older store version published after a newer build's first
    launch still reaches the newer build if both share a framework id, so use one
    channel per maintained store version, or disable old-line releases. Reusing a
    version/build pair in ad-hoc builds defeats the guard. `binaryVersion` is
    unauthenticated, so someone could pre-register a future version with a low
    `min_seq`; the docs show how to delete that `binaries` row. Deleting the row
    also answers `rollBackToEmbedded` to that version's devices running an update
    on their next launch.
*   **Rollouts and rollbacks**: manual rollbacks and automatic device rollbacks
    can run older code on data a newer update migrated. Prefer fixing forward
    (Expo's error-recovery guidance says the same).
*   **Insights**: one paragraph per metric saying what it can and cannot tell
    you. Counts are lower bounds: a device that crashes and is never reopened
    never reports. Events can be counted twice when a response is lost and the
    device resends.
*   **Limitations**: store-policy positioning for downloaded code (Apple
    guidelines 2.5.2 and 4.7).

### Feedback

App users can send feedback from inside the app: a message, an optional email
address and an optional screenshot. The team reads and triages it in the Torq
Console and can reply, and the app can show the replies. It is off for each
project until an owner turns it on, and it is stored only on the developer's own
server, with a retention period and an "Erase this install" control. It does not
collect crash reports or stack traces, and it changes nothing about how updates
are checked, run or rolled back. The routes, limits, data model and screens are
designed in [dashboard.md](dashboard.md) (Feedback, Rate limits and Personal
data).

## Alternatives Considered

### Alternative A: Adopt the Expo Updates protocol

*   **Pros**: a documented spec with existing self-hosted servers.
*   **Cons**: multipart responses, X.509 signing and an asset model built for
    React Native.
*   **Reason for Rejection**: its asset model does not apply to NitroUI, whose
    assets are native resources, and its signing adds client code with no
    benefit here.

### Alternative B: Reuse hot-updater's server

*   **Pros**: MIT, has a Cloudflare plugin, rollouts and rollback.
*   **Cons**: coupled to React Native; its license adds a "Powered by" notice
    for hosted use.
*   **Reason for Rejection**: Torq needs 5 public routes and 7 admin routes; writing
    them costs less than adapting a React Native server.

### Alternative C: Wait for an upstream NitroUI hook

*   **Pros**: no reliance on `DevLoader` or the Android call order; Android load
    errors become catchable.
*   **Cons**: depends on Margelo's review, with no existing relationship.
*   **Reason for Rejection**: it would block the first release on a third party.
    The proposal is written (`docs/upstream/nitro-ui-bundle-hooks.md`) and can
    replace the workaround later. Amended 2026-12-18: NitroUI 0.7.0 has
    `OTABundleProvider`, and `nitro-ui-torq` uses it (peer range `>=0.7.0 <0.8.0`).

### Alternative D: Android `ResourcesLoader` overlay

*   **Pros**: uses only public Android API, no call-order dependence.
*   **Cons**: API 30 and later only (NitroUI supports API 26); untested whether
    `AssetManager.open` consults the loader under AppCompat.
*   **Reason for Rejection**: does not cover API 26-29 and is unverified.

### Alternative E: Copy NitroUI's split into Torq

Amended by [error-reports.md](error-reports.md): map capture redirects one import and copies nothing. The redirect
swaps the text of the split's one Rolldown import for a wrapper that records chunks and asks Rolldown for hidden
source maps; the split's own code, its options and its output are unchanged (a byte-parity test checks the app
string with capture on).

*   **Pros**: lets Torq add bundler plugins, needed for shipping new assets.
*   **Cons**: drifts from NitroUI's code; needs pinning and a drift test.
*   **Reason for Rejection**: the first version adds no plugins, so importing
    NitroUI's installed `splitStaticFramework` gives the same output with no
    drift.

### Alternative F: Public `bundleStaticFramework` only

*   **Pros**: a public, exported function.
*   **Cons**: no way to add the `__torqUpdateId` line, and no access to the app
    code for the requirement scan.
*   **Reason for Rejection**: Torq needs the app code before compilation.

### Alternative G: Full native-module fingerprint

Amended by [react-native.md](react-native.md): adopted for React Native through `@expo/fingerprint`.

*   **Pros**: catches a changed native method with an unchanged class name.
*   **Cons**: both sides must list every member of every class identically.
*   **Reason for Rejection**: framework id plus class presence covers NitroUI
    upgrades and added native modules. Rejected for NitroUI, and adopted for
    React Native through `@expo/fingerprint` (react-native.md), where no
    framework code exists to hash.

### Alternative H: A developer-declared runtime version string

*   **Pros**: simple and familiar from EAS.
*   **Cons**: a human can forget to bump it, and a wrong value makes devices
    load bytecode that throws at startup.
*   **Reason for Rejection**: the framework id is computed, so it cannot be
    forgotten.

### Alternative I: Client-side release selection from a cacheable catalog

*   **Pros**: the check can be cached at the edge.
*   **Cons**: events would need a second request, and rollout logic would live
    in Swift, Kotlin or JavaScript on every device.
*   **Reason for Rejection**: one request per launch with server-side selection
    costs less and keeps rollout logic in one place.

### Alternative J: Attempt limit of 2

*   **Pros**: survives one unrelated OS kill.
*   **Cons**: a crashing update crashes twice.
*   **Reason for Rejection**: one failed launch is the documented promise.

### Alternative K: Workers Analytics Engine for events

*   **Pros**: built for event volume.
*   **Cons**: reading needs a separate API token and the SQL API; data expires
    after 3 months.
*   **Reason for Rejection**: with daily `active` events, D1 counters fit the
    free tier and keep history.

### Alternative L: Ideas from other OTA systems not adopted

Amended by [error-reports.md](error-reports.md): numeric frames are accepted; uploading error text stays rejected.

Amended by [update-assets.md](update-assets.md): asset dedup is adopted at the file level; the SQLite store and
file-level diffs stay rejected.

The prior-art audit (`.egm/research/prior-art-audit.md`) looked at EAS Update,
hot-updater, CodePush, Pushy, Shorebird and Capgo. These ideas were rejected:

*   Cacheable release catalog with device-side selection (hot-updater): events
    need a second request and selection logic would be written three times.
    Alternative I stands.
*   Channel and branch indirection (EAS): the channel is in the signed manifest;
    `torq promote` (Future Improvements) covers promotion more cheaply.
*   POSIX signal handler for crash markers: the persisted attempts counter
    already covers crashes, hangs and kills, and cannot clash with crash
    reporters.
*   SQLite store and file-level diffs (Expo, CodePush): Torq ships one bytecode
    file, and file diffs saved nothing for CodePush. Asset dedup is adopted at the
    file level, for assets (update-assets.md); the SQLite store and diffs stay
    rejected.
*   Signing `rollBackToEmbedded`, or a monotonic `createdAt` on the device: the
    Worker holds no private key, and the effect is denial of service only.
    Documented in Risks instead; signed directives are in Future Improvements.
*   A server event-id dedup table: 1 extra write per launch hurts the 100,000
    writes budget. Accept a small overcount and document it.
*   Sharded counters, HLL unique users, per-device rows: they multiply D1 writes
    and break "the install id is not stored".
*   Uploading error text (`Expo-Fatal-Error`): error text may hold personal data, so it stays rejected. Numeric frames
    are accepted: up to eight bytecode offsets in the reason of an event the device already queues, with no new
    request and no text (error-reports.md, E11 and E12).
*   Runtime override of the server URL or channel: config lives in the signed
    binary; Expo itself gates this.
*   Blocking launch wait and `WIFI_ONLY`: Torq's check runs in JavaScript after
    start, and bytecode is small.
*   Per-isolate cache of the releases query: D1 reads are not the limit, and a
    cache delays rollbacks.
*   Basis-point rollout buckets or 1,000 cohorts: 1% steps are enough, and Torq
    already salts per release.

### Alternative M: How to keep the framework id stable

*   **A. Do nothing.** Pros: no extra code in the binary. Cons: 6 of 14 realistic
    app-only changes (new React or NitroUI exports, the React Compiler toggle)
    needed a store build in the measurement. Reason for rejection: that is the
    most common reason an OTA fix would be refused.
*   **B. A hand-written `nitro-ui-torq/framework-pin` with namespace imports.**
    Pros: no generator, nothing to regenerate. Cons: measured, 13 of 14: a
    namespace import does not stop a later named import (`TextInput`) from
    adding an export to the framework chunk's boundary, and it would have to
    name subpaths that differ by version. Reason for rejection: incomplete.
*   **C. A generated pin (chosen).** Pros: 14 of 14, version-aware, the same
    mechanism NitroUI uses. Cons: about 4.5% more framework code (about
    0.15 to 0.18 MB per binary, 2.4 KB per update), one store build to adopt it,
    regeneration on upgrades, and reliance on the bundler keeping its
    tree-shaking and chunk-export behaviour. Both costs are documented, and
    `--no-pin` opts out.
*   **D. An upstream "full framework" release option.** Pros: no generated file,
    no unused code the app has to import, and the right fix. Cons: needs
    NitroUI. Proposed in `docs/upstream/nitro-ui-bundle-hooks.md`; the pin stays
    until it ships.

## Risks & Mitigations

Amended by [binary-registration.md](binary-registration.md): the `binaryVersion` row, the store-review row and the
framework pin row.

Amended by [react-native.md](react-native.md): the row on iOS background launches gains the React Native rule.

Amended by [ship.md](ship.md): the store-credentials row.

Amended by [simulators.md](simulators.md): the sim-build row.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| App changes or upgrades alter the framework id. Without the pin, 6 of 14 realistic app-only changes did (a newly imported React or NitroUI export, turning the React Compiler off). With the pin, 0 of 14 did; what remains is a React or NitroUI upgrade, a changed lockfile layout or a moved `node_modules`. | Those fixes need a store build. | `torq init` pins by default; `torq publish` refuses with the id and the reason; `torq doctor` warns when the pin is missing or stale; docs explain what changes the id and the pin's cost (about 0.15 to 0.18 MB more framework code in a 22 MB binary, 2.4 KB more per update). The e2e run measures both columns. |
| The framework pin keeps unused React and NitroUI code in every binary, and a new NitroUI version can add exports the pin does not name. | A larger binary; an upgrade the pin missed moves the id again. | The cost is measured and documented; `--no-pin` opts out; `torq doctor` flags a stale pin by version, and `torq publish` still refuses an id that no device reported and no build registered for the channel carries. An upstream "full framework" option would remove the pin (`docs/upstream/nitro-ui-bundle-hooks.md`). |
| The iOS bundler working directory differs from Xcode's. | Every iOS update gets the wrong id and is never offered. | The CLI uses the Xcode project's directory; `torq doctor` compares with device-reported ids; the verification plan builds a Release app and compares. |
| NitroUI changes the Android call order or `DevLoader`. | Updates stop applying (Android) or Torq stops compiling (iOS). | Supported-version check in the CLI; `hook_miss` and `hook_not_run` reporting; upstream proposal. |
| More than 20 enabled releases exist for one framework id. | The oldest ones are never served. | The launch query reads only the 20 newest enabled releases, which keeps D1 reads bounded; docs tell developers to disable old releases; `torq rollback --to <id>` makes that release the newest enabled one. |
| Anyone can call `/v1/launch`. | Fake insight counts; the free tier's daily limit can be used up, which pauses update checks until 00:00 UTC. | Events are aggregated and only accepted for real releases; a launch adds at most `launchNewBinaries` new builds (1,000) and `launchNewEmbeddedRows` new embedded count rows (5,000) a UTC day, existing rows keep counting (hardening-0.5.md, 3); devices keep working without the server; docs explain the Workers rate-limiting binding. |
| Admin token or server compromised. | An attacker can serve any older release signed by the developer for the same app, platform, channel and framework id, or disable releases. They cannot run unsigned code. | Signature check on device; token is 256-bit random; docs explain rotation with `wrangler secret put`. |
| The server key leaks (protocol v2). | Someone with the key and a network position can steer chosen devices among the developer's signed releases, or roll them back, without a trace on the server. They cannot run unsigned code. | `torq keys rotate-server`, then `torq keys certify` in each other app's repo. Each device refuses the old statement from its first answer under the new one, and new builds refuse it from the start (`MinStatementSeq`). |
| Someone feeds the CLI a server key or a `seq`: a network attacker on the developer's or CI's path, or a compromised Cloudflare account. | If the CLI signed what it was fed, the attacker would hold a release-key statement for their own key. | The CLI signs only the key in `.torq/server-key.pub`, with a `seq` from its own clock and `torq.json`. `publish` never signs. Health and the stored statements are only compared. |
| The developer's clock is far ahead when they sign a statement. | That statement's `seq` would outrank later honest statements until the clock catches up. | The server refuses a `seq` more than a day ahead of its own clock. |
| The server cannot sign for an app's binaries: an older CLI redeploys v1 Workers, a key secret is deleted, or `.env` is lost. | That app's binaries with signed answers ignore every answer, so no updates and no rollbacks reach them. | `doctor` and `publish` refuse. `deploy` never replaces a key. The `server_keys` check alerts per app. A full downgrade to v1 Workers cannot alert; the next `publish` refuses. |
| A statement certified for another deployment, such as a test server, is used against production devices. | Whoever holds the test server's key could forge production answers. | The statement names its server origin, and the device compares it with its native config's `Server`. |
| A release key leaks. | It can also certify a server key, but whoever holds it can already sign releases. | As for a leaked signing key: the backup release key and a store build. |
| Someone with the admin token uploads a statement with a bad signature. | That app's devices reject every answer. | The admin token can already stop every release. Uploads are audited. `torq keys certify` repairs it, and the devices' `bad_statement` events show the cause. |
| Someone on the network path forges a refusal or strips the signatures. | A forged 400 would drop the queued events, `answer_rejected` among them. | The 400 is signed too, and an unverified answer is ignored whole. Events stay queued, up to the 200-event cap. |
| The server counts events again under tampering. | The device rejects the altered answer and resends its events, so `stats` read high while the attack lasts. | Replaying a raw request to the unauthenticated endpoint can already do this. When the server knows the device will reject its answer, it records nothing. |
| A proxy changes the response body. | Every answer is rejected as `bad_signature`. | Rejection keeps the device on its bundle. `answer_rejected` arrives from a clean network, and the docs name the cause. |
| The server's private keys sit in plain `.env` on Docker. | Anyone who can read the host's files can take them. | Mode 600, never baked into the image, and documented beside the admin token, which is held the same way. |
| Unauthenticated launch calls now cost signing CPU. | More CPU per abusive request. | About 30 µs per signature. The unauthenticated-launch row above covers the rest. |
| Signing key lost or leaked. | Lost: no more updates until a new binary ships. Leaked: attacker can sign updates. | Every binary trusts a primary and an offline backup key; losing one key does not stop updates. A leaked key stays trusted until a binary without it ships. Docs explain rotation and keeping the key in CI secrets. |
| A release published for an older store version reaches a newer build with the same framework id, or a fix published during store review is withheld from the new build. | The `min_seq` rule only orders releases against a build. A hotfix for 1.0 published after 1.1's first launch still reaches 1.1 devices; a fix published before 1.1's first launch (at or below its `min_seq`) never does. | Docs: one channel per maintained store version, or disable old-line releases. A build registered with `torq binaries register` before the fix is published gets it from its first launch ([binary-registration.md](binary-registration.md)); for a build nobody registered, republish the fix after the build in review ships. |
| `binaryVersion` is unauthenticated. | Someone could pre-register a future version with a low `min_seq`, which weakens the guard for that version. Only older, still signed code can run. A registration takes its floor the same way a first launch does, but needs a releaser credential. | Docs show how to delete the `binaries` row, and `torq binaries unregister` removes a registered build no device has launched. |
| An iOS app with background modes (silent push, BGTask, background URLSession) is launched in the background, suspended, then killed before any scene connects. | A good update is rolled back with `not_marked`. | Documented. One failed launch is preferred to a crash loop, so `beginLaunch()` still counts the attempt before any JavaScript runs. React Native apps do not count such a launch as an attempt, and its errors are reported but never fail the update (react-native.md R9). NitroUI apps still count it. |
| Events can be counted twice. | If the D1 batch commits but the response never reaches the device, the device resends and the stats upserts do not dedup by event id. Counts read slightly high. | Documented in the insights docs; deduplication by event id is under Future Improvements. |
| Devices that crash and are never reopened never report. | Failure rates read low. | Documented in the insights docs: counts are lower bounds. |
| App Store and Play policies on downloaded code. | Store rejection. | Updates contain only JavaScript bytecode run by the app's own engine, the same model as EAS Update; docs link the relevant guideline sections (Apple 2.5.2 and 4.7). |
| R2 must be enabled in the Cloudflare dashboard. | `torq deploy` fails. | `deploy` detects the error and prints the fix. |
| Store credentials (iOS certificate and profiles, Android upload keystore, App Store Connect and Play keys) leak. | Whoever holds them can sign and upload a store build, including one that trusts their own update keys, to testers. | They stay on the machine that builds ([ship.md](ship.md)): no Torq command sends one to the Torq server, prints it, logs it or puts it in `--json` output; child processes run without Torq's own secrets. `torq credentials export --ci` writes only to a pipe or file. A server compromise therefore cannot reach them. |
| A sim build (simulators.md) reaches users. | Its users get no updates: it asks only `127.0.0.1` for them. | `torq binaries register`, `torq submit upload` and `torq build` refuse a build with `dev.torq.SIM`. |

## Non-Functional Requirements

Amended by [error-reports.md](error-reports.md): "Security" gains what error reports store.

Amended by [notifications.md](notifications.md): on a Docker server with notifications on, "Security" no longer says
the install id is not stored. The server then stores per registered install a device token, the install id, a hash of
its install secret, its SDK version, locale and time zone, and the updates that failed on it. Once the app identifies a
user, it also stores the team's user id, the properties the team sends, preferences, inbox messages and message
history (owner approval 1). A deployment that does not run notifications keeps the rule as written.

*   **Security**: see Native verification and Risks. The server uses the random
    install id only to compute rollout membership and does not store it. It
    stores framework ids and daily counters. Release data holds no user ids,
    IP addresses or device models. Feedback, when the developer turns it on,
    stores what the app user sends, including the device model (see Feedback).
    Error groups store up to eight bytecode offsets per error, as numbers, with
    counts and days per release: no message, name, file name, install id or
    user data, and the client IP is used by the rate limiter only
    ([error-reports.md](error-reports.md), "Privacy").
*   **Availability**: network errors, server errors and Cloudflare limits never
    block launch.
*   **Cost**: see Cost model.
*   **Rollback**: the device rolls back after one unhealthy launch; a developer
    rolls back with one command.

## Additional Resources

*   `.egm/research/prior-art-audit.md`: the prior-art audit behind v4 (EAS Update,
    hot-updater, CodePush, Pushy, Shorebird, Capgo), with each verified
    recommendation and evidence.
*   `.egm/research/nitro-ui-map.md`, `.egm/research/publish-and-runtime-version.md`,
    `.egm/research/native-client.md`, `.egm/research/server-protocol-costs.md`.
*   NitroUI source ([margelo/nitro-ui](https://github.com/margelo/nitro-ui)),
    checked against the published 0.3.0 packages.

## Future Improvements

Amended by [binary-registration.md](binary-registration.md): `torq binaries register` is done.

Amended by [error-reports.md](error-reports.md): "Source maps and symbolicated errors" is done.

Amended by [react-native.md](react-native.md): "React Native support in Torq 0.3" is done, built in `react-native-torq`
and the shared device code (`torq-native-core`); the device proof is run by hand (react-native.md, section 12).

Amended by [update-assets.md](update-assets.md): "Ship new images and fonts in updates" is done, except NitroUI images.

See also [labels-check-reports.md](labels-check-reports.md), which adds `torq binaries register` to close `--check`'s first-release gap.

*   Ship new images and fonts in updates (`ImageLoader` with `ArrayBuffer`
    sources, `Fonts.registerFont`); needs a bundler plugin and therefore a copy
    of the split. Done in update-assets.md, except NitroUI images.
*   Source maps and symbolicated errors. Done in error-reports.md: maps are stored per release, and error groups
    count where updates threw.
*   Automatic server-side rollback when a release's failure rate passes a
    threshold; an opt-in automatic pause is in [dashboard.md](dashboard.md).
*   `pendingUpdateId` in `useTorq()`: replaced by `pendingUpdate` and the rest of
    the update state in [update-control.md](update-control.md). `lastFailure` is
    dropped: rollbacks already show in `torq insights` by reason.
*   Deduplicating events by event id, if the overcount from retries matters.
*   From protocol v2 ([protocol-v2.md](protocol-v2.md)): React Native support in
    Torq 0.3, using the `framework` field; signing feedback replies; and, before
    2038, a wider statement `seq`.
*   Ideas from the prior-art audit to consider later, each with the system that
    does it:
    *   Android `ApplicationExitInfo` (API 30+) to refine `not_marked`, with
        reasons `crash_native` and `anr` (Capgo).
    *   One delayed retry for `not_marked` only, after 24 h; decide from real
        rates, because it weakens "never retries" (CodePush, hot-updater).
    *   Recovery for a confirmed update that crashes at start: a native
        crash-loop breaker or a native launch request (Shorebird, Pushy,
        hot-updater).
    *   Automatic pause when the failure rate's Wilson lower bound passes a
        threshold, plus `torq gate` for CI (Capgo, Expo).
    *   Time-based rollout ramp columns (Sparkle).
    *   Refuse overlapping partial rollouts on one key unless `--force` (EAS,
        code-push-server).
    *   Native `checkManifest()` before download (Shorebird, Capgo).
    *   `torq binaries register` from CI for the exact build time (EAS): done in
        [binary-registration.md](binary-registration.md).
    *   Bundles from a custom-domain R2 bucket, optionally gzip (Cloudflare R2
        public buckets).
    *   Hermes-aware byte patches built by the CLI (Pushy, EAS bundle diffing).
    *   `torq promote` and group labels (EAS update groups).
    *   Apply a pending update on resume after a background threshold
        (CodePush).
    *   Diagnostic events (`state_reset`, `install_id_regenerated`) and a debug
        reason in the launch answer (Shorebird, Expo).
    *   `stageUpdate` verification off the main thread as an async Nitro method
        (hot-updater ANR reports).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Bun workspace monorepo. All TypeScript packages use `strict: true`.
`torq-protocol` and the device Worker have no runtime dependencies; the console
Worker may depend on the auth library. `torq-cli`
bundles `torq-protocol` at build time, finds `nitro-ui-bundler` and
`nitro-hermes` in the app's install (see Publish pipeline step 2), and runs
`wrangler@4.170.0` with `bunx`. The work is split into phases; each phase ends
with a command that must pass.

### Phase 1: Workspace and protocol

Exit: `bun install && bun run typecheck && bun test packages/torq-protocol`.

#### 1. `package.json` (Create)

Root: `private: true`, workspaces `packages/*` and `apps/*` (since then also
`e2e`), scripts
`typecheck` (`tsc -b`), `test` (each package's tests), `build` (server then CLI
then docs).

#### 2. `tsconfig.base.json`, `tsconfig.json` (Create)

Strict, `module: esnext`, `moduleResolution: bundler`, `target: es2022`,
`types: ["bun-types"]` where needed; root `tsconfig.json` starts with an empty `references` list. Each package's
item below adds its own reference, in the phase that creates the package, so
`tsc -b` passes at the end of every phase.

#### 3. `LICENSE`, `.gitignore` (Create); `README.md` (Modify)

MIT license, copyright Chakravarthi Chintapatla. `.gitignore`: `node_modules`,
`.torq/`, `dist/`, `.next/`, `out/`, `.wrangler/`. README: what Torq is, the
setup steps from CUJ 1, links to the docs, `assets/logo.svg`, and "Torq is not
affiliated with Margelo or NitroUI."

#### 4. `.github/workflows/ci.yml` (Create)

On push and pull request. The workflow now has ten jobs. `.github/workflows/ci.yml`
has the exact steps:

*   `linux`: `bun run format:check`, `bun run lint`, `bun run typecheck`,
    `bun run test`, and the device Worker's size check (`bun run --cwd
    packages/torq-server size`).
*   `e2e`: `bun run e2e` with the device and console Workers under `wrangler dev
    --local`, using synthetic releases, so it needs no app, phone or Cloudflare
    account.
*   `changes`: a path filter that decides whether the console jobs run. A change
    to none of the console's inputs (`packages/torq-dashboard`,
    `packages/torq-server`, `packages/torq-protocol`, `packages/nitro-ui-torq`,
    two files of the CLI, `e2e/lib`, `bun.lock`, the root `package.json` and
    tsconfig files, and `ci.yml`) skips both console jobs.
*   `console`: in the pinned Playwright container, the dashboard's tests, its
    build and its size budget (`bun run --cwd packages/torq-dashboard test`,
    `build`, `budget`). The browser tests are in `console-e2e`.
*   `console-e2e`: the same container, split into six shards with Playwright's
    `--shard`. The shards run the browser tests with `--update-snapshots none`, so a
    screen that has no committed baseline fails the run. Each shard uploads its
    screenshots as `console-screenshots-N`.
*   `bun-target`: the server's tests on the Bun target (`test:bun-target`), then
    `bun run e2e --target docker`, with no container.
*   `docker`: builds the server image, writes the compose folder with `torq init
    --target docker` and `torq deploy`, starts it with `docker compose up`, and
    requests `/v1/health` over HTTPS through Caddy's own certificate authority.
    An admin route must answer 401 with no token, and succeed with the token from
    `.env`.
*   `pack-smoke`: `bun run smoke:pack` packs `torq-cli` and `nitro-ui-torq`,
    installs them into a fresh app, and runs `typecheck`, `torq init`, `doctor`,
    `publish --dry-run` and `nitro-ui prepare`. It uploads the tarballs and logs.
*   `macos` (added in Phase 4, item 29): a macOS runner with Java 17 runs
    `swift test --package-path packages/nitro-ui-torq/tests/swift` and
    `./gradlew test` in `packages/nitro-ui-torq/tests/kotlin`. `swift test` with
    CryptoKit needs macOS.
*   `native`: when `changes` sees a change to the native module (its `ios`,
    `android` and `nitrogen` folders, `nitro.json`, `Package.swift`, its
    `package.json`), the pack scripts or `ci.yml`,
    a Linux runner with Java 17 runs `bun run smoke:pack -- --native android`.
    That does the client setup of `client-setup.mdx` in the packed app and
    builds it in Release, so the files only an app compiles (`HybridTorq` and
    its neighbours) are compiled before a release. It uploads its logs as
    `native-android`. The iOS build (`--native ios`) needs Xcode 27, which
    GitHub's macOS images do not have yet, so it is step 5b of `RELEASING.md`
    on a Mac until they do.

`.github/workflows/docs.yml` is a second workflow. It builds the docs site
(`apps/docs`, a static export) on pull requests and on pushes to `main`. Only a
push to `main` deploys the build to the site's Worker (and the old Pages address's
redirect), so a pull request's build never holds the Cloudflare or Pages token.

#### 5. `packages/torq-protocol/package.json`, `tsconfig.json` (Create)

Name `torq-protocol`, `private: true`, `exports: { ".": "./src/index.ts" }`. Adds its
reference to the root `tsconfig.json`.

#### 6. `packages/torq-protocol/src/manifest.ts` (Create)

`Manifest` type; `canonicalJson(value)`; `parseManifest(text): Manifest` that
validates every field against the rules in "Bundle format" and throws
`ManifestError`; `sha256Hex(bytes)` with WebCrypto.

#### 7. `packages/torq-protocol/src/signing.ts` (Create)

`generateKeyPair(): Promise<{ privatePem, publicSpkiBase64, keyId }>`,
`signManifest(text, privatePem): Promise<string>`,
`verifyManifest(text, signature, publicSpkiBase64): Promise<boolean>`,
`keyIdOf(spkiBytes)`. WebCrypto only.

#### 8. `packages/torq-protocol/src/rollout.ts` (Create)

`inRollout(installId, releaseId, percent): Promise<boolean>` as in "Choosing the
response".

#### 9. `packages/torq-protocol/src/api.ts`, `src/index.ts` (Create)

Types for every request and response in "Server", the event and reason string
unions, `validateLaunchRequest(body): LaunchRequest` with the limits in "Public
endpoints" (strings at most 128 chars unless stated), and the error codes.

#### 10. `packages/torq-protocol/test/*.test.ts` (Create)

Canonical JSON is independent of key insertion order and leaves out empty
optional fields; sign then verify succeeds; a one-byte change to the manifest
fails; `inRollout` returns the same result for the same inputs, never removes a
device when the percent rises, and puts 8-12% of 10,000 random ids in a 10%
rollout; validation rejects each bad field.

#### 11. `packages/torq-protocol/test/vectors/signing.json` (Create)

Generated by a script in the same folder (`generate-vectors.ts`): 20 cases of
{ publicSpkiBase64, manifest, signature }, including signatures whose r or s
starts with 0x00 or has its high bit set, plus 3 invalid cases. Used by the
Swift and Kotlin tests in Phase 4.

### Phase 2: Server

Exit: `bun run --cwd packages/torq-server test && bun run --cwd
packages/torq-server build`.

#### 12. `packages/torq-server/package.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.test.jsonc` (Create)

Name `torq-server`, `private: true`. Dev dependencies: `vitest@3`,
`@cloudflare/vitest-pool-workers@0.23.0`, `wrangler@4.170.0`,
`@cloudflare/workers-types`. Tests run inside workerd with a local D1 (the real
migration applied) and a local R2, so they exercise the real SQL. Adds its
reference to the root `tsconfig.json`. Since then: the server pins
`vitest@4.1.12`, its tests also run on the Bun target (`test:bun-target`), and it depends on
`@simplewebauthn/server` for the console's passkey sign-in (the device Worker
does not load it).

#### 13. `packages/torq-server/src/index.ts` (Create)

`export default { fetch }`; routes by method and path; returns the error shape
from "Admin endpoints".

#### 14. `packages/torq-server/src/launch.ts`, `bundles.ts`, `admin.ts`, `auth.ts` (Create)

The behavior in "Server". Handlers use `env.DB` (D1) and `env.BUNDLES` (R2)
directly. `version` for `/v1/health` comes from a build-time define.

#### 15. `packages/torq-server/migrations/0001_init.sql` (Create)

The DDL in "D1 schema".

#### 16. `packages/torq-server/build.ts` (Create)

`Bun.build` of `src/index.ts` to `dist/worker.js` (ESM, one file, minified),
defining the version.

#### 17. `packages/torq-server/test/*.test.ts` (Create)

Each row of the decision table; a device whose `currentUpdateId` is a staged
release that was then disabled gets `none` or `rollBackToEmbedded` as the table
says; a framework id with 25 enabled releases is served from the newest 20 only;
a device with another framework id gets
`none`; ids in `failedUpdateIds` are skipped; 10% rollout over 1,000 install ids
gives 70-130 devices; rollback with and without `to`; a `hook_not_run` event is accepted and counted; `--stop` makes devices on
that release get `rollBackToEmbedded`; rollout decrease is 409; bad token is
401; hash and size mismatches are 400; a launch with 40 distinct events
succeeds and the counts in insights equal the events posted; events for an
unknown release are dropped; embedded events go to the synthetic id.

*   A launch with one malformed event and one unknown event type among valid
    ones returns 200 with the right action, counts only the valid events, and
    reports `eventsAccepted: true`. A body with more than 40 events keeps the
    first 40 and is not a 400. A bad top-level field is a 400.
*   A binary version never seen gets `none` on its first launch and is recorded;
    a release with `seq` at or below its `min_seq` is not offered to it, and one
    published after is. `min_seq` is the global newest `seq` at first sight.
*   With 25 enabled releases for one framework id and a known binary version, the
    launch target query's `meta.rows_read` is at most about 21 (the workerd test
    measures 21), and for an unknown binary version it is small. The bound holds
    with the 5 newest releases paused, and `EXPLAIN QUERY PLAN` shows the first
    read searching `releases_target_v2` with no temporary sort.
*   A paused release is not offered to a new device, and a device whose
    `currentUpdateId` is that release keeps it (`none`); a newer live release
    reaches both. Each row of the state and action tables (raise, pause,
    unpause, stop, re-enable, roll back to a release) is a test, including the
    409 for pausing a stopped release and a combined body that is refused whole.

### Phase 3: CLI

Exit: `bun run --cwd packages/torq-cli test && bun run --cwd packages/torq-cli
build`.

#### 18. `packages/torq-cli/package.json`, `tsconfig.json`, `build.ts` (Create)

Name `torq-cli`, `bin: { "torq": "dist/bin.js" }`, files `dist/`. `build.ts`
bundles `src/bin.ts` (with `torq-protocol`) for the Bun target, and copies
`../torq-server/dist/worker.js` and `../torq-server/migrations/` into
`dist/server/` (since then also `console.js` and `assets/`). Adds its
reference to the root `tsconfig.json`.

#### 19. `packages/torq-cli/src/bin.ts`, `args.ts`, `config.ts`, `api.ts` (Create)

Entry with `node:util` `parseArgs`, per-command `--help`, exit code 1 with one
line on errors. `config.ts` reads and writes `torq.json`, finds the app root
(nearest folder with `app.json`), and reads secrets. `api.ts` wraps the admin
endpoints.

#### 20. `packages/torq-cli/src/commands/{init,deploy,publish,releases,rollout,rollback,insights}.ts` (Create)

As in "CLI". `doctor` maps to `publish --dry-run` in `bin.ts`.

#### 21. `packages/torq-cli/src/bundle/{resolve,split-child,build,scan,hermes}.ts` (Create)

Publish pipeline steps 2 to 8. `split-child.ts` is the script run in the child
process.

#### 22. `packages/torq-cli/test/*.test.ts` (Create)

Argument parsing; `rollback` with no flag sends `PATCH enabled: false` for the
newest enabled release, `--to` calls the admin rollback with `to`, and
`--embedded` calls it without `to`; `init` writes the expected files; `scan` finds classes and
assets and excludes framework classes; framework-id extraction on a sample of
NitroUI's app wrapper; publish against a stub admin server with a fake bundle
(the split and hermes steps injected); when `NITRO_UI_EXAMPLE` points at a
NitroUI app, a real Android and iOS build whose framework id must match the id
NitroUI's own `bundleStaticFramework` produces for the same app.

*   `init` writes both key pairs, and the `deploy` output contains both keyIds.
*   `publish --dry-run` prints the signing keyId and whether it matches
    `.torq/public-key.txt`.
*   The `insights` derived fields (failure rate without `incompatible`, not yet
    run, adoption %, the `not_marked` warning) on sample rows.
*   Byte parity (inside the `NITRO_UI_EXAMPLE` test): for each platform, build
    Torq's app bytecode without the `globalThis.__torqUpdateId` line (steps 4 to
    8 with step 7 skipped) and compare it byte for byte with the `main.hbc`
    written by the same `bundleStaticFramework(entry, file, frameworkSource,
    assetsDir, platform, reactCompiler)` call the test already makes. On Android
    that file is the asset named `main.js`. That call is what both the Xcode and
    Gradle Release builds run through `nitro-ui bundle`, so no native build is
    needed. A difference fails the test and names the first differing offset. If
    bytecode turns out not to be path-stable, compare the split app JavaScript
    and the `hermesc` arguments instead. This guards against flag drift of the
    kind in hot-updater #1080.

### Phase 4: Client module

Exit: `bun run --cwd packages/nitro-ui-torq test` (generates the Nitro code, then
runs `bun test`) and `swift test --package-path
packages/nitro-ui-torq/tests/swift` and `./gradlew test` run in
`packages/nitro-ui-torq/tests/kotlin`.

#### 23. `packages/nitro-ui-torq/package.json`, `tsconfig.json`, `nitro.json`, `Package.swift` (Create)

`package.json`: name `nitro-ui-torq`, `type: module`, `exports` `./src/index.ts`,
`imports` `#nitro/*` → `./nitrogen/generated/shared/javascript/*.cjs`,
peer dependencies `nitro-core` `1.0.0-alpha.nightly.137.gd4793c40b8b8` (exact,
NitroUI 0.3.0's version) and `react`. Dev dependencies `nitrogen` and
`nitro-core`, both pinned exactly to `1.0.0-alpha.nightly.137.gd4793c40b8b8`.
Scripts: `"specs": "bun run --bun nitrogen"` and `"test": "bun run specs && bun
test"`, so generation runs as a step before the tests (and so in CI).
`nitrogen/generated/` is committed, as in `nitro-ui-dev`, so `tsc -b` resolves
`#nitro/Torq` and Swift and Kotlin find `HybridTorqSpec`. Run `bun run specs`
after any change to `Torq.nitro.ts`. The package adds its reference to the root
`tsconfig.json`. `nitro.json`:

```text
{ "environment": "bare", "cxxNamespace": ["torq"],
  "apple": { "moduleName": "Torq" },
  "android": { "namespace": ["torq"], "cxxLibName": "Torq" },
  "ignorePaths": ["**/node_modules", "**/.build", "**/.swiftpm", "tests"] }
```

`Package.swift`: NitroUI's module template with name `Torq`, plus products
`NitroUIRuntime` from `nitro-ui-runtime`, as in `nitro-ui-dev`.

#### 24. `packages/nitro-ui-torq/src/Torq.nitro.ts`, `index.ts`, `TorqProvider.tsx`, `launch.ts`, `errors.ts` (Create)

The spec in "Native module spec" and the behavior in "JavaScript". `launch.ts`
holds the provider logic as plain functions with the native module passed in,
so it can be tested.

#### 25. `packages/nitro-ui-torq/ios/{HybridTorq,TorqLoader,TorqStore,TorqVerify,TorqConfig}.swift` (Create)

`TorqStore` and `TorqVerify` use only Foundation and CryptoKit, so they compile
outside NitroUI for tests. `TorqLoader` and `HybridTorq` depend on NitroUI.

#### 26. `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/{HybridTorq,TorqActivity,TorqLoadHook,TorqStore,TorqVerify,TorqConfig}.kt` (Create)

The package path follows Nitro's required `com.margelo.nitro.<namespace>`
convention. `TorqStore` and `TorqVerify` use only `java.*` and `org.json`, and
`TorqLoadHook` uses only the Kotlin standard library, so they compile outside
NitroUI for tests. `TorqActivity` delegates its `bundleAsset` getter and its
`getApplicationContext()` check to `TorqLoadHook`.

#### 27. `packages/nitro-ui-torq/tests/vectors/begin-launch.json` (Create)

Cases of { state before, running binaryKey, expected state after, expected file
}: fresh state; binary change; pending promotion with confirmed and unconfirmed
current; unconfirmed with attempts 1 (rollback to previous, and to embedded);
framework id mismatch; corrupt file; event cap; failed cap; `loaded` is not
written to `state.json`; a binary change clears `rejected` as well as `failed`.

A second file, `tests/vectors/operations.json`, has the same shape for the other
native calls: `stageUpdate` with an id equal to `current.id` clears `pending`
and writes no file; `rejectUpdate` on a pending id, on the current id (does
nothing) and on an unparseable manifest; `markHealthy` with and without
`beginLaunch()` having run (`hook_not_run`), and with a mismatched id
(`hook_miss`); the iOS fallback leaves `loaded` at the bundle actually loaded;
`reportEvent` queues `active` once per day and fills `id` and `day`;
`reportFailure` on the embedded bundle does nothing; a `hash` mismatch adds the
id to `rejected` and not to `failed`, queues `failed` with reason `hash`
and leaves `pending`, and a `hash` failure on an id already in `rejected` replaces
its entry; every other refusal goes into `rejected` too, and only run outcomes go into `failed`;
51 unsigned refusals leave `failed` unchanged, and refusals queue one event per reason a day; `stageUpdate`
writes `main.hbc` through a temp file and rename.

#### 28. `packages/nitro-ui-torq/tests/swift/Package.swift`, `Tests/TorqTests.swift` (Create)

A SwiftPM package that compiles `../../ios/TorqStore.swift` and
`TorqVerify.swift` (symlinked sources) and runs the vectors from items 11 and
27.

#### 29. `packages/nitro-ui-torq/tests/kotlin/` (Create)

A Gradle JVM project with a committed Gradle wrapper (`gradlew` and
`gradle/wrapper/`). It compiles `TorqStore.kt`, `TorqVerify.kt` and
`TorqLoadHook.kt` from the Android source folder. Test dependencies: JUnit and
`org.json:json` (a plain JVM has no `org.json`). Run it with `./gradlew test`
from that folder. It runs the same vectors, plus `TorqLoadHook` tests:

*   Reading the getter twice (`onBundleAssetRead()`) runs no launch logic.
*   `shouldInstall` with a stack that has no `JSRuntime.<init>` frame returns
    false and stays armed.
*   With that frame it returns true once, then false.
*   Without a prior `onBundleAssetRead()` it returns false.

This item also adds the `macos` job to `ci.yml` (item 4).

#### 30. `packages/nitro-ui-torq/test/launch.test.ts` (Create)

`bun test` with a fake native module:

*   Healthy path on the embedded bundle passes `undefined`, never `null`, to
    `markHealthy`.
*   Error before healthy with an update running: calls `reportFailure` then
    `reload`.
*   Error before healthy on the embedded bundle: queues `js_error`, never calls
    `reload` (no loop).
*   `console.error` calls do not count as errors.
*   Network failure is ignored; `eventsAccepted: false` keeps events.
*   A queue of 60 events sends the oldest 40.
*   `currentUpdateId` is `pending?.id ?? current?.id ?? null`.
*   `update` with a missing class, image or wrong `frameworkId` calls
    `rejectUpdate(manifest, "incompatible")` and neither downloads nor stages.
*   `update` for the id that is `current` calls `stageUpdate` with an empty
    buffer and does not download.
*   A 400 or 413 response drops the sent events; a network error or 5xx does not.
*   `failedUpdateIds` is `failed` plus `rejected` entries younger than 24 h. An
    entry older than 24 h, or one with a future `at`, is left out. The total is
    capped at 50.
*   A non-2xx bundle response does not call `stageUpdate`.
*   `Torq.reportError` behaves like an uncaught error: with an update running it
    calls `reportFailure` then `reload`; on the embedded bundle it queues
    `js_error` and skips `markHealthy`; after the launch is healthy it queues
    `js_error`; before capture is installed it does nothing.
*   `hook_miss` and `hook_not_run` are native and covered by item 27.

### Phase 5: Docs and upstream proposal

Exit: `bun run --cwd apps/docs build` produces `apps/docs/out/index.html`.

#### 31. `apps/docs/**` (Create)

As in "Documentation site". Adds its reference to the root `tsconfig.json`.

#### 32. `docs/upstream/nitro-ui-bundle-hooks.md` (Create)

For the Torq maintainer to propose to NitroUI: `bundleFile()` and
`onBundleFailed()` on `NitroActivity`, an overridable bundle URL on
`NitroUIAppDelegate`, and a Release error listener in `nitro-core`, with diff
sketches from `.egm/research/native-client.md`.

### Existing files, no change

`assets/logo.svg` (wordmark, dark), `assets/logo-white.svg` (wordmark for dark
backgrounds), `assets/logo-blue.svg` (wordmark in brand blue), `assets/icon.svg`
(app icon).

### Verification Plan

*   **Build and types**: `bun run typecheck`; the build of each package.
*   **Unit and integration**: the exit command of each phase.
*   **NitroUI end to end (manual, one platform at a time on this machine)**:
    create a NitroUI 0.3.0 app with `bunx create-nitro-ui@0.3.0`, add Torq,
    build Release for the iOS Simulator, run the server with `wrangler dev`
    (allow local networking in `Info.plist` for the test build), and check:
    *   the device reports its framework id, and `torq doctor` prints the same id
        (settles the iOS working-directory question);
    *   a published update runs: `useTorq().currentUpdateId` equals the release
        id after one relaunch;
    *   an update that throws at startup is rolled back: after one relaunch
        `currentUpdateId` is null and `torq insights` shows `failed` with
        `load_error`;
    *   then the same on an Android emulator with a minified Release APK
        (settles the call-order question under R8). An update that throws at
        startup kills the process on Android, so expect `failed` with
        `not_marked` after the next launch, not `load_error`;
    *   an update staged and then disabled before it runs is dropped on the next
        launch, and `torq rollback` returns the device to the next eligible
        release;
    *   on both the iOS Simulator and the Android emulator: publish an update that
        throws an uncaught error after the first commit and within 5 seconds.
        The app reloads in the same process into the previous or embedded
        bundle, the UI renders (no stuck splash), `useTorq().currentUpdateId`
        changes accordingly, the new runtime starts its 5-second health window
        and calls `markHealthy`, and `torq insights` shows `failed` with reason
        `js_error`.
*   **Framework-id stability**: on the created app, make 10 app-only changes
    (text, a new screen, a new hook, a new dependency without native code) and
    record which ones keep the framework id. Put the result in the docs.
