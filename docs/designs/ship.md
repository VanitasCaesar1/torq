# Ship: number, upload, build and sign store apps with local credentials (Design 1)

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented. Shipped in 0.6.0: #257, #258, #260, #262, #263, #265, #266, #269, #270, #271, #272 and
    #300. A1 (torq.md's Overview, Non-Goals and Risks, and binary-registration.md's Non-Goals) and A2 (a rule in
    "Rules that protect users") were approved by merging the design, #256, on 2026-12-18.
*   **Version:** r2
*   **Revision log:**
    *   r1 (2026-12-18): first draft.
    *   r2 (2026-12-18): applies a five-stage review. The plan now starts with server build numbers and a
        register-checked `torq submit` that works on any build tool's output; Torq's own builders come after. iOS
        signs during the archive; no new package; `openssl` for certificate files; bounded build numbers; a Risks
        section; findings from a study of EAS (Additional Resources).
*   **Date:** 2026-12-18
*   **Amends:** [torq.md](torq.md) (Overview, Non-Goals, Risks & Mitigations),
    [binary-registration.md](binary-registration.md) (Non-Goals) and [AGENTS.md](../../AGENTS.md) (one new rule in
    "Rules that protect users", A2). PR 0 makes these edits together with this design.
*   **Inputs:** [ShipDeck](https://github.com/Khalidabdi1/ShipDeck) v0.2.0 at commit `1cbae2a` (MIT);
    [eas-cli](https://github.com/expo/eas-cli) at commit `8bfcdc3` (version 28.5.0); Torq's `scripts/pack-smoke.ts`;
    `packages/torq-rn-fingerprint/src/hook.ts`.

--------------------------------------------------------------------------------

## Overview

Torq ships over-the-air JavaScript updates to NitroUI, React Native and Expo apps from a server the developer runs.
It does not make the store build those updates run inside. Today the developer builds and signs it with Xcode,
Gradle, fastlane or Expo's EAS, uploads it to TestFlight or Google Play, and runs `torq binaries register` from the
same checkout so Torq knows the build.

This design adds the build and upload steps, in two stages that each stand on their own:

1.  **Numbers and uploads, for any build tool.** The Torq server hands out build numbers that never repeat.
    `torq submit upload` sends a store build to TestFlight or Play's internal track, and refuses one that Torq has not
    registered. A team that keeps building with fastlane, Gradle, Xcode or `eas build --local` gets both.
2.  **Torq's own builds.** `torq build` makes a signed store build of a NitroUI, React Native or Expo app, using
    credentials kept on the machine that runs it, registers the exact file, and can upload it.

The Torq server stores no signing or store credential. It holds the build-number counter and a record of each upload.

This is the first of three designs that together make Torq an open-source, self-hosted replacement for EAS Build and
EAS Submit:

*   **Design 1 (this one):** numbers, uploads to testers, builds and signing, with local credentials.
*   **Design 2 (later):** credentials kept on the Torq server for CI, with its own threat model and owner approvals.
*   **Design 3 (later):** promotion to production and approval steps.

### Terms

*   **Update key:** Torq's ECDSA P-256 key pair that signs over-the-air updates (`torq keys`). Unchanged here.
*   **Store credentials:** what Apple and Google need to sign and accept a store build: the iOS distribution
    certificate and its private key (a `.p12`), provisioning profiles, the Android upload keystore, the App Store
    Connect API key (a `.p8`), and the Google Play service account key (a JSON file).
*   **Store build:** the `.ipa` or `.aab` file a build produces. "Binary" in binary-registration.md means the same.
*   **Upload:** sending a store build to TestFlight or to Play's internal track. `torq submit` performs uploads only;
    it never submits a build for App Review. Torq's "release" keeps meaning an over-the-air release; Play's "release"
    is called a track release here.
*   **Registration:** what `torq binaries register` records on the server for a store build (see
    [binary-registration.md](binary-registration.md)): app, platform, framework id (the hash of the build's native
    code that decides which updates it can run), version, channel, the SHA-256 of the JavaScript bundle embedded in the
    build, and the commit. `torq publish` uses it to refuse an update that no device and no registered build can run.
    `proveArtifact` checks that the store build's embedded bundle and framework id are the ones the current checkout
    produces, before registering.
*   **Ship:** this feature: `torq build`, `torq submit`, `torq credentials` and `torq binaries next-number`.

## The Problem

A Torq user who ships a store build today does four separate steps, and Torq sees only the last one:

1.  **Build and sign** with Xcode, Gradle, fastlane or EAS. Each needs its own setup of certificates, profiles and
    keystores. EAS needs an Expo account even for `eas build --local`, and with cloud builds it receives the team's
    signing keys. EAS's builder needs fastlane and CocoaPods and assumes an Expo or bare React Native layout, so it
    does not build NitroUI apps.
2.  **Pick a build number.** Apple refuses a build number already used for a version, and Play refuses a reused
    `versionCode` forever. Two CI runs that read the same number from the project files collide, and the second
    upload fails after a full build. EAS's remote counter reads and then writes with no lock, and starts from the
    project's number, not the store's.
3.  **Upload** with Xcode, Transporter, fastlane, EAS Submit or the Play Console.
4.  **Register** the build with `torq binaries register`, which must run from the commit and environment that made
    the build. binary-registration.md records the risk that the build that ships is not the file that was
    registered, from a second export or a rebuild with a new build number, because building and registering are
    separate steps run by hand.

Teams that build in parallel pay for build-number collisions; every team risks a missed or wrong registration; a
NitroUI developer has no build tool made for their framework; and an EAS user who moves to Torq for updates still
depends on Expo for builds.

Torq already holds part of the answer: it knows each app's id, platform, channel and framework id; it reads `.ipa` and
`.aab` files (`packages/torq-cli/src/artifact/`); and it can prove a store build carries the checkout's JavaScript
(`proveArtifact`). Its smoke tests build all three frameworks for the simulator and as Android APKs; they do not
archive, sign or make `.aab` files, so the builders in this design are new code.

## Goals

1.  **The server never hands out the same build number twice.** One atomic step per request, per app and platform.
    The number starts above every number the project, Torq's registered builds and (when an upload key is present)
    the store already hold. Any build tool can take a number with `torq binaries next-number`.
2.  **Every upload is a registered build.** `torq submit upload` refuses a store build unless the server has it
    registered for its channel with the same embedded bundle hash, unless the developer passes `--force`. `torq build`
    registers the exact file it produced, from the same checkout, before uploading it.
3.  **Uploads reach testers.** A build uploaded to TestFlight reaches the state where internal testers can install
    it; a build uploaded to Play lands on the internal track. Each upload is recorded on the server with its state.
    When the command stops waiting (Apple's processing can take tens of minutes), `torq submit status` asks the store
    and updates the record.
4.  **One command makes a signed store build** of a NitroUI 0.3, React Native 0.88 or 0.89, or Expo 58 or 59 app: an
    `.ipa` on macOS, an `.aab` on macOS or Linux, signed with store credentials read from the machine that runs it.
5.  **The server holds no store credential.** No store credential is sent to, stored on, or readable by the Torq
    server. No store credential appears in Torq's output, `--json` output or error messages (A2 names the one
    exception). Child processes Torq starts run without Torq's own secrets in their environment.
6.  **It runs where developers already build.** A developer's Mac (all three frameworks, both platforms) and GitHub
    Actions (Linux for Android and for uploads, macOS for React Native and Expo on iOS). NitroUI on iOS needs Xcode 27,
    which GitHub's macOS images did not have on 2026-12-18, so it is supported on a Mac with Xcode 27.
7.  **Existing credentials are imported; missing iOS ones are created once, on request.** A team uses its existing
    distribution certificate, profiles and upload keystore (exported from Xcode, fastlane or EAS). A team with no
    distribution certificate runs a one-time setup from the owner's machine that creates one and the App Store
    profiles. Torq never writes the Admin-level key it uses to disk or keeps a copy, never changes a bundle id's
    capabilities, and never revokes a certificate.
8.  **It is proven on real accounts.** See the Verification Plan.
9.  **Adapted code keeps its credit.** Every file adapted from ShipDeck or eas-cli keeps its copyright line and a
    record of its source, and a third-party notice ships inside the `torq-cli` npm package.

## Non-Goals

*   **Store credentials on the Torq server.** Design 2. This design adds no server table, route or permission that
    holds or returns a credential.
*   **Production store releases.** Promoting a build to the App Store or to Play's production track, App Review
    submission, and any approval step are Design 3.
*   **Other frameworks.** Flutter, native Swift and native Kotlin apps.
*   **Apps without Torq's updates.** Ship needs the Torq config block in the build to register it (D2). An app on
    `expo-updates` moves its updates to Torq first.
*   **Several build profiles.** One build configuration per app and platform: Release, with the channel the Torq config
    block names. Staging variants and per-profile environments (EAS's `eas.json` profiles) are a later design. Amended
    by [simulators.md](simulators.md): a sim build is a second kind of build, for checks only.
*   **Build machines run by Torq.** Torq runs builds only where its command runs. No hosted builders, ssh runners or
    build queue.
*   **Build extras ShipDeck has.** Build caches, failure-triage rules, MCP agent tools, release notes from commits,
    ad-hoc device registration, and store listing metadata. Amended by [simulators.md](simulators.md): agents drive a
    sim through agent-device's own tools.
*   **Storing store builds on the server.** The `.ipa` or `.aab` stays where it was built; the server records its
    hash and size.
*   **A console page for builds.** Upload records are readable through the API and `torq submit list`.
*   **Creating apps in the stores, or TestFlight groups.** The App Store Connect app record, the Play Console app and
    TestFlight tester groups are set up by the developer on the stores' websites. Torq checks the app exists and says
    how to fix what is missing.
*   **Importers for fastlane match or the macOS keychain.** Both can export a `.p12`, profiles and a keystore, which
    `torq credentials` imports; EAS's `credentials.json` is read directly.

## Open Questions

*   **Q3. The proof apps.** A fresh template per framework (with the push entitlement and one notification service
    extension, so profiles for two bundle ids are exercised), or one of the owner's own apps for one framework.
*   **Q7. Spike results** (Technical Plan, "Spike"). Each has a decided path; the spike confirms it or the design
    changes before the PR that depends on it:
    *   App Store Connect's build upload API (`/v1/buildUploads`, which EAS Submit uses) accepts an upload from the
        owner's machine and from Linux, with the key role the design names.
    *   Gradle signs and numbers the bundle through Torq's init script (D9) on all three frameworks, on macOS and on
        Linux, and the bundle is signed with the upload key.
    *   macOS `security import` accepts a `.p12` made with `openssl pkcs12 -export -legacy`.
    *   Apple refuses a build number lower than one already uploaded for the same version (two parallel iOS builds
        that finish out of order), and how Play answers two edits committed at once.
    *   The size of `TORQ_STORE_IOS` for the proof app and for an app with four extensions, against GitHub's 48 KB
        secret limit.
    *   The Apple key role and the Play Console permissions each key needs.

Resolved during drafting and review (2026-12-18):

*   **Q1. Commands:** `torq build`, `torq submit` and `torq credentials`, named after EAS's (D1).
*   **Q2. Apps without Torq's updates:** not supported (D2).
*   **Q4. Creating certificates:** import, plus a one-time setup (D6).
*   **Q5. Server targets:** Cloudflare and Docker (D8).
*   **Q6. Where credentials live:** files in `.torq/store/`, one environment variable per platform in CI (D4).
*   **Order:** numbers and uploads first, builders after (Detailed Implementation Plan).

## Owner Approvals

This section has no counterpart in the other designs: it lists the lines of earlier designs and rules this design
changes, so the owner can approve each one.

*   **A1. Torq builds, signs and uploads store apps to testers.** torq.md's Overview says Torq "does not build or
    submit native binaries", and its Non-Goals list "Native builds, store submission, or signing-credential
    management". binary-registration.md's Non-Goals say "Torq reads artifacts; it does not make them". This design
    reverses those lines for builds, signing and uploads to testers, with credentials kept on the building machine.
    What stays out is any credential on the Torq server (Design 2) and production releases (Design 3). **Approved**
    (#256, 2026-12-18).
*   **A2. A new rule that protects users: store credentials stay on the building machine.** Added to torq.md's Risks &
    Mitigations and to AGENTS.md "Rules that protect users": "No Torq command sends a store credential to the Torq
    server, prints it, logs it or puts it in `--json` output, and child processes Torq starts run without Torq's own
    secrets in their environment. The one exception is `torq credentials export --ci`, which a person runs to make a
    CI secret: it writes the value only to a pipe or file, never to a terminal." Design 2 would have to amend this
    rule with its own approval. **Approved** (#256, 2026-12-18).

## Critical User Journeys (CUJs)

### CUJ 1: A fastlane team stops colliding and starts uploading registered builds

*   **Given:** a bare React Native 0.89 app with `react-native-torq` and `torq init` done, built in GitHub Actions
    with fastlane `gym` and `gradle`, and an upload-only App Store Connect key and Play service account created by the
    developer on the stores' websites and imported with `torq credentials import-asc-key` and `import-play-key`.
*   **When:** the workflow runs `bunx torq binaries next-number --platform ios`, passes the printed number to fastlane
    as the build number, builds, runs `torq binaries register <ipa>`, then `torq submit upload <ipa>`.
*   **Then:** two pushes built at the same time get different numbers. Each upload is checked against its
    registration, recorded on the server, sent to TestFlight and followed until processing finishes.

### CUJ 2: First TestFlight build made by Torq

*   **Given:** the same app on the developer's Mac with Xcode, an Apple team with no distribution certificate yet, and
    an App Store Connect app record for the bundle id.
*   **When:** they run `torq credentials ios-setup` once with an Admin key, then `torq build --platform ios --submit`.
*   **Then:** setup creates a distribution certificate and an App Store profile for the app and each extension, writes
    them to `.torq/store/ios/`, and keeps no copy of the Admin key. The build installs pods, takes the next number,
    archives with signing, exports a signed `.ipa`, checks every bundle in it carries that number, registers it,
    uploads it, and waits until App Store Connect reports it processed. Testers in a TestFlight group with automatic
    distribution get it; a later `torq publish` reaches it.

### CUJ 3: Android builds in GitHub Actions

*   **Given:** an Expo 59 app with Torq's updates, an upload keystore and a Play service account imported, the app
    created in Play Console.
*   **When:** the developer runs `torq credentials export --ci android | gh secret set TORQ_STORE_ANDROID`, and a
    workflow on `ubuntu-latest` runs `bunx torq build --platform android --submit` with that secret and `TORQ_TOKEN`.
*   **Then:** the job prebuilds, takes a number, builds a signed `.aab`, registers it, and uploads it to the internal
    track. Two pushes at the same time get two different numbers, and both uploads succeed; the internal track ends
    on the higher `versionCode`.

### CUJ 4: A team that already ships with EAS

*   **Given:** an Expo app built with EAS Build and updated with `expo-updates`.
*   **When:** the developer runs `torq build`.
*   **Then:** Torq refuses before any work, with the message `torq init` gives for `expo-updates` and a pointer to the
    "Coming from EAS" docs page. After moving updates to Torq, `torq credentials import-eas credentials.json` reads
    EAS's local credentials file (made by `eas credentials`, "Download credentials") and imports the same certificate,
    profiles and keystore, so EAS builds keep working during the switch.

### CUJ 5: An upload that cannot succeed

*   **Given:** any app, with credentials in place.
*   **When:** the app's entitlements need a capability its bundle id lacks; or the Play service account cannot release
    to testing tracks; or the built `Info.plist` has no `ITSAppUsesNonExemptEncryption`.
*   **Then:** Torq stops before taking a build number, names the cause and the value it saw, and gives one next step
    (the App Store Connect page to enable the capability; the Play Console permission to grant; the key to add).

## Technical Plan (Architecture)

### Commands

| Command | What it does | Decisions |
| --- | --- | --- |
| `torq binaries next-number --platform ios\|android [--floor <n>] [--json]` | Takes the next build number and prints it | D7 |
| `torq submit upload <file> [--force] [--no-wait] [--json]` | Checks the registration, records and uploads a store build | D3, D12, D15 |
| `torq submit status --platform ios\|android --build <n> [--json]` | Asks the store and updates the upload record | D12, D15 |
| `torq submit list [--platform ios\|android] [--json]` | Lists upload records, newest first, every page | D15 |
| `torq credentials import-asc-key --key-id <id> --issuer-id <id> --p8 <file>` | Stores the upload-only Apple key | D4, D5 |
| `torq credentials import-play-key --json-key <file>` | Stores the Play service account key | D4 |
| `torq credentials import-ios --p12 <file> --password-env <VAR> --profile <file>...` | Stores the certificate and profiles | D4 |
| `torq credentials import-android --keystore <file> --alias <a> --store-password-env <VAR> [--key-password-env <VAR>]` | Stores the upload keystore | D4 |
| `torq credentials import-eas <credentials.json>` | Reads EAS's local credentials file | D4 |
| `torq credentials list [--json]` | Subjects, expiry dates, fingerprints, profile coverage; never secrets | D4 |
| `torq credentials export --ci ios\|android` | Writes the CI value to a pipe or file | D4, A2 |
| `torq credentials remove <kind>` | Deletes one stored item | D4 |
| `torq credentials ios-setup` | Creates a certificate (when the team has none) and App Store profiles | D5, D6 |
| `torq build --platform ios\|android [--submit] [--scheme <name>] [--json]` | Builds, signs and registers; with `--submit`, uploads | D2, D9 |

`-p` is short for `--platform`. The channel is always the one in the Torq config block of the project. Until the
release PR, these commands are hidden and refused unless `TORQ_EXPERIMENTAL_SHIP=1` is set.

### Decisions

*   **D1. Command names.** `torq build`, `torq submit` and `torq credentials` mirror `eas build`, `eas submit` and
    `eas credentials`; `eas submit` also only uploads. The parser supports one level of subcommands, so subcommands
    are single words (`import-ios`, `ios-setup`). `torq keys` stays the update key.
*   **D2. Ship requires Torq's updates.** `torq build` and `torq submit upload` run only in a project `torq init` set
    up, with a reachable Torq server. They refuse an app that uses another update system, with the check and message
    `torq init` uses.
*   **D3. Register before upload.** `torq build` registers the file it just made, with `proveArtifact` and the register
    request of `torq binaries register`. `torq submit upload` reads the file with `artifact/read.ts` and refuses unless
    the server has a registration for its app, platform, framework id, version and channel with the same embedded
    bundle hash. `--force` skips the check, says so, and records `forced: true` on the upload.
*   **D4. Credentials are files in `.torq/store/`, or one environment variable per platform in CI.**

    ```text
    .torq/store/
      ios/distribution.p12        certificate and private key
      ios/distribution.json       password, team id, serial, expiry
      ios/profiles/<bundle id>.mobileprovision
      ios/asc-upload.json         upload-only App Store Connect key
      android/upload.jks
      android/upload.json         alias, passwords, certificate SHA-256
      android/play.json           Google service account key
    ```

    `TORQ_STORE_IOS` and `TORQ_STORE_ANDROID` each hold gzipped JSON, base64-encoded, that maps each file's path to
    its contents. A variable takes precedence over the folder. Native tools need real files, so Torq writes a
    variable's files into a fresh temporary folder (mode 0700, files 0600) for one run and deletes it when the run
    ends or, after a crash, when the next session recovers (D11). Torq writes `.torq/store/` files with mode 0600,
    refuses to read files other users can read, and adds `.torq/` to `.gitignore` before writing, as `torq login`
    does (`ensureGitignored`).
*   **D5. Two Apple keys.** The Admin-level App Store Connect key is used only by `torq credentials ios-setup`, read
    from `--admin-p8 <file>` or the variable `TORQ_ASC_ADMIN_P8` (the file's contents), and held in memory. Uploads
    and store checks use a second key the developer creates in App Store Connect with the lowest role that can upload
    builds (the spike records which), imported once with `import-asc-key`.
*   **D6. One-time iOS setup.** It lists the team's distribution certificates. It uses the one in `.torq/store/ios/`
    when Apple still lists it. When the team has certificates but none is stored, it stops and asks for an import,
    because Apple never returns a private key, unless `--new-certificate` asks for another certificate beside them
    (a team on Xcode's cloud signing holds no private key to import). When the team has none, or with that flag, it
    creates a key pair and certificate on the machine; when Apple refuses another because the team is at its limit,
    it says so and stores nothing. It reads every target's bundle id and entitlements from the Xcode project (after prebuild or
    prepare) and creates one App Store profile per bundle id named `Torq <bundle id>`, replacing only profiles with
    that name. It never changes a bundle id's capabilities: when one is missing, it stops and names it. It never
    revokes a certificate.
*   **D7. Build numbers from the server.** The CLI sends a floor: the highest of the project's number and, when an
    upload key is present, the store's highest build for the app. The server takes the highest of that floor, its
    counter and the integer build part of every registered `binary_version` (`<version>/<build>`) for the app and
    platform, adds 1, and stores it in one statement. Numbers skipped by failed builds are not reused. Bounds keep one
    bad value from using up Play's range (Play's largest `versionCode` is 2,100,000,000): the server refuses a floor
    more than 1,000 above its own highest value unless the request sets `raise`, which needs the new
    `build_number.raise` permission (owner and admin); it refuses any result at or above 2,100,000,000; and the CLI
    refuses a number more than 1,000 above the store's highest build when an upload key gives it. The project's own
    number is no such check: builds that take their number from Torq leave it unchanged, so the counter outgrows it.
*   **D8. Both server targets.** The counter and the upload records are two tables and four routes on the console
    Worker and on Docker. They hold no secret and add nothing to the device Worker (`worker.js`).
*   **D9. Signing inside the build, the way EAS does it.**
    *   **iOS:** for each target's Release configuration, Torq writes `DEVELOPMENT_TEAM`, `CODE_SIGN_STYLE = Manual`,
        `CODE_SIGN_IDENTITY` and `PROVISIONING_PROFILE_SPECIFIER` into `project.pbxproj`, and the build number into
        each target's `Info.plist` when it holds a literal `CFBundleVersion` (Expo's prebuild writes one; the bare
        template uses `$(CURRENT_PROJECT_VERSION)`, which Torq also sets). It archives inside a temporary keychain
        session (D11), exports with an `exportOptions.plist` that maps each bundle id to its profile, then reads every
        bundle in the `.ipa` and refuses if any carries another number. It restores tracked files it changed after the
        build. The fingerprint does not change: the hook removes exactly these lines (version and signing settings in
        `project.pbxproj`, `CFBundleVersion` in `Info.plist`) before hashing, and keeps the Expo config, which Torq
        never changes.
    *   **Android:** Gradle gets a Gradle init script in the session's folder (`--init-script`, no secret in it)
        and Torq's own project properties: the keystore path, alias and build number as `-PtorqUploadStoreFile`,
        `-PtorqUploadKeyAlias` and `-PtorqVersionCode`, and the passwords as the environment variables
        `ORG_GRADLE_PROJECT_torqUploadStorePassword` and `ORG_GRADLE_PROJECT_torqUploadKeyPassword`. The script's
        `androidComponents.finalizeDsl` gives the release build type a signing config made from them, and its
        `onVariants` sets the release variant's `versionCode`; a missing property fails the build. No project file
        changes. The plan was Android Studio's `android.injected.*` properties, but CI showed two problems: a React
        Native 0.89 `bundleRelease` kept the project's versionCode with them, and their password variables
        (`ORG_GRADLE_PROJECT_android.injected.signing.store.password`) never reach Gradle on Linux, because `gradlew`
        runs under `/bin/sh` and Ubuntu's (dash) drops a variable whose name is not a shell identifier. Without the
        passwords the plugin quietly signed with the template's debug key.
*   **D10. Torq's secrets stay out of child processes.** One helper builds every child environment by removing all
    `TORQ_*` variables except `TORQ_EXPERIMENTAL_SHIP`, and any variable a `--*-password-env` flag names. It is used by
    every process Torq starts, including Metro, `hermesc`, `expo config` and the NitroUI split in `torq publish`.
    Store passwords are added back only to the one process that needs them (Gradle or `security`).
*   **D11. A crash leaves nothing behind.** Each build writes a session record in a per-user folder (`~/Library/Caches/
    torq/sessions/` on macOS, `$XDG_CACHE_HOME/torq/sessions/` on Linux) with its process id and start time, the
    temporary folder, the keychain it created, the profile files it installed and the tracked files it changed (with
    their original contents). It removes all of them when the build ends. `torq build` and `torq credentials` recover
    sessions whose process is gone. An iOS build refuses while another live iOS session exists for the user, because
    the keychain search list is per user. Recovery removes only Torq's keychain from the search list, as it is at that
    moment, and deletes only files Torq created. Torq never changes the login keychain.
*   **D12. Uploads use the stores' APIs.**
    *   **iOS:** App Store Connect's build upload API (`/v1/buildUploads`), which EAS Submit uses. It is plain HTTPS,
        so it needs no Xcode and runs on Linux. After the upload, Torq polls the build resource (`/v1/builds`) for
        processing, up to 30 minutes by default; `--no-wait` skips the wait.
    *   **Android:** the Android Publisher API: open an edit, upload the bundle, set the internal track release,
        commit. Torq never moves the internal track to a lower `versionCode` than it holds; it leaves the track as it
        is and reports the upload as uploaded but not released. When Play refuses a `completed` release because the
        app is not yet published, Torq retries as `draft` and reports "uploaded, not installable until the app is
        published". On an edit conflict it opens a new edit once.
    *   **Checks before uploading:** the app record exists, the key can reach it, and (iOS) the build's `Info.plist`
        has `ITSAppUsesNonExemptEncryption`.
*   **D13. Code layout.** Ship's code lives in `packages/torq-cli/src/ship/`, with no new package. It calls system
    tools that every Mac and GitHub runner has: `xcodebuild`, `security`, `openssl`, `keytool`, `jarsigner`. It reads
    certificates with `node:crypto` (`X509Certificate`, built into Bun) and adds no npm runtime dependency. The ES256
    and RS256 token code moves into `torq-protocol`, so the CLI and the server's notification senders share one copy.
    Files adapted from ShipDeck or eas-cli keep their copyright line and a header with the upstream path and commit;
    `packages/torq-cli/src/ship/PROVENANCE.md` lists each. Expo's `@expo/build-tools` is BUSL-1.1 and is not used or
    copied.
*   **D14. Minimum tools are constants.** Ship holds the minimum Xcode per framework (Xcode 27 for NitroUI) and passes
    the store's own error message through when a store refuses an old toolchain.
*   **D15. The server records every upload.**
    *   **Row:** one row per upload attempt in `store_uploads`: app, platform, version, build number, channel, store,
        state, the store's reference (the App Store Connect build id, or the Play `versionCode` and track release
        status), the store build's SHA-256 and size, the commit, whether `--force` was used, who started it, when it
        started and last changed, and a short `detail`. A retry after a failure is a new row.
    *   **States:** `uploading`, then `processing` (iOS only), then `ready` or `failed`. Android goes from `uploading`
        straight to `ready`. Any state before `ready` can become `failed`. States never move back.
    *   **Stale rows:** a row left in `uploading` or `processing` with no change for 2 hours is shown as "no report
        since <time>". The machine that uploaded may have died, and the next `torq submit status` for that build
        updates the row from the store. It is never shown as failed or ready without a report.
    *   **Secrets:** the CLI redacts `detail` before sending it, because the server never sees the secrets; the server
        caps `detail` at 1,000 characters. The row holds no credential or store token.

### How a build runs

```text
torq build --platform ios|android [--submit]
  │
  ├─ project and checks (no build number taken yet)
  │    set up by `torq init`, no other update system           (D2)
  │    RN, Expo: the JavaScript imports react-native-torq and renders TorqProvider (Metro only)
  │    Expo: expo prebuild --clean --no-install --platform <p>
  │    NitroUI: nitro-ui prepare      bare RN: as is
  │    iOS: bundle exec pod install (Gemfile) or pod install (RN, Expo)
  │    toolchain, credentials, a profile and capabilities for every target, export compliance
  │    with --submit: the app exists in the store, the key can upload; the store's highest build
  │
  ├─ POST /v1/dash/build-numbers  ──▶ Torq server ──▶ { buildNumber }   (D7)
  │
  ├─ compile and sign, children without Torq's secrets              (D9, D10)
  │    iOS: signing settings + build number → archive in a temporary keychain → export → check every bundle
  │    Android: gradlew :app:bundleRelease, signed and numbered by Torq's init script → check the signer
  │
  ├─ register: proveArtifact + POST /v1/dash/binaries               (D3)
  │
  └─ with --submit: torq submit upload <file>                       (D12, D15)
```

`torq submit upload` on its own (for any build tool) runs the checks, the registration check (D3), the upload record
and the upload.

### Server change

On both targets, in migration `0022_ship.sql` (or the next free number when PR 1 merges; `0021_notify.sql` is taken):

*   `build_numbers (app_id TEXT, platform TEXT, last INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (app_id,
    platform))`.
*   `store_uploads (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, …)` with the D15 columns and an
    index on `(app_id, platform, seq)`. `seq` is the paging cursor; `id` is what the CLI holds.
*   Four routes:
    *   `POST /v1/dash/build-numbers`: take a number (`release.upload`).
    *   `POST /v1/dash/store-uploads`: create a row in `uploading` (`release.upload`).
    *   `PATCH /v1/dash/store-uploads/<id>`: change the state (`release.upload`).
    *   `GET /v1/dash/store-uploads?appId=&platform=&before=&limit=`: list rows, newest first, with the paging every
        console list uses (`read`).
*   Audit actions `build_number.taken`, `build_number.raised`, `store_upload.started` and `store_upload.changed`, with
    labels in the console's audit view.
*   The CLI checks the server's schema number before any Ship command (as it does for registration) and says to run
    `torq deploy` when the server is older.

### Framework and host matrix

Every cell is a target. The Verification Plan lists which ones are proven on real accounts.

| Framework | iOS on a Mac | iOS on GitHub macOS | Android on a Mac or Linux | Android on GitHub Linux |
| --- | --- | --- | --- | --- |
| NitroUI 0.3 | target (Xcode 27) | not until GitHub has Xcode 27 | target | target |
| React Native 0.88, 0.89 | target | target | target | target |
| Expo 58, 59 | target | target | target | target |

`torq binaries next-number` and `torq submit` run on any machine with Bun, including Linux, for both stores.

### Spike (before PR 4)

On the owner's Mac and accounts: answer each Q7 item, using eas-cli's and ShipDeck's code as references. Record the
manual steps each store needs for a new app and how long each step takes. The design is updated with the results
before the PR that depends on each answer.

**Results (2026-12-19).** Run on the owner's Mac against Treato's accounts, with Treato's Liken (Expo 58, React
Native 0.88, one bundle id, no extensions) as the app, an existing app on both stores. `expo-updates` was swapped for
`react-native-torq` in a scratch checkout; nothing was committed to Liken. The server was a `workers.dev`
deployment. `PROVEN.md` holds the store answers.

*   **Upload from the owner's Mac:** `torq build --platform android --submit` released 0.3.0 (6) on Play's internal
    track, and `torq build --platform ios --submit` uploaded 0.3.0 (51) through `/v1/buildUploads`, which Apple
    processed (VALID, internal testing). The App Store Connect key used is the team's usual one and can create
    certificates, so the least role that uploads was not measured, nor an upload from Linux.
*   **Gradle (D9):** the init script signed and numbered Liken's release bundle on macOS; Play took the upload key's
    signature. CI covers React Native 0.89 and 0.88 on Linux.
*   **`.p12`:** a file made with OpenSSL 3's `openssl pkcs12 -export -legacy` imports into the session keychain and
    signs the archive. macOS's own `openssl` (LibreSSL) has no `-legacy` flag.
*   **`ios-setup` and Xcode's cloud signing:** a team that signs with Xcode's automatic signing already has a
    distribution certificate whose private key is not on any Mac, so `ios-setup` stops and asks for an import. The
    spike made a second certificate and an App Store profile with the API and imported them. `ios-setup
    --new-certificate` now does that itself (D6).
*   **Build numbers on iOS:** Xcode's export renumbered the build to App Store Connect's next free number until the
    export options set `manageAppVersionAndBuildNumber` to false (fixed in PR 9). Expo's prebuild writes the
    version into `Info.plist` and leaves `MARKETING_VERSION` at 1.0, so Torq now reads a literal
    `CFBundleShortVersionString` first (PR 9); before that it asked Apple about version 1.0 and took a number below
    the store's.
*   **`react-native-torq`:** an Android release build of an app whose bundle has an image failed in
    `torqAssetIndexRelease` (#284). An app whose `tsconfig` checks `node_modules` sources reports two errors in
    `react-native-torq/src/index.ts` (`ErrorUtils` and `HermesInternal` on `globalThis`).
*   **A build that cannot update:** `torq doctor` and `torq build` check that the bundle imports `react-native-torq`
    (`__torqClient`), not that the app renders `TorqProvider`, which is what checks for updates in a Release build.
    Liken's first pair (Play 6, TestFlight 51) went to both stores without it and never asks for an update. With the
    provider, a simulator build of 0.3.0 (51) downloaded release v2 on its first launch, ran it on the next and
    confirmed it (server: 1 downloaded, 1 applied, 0 failed).
*   **`torq build` checks late:** it found a missing `__torqClient` only after the native build (15 minutes on
    Android), which `torq doctor` finds in seconds. Fixed: it now bundles the JavaScript first and refuses one without
    `__torqClient` or `TorqProvider` before any native step.
*   **`TORQ_STORE_IOS` size:** 18.3 KB for one target with the App Store Connect key, and `TORQ_STORE_ANDROID` 9.1
    KB. An app with four extensions was not measured.
*   **Play permissions:** the service account has account-wide release rights, so the least permissions were not
    measured. Parallel builds and edits were not run.
*   **Manual steps for an app already on both stores:** none.

### Sections of earlier designs this amends (PR 0)

*   **torq.md:**
    *   Overview: "It does not build or submit native binaries" becomes "It numbers, builds, signs and uploads store
        builds to testers with credentials kept on the developer's machine (ship.md)".
    *   Non-Goals: "Native builds, store submission, or signing-credential management" becomes "Signing credentials on
        the Torq server, and production store releases".
    *   Risks & Mitigations: a row for A2.
*   **binary-registration.md:** the Non-Goal "Building, signing or submitting store builds" is replaced by a pointer
    to this design. Registration is unchanged; Ship calls it.
*   **AGENTS.md:** "Rules that protect users" gains A2's rule.

## Alternatives Considered

### Alternative A: Fork ShipDeck whole and adapt it

*   **Pros:** the most code on day one: a terminal UI, build history, triage, ssh runners, a vault and MCP tools.
*   **Cons:** two codebases with different conventions (Biome against Prettier, a terminal UI against Torq's web
    console, its own SQLite store). ShipDeck builds only Expo. Its Play upload, real Android builds and ssh runners are
    tested only against fakes. Its setup creates a new distribution certificate on every run and signs one bundle id.
*   **Reason for Rejection:** Rejected by author: the parts that fit (store clients, keychain handling) are adapted
    file by file (D13), and the rest would be carried without use.

### Alternative B: Add NitroUI and React Native to ShipDeck upstream and call it from Torq

*   **Pros:** no adapted code to keep up; Torq adds registration after ShipDeck's build.
*   **Cons:** Goal 2's register-before-upload check and Goal 1's server numbers would depend on another project's
    interfaces and release schedule, and its local vault and build-number handling.
*   **Reason for Rejection:** Rejected by author: the guarantees in Goals 1 and 2 need the upload step inside Torq.

### Alternative C: Use or copy Expo's `@expo/build-tools`

*   **Pros:** the code `eas build --local` runs, used in production on many apps.
*   **Cons:** BUSL-1.1, which forbids offering it as a build service and cannot be copied into an MIT project.
    `eas build --local` needs an Expo login and project id. It requires fastlane and CocoaPods, assumes the `:app`
    module, runs `expo prebuild` on any project with no tracked Xcode project, and edits `build.gradle` with a Groovy
    line that breaks `build.gradle.kts`, so it fails on NitroUI. Local builds pass every secret to every step and print
    keychain passwords in fastlane's arguments.
*   **Reason for Rejection:** Rejected by author: the license, and NitroUI. Its ideas (signing settings per target,
    checking the output, Gradle injected properties) are reimplemented (D9).

### Alternative D: A recipe only (fastlane or `eas build --local`, then `torq binaries register`)

*   **Pros:** almost no new code.
*   **Cons:** keeps build-number collisions and unregistered uploads, which Goals 1 and 2 remove; NitroUI has no recipe.
*   **Reason for Rejection:** Rejected by author: the first stage of this design (numbers and register-checked uploads)
    is the part of this idea that removes those failures, and it ships first.

### Alternative E: Credentials on the Torq server now, readable by the server

*   **Pros:** the EAS experience: a CI job gets credentials with a GitHub identity token and no secret of its own.
*   **Cons:** a stolen server could build an app with its own update keys inside and send it to TestFlight internal
    testers and Play's internal track with no review, which breaks torq.md's promise that a stolen server cannot run
    unsigned code. Every limit proposed for it (identity checks, audit, alerts, console approval) runs on that same
    server.
*   **Reason for Rejection:** Rejected by author for Design 1; Design 2 takes it up with its own threat model.

### Alternative F: Credentials in the OS keychain, in one encrypted file, or outside the repository

*   **Pros:** encrypted at rest; safe from `git clean -fdx` and folder sync.
*   **Cons:** per-OS keychain code that headless Linux cannot use; or an encryption format and key handling; or a second
    place for secrets beside `.torq/`, where the update key and admin token already live.
*   **Reason for Rejection:** Rejected by author: `.torq/store/` keeps one rule for every secret Torq holds; the backup
    and sync risks are in Risks & Mitigations.

### Alternative G: Ship works for apps without Torq's updates

*   **Pros:** EAS users could try Torq builds before moving their updates.
*   **Cons:** uploads that are never registered, which Goal 2 exists to prevent.
*   **Reason for Rejection:** Rejected by author (D2).

### Alternative H: Create certificates and sync capabilities automatically during builds

*   **Pros:** no setup step, as EAS does.
*   **Cons:** the Admin-level key would sit wherever builds run, including CI. Changing a bundle id's capabilities
    invalidates every other profile for it, including EAS's and fastlane's; EAS users report this.
*   **Reason for Rejection:** Rejected by author: a one-time setup that changes no capabilities (D5, D6).

### Alternative I: Build numbers from the project files, a file in the repository, or EAS-style read-then-write

*   **Pros:** no server round trip; builds work while the server is down.
*   **Cons:** parallel CI runs read the same number, and the second upload fails after a full build. A number written
    back to the repository needs a commit from CI. A read-then-write counter with no lock repeats numbers too.
*   **Reason for Rejection:** Rejected by author: one atomic statement on the server that also registers builds (D7).

### Alternative J: Build unsigned and sign in a separate step

*   **Pros:** no store secret exists while third-party build code (npm scripts, Gradle and CocoaPods plugins, Metro)
    runs.
*   **Cons:** with credentials in files under `.torq/store/` (D4), build code running as the same user can read them
    anyway. Re-signing an Android bundle means stripping the template's debug signature; signing an unsigned iOS
    archive at export is not proven for apps with extensions.
*   **Reason for Rejection:** Rejected by author for Design 1 (D9). Design 2, where credentials leave the developer's
    files, takes it up again.

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A wrong floor, a stolen token or a stolen server pushes build numbers toward Play's limit, after which the app can never upload again | Bounds on both sides (D7); raising needs `build_number.raise`; every number is in the audit log |
| Two parallel iOS builds finish out of order and Apple refuses the lower number | Spike confirms (Q7); the docs say to serialise iOS uploads per version; Android keeps the higher release on the track (D12) |
| A build tool outside Torq already used a higher number | The floor includes the store's highest build when an upload key is present (D7) |
| Third-party build code running as the user reads `.torq/store/`, or sees store passwords while Gradle runs | Accepted for Design 1: it runs with the developer's own rights. Torq's own secrets never reach it (D10). Design 2 revisits |
| The upload keystore is lost (`git clean -fdx` deletes `.torq/`) | `torq credentials list` and the docs tell the developer to back it up and to enrol in Play App Signing, under which Google can reset an upload key |
| `.torq/store/` lands in a synced folder or a Docker build context | Docs; `torq credentials list` warns when the project is under an iCloud Drive or Dropbox folder |
| A certificate or profile expires | Checks before a build and `torq doctor` warn within 30 days |
| A crash leaves a keychain, a temporary folder or changed project files | Session records and recovery (D11) |
| The Torq server is down | Builds cannot take a number and stop before building; uploads cannot be recorded and stop. Accepted: the server also registers builds |
| The machine dies mid-upload | The row shows "no report since"; `torq submit status` updates it; a retry is a new row |
| A store API changes | Recorded-response tests catch Torq's own regressions, not store changes; the hand-run proof and the store's error in `detail` show those |
| Store rate limits | Retries on 429 and 5xx (3 tries: 1, 4 and 16 seconds) |
| `TORQ_STORE_IOS` exceeds GitHub's 48 KB secret limit for apps with many extensions | Measured in the spike; if needed, profiles (which are not secret) move to a tracked folder |
| Testers do not get a processed build | Docs: TestFlight groups need automatic distribution; a Play draft release is reported as not installable |

## Non-Functional Requirements

*   **Security.**
    *   No store credential reaches the Torq server (A2).
    *   Every value read from `.torq/store/` or `TORQ_STORE_*` of 6 characters or more, and every PEM block, is
        replaced with `***` in anything Torq prints, including the output of native tools, which Torq reads and
        prints line by line. In GitHub Actions Torq also prints `::add-mask::` for each value first.
    *   Passwords reach native tools through environment variables or files in the session's temporary folder, never
        through command-line arguments, except the random password of the temporary keychain.
*   **Cost.** The server stores two numbers per app, one row per upload and a few audit rows per build. No store
    builds. macOS CI minutes are the developer's; uploads and processing waits can run on Linux.
*   **Rollout.** Each PR's user docs are written in `apps/docs/drafts/` and move to `apps/docs/content/docs/` in the
    release PR. The commands are hidden until then (Commands).
*   **Rollback.** The migration is additive, and an older Worker ignores the new tables. Store uploads cannot be undone:
    a build number used at Apple or Google stays used. The docs say to expire a TestFlight build or replace the
    internal track release instead.
*   **Upkeep.** Apple has raised its minimum Xcode each spring and Play its target API level each August in recent
    years; D14's constants and the stores' own messages cover this.

## Additional Resources

*   ShipDeck v0.2.0 (MIT): https://github.com/Khalidabdi1/ShipDeck, commit `1cbae2a`. Adapted: `src/core/credentials/
    ios.ts` (keychain session), `src/core/credentials/android.ts` (keystore checks), `src/core/credentials/jwt.ts`
    (redaction), `src/core/submit/appstore-api.ts` (build upload).
*   eas-cli (MIT): https://github.com/expo/eas-cli, commit `8bfcdc3`. Adapted: the Play edit flow and its error
    handling, the App Store Connect build lookup, and the `credentials.json` format. Its `packages/build-tools` and
    other BUSL-1.1 packages are not used.
*   Store facts:
    *   [GitHub secret size limit](https://docs.github.com/en/actions/security-for-github-actions/security-guides/using-secrets-in-github-actions#limits-for-secrets) (48 KB).
    *   [Play `versionCode` limit](https://developer.android.com/studio/publish/versioning#versioningsettings) (2,100,000,000).
    *   [App Store Connect build uploads](https://developer.apple.com/documentation/appstoreconnectapi/build-uploads).
    *   [Android Publisher edits](https://developers.google.com/android-publisher/edits).
*   [binary-registration.md](binary-registration.md), [notifications.md](notifications.md) (shared ES256 and RS256
    token code, the docs-drafts pattern), `scripts/pack-smoke.ts` (each framework's native project steps).

## Future Improvements

*   **Design 2:** store credentials on the server, readable only by the machines allowed to build, with GitHub
    identity tokens for CI; signing in a separate step (Alternative J).
*   **Design 3:** promotion to the App Store and Play production, with a credential only a person holds.
*   **A Builds page in the console** reading `store_uploads` and `build_numbers`.
*   **Build profiles** (staging variants, per-profile environments).
*   **Moving `scripts/pack-smoke.ts`'s native builds onto Ship's builders**, so one code path is tested.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Twelve pull requests: this design (PR 0), then eleven implementation PRs. Each is one change, branched from `main`
after every PR in its Needs column has merged, and adds its own `CHANGELOG.md` entry under Unreleased. PRs 1 to 5 are
useful without Torq's builders. "Proven" means checked with the owner's real accounts and recorded in
`packages/torq-cli/src/ship/PROVEN.md` with the date and the store's answer.

| PR | Branch | What | Needs | Real accounts |
| --- | --- | --- | --- | --- |
| 0 | `docs/ship` | This design and the amendments it lists; A1 and A2 approved | — | — |
| 1 | `ship/build-numbers` | Server: `build_numbers`, `store_uploads`, four routes, permission | 0 | — |
| 2 | `ship/next-number` | CLI: the hidden-command gate, `torq binaries next-number`, schema check | 1 | — |
| 3 | `ship/upload-keys` | `.torq/store/`, `import-asc-key`, `import-play-key`, `list`, `export`, `remove`; tokens in `torq-protocol`; redaction | 2 | — |
| 4 | `ship/submit-play` | `torq submit upload\|status\|list` for Play | 3, spike | Play |
| 5 | `ship/submit-testflight` | `torq submit` for TestFlight | 4 | Apple |
| 6 | `ship/child-env` | D10 for every child process Torq starts | 0 | — |
| 7 | `ship/signing-credentials` | `import-ios`, `import-android`, `import-eas`; certificate and profile reading | 3 | — |
| 8 | `ship/build-android` | `torq build --platform android`, sessions (D11) | 6, 7 | Play |
| 9 | `ship/build-ios` | `torq build --platform ios`, keychain sessions | 8 | Apple |
| 10 | `ship/ios-setup` | `torq credentials ios-setup` | 9 | Apple |
| 11 | `ship/release` | Remove the gate, publish the docs, `torq doctor` checks, the proof | 5, 10 | both |

### Target Files to Create/Modify

#### PR 0: design

1.  **`docs/designs/ship.md`** (Create). This document.
2.  **`docs/designs/torq.md`**, **`docs/designs/binary-registration.md`**, **`AGENTS.md`** (Modify). The edits in
    "Sections of earlier designs this amends".

#### PR 1: server records

1.  **`packages/torq-server/migrations/0022_ship.sql`** (Create; renumbered if another migration merges first). The
    two tables and the index from "Server change", with an additive-only header comment as the other migrations
    have.
2.  **`packages/torq-protocol/src/api.ts`** (Modify). Types and parsers, next to `parseRegisterBinary`:
    *   `BuildNumberRequest { appId: string; platform: Platform; floor: number; raise?: boolean }` and
        `BuildNumberResponse { buildNumber: number }`; `parseBuildNumberRequest` checks `floor` is an integer from 0 to
        2,099,999,999.
    *   `StoreUploadState = 'uploading' | 'processing' | 'ready' | 'failed'`.
    *   `CreateStoreUploadRequest { appId; platform; binaryVersion; buildNumber; channel; store: 'app_store' | 'play';
        artifactSha256; artifactSize; commit: string | null; forced: boolean }` and the response `{ id: string }`.
    *   `UpdateStoreUploadRequest { state: StoreUploadState; storeRef?: string; detail?: string }`.
    *   `StoreUpload` (every column, plus `stale: boolean`) and `StoreUploadsResponse { uploads: StoreUpload[];
        nextBefore: number | null }`.
    *   `parseCreateStoreUpload` and `parseUpdateStoreUpload`.
3.  **`packages/torq-server/src/dash-build-numbers.ts`** (Create). `takeBuildNumber(c)`.
    *   Reads `last` and the highest integer build part of the registered `binary_version` values for the app and
        platform (rows whose part after `/` has only digits).
    *   Refuses with 409 a floor more than 1,000 above the higher of those, unless `raise` is set and the principal
        has `build_number.raise`.
    *   Runs one statement, `INSERT INTO build_numbers (app_id, platform, last, updated_at) VALUES (?, ?, max(floor,
        registered max) + 1, ?) ON CONFLICT (app_id, platform) DO UPDATE SET last = max(build_numbers.last + 1,
        excluded.last), updated_at = excluded.updated_at RETURNING last`, so concurrent requests each get a new
        number.
    *   Refuses a result at or above 2,100,000,000 (409) before storing it.
    *   Writes the audit row `build_number.taken`, or `build_number.raised` with the old and new values.
4.  **`packages/torq-server/src/dash-store-uploads.ts`** (Create).
    *   `createStoreUpload`: id from `randomToken(12)`, state `uploading`, actor from `actorOf`, times from
        `requestNow`; audit `store_upload.started`.
    *   `updateStoreUpload`: 404 for an unknown id; 409 for a state change not allowed by D15 (`processing` is
        refused for Play); caps `detail` at 1,000 characters; audit `store_upload.changed` with the old and new state.
    *   `listStoreUploads`: filters by `appId` and optional `platform`, pages with `pageQuery` on `seq`, and sets
        `stale` for rows in `uploading` or `processing` whose `updated_at` is more than 2 hours before `requestNow`.
5.  **`packages/torq-server/src/dash.ts`** (Modify). Four route entries:
    *   `{ method: 'POST', pattern: /^\/v1\/dash\/build-numbers$/, action: 'release.upload', handler: takeBuildNumber }`
    *   `{ method: 'POST', pattern: /^\/v1\/dash\/store-uploads$/, action: 'release.upload', handler: createStoreUpload }`
    *   `{ method: 'PATCH', pattern: /^\/v1\/dash\/store-uploads\/([^/]+)$/, action: 'release.upload', handler:
        updateStoreUpload }`
    *   `{ method: 'GET', pattern: /^\/v1\/dash\/store-uploads$/, action: 'read', handler: listStoreUploads }`
6.  **`packages/torq-server/src/permissions.ts`** (Modify). The action `build_number.raise` for the owner and admin
    roles, allowed for tokens.
7.  **`packages/torq-server/test/build-numbers.test.ts`** and **`store-uploads.test.ts`** (Create; import from
    `test/target.ts`, so they run on the Workers and Bun targets). Cases:
    *   the first number is the floor plus 1; the counter wins over a lower floor; a registered build's number wins
        over both; a non-integer build part is ignored;
    *   ten concurrent requests get ten different numbers;
    *   a floor more than 1,000 above is refused, allowed with `raise` for an admin token, refused with `raise` for a
        `release.upload` token; a result at 2,100,000,000 is refused;
    *   each state change D15 allows succeeds, the others get 409; `processing` is refused for Play; an unknown id gets
        404;
    *   `stale` after 2 hours, using the `x-torq-now` test clock (`packages/torq-server/test/ramps-helpers.ts`);
    *   listing pages with `before`;
    *   a `viewer` token can list and cannot write;
    *   each audit row is written.
8.  **`packages/torq-server/test/migrations.test.ts`** (Modify). A block for the new migration, as each migration has.
9.  **`packages/torq-server/scripts/size-check.ts`** (Modify). `build_numbers`, `store_uploads`,
    `/v1/dash/build-numbers` and `/v1/dash/store-uploads` join the markers that must never appear in `worker.js`.
10. **`packages/torq-dashboard/src/copy.ts`** and **`src/lib/audit.ts`** (Modify). Sentences for the four new audit
    actions, as `binary.registered` has.
11. **`apps/docs/drafts/builds.mdx`** (Create). The draft user page; this PR writes its "Build numbers" and audit
    sections.

#### PR 2: hidden commands and `next-number`

1.  **`packages/torq-cli/src/args.ts`** (Modify).
    *   `CommandSpec` gains `hidden?: boolean`; `OptionSpec` gains `short?: string`, and the parser accepts it.
    *   `topLevelHelp` leaves hidden commands out, and `parseCommand` refuses them with "unknown command", unless
        `TORQ_EXPERIMENTAL_SHIP=1`. The environment reaches the parser as an argument from `cli.ts`.
    *   `binaries` gains the subcommand `next-number` with `--platform`/`-p`, `--floor` and `--json`; it is hidden until
        PR 11.
2.  **`packages/torq-cli/src/cli.ts`** (Modify). Passes the environment to the parser and dispatches `next-number`.
3.  **`packages/torq-cli/src/health.ts`** (Modify). `SHIP_SCHEMA` (the PR 1 migration number) and
    `requireShipServer`, as `requireRegisterServer` does.
4.  **`packages/torq-cli/src/ship/numbers.ts`** (Create).
    *   `projectBuildNumber(root, framework, platform)`: Expo, `app.json`/`app.config` `ios.buildNumber` or
        `android.versionCode` (through `expo config`); bare React Native and NitroUI, `CFBundleVersion` from
        `xcodebuild -showBuildSettings` (`CURRENT_PROJECT_VERSION`) or the literal in `Info.plist`, and `versionCode`
        from `android/app/build.gradle` or `build.gradle.kts`. Non-integer values count as 0.
    *   `takeBuildNumber(api, appId, platform, floor, storeHighest)`: calls the route and refuses a number at or below
        the floor, at or above Play's limit, or more than 1,000 above `storeHighest` when it is known (PRs 4 and 5).
5.  **`packages/torq-cli/src/api.ts`** (Modify). `buildNumbers.take` and `storeUploads.create`, `update` and `list`
    (paging through `nextBefore` like the other lists).
6.  **`packages/torq-cli/src/commands/binaries.ts`** (Modify). `next-number` prints the number (or `--json`
    `{ buildNumber, floor }`). The register request inside `register()` moves to an exported
    `registerArtifact(ctx, root, artifact, proof)` so later PRs call it; `proveArtifact` is already exported.
7.  **`packages/torq-cli/test/args.test.ts`** (Modify) and **`test/next-number.test.ts`** (Create). Hidden commands
    stay out of help and are refused without the variable; `-p` works; the floor per framework from fixture projects
    (`packages/torq-rn-fingerprint/test/fixtures`, `packages/react-native-torq/test/fixtures/expo-59`); an older
    server's schema gives the `torq deploy` message.
8.  **`apps/docs/drafts/builds.mdx`** (Modify). "Using Torq's build numbers with fastlane, Gradle or Xcode".

#### PR 3: upload keys and the credential store

1.  **`packages/torq-cli/src/ship/store.ts`** (Create).
    *   `readStore(root, platform, env)`: from `TORQ_STORE_<PLATFORM>` (base64, gunzip, JSON) or `.torq/store/
        <platform>/`; refuses files whose mode lets group or others read them.
    *   `materialise(store, session)`: writes a variable's files into the session's temporary folder for tools that
        need paths.
    *   `writeStore(root, platform, files)`: calls `ensureGitignored(root)` first, writes with mode 0600.
2.  **`packages/torq-cli/src/ship/session.ts`** (Create). Session records (D11): `openSession`, `closeSession`,
    `recoverSessions`. This PR covers the temporary folder; PRs 8 and 9 add files and the keychain.
3.  **`packages/torq-cli/src/ship/redact.ts`** (Create; adapted from ShipDeck `src/core/credentials/jwt.ts`
    `redact`). Collects every secret value read in the run (6 characters or more), masks them and PEM blocks, and in
    GitHub Actions prints `::add-mask::` once per value.
4.  **`packages/torq-cli/src/context.ts`** and **`src/cli.ts`** (Modify). `out`, `err` and the top-level error line
    pass through the masker.
5.  **`packages/torq-protocol/src/jwt.ts`** (Create). `signEs256Jwt(header, claims, pkcs8Pem)` and
    `googleServiceAccountToken(serviceAccountJson, scope, fetch)` (RS256), adapted from
    `packages/torq-server/src/notifications/apns.ts` and `fcm.ts`. Switching the notification senders to it is a
    follow-up PR for the notifications work.
6.  **`packages/torq-cli/src/commands/credentials.ts`** (Create). `import-asc-key`, `import-play-key`, `list`,
    `export --ci` and `remove`. `export` writes to stdout only when stdout is not a terminal, and refuses a value
    over 48 KB. `list` warns about expiring items and a project inside a synced folder.
7.  **`packages/torq-cli/src/args.ts`** and **`src/cli.ts`** (Modify). The hidden `credentials` command.
8.  **`packages/torq-cli/src/ship/PROVENANCE.md`** (Create). The upstream projects and commits, and one row per
    adapted file (upstream path, adapted or copied). Each later PR that adapts a file adds its row.
9.  **`packages/torq-cli/THIRD_PARTY_NOTICES.md`** (Create) and **`packages/torq-cli/package.json`** (Modify:
    `files`). Notices for ShipDeck, eas-cli and every package the CLI bundles (`@expo/fingerprint`,
    `@jridgewell/remapping`, `@jridgewell/trace-mapping`, and `@simplewebauthn/server` in `dist/server`).
10. **`scripts/pack.ts`** (Modify). `package/THIRD_PARTY_NOTICES.md` in `MUST_HAVE['torq-cli']`.
11. **`packages/torq-cli/test/credentials.test.ts`** and **`test/redact.test.ts`** (Create). Fixture keys made in the
    test with `node:crypto` and `openssl`, never real. Cases: import, list, export, then read from the variable;
    refusing a file others can read; `export` refusing a terminal; the session folder removed after a run and after a
    simulated crash; no secret value in stdout, stderr or `--json`.

#### PR 4: `torq submit` for Play

1.  **`packages/torq-cli/src/ship/stores/play.ts`** (Create; adapted from ShipDeck's `src/core/submit/play.ts` and Google's API docs; eas-cli's Play code is BUSL and is not used).
    *   `highestVersionCode(token, packageName)`: an edit, `bundles.list`, then delete the edit.
    *   `uploadToInternal(token, packageName, aab, release)`: insert an edit, upload the bundle, read the internal
        track, set the release (`completed`, or `draft` after Play's "app not published" refusal) unless the track
        holds a higher `versionCode`, commit; on a 409 conflict, one new edit.
    *   `canRelease(token, packageName)`: an edit insert and delete, mapping 403 to the Play Console permission to
        grant.
    *   Retries on 429 and 5xx (3 tries: 1, 4 and 16 seconds). Error messages name the endpoint and Play's message.
2.  **`packages/torq-cli/src/commands/submit.ts`** (Create). `upload`, `status` and `list`.
    *   `upload`: requires the server (`requireShipServer`); reads the artifact; finds the registration with
        `binaryRows` (app, platform, framework id, version, channel, bundle hash) unless `--force`; checks the store;
        creates the upload row, uploads, updates the row (`ready` or `failed` with redacted `detail`); a failure is
        reported to the server before the command exits.
    *   `status`: asks Play for the `versionCode` and updates the newest row for that build.
    *   `list`: every page, as a table or `--json`.
3.  **`packages/torq-cli/src/ship/numbers.ts`** (Modify). The floor includes `highestVersionCode` when a Play key is
    present.
4.  **`packages/torq-cli/src/args.ts`** and **`src/cli.ts`** (Modify). The hidden `submit` command.
5.  **`packages/torq-cli/test/play.test.ts`** and **`test/submit.test.ts`** (Create). Recorded Play responses in
    `test/fixtures/play/` with ids replaced, and the `.aab` builders in `test/fixtures/artifacts/make-fixtures.ts`.
    Cases: the edit flow; the draft retry; a higher `versionCode` left on the track; a 409 conflict; a 403 permission
    message; an unregistered `.aab` refused and allowed with `--force`; the row's states; no secret in any output.
6.  **`apps/docs/drafts/builds.mdx`** (Modify). "Uploading to Play", with the Play Console setup and permissions.

#### PR 5: `torq submit` for TestFlight

1.  **`packages/torq-cli/src/ship/stores/apple.ts`** (Create; the client adapted from ShipDeck
    `src/core/credentials/asc.ts`, without `zod`). ES256 tokens from `torq-protocol/src/jwt.ts`; retries as in PR 4.
    `appExists(bundleId)`, `highestBuild(appId, version)` and `buildState(appId, version, build)` through `/v1/builds`.
2.  **`packages/torq-cli/src/ship/stores/apple-upload.ts`** (Create; adapted from ShipDeck
    `src/core/submit/appstore-api.ts`). Uploads through `/v1/buildUploads`, then polls `/v1/builds` every 30 seconds
    until processed, failed or the wait ends (30 minutes by default).
3.  **`packages/torq-cli/src/commands/submit.ts`** (Modify). iOS for `upload` (with `--no-wait`, the
    `ITSAppUsesNonExemptEncryption` check, and the `processing` state) and `status`.
4.  **`packages/torq-cli/src/ship/numbers.ts`** (Modify). The floor includes `highestBuild` when an Apple key is
    present.
5.  **`packages/torq-cli/test/apple.test.ts`** (Create). Recorded responses in `test/fixtures/apple/`. Cases: the
    upload; the processing steps; a processing failure; a timeout that exits 0 and prints the `status` command; a
    missing export-compliance key; no secret in any output.
6.  **`apps/docs/drafts/builds.mdx`** (Modify). "Uploading to TestFlight": the upload key and its role, TestFlight
    groups with automatic distribution, and a GitHub Actions example that uploads and waits on Linux.

#### PR 6: Torq's secrets out of child processes

1.  **`packages/torq-cli/src/ship/env.ts`** (Create). `childEnv(env, extraSecretNames)`.
2.  **`packages/torq-cli/src/bundle/rn/bundle.ts`**, **`src/bundle/rn/setup.ts`**, **`src/bundle/split.ts`**,
    **`src/bundle/hermes.ts`** (Modify). Every spawn passes `childEnv` (Metro, `resolveExpoEntry`, `expo config`, the
    NitroUI split child, `hermesc`).
3.  **`packages/torq-cli/test/env.test.ts`** (Create). No `TORQ_*` variable but the allowlist reaches a child; named
    password variables are removed; each spawn site uses the helper (checked by spawning a script that prints its
    environment).

#### PR 7: signing credentials

1.  **`packages/torq-cli/src/ship/certs.ts`** (Create).
    *   `.p12` facts with `openssl pkcs12 -info -nokeys -passin env:TORQ_P12_PASSWORD`, read with `X509Certificate`
        (subject, team id, serial, expiry).
    *   Profiles: the XML from `<?xml` to `</plist>` inside the CMS envelope, parsed with `parsePlist` from
        `artifact/plist.ts`, whose error message becomes file-neutral; the profile's certificates read with
        `X509Certificate`.
    *   Keystores: `keytool -list -v -storepass:env TORQ_KEYSTORE_PASSWORD` (adapted from ShipDeck
        `src/core/credentials/android.ts`).
2.  **`packages/torq-cli/src/commands/credentials.ts`** (Modify). `import-ios`, `import-android` and `import-eas`.
    `import-eas` reads EAS's `credentials.json`, single-target and the multi-target map keyed by Xcode target. Import
    checks that the `.p12` matches the certificate each profile trusts, that nothing has expired, and that the alias
    and passwords open the keystore.
3.  **`packages/torq-cli/test/credentials.test.ts`** (Modify). Fixtures made in the test (a self-signed identity,
    a hand-built profile plist, a keystore from `keytool -genkeypair`); a mismatched profile refused; an EAS
    multi-target file imported.

#### PR 8: Android builds

1.  **`packages/torq-cli/src/ship/project.ts`** (Create). The native project steps per framework from "How a build
    runs", with `childEnv`.
2.  **`packages/torq-cli/src/ship/build-android.ts`** (Create).
    *   Checks: JDK 17 or later, `ANDROID_HOME`, `android/gradlew`.
    *   Runs `./gradlew :app:bundleRelease --no-daemon --init-script <session>/torq-release.gradle
        -PtorqUploadStoreFile=<path> -PtorqUploadKeyAlias=<alias> -PtorqVersionCode=<n>` with
        `ORG_GRADLE_PROJECT_torqUploadStorePassword` and `ORG_GRADLE_PROJECT_torqUploadKeyPassword` in its
        environment (D9). NitroUI gets no `-PnitroUIAbis`, so a store build keeps every ABI.
    *   Copies the bundle to `.torq/builds/android-<version>-<build>.aab`.
    *   Checks the signer with `keytool -printcert -jarfile` against `android/upload.json`, and refuses a debug
        signature.
3.  **`packages/torq-cli/src/commands/build.ts`** (Create). `torq build --platform android [--submit] [--json]`: the
    steps in "How a build runs"; `registerArtifact`; with `--submit`, the `submit upload` path. `--json`:
    `{ platform, artifact, sha256, size, version, buildNumber, frameworkId, registered, upload }`.
4.  **`packages/torq-cli/src/args.ts`** and **`src/cli.ts`** (Modify). The hidden `build` command and session
    recovery at the start of `build` and `credentials`.
5.  **`scripts/pack-smoke.ts`** (Modify). With `TORQ_EXPERIMENTAL_SHIP=1`, the Android legs run `torq build
    --platform android` on the smoke app with a keystore made in the job, against the smoke run's local server, and
    check the signer and the registration.
6.  **`.github/workflows/ci.yml`** (Modify). `packages/torq-cli/src/ship/**` and the new command files join the `rn`
    and `native` change filters.
7.  **`packages/torq-cli/test/build-android.test.ts`** (Create). With injected fakes for the Gradle run (the pattern
    of `fakeRnDeps` in `test/rn-helpers.ts`) and `writeRnAab`: refusals before a number is taken; the arguments and
    environment passed; a debug-signed bundle refused; registration on the produced file; no secret in output.

#### PR 9: iOS builds

1.  **`packages/torq-cli/src/ship/keychain.ts`** (Create; adapted from ShipDeck `src/core/credentials/ios.ts`).
    Creates a keychain with a random password in the session's temporary folder, imports the `.p12` (password through
    a file in that folder), sets the key partition list for `codesign`, adds the keychain to the search list, installs
    profiles to `~/Library/MobileDevice/Provisioning Profiles` and `~/Library/Developer/Xcode/UserData/Provisioning
    Profiles` (recording only files it created). Closing removes Torq's keychain from the list as it is then.
2.  **`packages/torq-cli/src/ship/build-ios.ts`** (Create).
    *   Finds the project: NitroUI `-project ios/NitroUI.xcodeproj -scheme NitroUI`; React Native and Expo, the one
        `ios/*.xcworkspace` and the scheme of the same name; `--scheme` overrides.
    *   Reads each target's bundle id, entitlements and `INFOPLIST_FILE` from `xcodebuild -showBuildSettings`.
    *   Writes the signing settings and the build number (D9), recording tracked files' original contents in the
        session.
    *   Archives with `CURRENT_PROJECT_VERSION=<n>`, exports with the generated `exportOptions.plist`
        (`app-store-connect`, manual signing, one profile per bundle id), copies the `.ipa` to
        `.torq/builds/ios-<version>-<build>.ipa`, and reads every bundle in it with `artifact/read.ts` to check the
        build number.
    *   Restores tracked files.
3.  **`packages/torq-cli/src/ship/xcode.ts`** (Create). The D14 minimum per framework.
4.  **`packages/torq-cli/src/commands/build.ts`** (Modify). The iOS path.
5.  **`packages/torq-cli/test/keychain.test.ts`** (Create; runs only when `TORQ_KEYCHAIN_TEST=1`, which only the
    `rn-ios` CI job sets). A self-signed identity imported and removed; the search list keeps entries added during the
    session; a session left by a killed process recovered.
6.  **`packages/torq-cli/test/build-ios.test.ts`** (Create). Injected fakes for `xcodebuild` and `writeRnIpa`:
    the `exportOptions.plist` for an app with one extension; a missing profile named; an `.ipa` with a wrong build
    number refused; tracked files restored.
7.  **`.github/workflows/ci.yml`** (Modify). `rn-ios` sets `TORQ_KEYCHAIN_TEST=1` and runs the keychain test.

#### PR 10: one-time iOS setup

1.  **`packages/torq-cli/src/ship/stores/apple-setup.ts`** (Create).
    *   Certificates: lists them; stops when the team has some and none is stored (unless `--new-certificate`);
        otherwise creates a key with
        `openssl genrsa`, a request with `openssl req`, asks Apple for a certificate, and builds the `.p12` with
        `openssl pkcs12 -export -legacy` (passwords through `env:`).
    *   Profiles: finds each bundle id, compares its capabilities with the entitlements and stops on a missing one,
        creates `Torq <bundle id>` profiles and deletes only older profiles with that name.
    *   Never calls `DELETE /v1/certificates` or a capability endpoint.
2.  **`packages/torq-cli/src/commands/credentials.ts`** (Modify). `ios-setup` with `--admin-p8 <file> --key-id <id>
    --issuer-id <id>`, or `TORQ_ASC_ADMIN_P8`, `TORQ_ASC_ADMIN_KEY_ID` and `TORQ_ASC_ADMIN_ISSUER_ID`. It runs the
    native project steps first so the Xcode project exists.
3.  **`packages/torq-cli/test/apple-setup.test.ts`** (Create). Recorded responses: a new team; a team with a stored
    certificate; a team with certificates but none stored (stops); a missing capability (stops); only `Torq …`
    profiles replaced; no request to delete a certificate or change a capability.

#### PR 11: release

1.  **`packages/torq-cli/src/args.ts`** and **`src/cli.ts`** (Modify). Remove the `TORQ_EXPERIMENTAL_SHIP` gate.
2.  **`packages/torq-cli/src/commands/publish.ts`** (Modify). In `torq doctor` (which is `publish --dry-run`) only,
    when `.torq/store/` or `TORQ_STORE_*` exists: Ship's checks as warnings, never failures, with a 10-second timeout
    per store call (credentials present and not expiring within 30 days, profiles cover every target, the store app
    exists, the Play account can release). A real `publish` never runs them.
3.  **`apps/docs/drafts/builds.mdx`** → **`apps/docs/content/docs/builds.mdx`** (Move), with a "Coming from EAS" table
    (EAS commands and their Torq equivalents, `credentials.json` import) and "What a stolen credential file allows,
    and how to revoke it".
4.  **`apps/docs/content/docs/cli-reference.mdx`**, **`meta.json`**, **`index.mdx`**, **`limitations.mdx`**
    (Modify). The commands, the page, and the limits (NitroUI iOS needs Xcode 27; uploads to testers only).
5.  **`packages/torq-cli/src/ship/PROVEN.md`** (Create). The proof (Verification Plan).

### Verification Plan

*   **Every PR:** `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`,
    `bun run sync-core --check`. Server PRs also run `bun run --cwd packages/torq-server test:bun-target` and
    `bun run --cwd packages/torq-server size`. PR 3 onward: `bun run pack` (the notice is in the tarball).
*   **Build PRs:** from PR 8, `bun run smoke:pack -- --framework react-native --native android` (and `--expo 59`) runs
    `torq build --platform android`; from PR 9, the `rn-ios` job runs the keychain test.
*   **Store clients:** recorded-response tests, no network (PRs 4, 5, 10).
*   **Secrets never printed:** every command's suite runs it with known fake secret values and fails if any appears in
    stdout, stderr or `--json`.
*   **Real accounts (owner, by hand, never in pull-request CI):**
    *   PRs 4 and 5: a store build made by the owner's usual tool, uploaded with `torq submit upload`, reaching Play's
        internal track and TestFlight.
    *   PR 11, for each of NitroUI 0.3, bare React Native 0.89 and Expo 59: `torq build --platform android --submit`
        reaches Play's internal track; `torq build --platform ios --submit` reaches TestFlight processed; a tester
        installs each build; a `torq publish` to its channel reaches it and the device reports the update applied.
    *   One GitHub Actions run on `ubuntu-latest` (Expo 59 Android, CUJ 3) and one on GitHub macOS (React Native 0.89
        iOS), with two runs started together getting different numbers and both uploads succeeding.
    *   Each result is recorded in `PROVEN.md` with the date, the store's build id and the Torq release id.
*   **Proof apps (Q3):** until the owner names a real app, each is a fresh template with the push entitlement and one
    notification service extension.
