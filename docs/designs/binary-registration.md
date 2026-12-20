# Binary registration: tell Torq about a store build before any device launches it

*   **Author:** VanitasCaesar1
*   **Status:** Implemented. Shipped in 0.5.0: #123 (artifact readers), #124 (server), #125 (CLI), #126 (console),
    #127 (publish, check and doctor) and #128 (the reach report); later #157 and #192 (React Native builds) and #200
    (per-channel registration). D7 changes a line of AGENTS.md "Rules that protect users"; its approval is recorded
    in D7 and in #122. Since 0.6.0 the launch statement also caps new rows from anonymous launches with daily
    budgets ([hardening-0.5.md](hardening-0.5.md), #288), and `getsNow` names the newest release of the binary's own
    framework ([react-native.md](react-native.md), #147).
*   **Version:** r8
*   **Revision log:** Consistency pass (2026-12-12): error reports no longer use `git.ts`; React Native is fourth in the
    build order; local-only note pointers removed.
*   **Date:** 2026-12-12
*   **Release:** 0.5, the first of the five 0.5 features. Guarded rollouts, error reports, React Native and assets come
    after it and build on the binary record designed here.
*   **Amends:** [torq.md](torq.md), [labels-check-reports.md](labels-check-reports.md), [dashboard.md](dashboard.md),
    [protocol-v2.md](protocol-v2.md) and [AGENTS.md](../../AGENTS.md). "Sections of earlier designs this amends" in the
    Technical Plan names each section.
*   **Inputs:** a prior-art pass over hot-updater, `@expo/fingerprint`, eas-cli, Shorebird, Capgo and CodePush (sources
    and links in Additional Resources), two maps of this codebase at `2a5091f`, and the owner's 0.5 scope decisions
    (the five features and their order, given under Release above). Where a decision here rests on one of them, the
    decision states the fact and its source.

--------------------------------------------------------------------------------

## Overview

Torq learns that a store build exists only when a device launches it: the first `POST /v1/launch` from a binary
version inserts its row in `binaries` (`packages/torq-server/src/launch.ts:220-256`). Until then, `torq publish`
refuses the build's framework id and `torq publish --check` exits 10, "needs a store build", for code that matches a
build sitting in App Review. [labels-check-reports.md](labels-check-reports.md) accepted this "first-release gap" and
named `torq binaries register` as the way to close it (its Alternative H and Future Improvements).

This design adds:

1.  **`torq binaries register <artifact>`.** It reads a Release `.ipa`, `.app`, `.apk` or `.aab`, proves which
    framework id the build carries, and records the build on the server. It records only a framework id it has
    proved, and refuses an artifact it cannot prove. `--dry-run` reads and proves without a server; `--json` prints one
    object. Running it again on the same artifact changes nothing and exits 0. `torq binaries unregister` removes a
    registration made by mistake.
2.  **A binary record ready for more than NitroUI.** Each row in `binaries` can now be registered, launched, or both.
    It carries the framework, the version of what computed the framework id (the "engine"), the embedded bundle's
    Hermes bytecode version and its SHA-256. React Native (designed later in 0.5) needs all four.
3.  **Registered builds in `publish`, `--check`, `doctor` and the console.** `--check` exits 0 for a registered build
    and says so in its own words ("registered, no device has launched it yet"). Registration fixes the build's release
    floor (`min_seq`) at registration, so a release published while the build is in review reaches it from its first
    launch. `publish` and `--check` also print a reach report: the other framework ids this update will not reach.

### Terms

*   **NitroUI** ([margelo/nitro-ui](https://github.com/margelo/nitro-ui)): the React framework for native apps that
    Torq updates. Its Release build splits each app in two: the framework code (React and NitroUI's JavaScript),
    compiled into the native executable, and the app code, shipped as Hermes bytecode beside it. An update replaces
    only the app code.
*   **Framework id:** the SHA-256 of the framework code NitroUI splits off (NitroUI
    `packages/bundler/src/staticFramework.ts:93-96`). App code runs only on the framework it was built against, so the
    server offers a release only to devices that report the same framework id, and `torq publish` refuses an id it has
    never seen ([torq.md](torq.md) "Choosing the response").
*   **Device Worker and console Worker:** Torq's server is two Cloudflare Workers on one Cloudflare D1 database and one
    R2 bucket. The device Worker serves every app launch (`/v1/launch`) and the admin routes `torq publish` uses
    (`/v1/admin/*`); every launch loads it, so its size is capped (`packages/torq-server/scripts/size-check.ts`). The
    console Worker serves the web console and its API (`/v1/dash/*`). On the Docker target one Bun process
    (`packages/torq-server/src/bun.ts`) serves both on one origin, over SQLite and a folder.
*   **Store build** (or **build**, **binary**): a native app binary, as the App Store or Play delivers it.
*   **Artifact:** the file a build comes in: `.ipa`, `.app` (a directory), `.apk` or `.aab`.
*   **Embedded bundle:** the app bytecode inside the build. iOS: `<App>.app/main.hbc`. Android: the asset `main.js`
    (`assets/main.js` in an `.apk`, `base/assets/main.js` in an `.aab`). In a Release build both are Hermes bytecode.
*   **Bare build:** Torq's own build of the app bytecode for one platform without the `globalThis.__torqUpdateId` line
    (`buildBundle(..., banner: false)`, `packages/torq-cli/src/bundle/build.ts:34-61`).
*   **Binary version:** `<marketing version>/<build number>` as the device computes it, for example `2.4.0/45`: iOS
    `CFBundleShortVersionString/CFBundleVersion`, Android `versionName/longVersionCode` (section 1).
*   **First launch** (the event): the first launch request that a device running a given build sends. Its framework id
    is then **reported**: the launch request carries it.
*   **Launched** and **not launched yet** (the state of a build): a build is launched once it has had its first launch.
    A registered build no device has launched is not launched yet. The new column `binaries.launched` holds the state:
    1 or 0.
*   **Registered:** someone ran `register` for the build; `binaries.registered_at` holds when. In data,
    `source: "registered"` marks a build or framework id that is only registered, and `source: "reported"` one that a
    device has launched.
*   **First seen** (`binaries.first_seen`; `firstSeen` in the console API and the `--check` JSON; "First seen" in the
    console): the build's first launch, as in 0.4. The column is `NOT NULL`, so a row not launched yet holds its
    registration time there until its first launch overwrites it; every reader checks `launched` before it shows the
    value. One read is the exception: the device Worker's `GET /v1/admin/binaries` is unchanged for 0.4 CLIs and
    reports `MIN(first_seen)`, which for an id only registered is the registration time.
*   **`seq`:** `releases.seq`, one counter shared by every app, platform and channel (`INTEGER PRIMARY KEY
    AUTOINCREMENT`, [torq.md](torq.md) "D1 schema"). A higher `seq` is a later release anywhere, so `MAX(seq)` over all
    releases means "the newest release at this moment".
*   **Floor** (`min_seq`): the newest release `seq` when Torq first learned of a build, by registration or first launch.
    The build is offered only releases above it, so it is never offered code older than what it shipped with
    ([torq.md](torq.md) "Choosing the response"). The comparison is against the global counter, which is why it needs no
    filter by app or channel.
*   **Signed answers:** a build whose config block sets `SignedAnswers` acts only on launch answers its own server
    signed for that request ([protocol-v2.md](protocol-v2.md)); `torq publish` checks the server can sign for such
    builds before it uploads.
*   **Engine:** what computed a build's framework id, with its version: `nitro-ui@0.3.0` for NitroUI's bundler, and
    later `torq-rn@1` for Torq's React Native fingerprint.
*   **Reach report:** the lines that list framework ids an update will not reach.

## The Problem

**CI is told to make a store build that already exists.** A team ships store build 2.4.0 (45) with a new framework id
and keeps working on `main`. Every push runs `torq publish --check`, which asks `/v1/admin/binaries` whether a device
has reported the id (`packages/torq-cli/src/commands/publish.ts:234-241`). While 2.4.0 waits in review, or after it is
approved but before anyone updates, the answer is 10. The docs tell people to "open the build once on a device, then run
the check again" (`apps/docs/content/docs/publishing.mdx:118`). A CI job cannot do that.

**`publish` refuses the same code.** `runPublish` throws "no device has reported this framework id ... A store build is
needed" for that id (`publish.ts:460-466`). The only way past it is `--force`, which also turns off the check for real
mistakes.

**A fix published during review never reaches the new build.** A build's floor is set at its first launch
(`launch.ts:231-243`: `COALESCE(MAX(seq), 0)` when the row is first inserted). Every release published while the build
waited in review is at or below that floor, so the new build never gets it. The docs tell people to publish the fix
again after the build ships (`publishing.mdx:183`).

**The console can't show a build nobody has launched.** The channel page's Binaries table lists rows from `binaries`
(`packages/torq-server/src/dash-reads.ts:474-497`), so a build in review is invisible, and the empty state says a binary
appears "when an app that runs Torq first launches" (`packages/torq-dashboard/src/copy.ts:170-171`).

**Nothing records what a build contains.** A row holds the framework id, the version, `first_seen`, `min_seq` and
`signed_answers` (`migrations/0002_binary_version.sql`, `0010_protocol_v2.sql:12`). React Native's safety net in 0.5 is
"refuse an unknown framework id", and assets and error reports need to know a build's bytecode version and embedded
bundle. None of that is stored.

**A store build's framework id cannot be read from the build's text.** NitroUI computes the id while it bundles: it is
the SHA-256 of the framework code it splits off (NitroUI `packages/bundler/src/staticFramework.ts:93-96`), and it is
written into the app code as a string literal (`:104-105`). In a Release build that code is compiled to Hermes
bytecode, so the text `framework?.id !== "<id>"` that Torq's scan looks for
(`packages/torq-cli/src/bundle/scan.ts:9-22`) is not in the build. The id also sits in the Static Hermes framework
compiled into the executable. hot-updater reads such ids by searching the dex string pool and Mach-O `__cstring` for
64-hex strings and refusing when it finds more than one. That finds a candidate string; it does not show that the
candidate is the framework id. This design records only ids it proves.

## Goals

*   `torq binaries register <artifact>` records a NitroUI 0.3.x Release build from its `.ipa`, `.app`, `.apk` or `.aab`,
    with its framework id, binary version, framework, engine, Hermes bytecode version and embedded bundle SHA-256. The
    proof this rests on was measured on one NitroUI 0.3.0 app built on macOS (section 1, "Measured on Release builds");
    PR 4 in the Detailed Implementation Plan repeats the measurement in the repository's smoke check.
*   For a React Native build (react-native.md, section 8), `register` takes the framework id, engine and fingerprint
    sources from the build's `torq-binary.json` and the bytecode version and SHA-256 from its bundle. It exits 1 when
    the checkout's fingerprint differs from the resource's and when the checkout's store-flag bundle differs from the
    embedded one; `--skip-bundle-parity` skips only the second. It does not look for NitroUI.
*   It never records a framework id it has not proved. It refuses, with the reason and the fix, a Debug build, a build
    without Torq's config block, a build for another app id, and a build whose embedded bundle is not the code in the
    working tree.
*   Registering the same artifact twice changes nothing and exits 0. `--dry-run` reads and proves without a server or a
    credential. `--json` prints one object with the same keys in every outcome.
*   `torq publish --check` exits 0 when the framework id belongs to a registered build, with distinct wording, and keeps
    its exit codes (0, 10, 1) and its JSON keys.
*   Registration sets the build's floor to the newest release `seq` at registration, exactly as a first launch does
    today. A release published after registration reaches the build from its first launch. The first launch never
    moves the floor.
*   Code that may be older than a registered build never reaches that build's first launch without `--force`: `publish`
    refuses when its checkout does not contain the commit the build was registered from (D14). A CI job with the
    default depth-1 checkout needs no change: the CLI fetches the history it needs.
*   `torq publish`, `--check` and `doctor` list the framework ids that will not get this update.
*   The console lists registered builds on the channel page, marked "Not launched yet".
*   The binary record has the columns React Native needs (framework, engine, bytecode version, bundle SHA-256) without
    any React Native code.
*   No extra request or database read per launch, and the device Worker stays inside its size budget without raising it.

## Non-Goals

*   **A build-phase hook that posts to the server.** It would put a credential on every build machine. Registration runs
    as a CI step after the build, with the same token `publish` uses.
*   **`torq binaries register --compare`** (why two framework ids differ, like `eas fingerprint:compare`). Later.
*   **Building, signing or submitting store builds** in this design. [ship.md](ship.md) adds them and calls this
    design's registration for every build it makes.
*   **Uploading the artifact.** Only the facts read from it reach the server.
*   **Offering a build releases published before Torq knew of it.** A release published before registration (or,
    without registration, before the first launch) stays at or below the floor, as today.
*   **React Native support.** This design shapes the record RN will use. RN's own design adds the code, and defines any
    resource a build carries (such as a file naming its framework id) together with the code that writes it.
*   **`torq binaries list`.** The console's Binaries table and `publish --check` already show registered builds.
*   **Tracking which channel a launched binary uses.** A launch writes no channel; `binaries` stays per app, platform,
    framework id and version. Only a registration records a channel (D14).
*   **A console action to register or unregister.** The console reads; the CLI writes.

## Open Questions

None open. D7, which changes a rule that protects users, is decided; its approval is recorded in D7.

## Critical User Journeys (CUJs)

### CUJ 1: CI registers a store build as soon as it is built

*   **Given:** a team builds its iOS Release `.ipa` in CI from commit `a1b2c3d` on `main`, with `TORQ_TOKEN` set to a
    releaser service token, and `torq.json` names the server and console. The job uses `actions/checkout` with its
    defaults (a depth-1 clone).
*   **When:** the job runs `bunx torq binaries register build/App.ipa --json` right after the build, in the same
    checkout.
*   **Then:** the CLI reads `Info.plist` (2.4.0/45, the `Torq` block's app id and channel `production`), builds the bare
    bytecode from the checkout, finds it byte for byte equal to `main.hbc`, and records framework id `9c0e…` as
    registered from commit `a1b2c3d` (a depth-1 clone has HEAD, which is all `register` needs). A rerun prints
    `already_registered` and exits 0. The `.ipa` never leaves the CI machine.

### CUJ 2: The ship check knows a build in review

*   **Given:** CUJ 1 happened; no device has launched 2.4.0 yet.
*   **When:** a later push to `main` runs `bunx torq publish --check --json` in a depth-1 checkout.
*   **Then:** the clone is shallow, so the CLI fetches `main`'s history from a day before the registration, finds
    `a1b2c3d` in it, and exits 0. The text line reads `ios: can ship as an update (framework id 9c0e… registered 11 Dec,
    no device has launched it yet)`. The JSON entry has `ota: true`, `source: "registered"`, `firstSeen: null` and
    `registeredAt`. Before this design the same run exited 10.

### CUJ 3: A fix published during review reaches the new build

*   **Given:** CUJ 1; older 2.3.x devices run framework id `5d27…`; 2.4.0 is still in review.
*   **When:** the team finds a bug in 2.4.0's JavaScript, commits the fix on `main`, and the job runs
    `bunx torq publish --platform ios` in a depth-1 checkout.
*   **Then:** as in CUJ 2, the CLI fetches the history since a day before the registration and finds that HEAD contains
    `a1b2c3d`. The release is published without `--force`. The output notes that build 2.4.0/45 is registered and no
    device has launched it yet, and lists `5d27… (2.3.0/41, 2.3.1/42)` as builds on another framework id that will not
    get this update. When 2.4.0 ships, each device's first launch is offered the fix (rollout permitting). Nobody
    publishes it twice.

### CUJ 4: An old-line hotfix is held back while the new build is not launched yet

*   **Given:** CUJ 1 registered 2.4.0/45 for channel `production` from commit `a1b2c3d` on `main`. Because of the
    framework pin, the 2.3.x line on branch `release/2.3` has the same framework id `9c0e…`. 2.4.0 is still in review.
*   **When:** a developer fixes a 2.3.x bug on `release/2.3` (commit `e4f5a6b`, not a descendant of `a1b2c3d`) and
    runs `bunx torq publish --platform ios --channel production`.
*   **Then:** exit 1, nothing uploaded: "build 2.4.0/45 (channel production) was registered from commit a1b2c3d and no
    device has launched it yet. This checkout (e4f5a6b) does not contain that commit, so this release may be older
    than the code 2.4.0/45 ships with, and its devices would be offered it on their first launch. Publish from a
    checkout that contains a1b2c3d, publish 2.3.x fixes to their own channel, or pass --force." `--check` exits 1 with
    the same reason. Without this guard, the hotfix would have reached 2.4.0 devices on their first launch.

### CUJ 5: A build from another commit is refused

*   **Given:** a developer downloads last week's `.ipa` and runs `register` in today's checkout.
*   **When:** the embedded `main.hbc` differs from the bare build.
*   **Then:** exit 1 with "this build's embedded bundle was not built from this checkout", both SHA-256 values, the
    first differing byte, and the usual causes (another commit, other dependencies or lockfile, another NitroUI version,
    another `reactCompiler` setting). Nothing is recorded.

### CUJ 6: A build App Review rejected is removed

*   **Given:** 2.4.0/45 is registered, then rejected, and will never ship.
*   **When:** the developer runs `torq binaries unregister --platform ios --version 2.4.0/45`.
*   **Then:** the registered row is deleted and an audit row is written. `--check` for its framework id exits 10 again.
    A launched row is never deleted this way (the command says so and points to the docs section
    [Remove a wrong binary row](../../apps/docs/content/docs/self-hosting-and-costs.mdx)). Registering the same build
    again later takes a new floor at that moment; `register` always prints the floor it recorded.

### CUJ 7: The console shows the build before launch

*   **Given:** CUJ 1.
*   **When:** a releaser opens `ios/production` in the console.
*   **Then:** the Binaries table has a row `9c0e…  2.4.0/45  Not launched yet` with a "Registered 11 Dec" line, and Gets
    names the release its devices will be offered on first launch (the fix from CUJ 3), or "The store build" when
    there is none. After the first launch the row reads like any other, keeping a muted "Registered" marker.

## Technical Plan (Architecture)

### Where the work happens

Registering (CLI and console Worker; the device Worker is not involved):

```text
torq binaries register App.ipa
  ├─ read the artifact: Info.plist / AndroidManifest, Torq config block, embedded bundle
  ├─ prove the framework id: bare build == embedded bundle (byte for byte)
  └─ POST /v1/dash/binaries ──▶ console Worker: insert the row with min_seq = MAX(seq) now, launched = 0
                                 + audit row
```

First launch of that build (device Worker, still one statement; the floor read is unchanged):

```text
POST /v1/launch ──▶ candidates: seq > the row's min_seq (set at registration) ─▶ the fix is offered
                ──▶ INSERT … ON CONFLICT DO UPDATE SET launched = 1, first_seen, signed_answers WHERE launched = 0
                    (min_seq is never touched again)
```

Publishing and checking (CLI and console Worker; still one read per platform, now on the console):

```text
torq publish [--check]: build ─▶ GET /v1/dash/binaries?group=framework (source, versions, channels, commits)
                        │        (no console in torq.json: GET /v1/admin/binaries, unchanged, as in 0.4)
                        ─▶ known? (reported, or registered for this channel)
                        ─▶ ancestry guard (D14; fetches history when the clone is shallow) ─▶ reach report
                        ─▶ exit 0 | 10 | 1, or upload
```

### Decisions

*   **D1. Two commands on the CLI.** `torq binaries register <artifact>` and `torq binaries unregister`. `register`
    takes `--dry-run` and `--json`, is idempotent, and infers the platform from the artifact. There is no `list`: the
    console and `--check` show registered builds.
*   **D2. The framework id is proved by a byte comparison.** For NitroUI 0.3.x builds Torq builds the bare bytecode from
    the working tree, reads the framework id from that build's app code with the same `extractFrameworkId` scan
    `publish` uses, and accepts it only when the bytecode equals the embedded bundle byte for byte. This is the only
    proof path in 0.5; no build resource is defined (see "Reading the framework id"). A raw string search of a binary is
    never used. Byte parity was measured on one fresh `create-nitro-ui@0.3.0` app built on macOS, for a simulator
    `.app`, an unsigned device archive, an `.ipa` zipped by hand from it, an `.apk` and an `.aab`. A signed, exported
    `.ipa`, `hermesc` on Linux and other NitroUI 0.3.x versions were not measured (section 1).
*   **D3. One table, a launched flag, an additive migration.** `binaries` keeps one row per (app, platform, framework
    id, binary version). `registered_at` is the claim and a new `launched` flag, `INTEGER NOT NULL DEFAULT 1`, is the
    evidence. The default makes every existing row, and every row an older Worker inserts, launched, so the migration
    copies nothing. `first_seen` keeps its 0.4 meaning, the first launch, and `min_seq` is the floor taken when Torq
    first learns of the build, by registration or first launch. Migration `0013` only adds columns. Every console row
    carries `source: "registered" | "reported"`, read from `launched`.
*   **D4. Registration sets the floor; the first launch never moves it.** `register` inserts the row with
    `min_seq = COALESCE(MAX(seq), 0)` at that moment, the value a first launch would take, and `launched = 0`. The
    launch query is unchanged (`launch.ts:82-88`), so a release published after registration is offered from the
    build's first launch. The first launch sets `launched`, `first_seen` and `signed_answers`, never `min_seq`.
    Registering a launched build never moves its floor either. Because the floor is now taken at registration instead
    of at first launch, code older than the build could be published in between; D14 guards that window.
*   **D5. Write routes live on the console Worker.** `POST /v1/dash/binaries` and `DELETE /v1/dash/binaries`, with the
    `release.upload` permission row. The device Worker changes only its launch statement and carries two more error
    codes: +309 bytes, to 55,399 of its 56,570-byte limit (measured in section 3, "Measured size"), so the budget is
    not raised.
*   **D6. `--check` counts registered builds.** It exits 0 when the id is reported, or registered for the channel
    being checked; it says which, and keeps exit codes 0, 10 and 1. Its JSON gains keys and loses none.
*   **D7. `publish` accepts a registered id without `--force`.** Approved by the owner on 2026-12-11; the approval is
    recorded in the designs pull request description. AGENTS.md "Rules that protect users" said "`torq publish` refuses
    a framework id no device has reported yet (`--force` overrides, and no device gets it)." `publish` now accepts an id
    that a build registered for the channel being published carries. Such a release reaches that build from its first
    launch, because registration set the build's floor, and `publish` prints a note naming the build. The reasons:
    `--check` answers 0 for that id, because the build exists and its devices will be offered the update (D6); and a
    `publish` that refused what `--check` approved would break every CI job that follows the documented "on 0, publish"
    pattern. The new rule text is in "Sections of earlier designs this amends"; PR 5 makes the change.
*   **D8. A reach report on publish, `--check` and `doctor`.** It lists the other framework ids known for the app and
    platform, from the binaries read those commands already make. It is per app and platform, not per channel, because
    a launch request writes no channel.
*   **D9. The record is ready for React Native.** `framework`, `engine`, `bytecode_version` and `bundle_sha256` columns
    now; the device's launch statement writes `framework` from the request. Nothing in 0.5 reads `engine` or
    `bytecode_version`. They are added now because React Native's safety net is "refuse an unknown framework id", which
    needs to know how each build's id was computed (`engine`), and later checks for assets and error reports need the
    embedded bundle's bytecode version and hash. Adding them with this migration avoids a second one on the same table.
*   **D10. The server trusts the credential, not the artifact.** It never sees the artifact and cannot re-check the
    proof. A `binary.registered` or `binary.unregistered` audit row names who did it.
*   **D11. A registered row's `signed_answers` comes from the artifact's config block.** The first launch replaces it
    with what the device actually sent.
*   **D12. Conflicts.** The same key with a different embedded bundle is refused (409 `binary_conflict`). The same app,
    platform and version with another framework id is accepted with a warning, as launches are.
*   **D13. `publish`, `--check` and `doctor` read the console.** They read `GET /v1/dash/binaries?group=framework` on
    the console Worker, which carries the new fields. The device Worker's `GET /v1/admin/binaries` is unchanged. With no
    `console` in `torq.json`, or a 0.4 console, they use the admin read as 0.4 does and say that registered builds look
    like launched ones. With a console in `torq.json`, any other console failure makes `publish` and `--check` both
    exit 1; `publish --force` publishes with a note, and `doctor` reports "not checked" (section 4).
*   **D14. Registered builds not launched yet are guarded by commit ancestry.** `register` records the git commit of
    the checkout that proved the build and the channel from its config block. `publish` and `--check` refuse, unless
    `--force`, when the publishing checkout's HEAD does not contain the commit of a build that carries the same
    framework id, is registered for the same channel, and is not launched yet. Such a release could be older than the
    build's own code and would reach it on its first launch. When the clone is shallow, the CLI fetches the history it
    needs from `origin` before it decides; it refuses only when HEAD does not contain the commit, when the fetch fails,
    or outside a git checkout (section 4).
*   **D15. A rebuilt version of the registered build is pointed out.** When a registered version not launched yet has
    the same marketing version as a version that had its first launch after the registration, but another build
    number, `publish`, `--check` and `doctor` print a note saying the uploaded build may not be the registered file.
    The note never asks to unregister.

### 1. Reading a store build

`packages/torq-cli/src/artifact/` is a new folder with no runtime dependency, adapted from hot-updater's MIT reader
([`packages/protocol/src/nativeArtifact/`](https://github.com/gronxb/hot-updater/tree/332f131c29c08b58f6e7ad575046829c5fad0c6f/packages/protocol/src/nativeArtifact)
`{zip,plist,androidManifest}.ts` at `332f131`, credited in each file's header). Its `strings.ts`, which searches dex and
Mach-O strings, is not adapted.

| Artifact | Container | Info | Config block | Embedded bundle |
|----------|-----------|------|--------------|-----------------|
| `.ipa` | zip, exactly one `Payload/*.app/` | `Info.plist` (binary or XML) | `Torq` dict: `AppId`, `Channel`, `SignedAnswers` | `<App>.app/main.hbc` |
| `.app` | directory | the same | the same | the same |
| `.apk` | zip | `AndroidManifest.xml`, binary XML | `<meta-data>` `dev.torq.APP_ID`, `dev.torq.CHANNEL`, `dev.torq.SIGNED_ANSWERS` | `assets/main.js` |
| `.aab` | zip | `base/manifest/AndroidManifest.xml`, protobuf `XmlNode` | the same | `base/assets/main.js` |

**Binary version, as the device computes it.** iOS: `CFBundleShortVersionString/CFBundleVersion`, cut to 64
characters (`packages/nitro-ui-torq/ios/TorqConfig.swift:26-31`). Android: `versionName/longVersionCode`, cut to 64
(`android/src/main/java/com/margelo/nitro/torq/TorqConfig.kt:18-25`), where `longVersionCode` is
`versionCodeMajor << 32 | versionCode`. hot-updater's reader does not read `versionCodeMajor`; Torq's adds it. A device
on Android 8.1 or earlier (below API 28) reports `versionCode` alone (`TorqConfig.kt:19`), so for a build that sets
`versionCodeMajor` only devices on API 28 or later match the registered row; `register` prints a warning when it is
set. If the reader computed a different string from the device's, the build's devices would match no registered row:
their first launch would insert a new row with a new floor, and a release published during review would miss them, as
in 0.4. The test vectors pin both formats, including the cut at 64 characters.

**Android config values, as the device reads them.** The device reads each `dev.torq.*` entry as
`metaData.get(key)?.toString()` (`TorqConfig.kt:13`), and the build tools store a literal `android:value` typed. The
reader turns each typed value into the text the device gets: a string as it is, a boolean as `true` or `false`, an
integer in decimal (a channel named `2024` arrives as an integer). Any other type (a float, a color) or a resource
reference (`android:value="@string/…"`, `android:resource`) is refused, because the device would read a text the
reader cannot reproduce.

**Refusals,** each exit 1 with one line that says what to do:

*   The file is not one of the four kinds, a zip does not open, or an `.ipa` holds no `.app` or more than one.
*   The embedded bundle is missing, or does not start with the Hermes magic `c6 1f bc 03 c1 03 19 1f`
    (`packages/torq-cli/test/nitro-ui.test.ts:94`): "a Debug build; register the Release build". A NitroUI Debug build
    ships `main.js` as text (NitroUI `packages/nitro-ui-cli/src/bundleApp.ts:33-36` at `v0.3.0`).
*   No Torq config block, or one without `Server`, `AppId` or `Channel`: "this build has no complete Torq config
    block, so it never asks for updates". The device ignores such a block (`TorqConfig.swift:20-24`,
    `TorqConfig.kt:14-16`).
*   The block's app id differs from `torq.json`'s `appId`.
*   An Android `dev.torq.*` value the device would not read as the same text (the rule below).
*   The proof fails (below).

**What is read and kept:** platform, artifact kind, bundle id or package name (printed only), binary version, the
config block's app id, channel and `SignedAnswers`, the embedded bundle's SHA-256, and its Hermes bytecode version (the
little-endian 32-bit number at byte 8, as the device checks it and as `e2e/lib/world.ts` `hermesVersionOf` reads it).
`register` also records the proof checkout's commit (`headCommit` in `packages/torq-cli/src/git.ts`, which this
design creates and [error-reports.md](error-reports.md) reuses) and says when the working tree has uncommitted changes.
Outside a git checkout, or in a repository with no commits, it records none and says that D14 cannot protect this
build. Commits are 40 hex characters, or 64 in a repository that uses SHA-256 object names; both are stored as they
are.

#### Reading the framework id

The simplest proof would be a small resource that Torq's build step writes into the app: `register` would read it and
refuse an artifact without one. For NitroUI 0.3.x that resource cannot be written today:

*   NitroUI 0.3.x has no bundler plugin hook. App-level Rolldown plugins (`app.json` `bundler.plugins`) arrived in
    NitroUI 0.4.0 (commit `3ce93c5c`, "let apps add Rolldown plugins from app.json", which is not an ancestor of
    `v0.3.0`).
*   Even with that hook, a plugin cannot see the id. NitroUI computes it after Rolldown returns, by hashing the
    framework loader and chunk factories it assembles itself (`staticFramework.ts:57-96`).
*   An Xcode run-script phase and a Gradle task added by Torq could run a second bundling after NitroUI's, but that
    edits every app's native project, doubles bundling time in every Release build, and still proves the id by the same
    byte comparison as below.

So `register` reads the embedded bundle from the artifact and applies the same scan `publish` uses; this is the only
proof path in 0.5. The scan cannot run on bytecode, which holds no source text, so it runs on Torq's own build of the
same code, and the bytecode comparison proves the two are the same code:

```text
embedded   = embedded bundle bytes from the artifact
bare       = buildBundle({ root, app, platform, nitro, banner: false })    # split + hermesc, as publish does
if sha256(bare.bytecode) == sha256(embedded):
    frameworkId = bare.frameworkId          # extractFrameworkId(appCode), scan.ts:16-22
    engine      = "nitro-ui@" + nitro.cliVersion
else:
    refuse: "this build's embedded bundle was not built from this checkout"
            + both SHA-256 values + first differing offset + the usual causes
```

Equal bytecode means equal app code, and the app code holds the framework id as a literal, so the id is exact. This is
not a new assumption: Torq's test suite already requires the bare build to equal the `main.hbc` written by NitroUI's
own `bundleStaticFramework` for both platforms (`packages/torq-cli/test/nitro-ui.test.ts:79-90`, design item 22 in
[torq.md](torq.md) "Phase 3"), and NitroUI's Xcode and Gradle Release builds call that same function
(`bundleApp.ts:37-39` and `:50-55` at `v0.3.0`; the Gradle task passes `--release --static-framework-output`,
`NitroUIAppPlugin.kt:121-135`). Torq passes the same `hermesc` flags (`packages/torq-cli/src/bundle/hermes.ts:8`).

**Measured on Release builds.** One fresh `create-nitro-ui@0.3.0` app, built on macOS with Xcode 27.2 and JDK 17;
Torq's bare build was compared with the bundle inside each build (Additional Resources). Every artifact measured was
byte-equal to the bare build, with Hermes bytecode version 100: a simulator `.app`, an `.apk`, an unsigned iOS device
archive, an `.ipa` zipped by hand from it, and an Android `.aab`. Not measured: a signed, exported `.ipa` (export needs
an Apple team), `hermesc` on Linux, and NitroUI versions other than 0.3.0.

**The framework id depends on the bundler's working directory.** Rolldown names each module by its path relative to the
directory it runs in (`// ../src/torq-framework-pin.ts` from `ios/`, `// src/torq-framework-pin.ts` from the app root),
and the framework code NitroUI hashes changes with them (its chunk name and the id differ). Run from the wrong folder,
the bytecode differs at byte 12 and the framework id changes; this was measured on both platforms. `buildBundle` runs
the split in `buildCwd` (`build.ts:28-32`): the Xcode project's folder for iOS, where Xcode's "Bundle JavaScript" phase
runs (`cd <app>/ios` in the build log), and the app root for Android. With that folder both platforms matched. On iOS,
the CLI process's own working directory and the checkout's absolute path did not change the bytes; neither was varied on
Android. Moving `node_modules` relative to the app does change the id, as [torq.md](torq.md) "Risks" already says.

The cost: `register` must run in the checkout, with the dependencies, that made the build. In CI that is the job that
just built it. The CLI's error says so. Register the exact file that is uploaded to the store: a different export or
a rebuild can carry another build number, and devices then match no registered row (D15).

**No build resource in 0.5.** A resource needs a writer, and nothing in 0.5 can write one for NitroUI. React Native's
design defines its resource format together with the code that writes it, and widens `register` to read it then.

#### The two commands, step by step

`runBinaries(ctx, args, deps): Promise<number>` returns the exit code, as `runPublish` does.

`torq binaries register <artifact> [--dry-run] [--json]`:

1.  Read `torq.json` for `appId`. Without one: exit 1.
2.  `readArtifact(path)`: the platform, binary version, config block, embedded bundle and its Hermes version
    (`hermesVersion` from `torq-protocol`). Any refusal above: exit 1.
3.  Compare the block's app id with `torq.json`'s `appId`. Different: exit 1.
4.  `buildBundle({ root, app, platform, nitro, releaseId, banner: false }, realBuildDeps)` with a fixed placeholder
    `releaseId` (with `banner: false` the id is not in the output). Compare the bytes with the embedded bundle
    (`firstDifference`). Different: exit 1 with both SHA-256 values (`sha256Hex`) and the first differing offset.
5.  `headCommit(root)`: the commit and the dirty flag, or null with the registered-outside-git note.
6.  With `--dry-run`: print the result, `result: "checked"`, exit 0. Nothing below runs, so `--dry-run` needs no
    console URL, credential or network (the `torq.json` that `scripts/pack-smoke.ts` writes has no `console`).
7.  `consoleUrl(ctx)` (`commands/console.ts:35`; it refuses without a console), `readCredential(root, ctx)`
    (`config.ts:147`), and `requireRegisterServer` (health `schema` at least 13). Any failure: exit 1.
8.  `POST /v1/dash/binaries`. 201 is `registered`, 200 is `already_registered`; both print the floor from `minSeq` and
    exit 0. 409 `binary_conflict`, or any other error: exit 1 with the server's message.

`torq binaries unregister --platform ios|android --version <v> [--framework-id <id>]`:

1.  `--platform` must be `ios` or `android`, and `--version` is required. Otherwise: exit 1 before any request.
2.  `consoleUrl`, `readCredential` and `requireRegisterServer`, as in `register` step 7.
3.  `BinariesApi.binaryFrameworks(appId, platform)`, the `group=framework` read. A version matches when its
    `binaryVersion` equals `--version` exactly and, with `--framework-id`, its framework id equals that id.
4.  No match: exit 1, "no build 2.4.0/45 is known for ios". More than one: exit 1, listing each framework id, and
    asking for `--framework-id`. One match with `firstSeen` set: exit 1, "devices have launched this build", pointing
    to Remove a wrong binary row.
5.  One match not launched yet: name it, then `DELETE /v1/dash/binaries`. 200: exit 0, printing that registering the
    build again takes a new floor. 404 or 409 (a first launch came in between): exit 1 with the server's message.

#### Output

Text, on success:

```text
ios 2.4.0/45 (dev.example.app, channel production, signed answers)
  framework id: 9c0e5d…  (nitro-ui@0.3.0, proved: embedded main.hbc equals this checkout's build)
  bytecode: Hermes 100, 812,344 bytes, sha256 41aa…
  commit: a1b2c3d
registered on https://console.example.com
  floor: releases published after seq 812 (now) reach this build from its first launch
```

For a later channel of a build, or a registration over a launched row, the floor is the row's old one and the last line
says so: `floor: seq 812, taken 2026-12-01 when the build was first registered or launched; releases published on
production since then reach this build from its first launch`.

`--json` prints one object on stdout; progress (`Building ios`) goes to stderr, as `--check` does
(`publish.ts:370`):

| Field | Type | Meaning |
|-------|------|---------|
| `result` | `"registered" \| "already_registered" \| "checked" \| "error"` | `checked` is a successful `--dry-run`. |
| `binary` | object or null | What was read and proved; null when reading failed. |
| `binary.platform`, `binaryVersion`, `appId`, `channel` | string | From the artifact. |
| `binary.commit` | string or null | The proof checkout's HEAD; null outside git. |
| `binary.minSeq` | number or null | The floor recorded; null for `checked`. |
| `binary.frameworkId`, `framework`, `engine` | string | The proved identity. |
| `binary.bytecodeVersion` | number | Hermes bytecode version of the embedded bundle. |
| `binary.bundleSha256` | string | SHA-256 of the embedded bundle. |
| `binary.signedAnswers` | boolean | From the config block. |
| `warnings` | string[] | For example another framework id on the same version. |
| `error` | `{ message }` or null | Set when `result` is `error`. |

Exit 0 for `registered`, `already_registered` and `checked`; 1 for `error`. A usage error exits 1 before any output.

### 2. The binary record

Migration `packages/torq-server/migrations/0013_binary_registration.sql` only adds columns:

```sql
ALTER TABLE binaries ADD COLUMN launched INTEGER NOT NULL DEFAULT 1; -- 0 while a registered build has no first launch
ALTER TABLE binaries ADD COLUMN registered_at TEXT;      -- `torq binaries register`; NULL for a build nobody registered
ALTER TABLE binaries ADD COLUMN framework TEXT NOT NULL DEFAULT 'nitro-ui';
ALTER TABLE binaries ADD COLUMN engine TEXT;             -- what computed framework_id, e.g. 'nitro-ui@0.3.0'
ALTER TABLE binaries ADD COLUMN bytecode_version INTEGER; -- the embedded bundle's Hermes bytecode version
ALTER TABLE binaries ADD COLUMN bundle_sha256 TEXT;      -- the embedded bundle's SHA-256
ALTER TABLE binaries ADD COLUMN registered_channel TEXT; -- the config block's channel (D14)
ALTER TABLE binaries ADD COLUMN registered_commit TEXT;  -- git HEAD of the proof checkout; NULL outside git (D14)
ALTER TABLE binaries ADD COLUMN registration_id TEXT;    -- random per register request, to tell two requests apart
```

Migration 0019 adds `binary_channels(app_id, platform, framework_id, binary_version, channel, bundle_sha256,
registered_at, registered_commit, registration_id)`, keyed by those five, because one version can have several
variants that differ only by channel (staging and production schemes, a free and a paid edition). The `binaries`
columns above keep the first registration's facts, so a Worker built before 0019 reads them unchanged. The migration copies every
registered row into the new table. A later channel adds a row there and leaves `min_seq` alone: the floor of a build is
the moment its first registration was made. A later variant therefore is offered the releases published on its channel
between the two registrations on its first launch, and the ancestry guard never checked them against its commit. One
floor is a choice: a launch does carry a channel, but the build's row, and the `getsNow` of a launched build, stay one.

The table then has 16 columns: the 7 it has today and these 9. The existing columns keep `NOT NULL` and their 0.4
meaning on every launched row:

*   `first_seen`: the build's first launch. A registration inserts the registration time here, because the column
    cannot be NULL, and the first launch overwrites it. Readers show it only when `launched` is 1.
*   `min_seq`: the floor taken when the row is inserted, `COALESCE(MAX(seq), 0)`, as today, by a registration or a
    first launch, whichever comes first. Nothing changes it after.

**Why a flag with a default.** The only new fact is whether a device has launched the build. `DEFAULT 1` makes every
row that exists today, and every row an older device Worker inserts while `torq deploy` runs, launched, which is what
they are; only a registration writes 0. So the migration needs no backfill, and no reader or writer needs a rule for
rows written during a deploy. Adding columns keeps the migration additive like 0010 to 0012, needs no `CHECK`s, and
leaves every column the old Workers read with its old type and meaning (Alternatives D and O).

**How each existing reader treats a row not launched yet.** Each statement that reads `binaries` was checked against
the code:

| Reader | What a row not launched yet does | Change needed |
|--------|----------------------------------|---------------|
| `NEWER_CANDIDATES_SQL` (`launch.ts:82-88`) | uses the row's `min_seq` from registration, so releases published since are offered on the first launch | none |
| `minSeqWarning` (`experiments.ts:205-226`) | warns when the registration floor lies between the arms' `seq`s, which is true for the build's devices too; its text says the build "was first seen after" a release | the text says "was registered after" when `launched` is 0 |
| `SIGNED_APPS_SQL` (`checks/run.ts:60`) | counts the row when its config block has `SignedAnswers` (D11) | none |
| `listBinaries` (`admin.ts:275-290`) | lists the id with `MIN(first_seen)`, the registration time for an id only registered; it cannot tell registered from reported | none: only a 0.4 CLI or a CLI without a console URL reads it, and both count the id as reported (section 4) |
| dash `binaries` (`dash-reads.ts:474-497`) | returns `first_seen`, which holds the registration time; `getsNow` is the newest release above the registration floor, right for the registered channel and wrong for others | `firstSeen` null when `launched` is 0, new fields, `getsNow` null for a row not launched yet of another channel, the grouped form (section 3) |
| channel page `newestBinary` (`channel.tsx:546`) | sorts by `firstSeen` with `localeCompare`, which a null would break | read launched rows only |

These statements were run on `bun:sqlite` (Bun 1.4.0) over a 0.4 row, the migration, a row inserted afterwards by the
old `INSERT OR IGNORE` (it reads as launched), a registration, a registration over a launched row (it stays launched
and keeps its `first_seen` and `min_seq`), a release published after the registration, and three launches. The first
launch of the registered build changed one row, set `launched` and `first_seen`, and kept `min_seq`, so the release
published after registration is above the floor. The second launch, and a launch of the 0.4 row, changed none.
Cloudflare D1 is checked by PR 2's tests in the Workers runtime.

### 3. Server routes

**Device Worker, launch** (`recordEvents`, `launch.ts:220-256`). Today's `INSERT OR IGNORE` (`launch.ts:233-243`)
becomes an upsert that records the first launch, and it writes `framework`:

```sql
INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers, framework)
  SELECT ?1, ?2, ?3, ?4, ?5, COALESCE(MAX(seq), 0), ?6, ?7 FROM releases WHERE true
  ON CONFLICT (app_id, platform, framework_id, binary_version) DO UPDATE
    SET launched = 1, first_seen = excluded.first_seen, signed_answers = excluded.signed_answers
    WHERE binaries.launched = 0
```

(`WHERE true` keeps SQLite from reading `ON CONFLICT` as part of the `SELECT`.) A new build is inserted with its floor,
and `launched` takes its default 1, as today. A launch of a known launched build matches the conflict and the `WHERE`
fails, so it writes nothing, as `INSERT OR IGNORE` did. A registered build's first launch updates the row once, and the
`SET` list leaves `min_seq` out, so the floor taken at registration stays. The write count per binary version stays
one, so [torq.md](torq.md) "Cost model" ("`binaries`: nothing after the first launch ever") holds. `framework` is
`req.framework ?? 'nitro-ui'`; a launch request may carry a value outside `FRAMEWORKS` (`torq-protocol/src/api.ts:35`),
and the column stores it as sent. `launch.ts` exports the statement as `BINARY_UPSERT_SQL`, so the cost test runs the
same text. The update leaves a registered row's `framework`, `engine`, `bytecode_version`,
`bundle_sha256` and `registered_at` alone.

The candidate read (`NEWER_CANDIDATES_SQL`, `queryCandidates`) is unchanged. The launch sends this write in the same
round trip as that read, not after it, and the order does not matter: a registered row's floor is never written by the
launch, so the first launch reads the floor set at registration, and a build with no row gets `COALESCE(MAX(seq), 0)`
from the read's fallback and from the insert alike.

**Device Worker, `GET /v1/admin/binaries`** (`device.ts:75-76`, `admin.ts:275-290`): unchanged. It lists registered
rows too, with the registration time as `firstSeen` for an id only registered, and cannot tell them apart. The 0.5 CLI
reads the console instead (section 4).

**Measured size.** The launch statement above and the two new error codes (below) were applied to a scratch copy of
`torq-server` and `torq-protocol`, and `src/device.ts` was built with the options of `build.ts:22-30` (schema 13):
55,090 bytes before, 55,359 with the launch statement, and 55,399 with the error codes too, against the limit of
56,570 (`scripts/size-check.ts:15`). The device Worker carries `ERROR_CODES` because its error answers use it. D5
states the result.

**Console Worker, `POST /v1/dash/binaries`** (`release.upload`; admin token, releaser or owner, releaser service token):

```ts
// RegisterBinaryRequest in packages/torq-protocol/src/console.ts
{ appId, platform, frameworkId, binaryVersion, framework, engine, bytecodeVersion, bundleSha256, signedAnswers,
  channel, commit /* 40 hex, or null */ }
// RegisterBinaryResponse
{ binary: DashBinary, minSeq: number, alreadyRegistered: boolean, floorSet: boolean, floorAt: string,
  sameVersion: { frameworkId: string; source: 'reported' | 'registered' }[] }
```

`binary` is the row as the list returns it. Its `getsNow` is worked out for the registered channel: the release this
build's devices will be offered on their first launch, or null when there is none yet. `minSeq` is the row's floor, the
one recorded now or, when the build was already known, the one it had. `floorSet` is true only when this request
inserted the row and so took the floor; `floorAt` is when the row's floor was taken: the earlier of its first registration and its first
launch, since a launch moves `first_seen` and leaves `min_seq`. The JSON of `torq binaries register` carries both, `null` when nothing was registered. The CLI uses them to say so for a later channel instead of printing `(now)`. `binary.firstSeen` is null unless the build has
launched.

The route reads the body with `readObject` (`dash-team.ts:23`) and passes it to `parseRegisterBinary`, a new
function in `torq-protocol/src/api.ts` beside `parseLaunchRequest`, so it uses that file's own `str` and `matching`
helpers and the launch request's field rules (`identity()`, `api.ts:401-413`). A `ValidationError` becomes `badRequest`
(400 `invalid_request`), as in `admin.ts:343-348`. The rules: `appId` a slug, `platform` `ios` or `android`,
`binaryVersion` at most 64 characters; `frameworkId` and `bundleSha256` 64 lowercase hex; `framework` one of
`FRAMEWORKS` (`api.ts:36`); `engine` 1 to 64 printable characters; `bytecodeVersion` an integer from 1 to 2^31 - 1;
`channel` a slug, as in a launch request; `commit` 40 or 64 lowercase hex, or null. `ERROR_CODES`
(`api.ts:128-151`) gains `binary_conflict` and `binary_reported`, both 409.

Handling: one `DB.batch`, then one read back. `registerBinary(db, …)` takes the database as a parameter, so a test
can pass `racing` (`test/experiments-helpers.ts:87`). The time comes from `requestNow` (`clock.ts:15`). The server
makes a random `registration_id` for each request with `randomToken` (`encoding.ts:23`), as experiments make an `op`
token that every later statement in their batch checks (`experiments.ts:1-5`, `:317-320`). The audit statement uses
`AUDIT_INSERT` (`releases.ts:268`) and `actorOf` (`permissions.ts:90`).

1.  The batch has five statements, in this order.
    1.  The first inserts the row with `min_seq = COALESCE(MAX(seq), 0)`, `first_seen` and
        `registered_at` set to now, `launched = 0`, the registration facts and the `registration_id`. On a conflict with an
        existing row it sets only the registration facts and the `registration_id`, and only `WHERE bundle_sha256 IS NULL`:
        a launched row gains them and keeps `launched`, `first_seen`, `min_seq` and `signed_answers`, so registering late
        never moves a floor; a row already registered is not touched.
    2.  The second deletes this build's `binary_channels` rows when this request filled in the `binaries` row
        (`WHERE EXISTS` a row with this request's `registration_id`): the rows already there are left by a `binaries` row
        someone deleted by hand and a launch recreated, and must not stand in for this registration. It keys on the
        request's token, not on time, because two registrations can commit in another order than their clocks.
    3.  The third copies `binaries.registered_channel` into `binary_channels` when it is missing, which is what a console
        Worker built before 0019 leaves when it runs after the migration.
    4.  The fourth inserts the request's channel into `binary_channels` (migration 0019: one row per build and channel,
        with that registration's bundle hash, commit, time and `registration_id`), `ON CONFLICT DO NOTHING`, only when
        this request filled in the row or its signed answers, bytecode version and framework equal the row's (they are
        stored once per build, so a channel whose artifact differs is not recorded, and the read below answers 409
        `binary_conflict`). So a second variant of one version (staging and production, a free and a paid edition)
        registers beside the first and keeps the build's floor.
    5.  The fifth inserts the `binary.registered` audit row (`target` `<appId>/<platform>/<frameworkId>`; detail with
        the version, framework id, bundle hash, channel and commit) only `WHERE EXISTS` a `binary_channels` row with this
        request's `registration_id`.
2.  Read the channel's row back by primary key, with the other framework ids for this app, platform and version
    (`sameVersion`):
    *   No channel row: the build's signed answers, bytecode version or framework differ from the request's: 409
        `binary_conflict`.
    *   The channel's `bundle_sha256` differs from the request's: 409 `binary_conflict` ("2.4.0/45 is already registered with
        framework id 9c0e… and another embedded bundle"), whether that registration came earlier or concurrently.
    *   The channel's `registration_id` is this request's: 201, `alreadyRegistered: false`. Two requests in the same millisecond still
        differ here, so only one gets 201 and one audit row.
    *   The same channel with the same `bundle_sha256` and another `registration_id`: 200, `alreadyRegistered: true`; nothing was written.

**Console Worker, `DELETE /v1/dash/binaries?appId&platform&frameworkId&binaryVersion`** (`release.upload`). Deletes
the row and its `binary_channels` rows only `WHERE launched = 0`, with a `binary.unregistered` audit row in the same batch (its detail lists every removed channel in `channels`). A launched row gives 409
`binary_reported`: "devices have launched this build; see Remove a wrong binary row"
([self-hosting-and-costs.mdx](../../apps/docs/content/docs/self-hosting-and-costs.mdx)). A missing row gives 404.

**Console Worker, `GET /v1/dash/binaries`** (`read`) gains, per row, `source`, `registeredAt`, `framework`, `engine`,
`bytecodeVersion`, `bundleSha256` and `channel` (when the build is registered for the asked channel, that channel with its own bundle hash, time and registration; else the first registration's). Its `firstSeen` keeps its name and meaning
and becomes `string | null`: null when `launched` is 0. The read still orders by `first_seen DESC`. `getsNow` keeps its
subquery with one more condition: for a row not launched yet and not registered (in `binary_channels`, or by `registered_channel` alone when it has no channel rows) for the asked channel it is null, because
that build's devices never ask this channel. For every other row it is unchanged; for a row not launched yet on this
channel it is the release its devices will be offered on first launch.

Both reads join `binary_channels` only for a row whose `registered_at` is set, so channel rows left by a hand-deleted
row show nothing until the next registration replaces them.

With `group=framework` it returns one entry per framework id instead, for the CLI. A version registered for several
channels appears once per channel (the query left-joins `binary_channels` and takes the channel, commit and time from
that row; a version nobody registered appears once with nulls):

```sql
SELECT b.framework_id, MIN(CASE WHEN b.launched = 1 THEN b.first_seen END) AS first_seen, MAX(b.launched) AS launched,
       MIN(b.registered_at) AS registered_at, MAX(b.signed_answers) AS signed_answers,
       json_group_array(json_object('binaryVersion', b.binary_version,
         'firstSeen', CASE WHEN b.launched = 1 THEN b.first_seen END,
         'registeredAt', IIF(c.channel IS NULL, b.registered_at, c.registered_at),
         'channel', COALESCE(c.channel, b.registered_channel),
         'commit', IIF(c.channel IS NULL, b.registered_commit, c.registered_commit))) AS versions
FROM binaries b LEFT JOIN binary_channels c ON c.app_id = b.app_id AND c.platform = b.platform
  AND c.framework_id = b.framework_id AND c.binary_version = b.binary_version AND b.registered_at IS NOT NULL
WHERE b.app_id = ? AND b.platform = ? GROUP BY b.framework_id
ORDER BY MIN(b.first_seen) DESC, b.framework_id
```

```ts
// DashBinaryFrameworksResponse in packages/torq-protocol/src/console.ts
frameworks: {
  frameworkId: string
  firstSeen: string | null           // the earliest first launch; null when only registered
  registeredAt: string | null
  source: 'reported' | 'registered'  // 'reported' when any version of this id has launched
  versions: {                        // sorted by binaryVersion
    binaryVersion: string
    firstSeen: string | null         // this version's first launch
    registeredAt: string | null
    channel: string | null           // registered channel; null for a version nobody registered
    commit: string | null            // registered commit
  }[]
  signedAnswers: boolean
}[]
```

A version with `registeredAt` set and `firstSeen` null is not launched yet. `json_group_array` keeps no order, so the
Worker sorts each `versions` array by `binaryVersion` in code.

It has no row limit, because `publish` must see every framework id: the per-version list stops at 100 rows
(`dash-reads.ts:40`), so an old framework id could fall off it. Its size grows with store builds, not launches
(Non-Functional Requirements, "Scale").

The write routes and the grouped read are on the console because the device Worker has about 1,480 bytes of headroom
today and every launch loads it (`size-check.ts:1-4`). The console accepts the same bearer tokens (`dash.ts`,
`handleDash`, and `permissions.ts:55-61`). Where `torq.json` gets its `console` URL, and what happens without one, is
in section 4.

### 4. `publish`, `--check` and `doctor`

`collectFindings` (`publish.ts:218-259`) keeps one binaries read per platform, now
`GET /v1/dash/binaries?group=framework` on the console URL from `torq.json`, with the credential `publish` already
reads (`readCredential`; the console accepts the admin token and service tokens, `permissions.ts:55-61`).

**The console read.** `BinariesApi.binaryFrameworks(appId, platform)` (PR 4, in `api.ts`, built like
`AnnouncementsApi`, `api.ts:158-196`) sends the read with `signal: AbortSignal.timeout(10_000)`. A network error, the
timeout, a 5xx answer and a body that is not JSON (the `SyntaxError` from `JSON.parse` in `callServer`) all become one
`ConsoleUnreadableError` that names the console URL and the reason. A 401 or 403 stays an `HttpError`. A 200 without
`frameworks` returns null, which means a 0.4 console. The new signature is:

```ts
collectFindings(root: string, config: TorqConfig, api: AdminApi | null, binaries: BinariesApi | null, ctx: Context,
  options: FindingsOptions & { channel: string; mode: 'check' | 'publish' | 'doctor'; force: boolean },
): Promise<Findings>
```

It reads `binaries` when it is set, and `api.binaries` when it is null (no console URL) or answered null (a 0.4
console). `api` still serves the signed-answer rules. Each built platform now carries:

*   `known`: `'reported'` (some version of this id has launched), `'registered'` (only registered), `'no'` (neither),
    or null (not checked: no server or credential, as in `doctor`). It replaces `reported: boolean | null` in `Built`.
*   `firstSeen` (the earliest first launch of this id), `registeredAt`, and the versions of this id that are not
    launched yet.
*   `others`: every other framework id in the response, with its source, dates and versions (the reach report).
*   `signedBinaries` as today; a registered build with `SignedAnswers` counts (D11), so the signed-answer rules
    (`publish.ts:146-195`) apply before its first launch.

**Channel.** A registered version counts for the channel it was registered for (`options.channel ?? config.channel`,
`publish.ts:411`, is the channel being published). An id that is registered only for other channels is `known: 'no'`
here, and the refusal and `--check` say "registered for channel beta only". A reported id counts on every channel, as
today: a launch request writes no channel.

**The ancestry guard (D14).** For each platform, the CLI takes the versions of the framework id being published that
are not launched yet, whose channel is the one being published and whose commit is set. If there are none, the guard
does nothing. Otherwise, in the app root, for the commit C of each such version (`packages/torq-cli/src/git.ts`):

1.  `git rev-parse --is-inside-work-tree`. Outside a git checkout: refuse.
2.  If `git rev-parse --is-shallow-repository` prints `true`:
    `git fetch --no-tags --shallow-since=<the earliest registeredAt among these versions, minus one day> origin
    <HEAD's commit>`. It fetches HEAD's history back to about the registration. `register` recorded HEAD at
    registration, so C was committed before `registeredAt`; the day absorbs a difference between the committer's clock
    and the server's. If the fetch fails (no `origin`, no network, no credential): refuse.
3.  `git merge-base --is-ancestor C HEAD`. Exit 0: this version passes. A full clone skips step 2 and goes straight
    here.
4.  Otherwise, if the clone is still shallow, `git fetch --no-tags --unshallow origin <HEAD's commit>` and step 3
    again. `--shallow-since` stops at the first commit older than the date on each path, so a commit on the path with an
    older committer date (a rebase that kept dates, a skewed clock) can hide C; the full history settles it. If the
    fetch fails: refuse.
5.  Otherwise HEAD does not contain C: refuse. In a full history `is-ancestor` exits 1, or 128 when C is not in the
    clone at all; both mean HEAD does not contain C.

Every git command runs with `GIT_TERMINAL_PROMPT=0`, so a missing credential fails at once instead of waiting for a
password nobody types, and with a timeout: 10 seconds for a local command, 120 seconds for a fetch. A fetch that times
out counts as a failed fetch.

The guard never fetches C by itself: a depth-1 fetch of C makes C present without the commits that join it to HEAD,
and `is-ancestor` then exits 1 for a real ancestor (Additional Resources, "Commit-ancestry guard in a shallow clone").
The fetches add history to the checkout's `.git` and never change the working tree. With `actions/checkout`'s defaults
the credential it stores in the local git config lets these fetches run; a job that sets `persist-credentials: false`
gets the refusal below.

The outcome table under The ancestry guard (D14):

| Outcome | `publish` | `--check` |
|---------|-----------|-----------|
| HEAD contains every guarded commit | publishes | no effect |
| HEAD does not contain one (step 5) | refuses, exit 1, naming each build, its commit and channel (CUJ 4) | exit 1, same reason |
| A fetch failed (steps 2 and 4) | refuses, exit 1: "this clone is shallow and fetching its history from origin failed (<git's message>), so Torq cannot show this release is not older than build 2.4.0/45. Fetch the full history (actions/checkout `fetch-depth: 0`) or pass --force" | exit 1, same reason |
| Not a git checkout (step 1) | refuses, exit 1: "not a git checkout, so Torq cannot show this code is not older than build 2.4.0/45; publish from the repository, or pass --force" | exit 1, same reason |
| A guarded version has no commit (registered outside git) | the registered-outside-git note: "build 2.4.0/45 was registered outside git; Torq cannot check this release is not older" | the same note |

`--check` prints each refusal without its "or pass --force", because `--check` does not take `--force`
(`publish.ts:52-53`). `publish --force` skips the guard entirely: it runs no git command and fetches nothing, as it
skips the framework id check. A note is used only for a registration with no commit, because then nothing can be
checked. The guard stops once the build has launched: from then on a release
published later is offered to it exactly as it is today for any build, so the old-line risk is the one torq.md already
lists. The guard compares HEAD only: uncommitted changes in the publishing checkout are not looked at, as `publish`
does not look at them today.

**Rebuilt version (D15).** For a registered version V not launched yet, if another version of the same id has the same
marketing version (the part before `/`) with another build number, and its `firstSeen` is later than V's
`registeredAt`, the CLI prints: "devices first reported 2.4.0/46 on this framework id after 2.4.0/45 was registered. If
the store build is 2.4.0/46, the uploaded file was not the registered one: register the file you upload. 2.4.0/45
stays registered." This is the rebuilt-version note. A version with another marketing version (a TestFlight 2.4.1, a
hotfix 2.3.2) is a different build and prints nothing. The registered-build note (D7) for V still prints, because V may
still ship.

**When the console fails.** The CLI tells the failures apart (`callServer`, `api.ts:34-63`):

| Console answer | `--check` | `publish` |
|----------------|-----------|-----------|
| 200 with `frameworks` | as described here | as described here |
| 200 without `frameworks` (a 0.4 console, which ignores `group`) | admin read, as 0.4; a 0.4 server holds no registrations | the same |
| No `console` in `torq.json` | admin read and the no-console note (below) | the same; `register` needs a console URL, so a `torq.json` without one has no registrations of its own |
| 401 or 403 (`HttpError`) | exit 1: the credential is the problem | the same |
| `ConsoleUnreadableError` (network error, timeout, 5xx, or a 200 that is not JSON, such as a proxy's page) | exit 1: "the console at <url> could not be read (<reason>), so registered builds were not checked; try again" | exit 1, the same message with "or pass --force"; nothing is uploaded |

With a console in `torq.json`, `--check` and `publish` give the same answer from the same read, so a `--check` that
passed is never followed by a `publish` that refuses on the same state. A 0.4 `--check` exits 1 the same way when its
admin read fails.

`publish --force` still reads the console, to print the registered-build note, the rebuilt-version note and the reach
report. If the read fails with `ConsoleUnreadableError`, it prints the console-unreadable note ("note: the console
could not be read (<reason>), so registered builds were not checked; publishing because of --force") and publishes. A
401 or 403 still exits 1, because the upload would be refused too. `doctor` never exits 1 for the console: on either
failure its platform line reads `known to the server: not checked (<reason>)`, and it goes on. A React Native project
reads the plain list of builds a second time, for the reach report and the bytecode check. The same rules apply to
that read, with its own wording: a 5xx or timeout stops `publish` without `--force` ("... so the Hermes bytecode
versions of registered builds were not checked; try again, or pass --force"), and `--force` prints "note: <platform>:
the Hermes bytecode versions of registered builds were not checked (<reason>); publishing because of --force". The
grouped read has already answered, so the reach report stays, but without the rows it cannot tell other frameworks'
ids apart and lists none. Later platforms do not read the rows again, and print the same note with their own name, but
each still makes its grouped read: it decides whether binaries with signed answers exist, so the protocol v2 refusal
(section 4) applies with `--force` too. Skipped on those platforms: the bytecode check and the other frameworks' ids.

**`--check`.** `ota` is true when `known` is `reported` or `registered`. The exit codes are unchanged: 0 when every
platform is known, 10 when one is not, 1 on any error, and 1 beats 10 (`publish.ts:355-404`). An ancestry refusal is
an error. Lines:

```text
ios: can ship as an update (framework id 9c0e… registered 11 Dec, no device has launched it yet)
ios: note: build 2.4.0/45 is registered; its devices get this update from their first launch.
ios: builds on other framework ids won't get this update: 5d27… (2.3.0/41, 2.3.1/42)
```

For an id registered only for another channel, the line is `ios: needs a store build (framework id 9c0e… is registered
for channel beta only)`, and the exit code is 10.

The JSON adds four keys to each `platforms[]` entry, in every outcome (`otherFrameworkIds` arrives with the reach
report, PR 6):

| Field | Type | Meaning |
|-------|------|---------|
| `source` | `"reported" \| "registered" \| null` | Why `ota` is true; null when `ota` is false. |
| `registeredAt` | string or null | When a build with this id was registered. |
| `unlaunched` | array | `{ binaryVersion, channel, registeredAt, commit }` for each version of this id not launched yet. |
| `otherFrameworkIds` | array | `{ frameworkId, source, firstSeen, registeredAt, binaryVersions }` for each other id, newest first. |

The keys hold facts only. The guard's result is the exit code and the message, as for every other refusal.
`ota: false` still always means no device reported the id and no build registered it. The existing `firstSeen` key
keeps its name and meaning, the earliest first launch, so it is null for an id only registered.

**`publish`.** The refusal (`publish.ts:460-466`) fires only when `known` is `'no'` for some platform: neither reported
nor registered for this channel. Its message gains one line: "If the store build exists, register it: torq binaries
register <artifact>". The ancestry guard runs after it. When the release is published and the id has versions on this
channel that are not launched yet, whether or not the id is also reported, `publish` prints for each:

```text
  note: build 2.4.0/45 is registered and no device has launched it yet. Its devices are offered this release from
  their first launch.
```

This is the registered-build note (D7).

After the "Published" lines, the reach report prints at most five other ids per platform, newest first, then
"and N more". It is a note, never an error.

**`doctor`** (`publish --dry-run`, `publish.ts:97-111`): the line `reported by devices: yes|no|not checked` becomes
`known to the server: reported since 8 Dec | registered 11 Dec, not launched yet | no | not checked`, then one line
per version not launched yet with the guard's result and any D15 note, then the reach lines. `doctor` never refuses.

**Without a console URL.** `torq deploy` writes `console` into `torq.json` on Cloudflare (`deploy.ts:384`) and on Docker
(`deploy-docker.ts:56`), and `torq init --target docker` writes it at once (`init.ts:55`). A Cloudflare `torq init` does
not, so an app that has run `init` but not `deploy`, or whose `torq.json` was written by hand (as
`scripts/pack-smoke.ts` does), has none. Then `publish`, `--check` and `doctor` read `GET /v1/admin/binaries` as 0.4
does. That read lists ids only registered too, so they count as reported (with the registration time as `firstSeen`),
and the CLI prints the no-console note once: "note: torq.json has no console, so registered builds look like launched
ones; run torq deploy to add it". The exit codes are those of 0.4. The same fallback applies when the console is 0.4: it
ignores `group` and returns `binaries` without `frameworks`.

**Reach report scope.** A launch request writes no channel, so the report covers every channel of the app and platform
and says so once ("Torq does not record which channel a device uses"). hot-updater's `reach.ts` reads the channel's
newest releases instead; Alternative G explains why this design does not.

### 5. Console

`packages/torq-dashboard/src/routes/channel.tsx` `Binaries` (`:269-363`), using the new `DashBinary` fields:

*   **First seen**: for a row not launched yet, "Not launched yet", with a second muted line "Registered 11 Dec". For a
    row both registered and launched: the first launch time, and a muted "Registered" word whose tooltip has the date.
    `RelTime` (`components/rel-time.tsx:9`) takes no null, so the cell renders it only when `firstSeen` is set.
*   **Gets**: `getsNow` names the release a registered build's devices get on first launch (above its registration
    floor), or "The store build" when there is none. A row not launched yet and registered for another channel shows
    "Registered for beta" instead.
*   **Cards under 640 px** get the same two states.
*   **`newestBinary`** (`:546`), which names the store version in the release table's Store build row, reads only rows
    with `source: 'reported'`, because a registered build has no devices on the Store build row yet.
*   **Empty state** (dashboard.md "Words on screen", `copy.ts:170-171`): the line becomes "A build appears when you
    register it with torq binaries register, or when it first launches." The title stays. The console's UI checklist
    ([dashboard.md](dashboard.md), "UI checklist for console PRs") runs on this change.

No new screen, dialog or motion. The states for a row not launched yet are added to `/_kit`, the console's gallery of
its own components (dev build only, [dashboard.md](dashboard.md)), and to the Playwright screen tests
(`tests/fixtures/seed.ts` writes one registered row).

### 6. Ready for React Native

React Native's design (fourth in 0.5's build order, before assets) depends on this record. What exists after this
design:

*   `binaries.framework` is written by every launch (`req.framework`) and by `register`, so a React Native build's rows
    say `react-native` from its first launch.
*   `engine` lets RN's fingerprint change how it hashes without reading as a native change: two builds with different
    engines are compared by engine first, as hot-updater stores `hot-updater/nitro-ui@1` beside its hash.
*   `bytecode_version` and `bundle_sha256` let a later check refuse an update whose Hermes version no registered build
    can run, and let asset and error-report designs name the exact embedded bundle.
*   RN's design defines any resource its builds carry (for example a file naming the framework id, written by its Expo
    config plugin and bare-RN build step) together with the code that writes it. It also decides the embedded bundle
    paths (`main.jsbundle`, `index.android.bundle`) and widens `register`'s accepted frameworks.

Nothing in 0.5 reads `framework`, `engine` or `bytecode_version` to choose behaviour; `publish` still matches framework
ids only, and the dash `getsNow` subquery still counts only NitroUI releases (`dash-reads.ts:478-484`).

### Compatibility

| Combination | Behaviour |
|-------------|-----------|
| CLI 0.5, server 0.4 | `register` and `unregister` refuse before any request: "this server is too old to register builds; run torq deploy" (health `schema` below 13). `publish` and `--check` work as in 0.4: the 0.4 console ignores `group`, so the CLI falls back to the admin read and every id counts as reported. |
| CLI 0.5, no `console` in `torq.json` | `register` and `unregister` refuse: "torq.json has no console yet. Run `torq deploy` first" (`commands/console.ts:38`). `publish` and `--check` use the admin read, count ids only registered as reported, and print the note in section 4. |
| CLI 0.4, server 0.5 | The admin read is unchanged, so `--check` and `publish` treat an id only registered as reported (the old CLI only checks that the id is listed, `publish.ts:236-237`), with the registration time as `firstSeen`. A release it publishes reaches the registered build, as with a 0.5 CLI. The old CLI runs no ancestry guard; the upgrade note in `CHANGELOG.md` and `publishing.mdx` says to upgrade every machine that publishes before registering builds. |
| Old device Worker over migration 0013 (during `torq deploy`) | Unchanged behaviour. Its `INSERT OR IGNORE` names its six columns, so new rows take `launched = 1` and are launched, which they are. If it serves the first launch of a registered build, it ignores the row, and the new Worker sets `launched` at that build's next launch. |
| Any device, any SDK | Unchanged. The launch request and answer are the same. |

The console ships inside the server, so the two always match.

### Sections of earlier designs this amends

Each section, or each named part of one, is written by exactly one pull request, given in brackets (Detailed
Implementation Plan). PR 1 adds a pointer to this document from each.

*   [torq.md](torq.md):
    *   "D1 schema" (the Cloudflare D1 tables, not decision D1): the new `binaries` columns; `min_seq` is taken when
        Torq first learns of a build, by registration or first launch; `first_seen` is the first launch once `launched`
        is 1 (PR 2).
    *   "Choosing the response": the floor of a registered build is the newest `seq` at registration, so releases
        published after registration reach it from its first launch (PR 2).
    *   "Handling a launch request", step 4: the upsert in place of `INSERT OR IGNORE` (PR 2).
    *   "Cost model": the `binaries` line still holds; registration writes happen on the console (PR 2).
    *   "CLI", in three parts: `torq binaries` (PR 4); `publish` reading the console and `publish`'s rule for
        registered ids, in the publish steps at line 376 and CUJ 5 (PR 5); the reach report (PR 6).
    *   "Risks & Mitigations": the `binaryVersion` row, since a registration takes the floor the same way a first
        launch does and needs a releaser credential (PR 2); the "fix published during store review" row, since a
        registered build gets it (PR 4); the framework pin row at line 1945, where "refuses an id no device reported"
        becomes "no device reported and no build registered" (PR 5). The framework pin is the file `torq init` writes
        so that app-only changes keep the framework id.
    *   "Future Improvements": `torq binaries register` is done; the line pointing at it is replaced by a pointer here
        (PR 4).
*   [labels-check-reports.md](labels-check-reports.md):
    *   Non-Goals, "A store-build registry": superseded by this design (PR 4).
    *   "2. `torq publish --check`": `ota` covers registered builds; the `source`, `registeredAt` and `unlaunched` keys;
        the new lines; with a console URL, a console failure exits 1 (PR 5). The `otherFrameworkIds` key (PR 6).
    *   Alternative H, the first-release-gap Risk row and Future Improvements: closed, for the check and for delivery
        when the build is registered before the release is published (PR 5).
*   [dashboard.md](dashboard.md): "Console API" (`GET` with its `group=framework` form and a nullable `firstSeen`,
    `POST` and `DELETE /v1/dash/binaries`), "Permissions" (the two writes use `release.upload`) and "Data model" (the
    `binaries` columns) (PR 2); "Screens" (the Binaries table states) and "Words on screen" (the empty-state line, the
    two audit sentences) (PR 7).
*   [protocol-v2.md](protocol-v2.md), "Server", "Which binaries use signed answers": a registered row's
    `signed_answers` comes from its config block until the first launch (PR 2).
*   [AGENTS.md](../../AGENTS.md), "Rules that protect users" (D7): "`torq publish` refuses a framework id that no
    device has reported and no build registered for that channel carries (`--force` overrides, and no device gets
    it). It also refuses, unless `--force`, code whose checkout does not contain the commit of a registered build on
    that framework id and channel that no device has launched yet." The second sentence only makes `publish` stricter
    (PR 5).

### Docs pages

Each page is changed by the pull request whose behaviour it describes (Detailed Implementation Plan).

*   `apps/docs/content/docs/publishing.mdx`: a new "Register a store build" section (what `register` reads and proves,
    running it in the build's checkout, the refusals, a GitHub Actions step after the build; PR 4); "Check before you
    publish" (registered builds, the new JSON keys; the first-release gap paragraph at line 118 now points to
    registering; PR 5) and its reach lines (PR 6); "Releases and store builds" (line 179; PR 5): a build registered
    before a release is published gets that release from its first launch, so "publish the fix again after the build
    ships" (line 183) applies only to builds nobody registered. The same section says: stop publishing old-line
    releases on a channel from the moment a new build is registered for it, not from when it ships, or give each
    maintained store line its own channel; the ancestry guard refuses an old-line release that would reach a
    registered build not launched yet, and fetches the history it needs in a shallow CI clone (a job with
    `persist-credentials: false` needs `fetch-depth: 0`). It also says to register the exact file uploaded to the
    store.
*   `apps/docs/content/docs/cli-reference.mdx`: `torq binaries register | unregister` (PR 4); the new `publish`,
    `--check` and `doctor` lines and the no-console note (PR 5); the reach lines (PR 6).
*   `apps/docs/content/docs/console.mdx`: the channel page's binaries (line 40) list registered builds (PR 7).
*   `apps/docs/content/docs/how-it-works.mdx`: the `binaryVersion` paragraph (line 82): the server records when it
    first learns of each binary version, by registration or first launch, and never offers it a release created
    before then (PR 2).
*   `apps/docs/content/docs/experiments.mdx`: the warning at line 51 and the limits at lines 138 and 206 say "first
    seen or registered", because a registration also sets a build's floor (PR 2).
*   `apps/docs/content/docs/limitations.mdx`: a registration is trusted from the credential (the server cannot check
    the artifact); a registered build that never ships keeps `--check` at 0 until it is unregistered (PR 4).
*   `apps/docs/content/docs/self-hosting-and-costs.mdx`: "Remove a wrong binary row" (line 136) starts with
    `torq binaries unregister` for rows not launched yet (PR 4).
*   `CHANGELOG.md`: a line under Unreleased for each of PRs 2 and 4 to 7, a line under Internal for PR 3, none for
    PR 1.

## Alternatives Considered

### Alternative A: Search the executable or dex strings for the framework id (hot-updater)

hot-updater's import reads 64-hex literals from the Mach-O `__cstring` section or the dex string pool, and refuses when
there is not exactly one.

*   **Pros:** works from the artifact alone, in any checkout or none.
*   **Cons:** the framework id is compiled by Static Hermes into C, and nothing guarantees it lands as one plain
    literal; the app's own code may hold other SHA-256 strings. "Exactly one candidate" does not show that the
    candidate is the framework id.
*   **Reason for Rejection:** Rejected by author: a framework id that is wrong lets a device-crashing update through
    the one CLI check that stops it.

### Alternative B: Parse the Hermes string table of the embedded bundle

*   **Pros:** reads the embedded bundle only, with a real parser instead of a byte search.
*   **Cons:** the string table lists every literal without the code around it, so the framework id is still picked as
    "the one 64-hex string", as in A. Parsing bytecode instructions to find the comparison ties Torq to Hermes
    internals that change between versions.
*   **Reason for Rejection:** Rejected by author: it picks a candidate as A does, with more code. The byte comparison
    is exact and reuses `buildBundle` and the existing parity test.

### Alternative C: A build-phase step that writes a framework-id resource into NitroUI builds now

An Xcode run-script phase and a Gradle task, added by `torq init`, run Torq's bare build after NitroUI bundles, compare
it with `main.hbc`, and write the resource into the app.

*   **Pros:** `register` would then work from the artifact anywhere, without the checkout that built it.
*   **Cons:** it edits every app's Xcode project and Gradle file, doubles bundling time in every Release build, breaks
    when NitroUI changes its build phases, and proves the id the same way `register` does.
*   **Reason for Rejection:** Rejected by author for NitroUI 0.3.x, because byte parity held for every artifact kind
    measured (section 1). If PR 4's smoke check or a user finds a build that is not byte-equal, this alternative comes
    back. A resource format is defined later, together with the code that writes it: in React Native's design, or for
    NitroUI through an upstream hook (Future Improvements).

### Alternative D: Copy the table to make `first_seen` and `min_seq` nullable

*   **Pros:** NULL `first_seen` would mean "no device has launched it" without a new column.
*   **Cons:** a non-additive migration (create, copy, drop, rename) with `CHECK`s; and with registration taking the
    floor (D4), `min_seq` is never NULL, so only "launched yet" needs a value of its own, which one added column gives.
*   **Reason for Rejection:** Rejected by author: a `launched` flag with a default keeps the migration additive and
    every reader right (the table in section 2).

### Alternative E: The first launch sets the floor, as in 0.4

Registration would leave `min_seq` empty and the build's first launch would take it, as it does for a build nobody
registered.

*   **Pros:** the floor would always come from a device, never from whoever runs `register`.
*   **Cons:** every release published while the build is in review would sit at or below the floor and never reach it,
    which is the problem registration exists to solve. It also needs `min_seq` to be nullable, which is the table copy
    of Alternative D.
*   **Reason for Rejection:** Rejected by author: the floor stops a build being offered code older than what it
    shipped with, and a release published after registration is not older. The remaining risks are in Risks &
    Mitigations.

### Alternative F: A separate `binary_registrations` table

*   **Pros:** the launch statement and the device Worker would not change; unregistering could never touch device data.
*   **Cons:** every reader of "known framework ids" (admin read, console read, publish, later React Native's check)
    would union two tables; the claim and the evidence for one build would live apart, and every reader would have to
    merge them to give one `source` per id.
*   **Reason for Rejection:** Rejected by author: with one row per build every reader reads one row and no reader
    merges, and the device Worker change it avoids is the launch statement measured in D5.

### Alternative G: A per-channel reach report from releases (hot-updater `reach.ts`)

hot-updater reads the channel's 20 newest enabled releases and lists the other fingerprints among them.

*   **Pros:** scoped to the channel being published to.
*   **Cons:** one more request per platform; it misses builds that never had a release on the channel (they get
    nothing from this update either); a release's framework id says a build existed once, not that it still does.
*   **Reason for Rejection:** Rejected by author: the binaries read `publish` already makes lists the builds devices
    actually ran. The report says it covers every channel. A channel written on each launch would need a launch-path
    write and is left out (Non-Goals).

### Alternative H: Register by version and framework id, without an artifact

`torq binaries register --platform ios --version 2.4.0/45` would record the id of the code in the working tree.

*   **Pros:** no artifact, no zip or plist reading, no rebuild comparison.
*   **Cons:** nothing ties the id to a build that exists. A typo in the version, or a build made from another commit,
    is recorded as fact, and `--check` says 0 for code no build runs.
*   **Reason for Rejection:** Rejected by author: a registration should be as hard to get wrong as a first launch.

### Alternative I: Upload the artifact so the server can check it

*   **Pros:** the server would hold proof, not a claim.
*   **Cons:** store artifacts run to hundreds of megabytes, past the Worker request limit and into R2 storage; the
    server cannot run the bundler to repeat the proof anyway.
*   **Reason for Rejection:** Rejected by author. The upload would cost storage and hit the request limit, and the
    server still could not repeat the proof, so it would hold the file without checking more than it does now. The
    trade-off accepted: the server trusts a `release.upload` credential (D10), which can already `publish --force`,
    and every registration is in the audit log.

### Alternative J: Register from a build-phase hook that posts to the server (EAS, hot-updater)

*   **Pros:** no CI step to forget.
*   **Cons:** a credential on every machine that builds, including developers' laptops.
*   **Reason for Rejection:** Rejected by author: a credential on every build machine leaks more widely than a CI
    step using the token `publish` already has (Non-Goals).

### Alternative K: Shorebird's rule: no patch without a registered release

*   **Pros:** every update is tied to a build that was registered before it; no update can target a build nobody
    declared.
*   **Cons:** every team would have to register every build before the first update; builds that predate registration
    (every 0.4 build) would need a migration path.
*   **Reason for Rejection:** Rejected by author. Making registration required would stop updates to every 0.4 build
    until someone registers it, and add a required CI step for every team. The trade-off accepted: a first launch alone
    still makes an id known, so a team that never registers keeps 0.4's first-release gap.

### Alternative L: Extend the device Worker's `GET /v1/admin/binaries` for `publish`

Add `source`, `registeredAt` and `binaryVersions` to the admin read on the device Worker, and keep `publish` reading
it.

*   **Pros:** `publish` would keep one URL, and work with no console in `torq.json`.
*   **Cons:** two reads (admin and console) would each need the launched rules and a shared module, and the device
    Worker, which every launch loads, would carry about 230 more bytes for a read no device makes.
*   **Reason for Rejection:** Rejected by author: the console already serves the binaries list and accepts the same
    credentials, and the device Worker's size budget is kept for the launch path; without a console URL the CLI falls
    back to the unchanged admin read and says so.

### Alternative M: Ancestry guard that requires a full clone (documentation only)

The guard would run `is-ancestor` on the clone as it is, refuse when the clone is shallow, and the docs would tell
every team to set `fetch-depth: 0` on jobs that publish.

*   **Pros:** no network call inside `publish`; the CLI never changes the checkout's `.git`.
*   **Cons:** `actions/checkout` clones at depth 1 by default, so every existing CI job that publishes would fail the
    day its first build is registered (CUJ 3), until someone finds the docs line. `fetch-depth: 0` fetches the whole
    history on every run, a cost paid on every push to save one on the runs that need it.
*   **Reason for Rejection:** Rejected by author: the CLI can fetch exactly the history it needs, and only when the
    clone is shallow and a build is not launched yet. `fetch-depth: 0` stays as the documented fix when that fetch
    fails.

### Alternative N: A note instead of a refusal when ancestry is unknown or false

`publish` would print a warning and publish anyway when HEAD does not contain the registered commit or the history is
missing.

*   **Pros:** no CI job ever fails because of the guard.
*   **Cons:** the old-line hotfix of CUJ 4 would reach 2.4.0 devices on their first launch; a note in a CI log is read
    after the release is live, if at all.
*   **Reason for Rejection:** Rejected by author: the guard exists to stop that release, and `--force` is the existing,
    explicit way to publish anyway. Notes are kept for the one case where nothing can be checked: a registration made
    outside git.

### Alternative O: A `first_launched` time column instead of the `launched` flag

A nullable `first_launched` would hold the first launch time, and `first_seen` would become "when Torq first learned of
the build".

*   **Pros:** the first launch time and the registration time would each have a column of their own.
*   **Cons:** every existing row needs a backfill (`first_launched = first_seen`); rows an older Worker inserts during a
    deploy have it NULL, so every reader needs an expression for them and `register` needs a rule so `unregister`
    cannot delete such a row; and `first_seen` would change meaning for every reader that exists today.
*   **Reason for Rejection:** Rejected by author: the flag's default answers all three, and `first_seen` keeps its 0.4
    meaning. The registration time is in `registered_at`.

## Risks & Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| A bundle built by Xcode's or Gradle's script phase is not byte-equal to Torq's bare build (cwd, flags, environment) | `register` refuses every build of that kind | Measured on one fresh `create-nitro-ui@0.3.0` app built on macOS: byte-equal for a simulator `.app`, an unsigned iOS device archive and an `.ipa` zipped by hand from it, an `.apk` and an `.aab` (section 1). Not measured: a signed, exported `.ipa`, other NitroUI 0.3.x versions. The evidence is recorded in the Designs pull request description; PR 4's smoke check (`register --dry-run` on each artifact kind `smoke:pack --native` builds) makes the parity evidence repeatable in the repository. A failure there sends the design back to Alternative C. |
| The bundler runs in another folder than the native build's | The framework id changes and the bytes differ, so `register` refuses | Measured on both platforms: Torq's split runs in `buildCwd` (`ios/` for iOS, the app root for Android), the folders Xcode and Gradle use. Measured on iOS only: the CLI's own working directory and the checkout's path do not change the bytes. A NitroUI release that moves its script phase, or an Android difference, would show in PR 4's smoke check. |
| `hermesc` output differs between macOS and Linux | A build made on a Mac and registered on Linux is refused | Register in the job that built the artifact. The docs say so; the error names the host as a cause. |
| `register` runs in a checkout that does not match the build | Refused, CI step fails | The message lists the causes and asks to register in the build's job. Never recorded wrong. |
| A registered build is never shipped (rejected in review) | `--check` says 0 for code no device runs, and its commit keeps guarding the channel | `torq binaries unregister`; `limitations.mdx` names it. The console marks the row "Not launched yet". |
| The shipped build is not the registered file (another export or rebuild with a new build number) | Devices match no registered row; the fix published during review misses them, as in 0.4; `--check` still says 0 | D15 prints a note once the shipped build has launched with the same marketing version; the docs say to register the exact file uploaded. |
| A shallow CI clone meets a registered build not launched yet | The guard needs history the clone lacks | The CLI fetches it from `origin` (section 4; the experiment in Additional Resources). Only a failed fetch refuses, and its message names `fetch-depth: 0` and `--force`. |
| Publishing outside git meets a registered build not launched yet | `publish` and `--check` exit 1 | The message names `--force`. Refusing is the safe side: the guard cannot show the code is not older. |
| The console fails while `publish` or `--check` runs | The CI step fails; nothing is uploaded | Both exit 1 and name the failure; a rerun answers once the console does. A 0.4 `--check` fails the same way when the device Worker cannot be read. |
| A build is registered long after it was made | Releases published between the build and its registration are at or below the floor and never reach it | Unchanged from 0.4: without registration such releases miss the build too. The docs say to register in the job that builds. |
| Older code is published after registration (a 2.3.x hotfix on the same framework id while 2.4.0 is in review; the framework pin makes a shared id the common case) | Without a guard, 2.4.0 devices would be offered code older than what they shipped with, from their first launch. Registration widens this window from "after first launch" to "after registration". | D14: `publish` and `--check` refuse, unless `--force`, when the checkout does not contain the registered build's commit, and name the build (CUJ 4). After the build's first launch the guard stops and the risk is today's ([torq.md](torq.md) "Risks", the store-review row): one channel per maintained store line, or stop old-line releases. |
| A releaser registers a wrong or bogus id or version | `--check` says 0 for code no device runs, and a release published for that id reaches nobody; a real version registered early gets its floor early | No device can receive code built for another framework: the server offers a release only to devices reporting its id, a device reports the id of the framework in its own executable (`globalThis.__nitroUIFramework.id`, `updateRuntime.ts:15-17`), and NitroUI's app code throws if that id differs from the one it was built for. This assumes the reported id and the embedded bundle stay consistent, which NitroUI's check enforces. Registration needs a `release.upload` credential, which can already `publish --force`; every registration is in the audit log; `unregister` removes a row not launched yet; D14 guards an early floor. |
| The upsert writes on every launch by mistake | Cloudflare D1 writes per launch, the cost model breaks | `WHERE binaries.launched = 0`; a Cloudflare-only test asserts `rows_written` is 0 for a second launch with no events. |
| The first launch moves the floor by mistake | A fix published during review is skipped again | `min_seq` is not in the `SET` list; `launch.test.ts` checks a register, publish, first-launch sequence offers the release and leaves `min_seq` as registered. |
| The Android version string read differs from the device's (`versionCodeMajor`) | The registered row is never matched by the build's devices | Vectors in `artifact.test.ts` pin `versionName/longVersionCode`, including a manifest with `versionCodeMajor`. `--check` still works by framework id. |
| Malicious or corrupt artifacts (zip bombs, deep XML) | The CLI hangs or exhausts memory | The adapted reader keeps hot-updater's limits: inflate budget, per-entry caps, depth limits, a timeout. |
| The device Worker grows past its budget | CI's `size` step fails | D5's measurement leaves room under the limit; PR 2 runs `bun run --cwd packages/torq-server size`. |
| `torq.json` has no console URL | Registered builds look like launched ones in `publish` and `--check` | The CLI says so once and names `torq deploy`; the exit codes are those of 0.4, never stricter. |

## Non-Functional Requirements

*   **Security:** no verification step on the device changes. `register` reads no signing key and needs a credential
    with `release.upload`; `--dry-run` needs none. What keeps a device from wrong code is unchanged: signature, hash,
    bytecode version and framework id checks on the device, and the server's filter on the device's own framework id.
    Registration moves a build's floor earlier, to its registration. Between registration and the build's first
    launch, D14 refuses a release whose checkout does not contain the registered commit; after the first launch the
    old-line risk is the one [torq.md](torq.md) "Risks" already lists. Signing keys and tokens are never printed; the
    recorded commit is a git hash, not a secret. The guard's fetches use the git credential the checkout already has
    and print git's message, never the credential.
*   **Privacy:** the artifact stays on the machine that runs `register`; the server stores one `binaries` row of 16
    columns per build, none of them personal.
*   **Cost:** no new request or read per launch. A build's first launch writes one row, as before. Registration writes
    two rows (binary and audit) on the console Worker, once per build. In a shallow CI clone the guard fetches HEAD's
    history since about the registration, and the full history only when that does not settle it.
*   **Performance:** `register` costs one bare build per artifact, the same as `publish --check` for one platform.
*   **Scale:** the grouped read (`group=framework`) returns every row for one app and platform, with no row limit. It
    reads through the primary key's leading columns (`app_id`, `platform`; `0002_binary_version.sql:11`), and
    `json_group_array` builds one array per framework id. The row count is the number of store build versions, not
    launches: each version object is about 200 bytes, so 1,000 versions answer in about 200 KB (an estimate, not a
    measurement). PR 2's test reads 150 versions of one id. If an app ever has far more, the read can drop versions
    older than the newest launched one per id.
*   **Size:** the device Worker gains the launch statement and the two error codes, +309 bytes measured (D5).
*   **Rollout:** server, console and CLI ship together in 0.5. `torq deploy` applies 0013 before the Workers. No new
    store build is needed for anything here.
*   **Rollback:** an older CLI keeps working against the new server (Compatibility). Rolling the server back differs
    by target, because 0013 is never undone:
    *   **Cloudflare:** an older CLI's `torq deploy` refuses to deploy over a server whose `/v1/health` reports a higher
        schema (`refuseDowngrade`, `packages/torq-cli/src/commands/deploy.ts:115-136`, called at `:235-239`).
        `torq deploy --force` from the 0.4 CLI deploys the 0.4 Workers over the 0013 database. They run there: 0013
        only adds columns, their statements name the columns they use, and `launched` defaults to 1 (Compatibility,
        "Old device Worker over migration 0013"). A registered row then reads as a launched build to them.
    *   **Docker:** the 0.4 image does not start on the 0013 database. Its migration runner refuses a database that has
        a migration it does not know, and touches nothing (`packages/torq-server/src/adapters/migrate.ts:79-89`). The
        rollback is to start the 0.4 image on the backup the 0.5 image made before it applied 0013:
        `torq-12-<time>.db` in the backups folder (`migrate.ts:58-69`, `:95-96`). Registrations, releases and first
        launches since then are lost; a build that launched since then is inserted again at its next launch, with a
        new floor.

## Additional Resources

*   [torq.md](torq.md): "Compatibility", "Choosing the response", "D1 schema", "Handling a launch request", "Cost
    model", "CLI".
*   [labels-check-reports.md](labels-check-reports.md): "2. `torq publish --check`", Alternative H.
*   [dashboard.md](dashboard.md): "Console API", "Permissions", "Screens", "Words on screen".
*   [AGENTS.md](../../AGENTS.md): "Rules that protect users".
*   **Byte-parity check, 2026-12-11.** A script ran `buildBundle({ ..., banner: false })` with the real split and
    `hermesc` steps (`realBuildDeps`, `build.ts:21-25`) and compared its bytecode with the embedded bundle of Release
    builds of a fresh `create-nitro-ui@0.3.0` app, made with the packed 0.4.1 tarballs from `2a5091f` (Xcode 27.2,
    JDK 17). All were byte-equal with the split in `buildCwd`, Hermes bytecode version 100: the simulator `.app` and
    `.apk` that `smoke:pack --native` builds, an unsigned `xcodebuild archive` for `generic/platform=iOS`, an `.ipa`
    zipped by hand from it (`-exportArchive` needs an Apple team), and a `bundleRelease` `.aab`. With the split in
    another folder the bytes differed at byte 12 on both platforms. The two runs' bundle sizes differ (about 50 KB with
    the client setup that `smoke:pack --native` makes, `scripts/pack-smoke.ts:208-222`, which adds `TorqProvider` and
    so Torq's JavaScript; about 10 KB without it); each build was compared with the bare build of the same app state.
    The JSON results, bundles and script are recorded in the Designs pull request description; PR 4
    turns the comparison into the `register --dry-run` step of `smoke:pack --native`, so it is repeated from the
    repository.
*   **Commit-ancestry guard in a shallow clone, 2026-12-12.** Git 2.54.0, a `file://` remote speaking protocol v2, a
    copy of this repository with 30 commits added on `main` after the registered commit C and a hotfix commit on a
    branch from an older commit. Each checkout was made as `actions/checkout` makes it (`git fetch --depth=1 origin
    +<sha>:refs/remotes/origin/<name>`). Results:
    *   Depth 1, HEAD on `main`: C absent; `merge-base --is-ancestor` exits 128.
    *   Then `git fetch --shallow-since=<date before C> origin <HEAD>`: 32 commits, C present, exit 0.
    *   Instead, `git fetch --depth=1 origin <C>`: C present but `is-ancestor` exits 1, though C is an ancestor.
        Fetching C alone gives a false "not contained", so the guard never does it.
    *   HEAD on the hotfix branch: after `--shallow-since`, C absent; after `--unshallow`, the full history (139
        commits) and still exit 128: HEAD does not contain C.
    *   An ancestor path with one commit dated before the cutoff: `--shallow-since` stops there and C is absent;
        `--unshallow` then gives exit 0. This is why step 4 exists.
    *   An unreachable `origin`: the fetch exits 128, and the guard refuses.
    *   A full clone with C on another branch: exit 1.
    *   Not run against GitHub. `actions/checkout` itself fetches by commit SHA, which is what steps 2 and 4 do.
*   NitroUI source ([margelo/nitro-ui](https://github.com/margelo/nitro-ui), tags `v0.3.0` and `v0.4.0`):
    `packages/bundler/src/staticFramework.ts`, `release.ts`, `plugins.ts`; `packages/nitro-ui-cli/src/bundleApp.ts`,
    `buildIOS.ts`; `packages/nitro-ui-cli/android/gradle-plugin/.../NitroUIAppPlugin.kt`.
*   hot-updater ([gronxb/hot-updater](https://github.com/gronxb/hot-updater) at
    [`332f131`](https://github.com/gronxb/hot-updater/tree/332f131c29c08b58f6e7ad575046829c5fad0c6f), MIT):
    `packages/protocol/src/nativeArtifact/` (artifact reader, adapted),
    `packages/hot-updater/src/utils/fingerprint/reach.ts` (idea only),
    `docs/content/docs/(latest)/guides/native-build.mdx` ("Import a build made elsewhere").
*   `@expo/fingerprint` 0.23.0 ([expo/expo at
    `0eec306`](https://github.com/expo/expo/tree/0eec3061943c639cf28d5b6f0e90df5ccc8c07ba/packages/@expo/fingerprint),
    MIT) and eas-cli ([expo/eas-cli at
    `888a6b9`](https://github.com/expo/eas-cli/tree/888a6b99ab00115d238830770b399bac67c7aa13/packages/eas-cli/src/fingerprint),
    MIT): fingerprint sources and `fingerprint:compare`, for the engine field and the later `--compare`.
*   Shorebird ([docs](https://docs.shorebird.dev/), repository
    [shorebirdtech/shorebird at `26ac904`](https://github.com/shorebirdtech/shorebird/tree/26ac904b7c35c218b86f718e2c0f5c8f1b88ea64),
    Apache-2.0): releases are registered before patches. Capgo ([CLI docs](https://capgo.app/docs/); the backend is
    AGPL and was not read for code). CodePush `--targetBinaryVersion`
    ([microsoft/code-push-server at `ff1d84c`](https://github.com/microsoft/code-push-server/tree/ff1d84cde0e18e5760df7b9622c46d5cad236016),
    `cli/README.md`).

## Future Improvements

*   **`torq binaries register --compare <a> <b>`**: why two framework ids differ (NitroUI version, React version, pin
    file, lockfile digest), stored with the registration so the evidence does not expire, as it does in EAS.
*   **An upstream NitroUI hook** that writes the framework id beside `main.hbc` (proposal to add to
    `docs/upstream/nitro-ui-bundle-hooks.md`), so `register` can read it from any NitroUI build without a rebuild. Its
    format is defined with that code.
*   **`torq binaries list`**, if the console and `--check` turn out not to be enough.
*   **A console check "first launch skipped a newer release"**, for builds nobody registered: when a build first
    launches and a release for its framework id was published shortly before, open an item that suggests registering
    builds in CI.
*   ~~**A bytecode check on publish**: refuse an update whose Hermes bytecode version no registered or launched build
    of that framework id runs.~~ Done as warnings in [reported-bytecode.md](reported-bytecode.md): devices report the
    version at launch, and `publish` warns on a reported mismatch. Only a registered React Native build refuses.
*   **`unregister` in the console**, on the menu of a row not launched yet.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Seven pull requests. Each builds, passes the checks, and updates the docs pages its change touches. The body of this
document names them as "PR n". Each one below opens with its commit subject and the branch it starts from.

*   **Order.** PR 1 merges first. PR 2 and PR 3 branch from `main` after it. PR 4 stacks on PR 2 and PR 3. PR 5 stacks
    on PR 4, because its e2e check registers a build and its refusal names `torq binaries register`. PR 6 stacks on
    PR 5. PR 7 stacks on PR 2. When two PRs touch the same file (`publishing.mdx`, `cli-reference.mdx`,
    `publish.ts`), the one that merges second rebases.
*   **CHANGELOG.** PRs 2 and 4 to 7 each add a line under Unreleased; PR 3 adds one under Internal; PR 1 adds none.
*   **Earlier designs.** PR 1 adds pointers. Each later PR writes the content of the sections it amends, as assigned in
    "Sections of earlier designs this amends".

### PR 1: The design

Commit subject `Designs: binary registration`. Base: `main`.

*   `docs/designs/binary-registration.md` (Create): this document, after review.
*   `docs/designs/torq.md`, `labels-check-reports.md`, `dashboard.md`, `protocol-v2.md` (Modify): a pointer to this
    document from each section in "Sections of earlier designs this amends".
*   The pull request description records D7's approval (D7).

### PR 2: Registered rows on the server

Commit subject `Server: register store builds before their first launch`. Base: `main`, after PR 1.

1.  `packages/torq-server/migrations/0013_binary_registration.sql` (Create): the added columns exactly as in "The
    binary record", with a header comment on `launched` and its default, `first_seen` holding the registration time
    until the first launch, and why the old Worker keeps working.
2.  `packages/torq-protocol/src/api.ts` (Modify): `ERROR_CODES` gains `binary_conflict: 409` and
    `binary_reported: 409`; `parseRegisterBinary(body: unknown): RegisterBinaryRequest`, beside `parseLaunchRequest`,
    throws `ValidationError` under the rules in "Server routes".
3.  `packages/torq-protocol/src/console.ts` (Modify): `DashBinary` gains `source`, `registeredAt`, `framework`,
    `engine`, `bytecodeVersion`, `bundleSha256` and `channel`, and its `firstSeen` becomes `string | null`;
    `BinarySource`, `DashBinaryFrameworksResponse`, `RegisterBinaryRequest` and `RegisterBinaryResponse` (with
    `minSeq`).
4.  `packages/torq-server/src/launch.ts` (Modify): `recordEvents` runs the upsert from "Server routes", exported as
    `BINARY_UPSERT_SQL`, and binds `req.framework ?? DEFAULT_FRAMEWORK`; its comment explains `WHERE launched = 0`, why
    it writes once, and why `min_seq` is not in the `SET` list. `NEWER_CANDIDATES_SQL` is unchanged; its comment says
    the floor may come from a registration. This is the device Worker's only change besides the two error codes.
5.  `packages/torq-server/src/experiments.ts` (Modify): `minSeqWarning` selects `launched` and says "was registered
    after" for a row not launched yet.
6.  `packages/torq-server/src/dash-binaries.ts` (Create): `registerBinary(db, …)` (`readObject`, then
    `parseRegisterBinary` inside a `try` that turns `ValidationError` into `badRequest`; the batch with `requestNow`,
    `randomToken`, `AUDIT_INSERT` and `actorOf`; the read back; 201, 200 or 409) and `unregisterBinary(db, …)` (the
    guarded delete with its audit row). Console only; `device.ts` must not import it.
7.  `packages/torq-server/src/dash.ts` (Modify): `POST` and `DELETE` `/v1/dash/binaries` with action `release.upload`,
    beside the existing `GET` (`:133`).
8.  `packages/torq-server/src/dash-reads.ts` (Modify): `binaries` selects the new columns, returns `firstSeen` only for
    launched rows, keeps its order, adds the channel condition to its `getsNow` subquery, returns the new fields, and
    serves the `group=framework` form with each `versions` array sorted in code.
9.  `packages/torq-dashboard/src/routes/channel.tsx` (Modify): only what the type change needs to compile: `RelTime`
    rendered only when `firstSeen` is set (`:335`, `:350`), and `newestBinary` from launched rows (`:546`). The visible
    change is PR 7. `routes/kit/kit.tsx` and `tests/fixtures/seed.ts` need no change: the kit builds no `DashBinary`,
    and the seed's rows (`seed.ts:525`) take `launched = 1` from the default.
10. Tests, in `packages/torq-server/test/` (each Modify unless marked Create):
    *   `migrations.test.ts`: the cases that call `migrateBefore()` with no end (around lines 753, 822, 838) get
        `'0013'`. A new "0013_binary_registration over the earlier migrations" case: earlier rows survive with
        `launched` 1; an old-Worker `INSERT OR IGNORE` after the migration inserts a row with `launched` 1.
    *   `launch.test.ts`, register then publish then first launch: register through `consoleCall`, publish a release
        for that framework id, then the build's first launch is offered it; `min_seq` stays as registered, `launched`,
        `first_seen` and `signed_answers` are set, the registration columns are kept; the second launch changes
        nothing. A release published before registration is not offered. Registering a launched build leaves its
        `launched`, `first_seen` and `min_seq`. `framework` is stored from the request. A build nobody registered: its
        first launch inserts one row with `launched` 1, `first_seen` the launch time, `min_seq` the newest `seq` and
        `registered_at` NULL, and its second launch writes no row.
    *   `admin.test.ts`: `GET /v1/admin/binaries` is unchanged and lists an id only registered.
    *   `console-binaries.test.ts` (Create), with `adminHeaders` (`console-helpers.ts:8`), `seedToken` and `auditFor`
        (`token-helpers.ts:41`, `:78`) and `racing` (`experiments-helpers.ts:87`): register (201, `minSeq` equal to the
        newest `seq` at that moment, `launched` 0, `getsNow` for the registered channel, one audit row); again (200
        `alreadyRegistered`, no second audit row); another bundle (409 `binary_conflict`); over a launched row (fills
        the facts, keeps `launched`, `first_seen` and `min_seq`, so `unregister` then gives 409 `binary_reported`); two
        requests raced through `racing` (one 201, one 200, one audit row); a body that is not an object, and one with a
        bad field, each 400 `invalid_request`; `registered_channel` and a 40-hex and a 64-hex `registered_commit`
        stored and returned; `sameVersion`; permissions (viewer 403, releaser and releaser service token allowed,
        admin token allowed); unregister (a row not launched yet deleted with an audit row, a launched row 409
        `binary_reported`, a missing row 404); the list's new fields and a null `firstSeen`; the `group=framework` form
        (sources, dates, each version's first launch, channel and commit, versions sorted, signed answers, no row limit
        with 150 versions).
    *   `console-read.test.ts`: `:113` lists `/v1/dash/binaries` among the read paths, and `:121` expects 405 for a
        `POST` to each; that path now takes `POST`, so the loop leaves it out of that one assertion. The rows at
        `:804-810` gain the new fields (`source: 'reported'`, `registeredAt: null`, `framework: 'nitro-ui'`, the rest
        null). New: the dash `getsNow` of a registered row names the release published after registration on its
        channel, and is null on another channel.
    *   `cloudflare-only/launch-cost.test.ts`: with `BINARY_UPSERT_SQL`, `rows_read` unchanged for a launch of a
        registered and of a launched build; `rows_written` 0 for the second launch with no events.
    *   `experiments.test.ts`: a registration whose floor lies between two arms gives the `min_seq` warning, with
        "was registered after".
11. Docs (Modify): [torq.md](torq.md) "D1 schema", "Choosing the response", "Handling a launch request", "Cost model",
    and the `binaryVersion` row of "Risks & Mitigations"; [dashboard.md](dashboard.md) "Console API", "Permissions",
    "Data model"; [protocol-v2.md](protocol-v2.md) "Which binaries use signed answers"; `how-it-works.mdx` (line 82);
    `experiments.mdx` (lines 51, 138, 206); `self-hosting-and-costs.mdx` ("Remove a wrong binary row" mentions
    registered rows).

`health.ts` needs no change: `__TORQ_SCHEMA__` becomes 13 from the file name (`build.ts:5-15`).

### PR 3: Store artifact readers in the CLI

Commit subject `CLI: read Info.plist, Android manifests and zips`. Base: `main`, after PR 1.

1.  `packages/torq-protocol/src/bytecode.ts` (Create): `HERMES_MAGIC` and `hermesVersion(head)`, moved from
    `packages/torq-server/src/bytecode.ts:4-11`. That file (Modify) imports them; `e2e/lib/world.ts` (Modify) drops
    `hermesVersionOf` (`:76-78`) and its callers in `e2e/run.ts` (`:437`, `:673`, `:746`) use `hermesVersion`. No
    third copy is written.
2.  `packages/torq-cli/src/artifact/zip.ts` (Create): central directory, stored and deflate entries through
    `DecompressionStream('deflate-raw')`, with the inflate budget, per-entry cap and declared-size check. Adapted from
    hot-updater `packages/protocol/src/nativeArtifact/zip.ts` (MIT), credited in the header.
3.  `packages/torq-cli/src/artifact/plist.ts` (Create): binary (`bplist00`) and XML property lists. Adapted from
    hot-updater `plist.ts` (MIT).
4.  `packages/torq-cli/src/artifact/android-manifest.ts` (Create): binary XML (`.apk`) and protobuf `XmlNode`
    (`.aab`), returning `package`, `versionName`, `versionCode`, `versionCodeMajor` and each `<meta-data>` entry as its
    typed value or a reference. Adapted from hot-updater `androidManifest.ts` (MIT); `versionCodeMajor` and the typed
    values are Torq's additions.
5.  `packages/torq-cli/src/artifact/read.ts` (Create): `readArtifact(path) -> ArtifactInfo` (the table in "Reading a
    store build", the refusals, the Android value rule, `hermesVersion` from `torq-protocol`). No network and no build.
6.  `packages/torq-cli/test/fixtures/artifacts/` (Create):
    *   `manifests/*.xml`: small `AndroidManifest.xml` sources: a release build; one with `versionCodeMajor`; one whose
        `versionName` makes the binary version longer than 64 characters; one with typed values (`SIGNED_ANSWERS`
        `true`, a channel `2024`); one with `dev.torq.APP_ID` as `@string/app_id`; one without `dev.torq.SERVER`.
    *   `make-manifests.ts`: run by hand, never in CI. For each source it runs `aapt2 link` against `android.jar` and
        takes `AndroidManifest.xml` from the output (binary XML), then `aapt2 convert --output-format proto` (protobuf
        `XmlNode`). The header names the build-tools and platform versions it was run with. Its outputs, `*.axml` and
        `*.pb`, are committed beside it.
    *   A binary and an XML `Info.plist`, one `Torq` block without `Server`, and a short Hermes header.
    *   `make-fixtures.ts`: builds the zips and `.app` folders at test time, so no archive is committed.
    *   No debuggable manifest for NitroUI: a Debug build is told apart by its embedded bundle, which is text, not
        Hermes bytecode. The reader does read `android:debuggable` for React Native builds (react-native.md, section 8),
        whose Debug-like variants still carry Hermes bytecode.
7.  `packages/torq-cli/test/artifact.test.ts` (Create): each kind reads the same facts; each refusal, including a block
    without `Server` and a resource reference; the typed values read as the device's text (`true`, `2024`); binary
    versions as the device computes them (`2.4.0/45`; `1.2/4294967301` with a major of 1, with a comment that devices
    below API 28 report `1.2/5`; a versionName cut at 64 characters); a zip bomb and a truncated zip are refused within
    the budget.

No command uses the readers yet; PR 4 does.

### PR 4: `torq binaries`

Commit subject `CLI: torq binaries register and unregister`. Base: stacks on PR 2 and PR 3.

1.  `packages/torq-cli/src/commands/binaries.ts` (Create): `runBinaries(ctx, args, deps): Promise<number>`, with
    `register` and `unregister` as numbered in "The two commands, step by step". It exports
    `proveArtifact({ root, artifact, appId, nitro }, deps)`, steps 2 to 4 of `register`, so a test can pass its own app
    id. `register` warns when an Android build sets `versionCodeMajor`.
2.  `packages/torq-cli/src/git.ts` (Create): `headCommit(root): Promise<{ commit: string; dirty: boolean } | null>`,
    from `git rev-parse HEAD` and `git status --porcelain`, run with `Bun.spawn`, `GIT_TERMINAL_PROMPT=0` and a
    10-second timeout. Null when `git` is not installed, the folder is not in a work tree, or the repository has no
    commit yet. A commit is 40 or 64 lowercase hex.
3.  `packages/torq-cli/src/bundle/compare.ts` (Create): `firstDifference`, moved from `test/nitro-ui.test.ts:16-20`,
    with its test moved to `test/compare.test.ts` (Create).
4.  `packages/torq-cli/src/api.ts` (Modify): `BinariesApi` on the console URL, like `AnnouncementsApi`
    (`api.ts:158-196`): `register`, `unregister`, and `binaryFrameworks(appId, platform)` with the 10-second timeout
    and `ConsoleUnreadableError` from "The console read". PR 5 reuses `binaryFrameworks`.
5.  `packages/torq-cli/src/health.ts` (Modify): `REGISTER_SCHEMA = 13` and `requireRegisterServer`, like
    `requireExperimentServer` (`health.ts:49-60`), using `schemaOf` (`:52`).
6.  `packages/torq-cli/src/args.ts`, `src/cli.ts` (Modify): the `binaries` command with its two subcommands;
    `--platform` takes `ios` or `android` only; the help text matches `cli-reference.mdx`.
7.  Tests (each Create unless marked Modify):
    *   `test/binaries.test.ts`: register against a fake console: success with the floor printed from `minSeq`, already
        registered, 409, old server, no credential, no console URL, `--dry-run` with no server and no `console` in
        `torq.json`, JSON keys equal in every outcome, a mismatched bundle refused with both hashes, the commit and
        channel sent, a non-git checkout sends no commit and prints the registered-outside-git note; `unregister`: an
        ambiguous version refused with its ids, no match, a launched match refused, `--platform all` refused, the
        schema check; the build step injected as in `publish.test.ts`.
    *   `test/git.test.ts`: `headCommit` in a clean, a dirty and a non-git folder, in a repository with no commit, and
        with `git` missing from `PATH`. Temporary repositories commit with `-c user.name=torq-test -c
        user.email=test@torq.invalid`, because CI runners have no git identity.
    *   `test/args.test.ts` (Modify).
    *   `test/nitro-ui.test.ts` (Modify; it runs only when `NITRO_UI_EXAMPLE` names a NitroUI app): a temporary folder
        holds an `.app` with an XML `Info.plist` whose `Torq` block names a test app id, and the `main.hbc` NitroUI's
        own `bundleStaticFramework` wrote; `proveArtifact` with that app id proves the framework id `buildBundle` gives
        for the same app.
8.  `scripts/pack-smoke.ts` (Modify), the parity check as a committed test. After the client setup and the native
    build, it runs `torq doctor` again (the setup changes `src/index.tsx`, so the id printed earlier no longer applies),
    then `torq binaries register --dry-run --json` on every artifact kind the platform makes. Each must give `checked`
    with that `doctor` id; on a mismatch `register` already prints both SHA-256 values and the first differing byte.
    *   iOS: the simulator `.app` (`.nitro/build/Build/Products/Release-iphonesimulator/NitroUI.app`, NitroUI
        `buildIOS.ts:50-53`); then an unsigned device archive, with the command measured for this design, in the app
        root: `xcodebuild -project ios/NitroUI.xcodeproj -scheme NitroUI -configuration Release -destination
        generic/platform=iOS -derivedDataPath .nitro/build-device -archivePath <work>/NitroUI.xcarchive
        CODE_SIGNING_ALLOWED=NO archive`; the archive's `Products/Applications/NitroUI.app`; and an `.ipa` zipped from
        that `.app` under `Payload/`.
    *   Android: `app-release.apk`; then, in `android/`, `./gradlew :app:bundleRelease -PnitroUIAbis=arm64-v8a` and its
        `app/build/outputs/bundle/release/app-release.aab`.
9.  `.github/workflows/ci.yml` (Modify): the `native` path filter (`:77-86`) also lists
    `packages/torq-cli/src/bundle/**` and `packages/torq-cli/src/artifact/**`, so CI's Android `native` job runs item 8
    whenever the build or the readers change. That job runs on Linux, so it also checks `hermesc` on Linux against a
    Gradle build made on Linux. A Mac build registered on Linux stays unmeasured, and the docs say to register on the
    build host. `RELEASING.md` is unchanged: its step 5 already runs `bun run smoke:pack -- --no-pack --native ios` on
    a Mac (`RELEASING.md:47`), which now includes the iOS checks.
10. `e2e/run.ts`, `e2e/lib/world.ts` (Modify), in the part of the harness that runs a real NitroUI app (when
    `TORQ_E2E_APP` names one, or, outside CI, a fresh `create-nitro-ui@0.3.0` app; `e2e/README.md` "The app"):
    *   `world.ts`: the harness builds `main.hbc` with NitroUI's own `bundleStaticFramework` (as `nitro-ui.test.ts`
        does), writes an XML `Info.plist` with `9.0.0`/`90` and the app's `Torq` block into `E2E.app/`, and makes sure
        `torq.json` has `console` set to `server.consoleUrl`.
    *   `run.ts`, after the per-platform `--check` checks end (`:236`; their loop closes at `:237`) and before
        "embedded first launch" (`:239`): "register records a store build before any device launches it"
        (`torq binaries register E2E.app --json` gives `registered`; a rerun gives `already_registered`).
    *   `run.ts`, right after "update offered, downloaded and staged" (`:265`), while its release is live at 100%: "a
        registered build is offered a release published after registration on its first launch". A fresh device with
        `binaryVersion` `9.0.0/90` launches for the first time and its answer is `update` for that release. The check
        "a never-seen binary version gets none on its first launch" (`:1546`) stays as the contrast.
    *   Android has no e2e artifact (writing binary XML in the harness is not worth it); PR 3's fixtures and
        `smoke:pack -- --native android` cover it.
11. Docs (Modify): `cli-reference.mdx` (`torq binaries`); `publishing.mdx` ("Register a store build", with a GitHub
    Actions step that runs `register` after the build in the same job); `limitations.mdx`; `self-hosting-and-costs.mdx`
    (`unregister` first in "Remove a wrong binary row"); [torq.md](torq.md) "CLI" (the `torq binaries` part), the "fix
    published during store review" row of "Risks & Mitigations", and "Future Improvements";
    [labels-check-reports.md](labels-check-reports.md) Non-Goals ("A store-build registry" is superseded).

### PR 5: Registered builds in `publish`, `--check` and `doctor`

Commit subject `CLI: publish and check count registered builds`. Base: stacks on PR 4.

1.  `packages/torq-cli/src/commands/publish.ts` (Modify):
    *   `collectFindings` takes the signature in "The console read" and reads `BinariesApi.binaryFrameworks`; with no
        console URL, or a null answer (a 0.4 console), it reads `GET /v1/admin/binaries` as today, counts every id as
        reported, and prints the no-console note once.
    *   `Built` replaces `reported` with `known` (registered counts only for this channel) and adds `registeredAt` and
        `unlaunched`.
    *   The console failures as in the table under "When the console fails": `ConsoleUnreadableError` and a 401 or 403
        exit 1 in `--check` and `publish`; `publish --force` prints the console-unreadable note and publishes;
        `doctor` prints "not checked" and goes on.
    *   `checkLine`, `checkReport` and `describe` per "`publish`, `--check` and `doctor`", including the line for an id
        registered only for another channel; the `source`, `registeredAt` and `unlaunched` JSON keys.
    *   The refusal counts registered ids as known for their channel and adds the `register` hint; the
        registered-build note (D7) after "Published"; the rebuilt-version note (D15); the registered-outside-git note.
    *   The ancestry guard (D14) runs before any upload and not at all under `--force`; `--check` prints its refusals
        without "or pass --force".
2.  `packages/torq-cli/src/git.ts` (Modify): `containsCommit(root, commit, since)` runs the guard's steps and returns
    `'ok' | 'not_contained' | 'no_git' | { fetchFailed: string }`; a fetch that times out after 120 seconds is
    `fetchFailed`. Every command runs with `GIT_TERMINAL_PROMPT=0`. `publish.ts` maps each result to a row of the
    outcome table under The ancestry guard (D14).
3.  `packages/torq-cli/src/args.ts` (Modify): the help text for `publish --check` mentions registered builds and the
    guard, and the help text for `doctor` its new lines.
4.  `packages/torq-cli/test/publish.test.ts` and `__snapshots__/publish.test.ts.snap` (Modify): `--check` 0 for an id
    only registered with `source: "registered"` and `firstSeen: null`; 10 when neither, and 10 with the
    other-channel line; 1 still beats 10; the JSON keys in every outcome; `publish` succeeds without `--force` for a
    registered id and prints the registered-build note; every row of the console failure table (401, 403, 5xx,
    network error, timeout, HTML 200, a 0.4 answer, no console URL), with `--check` and `publish` giving the same exit
    code; `publish --force` with an unreadable console prints the console-unreadable note, publishes, and runs no git
    command; `doctor`'s `known to the server` lines, including "not checked" on a console failure; a registered build
    with signed answers triggers the signed-answer rules; the rebuilt-version note for 2.4.0/46 after 2.4.0/45, and
    none for 2.4.1/47.
5.  `packages/torq-cli/test/git.test.ts` (Modify), on temporary repositories with a `file://` origin and the test git
    identity, as in the experiment in Additional Resources: a depth-1 clone whose HEAD descends from the commit is
    deepened and passes; a sibling branch is `not_contained` after the full fetch; a path with an old-dated commit
    passes through the `--unshallow` step; an unreachable origin gives `fetchFailed`; a fetch through an injected
    runner that never answers gives `fetchFailed` once a shortened timeout passes; a folder outside git is `no_git`; a
    full clone needs no fetch. `publish.test.ts` then covers each row of the outcome table under The ancestry guard
    (D14) for `publish` and `--check`, that `--force` skips the guard, that a build registered for another channel is
    not guarded, that a launched build is not guarded, and that a build with no commit gives the registered-outside-git
    note.
6.  `e2e/lib/scaffold.ts`, `e2e/lib/world.ts`, `e2e/run.ts` (Modify):
    1.  `scaffold.ts`, right after it copies or creates the app (`:30-40`) and before `initTorq` writes `torq.json`
        and `.torq/`: if the app has no `.git`, `git init -b main`; then `git add -A` and one commit with
        `-c user.name=torq-e2e -c user.email=e2e@torq.invalid`. PR 4's register check then records that commit.
    2.  `world.ts`: `CliWorld.git(...args)`, which runs git in the app with that identity and
        `GIT_TERMINAL_PROMPT=0`.
    3.  `run.ts`, after PR 4's register check: "publish --check exits 0 for a registered build with no device" (exit 0,
        `ota: true`, `source: "registered"`, `firstSeen: null`); then `publish` without `--force` prints the
        registered-build note.
    4.  `run.ts`, then "an old-line release is refused while the registered build is not launched yet": note the
        current branch (`git rev-parse --abbrev-ref HEAD`), `git checkout --orphan old-line`, `git commit
        --allow-empty -m old-line` (the orphan keeps the base tree and leaves `torq.json` and `.torq/` untracked), run
        `publish`, and assert exit 1, a message naming 9.0.0/90, and an unchanged release list; then `git checkout` the
        noted branch, so later checks run on the registered commit. `--force` is covered by `publish.test.ts`, so the
        harness publishes no old-line release.
7.  `AGENTS.md` (Modify): the "Rules that protect users" line, as given in "Sections of earlier designs this amends"
    (D7).
8.  Docs (Modify): [torq.md](torq.md) "CLI" (the publish steps at line 376 and CUJ 5) and the framework pin Risks row
    (line 1945); `publishing.mdx` ("Check before you publish", the gap paragraph at line 118, "Releases and store
    builds", the shallow-clone fetch); `cli-reference.mdx` (`publish`, `doctor`, the no-console note);
    [labels-check-reports.md](labels-check-reports.md) "2. `torq publish --check`" (all but `otherFrameworkIds`),
    Alternative H, the first-release-gap row of its Risks, and its Future Improvements.

### PR 6: The reach report

Commit subject `CLI: list the builds an update will not reach`. Base: stacks on PR 5.

1.  `packages/torq-cli/src/commands/publish.ts` (Modify): `Built.others` from the same read; the reach lines after
    `--check`, after "Published" and in `doctor` (five per platform, newest first, then "and N more"); the
    `otherFrameworkIds` JSON key; the one-line note that the report covers every channel.
2.  `packages/torq-cli/src/args.ts` (Modify): the `--check --json` help text lists the JSON keys, `otherFrameworkIds`
    included.
3.  `packages/torq-cli/test/publish.test.ts` and its snapshot (Modify): the lines, their cap, the key in every outcome,
    and the admin-read fallback (other ids without sources).
4.  Docs (Modify): `publishing.mdx` and `cli-reference.mdx` (the reach lines); [torq.md](torq.md) "CLI" (the reach
    report part); the "2. `torq publish --check`" section of [labels-check-reports.md](labels-check-reports.md) (the
    `otherFrameworkIds` key).

### PR 7: Registered builds in the console

Commit subject `Console: show registered store builds`. Base: stacks on PR 2.

1.  `packages/torq-dashboard/src/routes/channel.tsx` (Modify): the `Binaries` states from "Console" for the table and
    the cards; `Binaries` (`:269`) is exported so the kit can render it.
2.  `packages/torq-dashboard/src/copy.ts` (Modify): `notLaunchedYet`, `registeredOn(date)`, `registered`,
    `registeredFor(channel)` and the new `emptyBinariesLine`; under `audit`, `binaryRegistered(version)` ("Registered
    store build 2.4.0/45", or "Registered a store build" without a version) and `binaryUnregistered(version)`
    ("Unregistered store build 2.4.0/45", or "Unregistered a store build"), and `audit.other` labels
    `'binary.registered': 'Registered a store build'` and `'binary.unregistered': 'Unregistered a store build'`. A
    registered row's Gets column otherwise uses the existing copy, because `getsNow` already names the release it will
    be offered.
3.  `packages/torq-dashboard/src/lib/audit.ts` (Modify): the two actions map to those sentences, from the audit
    detail's `binaryVersion`; `src/lib/audit.test.ts` (Modify) checks both, with and without a version.
4.  `packages/torq-dashboard/src/routes/kit/kit.tsx` (Modify): a "Store builds" section renders the exported
    `Binaries` with four rows, all on framework id `'9c0e'.padEnd(64, '0')` unless named, and one release `v14`:

    | `binaryVersion` | `source` | `firstSeen` | `registeredAt` | `channel` | `getsNow` | Shows |
    |-----------------|----------|-------------|----------------|-----------|-----------|-------|
    | `2.4.0/45` | `registered` | null | `2026-12-11T09:00:00.000Z` | `production` | `v14`'s id | Not launched yet, Registered 11 Dec, gets v14 |
    | `2.4.0/44` | `registered` | null | `2026-12-10T09:00:00.000Z` | `beta` | null | Not launched yet, Not registered for this channel (first registered for beta) |
    | `2.3.1/42` | `reported` | `2026-12-08T09:00:00.000Z` | `2026-12-07T09:00:00.000Z` | `production` | null | first launch time, muted Registered |
    | `2.3.0/41` (framework id `'5d27'.padEnd(64, '0')`) | `reported` | `2026-11-20T09:00:00.000Z` | null | null | null | first launch time, The store build |

5.  `packages/torq-dashboard/tests/fixtures/seed.ts`, `tests/screens.ts` (Modify): one registered row (`launched` 0,
    `registered_at` set); the channel screen's baselines are regenerated for it.
6.  Docs (Modify): `console.mdx` (line 40); [dashboard.md](dashboard.md) "Screens" and "Words on screen".

### Verification Plan

*   **Before approval (done, Additional Resources):** byte parity of Torq's bare build with Release builds of one
    NitroUI 0.3.0 app on macOS, and the split's working directory; the guard's git steps on shallow and full clones
    over a `file://` remote; the launch and registration statements on `bun:sqlite`; the device Worker's size.
*   **Every PR:** `bun run format:check`, `bun run lint`, `bun run typecheck` and `bun run test`.
*   **PR 2:**
    *   `bun run --cwd packages/torq-server test`, on the Workers runtime and including `cloudflare-only/`. The launch
        test "register, publish, first launch is offered the release, `min_seq` unchanged" must pass here and on Bun.
    *   `bun run --cwd packages/torq-server test:bun-target`, the same suite on SQLite.
    *   `bun run --cwd packages/torq-server size`, which must pass with the budget unchanged; D5 gives the expected
        size.
    *   `bun run e2e` and `bun run e2e --target docker`: the real migration through the pinned wrangler and the Bun
        runner, and the launch statement against both.
*   **PR 3:** `bun run --cwd packages/torq-cli test`, and `bun run --cwd packages/torq-server test` for the moved
    `hermesVersion`.
*   **PR 4:**
    *   `bun run --cwd packages/torq-cli test`.
    *   `NITRO_UI_EXAMPLE=<a create-nitro-ui@0.3.0 app> bun test packages/torq-cli/test/nitro-ui.test.ts`.
    *   `bun run e2e` with a NitroUI app (`TORQ_E2E_APP` set, or none and not under CI): "register records a store
        build before any device launches it" and "a registered build is offered a release published after registration
        on its first launch"; then `bun e2e/run.ts --update-results`.
    *   `bun run e2e --target docker`.
    *   `bun run smoke:pack -- --native ios` on a Mac (Xcode 27), then
        `bun run smoke:pack -- --native android`, one after the other; CI's `native` job runs the Android one. These
        builds are not launched on a simulator or device; they show that `register` proves the id of a Release build.
*   **PR 5:** `bun run --cwd packages/torq-cli test`, including `test/git.test.ts` and the guard and console-failure
    cases in `test/publish.test.ts`; `bun run e2e` ("publish --check exits 0 for a registered build with no device"
    and "an old-line release is refused while the registered build is not launched yet"); then
    `bun e2e/run.ts --update-results`. Not verified: the fetch against GitHub with `actions/checkout`'s stored
    credential. The first team that publishes from a depth-1 `actions/checkout` clone while a registered build is not
    launched yet tests it.
*   **PR 6:** `bun run --cwd packages/torq-cli test`.
*   **PR 7:** `bun run --cwd packages/torq-dashboard test`; `bun run --cwd packages/torq-dashboard test:e2e` (WebKit
    screenshots at 375 px and 1,280 px, both themes); `bun run --cwd packages/torq-dashboard budget`.
*   **Not verified by this plan:** a registered build's first launch on a real phone. The e2e harness runs the real
    Swift and Kotlin store against real HTTP, which covers the server side of that launch; the device code is
    unchanged.
