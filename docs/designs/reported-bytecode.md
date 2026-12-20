# Bytecode versions from launched builds

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Implemented. The server and the SDKs shipped in 0.6.1 (#316, #318); the warnings in publish, check,
    doctor and the console in #321. The design is #314. Two changes from the plan below are noted where they apply:
    the JSON fields are `{ binaryVersion, source, version, local, since }`, and the CLI tells an old console by its
    rows, with no `REPORTED_BYTECODE_SCHEMA`.
*   **Date:** 2026-12-20
*   **Amends:** [binary-registration.md](binary-registration.md) (its Future Improvement "A bytecode check on
    publish"), [react-native.md](react-native.md) R14 and [torq.md](torq.md) (the launch request and the `binaries`
    table). It adds no refusal, so AGENTS.md "Rules that protect users" does not change.

--------------------------------------------------------------------------------

## Overview

A device runs an update only when the update's Hermes bytecode version equals the version of the bundle inside its
store build. `torq publish` checks this before it signs anything, but only against builds someone registered with
`torq binaries register`. Builds that devices launched but nobody registered have no known bytecode version, so publish
cannot check them.

This design makes each device report its build's bytecode version at launch, stores it on the build's row, and has
`torq publish`, `torq publish --check` and `torq doctor` compare against those rows too, for React Native and NitroUI.

## The Problem

Take a team that ships store builds from CI and does not register them. CI's React Native build used hermes-compiler
with bytecode version 99. A developer's machine has a newer `hermes-compiler` that writes version 100, with the same
native fingerprint. The developer runs `torq publish`:

1.  Publish finds the framework id reported by devices, finds no registered build, and signs and uploads the release.
2.  Every device on that build downloads the update, reads its header, and refuses it as `bytecode`. Since 0.6.0
    (#293) the device skips that id for 24 hours and then downloads it again, every day, without running it.
3.  The console shows a growing count of `bytecode` refusals. The fix the developer wanted never reaches anyone, and
    nothing told them at publish time.

Registering builds closes this today, but registering is optional and many teams don't do it. The device already
knows the number publish needs: both native stores read the embedded bundle's bytecode version at startup
(`embeddedBytecodeVersion` in `TorqStore.swift` and `TorqStore.kt`). It just never sends it.

The weak point is trust. Launch requests are not signed. Anyone who knows an app id and a framework id (both are in the
shipped app) can send a launch with any bytecode version. If publish trusted that number the way it trusts a
registered build, one forged launch could block every publish to that framework id.

## Goals

1.  **Catch the mismatch before signing.** For a build that devices launched and nobody registered, `torq publish`,
    `torq publish --check` and `torq doctor` report when this machine's bytecode version differs from the version
    devices on that build reported.
2.  **Devices report their version.** New releases of `react-native-torq` and `nitro-ui-torq` send their embedded
    bundle's bytecode version in each launch request, and the server keeps it on the build's row.
3.  **Proof outranks report.** A registered build's bytecode version, proven by `register`'s byte comparison, is never
    changed by a launch. Where both exist, publish uses the registered one.
4.  **A forged launch cannot stop releases.** One forged or wrong report must not leave a releaser unable to publish,
    and the releaser can see which build the reported number came from.
5.  **Old devices keep working.** A launch without the new field is accepted exactly as today, and its build is
    skipped by the check, as builds with no version are skipped today.

## Non-Goals

*   **Signing launches or device events.** It would settle the trust question, but it needs a per-device key and is
    already listed as a future improvement in dashboard.md and guarded-rollouts.md.
*   **Putting the bytecode version into the framework id or the React Native fingerprint.** react-native.md R14
    rejected that (Alternative N): two machines with different compilers would get different fingerprints for the
    same store build.
*   **Changing what the device does with a mismatched update.** It keeps refusing it as `bytecode`, as today.
*   **Registering builds automatically,** or making registration required.
*   **New console screens.** The release page already shows a release's bytecode version
    (`packages/torq-dashboard/src/components/release-panels.tsx`); the store builds list shows none. Whether that
    list gains a column is decided in the Technical Plan, with no new screen.

## Critical User Journeys (CUJs)

### CUJ 1: Publishing from a machine with another compiler

*   **Given:** an app on `react-native-torq` with this change. Store build `1.4/52` was built in CI with bytecode
    version 99, was not registered, and devices have launched it. The developer's machine writes version 100.
*   **When:** the developer runs `torq publish --channel production`.
*   **Then:** before signing, publish prints `warning: ios: devices on build 1.4/52 (framework id 3f9a…) reported
    Hermes bytecode version 99 since 2026-12-21, and this machine's hermesc writes 100. Those devices will refuse
    this update. Publish with the hermes-compiler the store build used, or register the build with torq binaries
    register.` Publishing goes ahead, and the warning is repeated after "Published".

### CUJ 2: CI asks first

*   **Given:** the same build, and a CI job that runs `torq publish --check --json` before publishing.
*   **When:** the job runs.
*   **Then:** the exit code is what it is today (0 when an update can ship). The platform's JSON entry has
    `bytecodeWarnings: [{ "binaryVersion": "1.4/52", "source": "reported", "version": 99, "local": 100, "since":
    "2026-12-21…" }]`, so
    the job can fail on it if the team wants that. The text output prints the warning under the platform's line.

### CUJ 3: A forged report

*   **Given:** someone sends a launch for build `1.4/52` with `bytecodeVersion: 7` before any real device does.
*   **When:** the developer publishes with the right compiler.
*   **Then:** publish warns that devices reported version 7 and still publishes. The device refusals the warning
    predicts never appear in the console. Registering the build replaces the reported value with the proven one, and
    the warning stops.

## Technical Plan

### What changes, end to end

```text
 device (both SDKs)                      device Worker / Bun server            CLI (publish, --check, doctor)
 ────────────────────                    ──────────────────────────            ───────────────────────────────
 native store reads the embedded         parseLaunchRequest accepts an         GET /v1/dash/binaries rows gain
 bundle's Hermes header once      ──▶    optional bytecodeVersion; the   ──▶   reportedBytecodeVersion. A row
 (already done for the check);           binary upsert stores it once in       with no registered version whose
 state JSON's config gains               binaries.reported_bytecode_version    reported version differs from this
 bytecodeVersion; JavaScript              (migration 0025). Registered          machine's gives a warning, never a
 sends it in the launch request          bytecode_version is never touched     refusal
```

### 1. The device reports its version

*   Both native stores already have `embeddedBytecodeVersion()`, which reads the first bytes of the embedded bundle
    (`main.hbc`, `main.jsbundle` or the asset `main.js`). The store reads it once per process and keeps the value, so
    a launch does not open the file again.
*   The state JSON that JavaScript reads (`TorqStore.stateJson`, the `config` object) gains `bytecodeVersion` when
    the value is not null. A Debug build has no embedded Hermes bundle, so it sends nothing.
*   `TorqConfig` in `torq-native-core/js/types.ts` gains `bytecodeVersion?: number`. `launch.ts` adds
    `bytecodeVersion` to the request body when it is an integer. It is part of the bytes the signed-answer check
    hashes, as every other field is.
*   The value comes from native code, not from the JavaScript bundle, so an update cannot change what its own build
    reports.
*   A new JavaScript bundle on an old native module (an update published with a new SDK to a build with an old one)
    finds no `bytecodeVersion` in the config and sends none.

### 2. The server stores it once

*   `parseLaunchRequest` accepts `bytecodeVersion`, an integer from 1 to 2^31 - 1, the range register already
    uses. Any other value is dropped, not refused, so a bad field never costs a launch its events.
*   Migration `0025_reported_bytecode.sql` adds `binaries.reported_bytecode_version INTEGER` (NULL). It is a separate
    column from `bytecode_version` on purpose: today's CLIs refuse on `bytecode_version` (react-native.md R14), and an
    unproven number must never reach that refusal, in this CLI or an older one.
*   `BINARY_UPSERT_SQL` writes the value on insert. On conflict it fills `reported_bytecode_version` only while it is
    NULL. So the first report wins, and each build costs at most one extra row write in its life. The other columns
    keep their current rule (written only while `launched = 0`). The daily budget for new rows (#288) is unchanged,
    because only new rows count against it.
*   `register` is unchanged: it writes `bytecode_version` and never reads or clears the reported one.
*   The server schema number moves to 25. The console API's binary row (`DashBinary`) gains
    `reportedBytecodeVersion: number | null`. The console's store builds list shows it in the row details as
    "Reported bytecode version", only when the row has no registered one.

### 3. Publish warns

*   For each platform, after building the bundle, the CLI knows this machine's version: React Native from
    `rnIdentity` (`hermesc -version`), NitroUI from the header of the bytecode it just built
    (`hermesVersion` in `torq-protocol/src/bytecode.ts`).
*   It reads the binary rows it already reads for React Native (`binaryRows`); NitroUI now reads them too, one more
    console request per platform.
*   A row on this framework id and framework with `bytecodeVersion` null and `reportedBytecodeVersion` set and not
    equal to the local version gives one warning (CUJ 1).
*   A registered row keeps today's rule: React Native refuses (unchanged), NitroUI warns. Warning for a NitroUI
    registered mismatch adds no refusal, so no rule in AGENTS.md changes.
*   Where it shows:
    *   `publish`: `warning:` lines before signing, repeated after "Published".
    *   `publish --check`: under the platform's line, and in `--json` as `bytecodeWarnings`; the exit code does not
        change.
    *   `doctor`: a `warning:` line; it does not make doctor fail.
*   When the console can't be read, or is older than schema 25, the CLI says once that reported versions were not
    checked, and goes on. For React Native, today's refusal on an unreadable console (without `--force`) stays as it
    is.

### What this does not protect against

*   A forged first report gives a false warning on that build until it is registered (CUJ 3). That is the cost of
    warn-only with first-report-wins, chosen so a forgery can never block a release.
*   A build whose devices all run an SDK older than this change reports nothing and is skipped, as today.

## Alternatives Considered

### Alternative A: Refuse on a reported mismatch, `--force` overrides

*   **Pros:** the same rule as the registered-build check, so a mismatch cannot slip through in CI.
*   **Cons:** launches are not signed, so one forged launch could block every publish to a framework id until someone
    passes `--force`, which also skips the unknown-framework-id and commit checks.
*   **Reason for rejection:** rejected by author: a value anyone can forge should not be able to stop a release.

### Alternative B: Refuse, with a flag that skips only this check

*   **Pros:** no `--force` needed, so no other check is skipped.
*   **Cons:** the same blocking risk as A, plus a new flag that tends to end up permanently in CI scripts, where it
    turns the check off without any output.
*   **Reason for rejection:** rejected by author, for the same reason as A.

### Alternative C: Drop it; registering builds already covers this

*   **Pros:** no protocol, server or SDK change. `torq binaries register` already makes publish refuse a mismatch for
    React Native, and the device refuses the update safely in every case.
*   **Cons:** teams that don't register get no warning before signing, only `bytecode` refusals in the console after
    the release is out.
*   **Reason for rejection:** rejected by author: a warning at publish time is worth the small change.

### Alternative D: Put the bytecode version into the framework id or fingerprint

*   **Pros:** a mismatch would become an unknown framework id, which publish already refuses.
*   **Cons:** two machines with different compilers would compute different ids for the same store build.
*   **Reason for rejection:** already rejected in react-native.md R14 (Alternative N).

### Alternative E: Keep the latest report instead of the first

*   **Pros:** real devices would keep correcting a forged value.
*   **Cons:** a row write on every launch that carries the field, against the one write per build in the plan; the
    value would also flip between a forger and real devices, so the warning would come and go.
*   **Reason for rejection:** rejected by author: the write cost, and with warnings only a stale forged value costs
    a false warning, which registering the build clears.

### Alternative F: Warn from the `bytecode` refusals devices already report

*   **Pros:** no new launch field: publish could warn when devices on a build refused earlier releases as `bytecode`.
*   **Cons:** it only warns after a release has already failed on devices, and it cannot tell which version the build
    expects.
*   **Reason for rejection:** rejected by author: it does not catch the first bad release, which is the case this
    design is for.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security:** the reported value is unsigned and is only ever shown, never used to refuse. It is stored apart
    from the proven value, so no current or older CLI refuses on it.
*   **Cost:** one optional integer in each launch request (about 20 bytes), and at most one extra row write per build
    for its whole life. No new read on the launch path.
*   **Rollout:** each part works without the others. A new SDK on an old server: the server ignores the field. An old
    SDK on a new server: no value, the build is skipped. A new CLI on an old server (schema below 25): one note that
    reported versions were not checked.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Three pull requests, in order. Each passes the checks on its own.

### PR 1 `server/reported-bytecode`: protocol and server

#### 1. `packages/torq-protocol/src/api.ts` (Modify)

*   `LaunchRequest` gains `bytecodeVersion?: number` with a doc comment (sent by SDKs with this change; unsigned;
    shown by publish, never used to refuse).
*   `parseLaunchRequest` reads it: an integer from 1 to `MAX_BYTECODE_VERSION` is kept; anything else is dropped
    without an error.

#### 2. `packages/torq-protocol/src/console.ts` (Modify)

*   `DashBinary` gains `reportedBytecodeVersion: number | null`, documented as reported by devices and unproven.

#### 3. `packages/torq-protocol/test/api.test.ts` (Modify)

*   Cases: a valid value is kept; 0, -1, 2^31, 1.5, `"99"` and `null` are dropped and the request still parses;
    absent stays absent.

#### 4. `packages/torq-server/migrations/0025_reported_bytecode.sql` (Create)

*   `ALTER TABLE binaries ADD COLUMN reported_bytecode_version INTEGER;`. The schema number becomes 25 through
    `schemaNumber()`, which counts migrations.

#### 5. `packages/torq-server/src/launch.ts` (Modify)

*   `BINARY_UPSERT_SQL` inserts `reported_bytecode_version` as `?8`. Its `DO UPDATE` sets
    `reported_bytecode_version = COALESCE(binaries.reported_bytecode_version, excluded.reported_bytecode_version)`,
    keeps `launched`, `first_seen` and `signed_answers` written only while `launched = 0` (with `CASE`), and its
    `WHERE` becomes `binaries.launched = 0 OR (binaries.reported_bytecode_version IS NULL AND
    excluded.reported_bytecode_version IS NOT NULL)`.
*   `writeBinary` binds `req.bytecodeVersion ?? null`. The comment above the statement says why the reported value is
    kept apart from `bytecode_version`.

#### 6. `packages/torq-server/src/dash-reads.ts` (Modify)

*   The binary rows read (around line 563) selects `b.reported_bytecode_version` and maps it to
    `reportedBytecodeVersion`.

#### 7. `packages/torq-server/test/launch.test.ts` and `packages/torq-server/test/console-binaries.test.ts` (Modify)

*   Launch: a first launch with a version stores it; a second launch with another version does not change it; a launch
    without one leaves NULL, and a later launch with one fills it once; a row launched before (launched = 1, NULL) is
    filled without changing `first_seen` or `signed_answers`; a registered, unlaunched row keeps `bytecode_version`,
    and the launch fills only the reported column; the daily new-row budget still refuses new rows past its limit.
*   Console: the rows read returns `reportedBytecodeVersion`; `register` after a report leaves the reported value and
    sets `bytecode_version`.
*   The cost test for `BINARY_UPSERT_SQL` still holds its row-write numbers, plus the one fill.

#### 8. `packages/torq-server/scripts/size-check.ts` (Modify, only if the device Worker passes its limit)

*   No change is expected; the check runs in CI.

### PR 2 `device/report-bytecode`: both SDKs

#### 9. `packages/torq-native-core/ios/TorqStore.swift` and `packages/torq-native-core/android/TorqStore.kt` (Modify)

*   A lazily read, kept `embeddedVersion` (the first call to `env.embeddedBytecodeVersion()`), used by the stage check
    and by `stateJson`. `stateJson`'s `config` object gains `bytecodeVersion` when it is not null.

#### 10. `packages/torq-native-core/js/types.ts` and `packages/torq-native-core/js/launch.ts` (Modify)

*   `TorqConfig.bytecodeVersion?: number`. The launch body gains `bytecodeVersion` when it is an integer.

#### 11. Tests (Modify, and Create for Kotlin)

*   Files: `packages/torq-native-core/js/launch.test.ts`, `packages/torq-native-core/tests/swift/Tests/TorqTests.swift`
    and a new `packages/torq-native-core/tests/kotlin/src/test/kotlin/StateJsonTests.kt`.
*   JavaScript: the body carries the config's version; no field when the config has none or a non-integer.
*   Swift and Kotlin: `stateJson` includes the version when the environment returns one and leaves it out for nil; the
    environment closure is called once across several `stateJson` calls and a stage.

#### 12. Generated copies (Modify, by `bun run sync-core`)

*   `packages/nitro-ui-torq/ios/TorqStore.swift`,
    `packages/nitro-ui-torq/android/src/main/java/com/margelo/nitro/torq/TorqStore.kt`,
    `packages/nitro-ui-torq/src/launch.ts`, `packages/nitro-ui-torq/src/types.ts`, and the same files under
    `packages/react-native-torq/` (`ios/`, `android/src/main/java/com/margelo/nitro/torq/reactnative/`, `src/core/`).

### PR 3 `cli/bytecode-warnings`: publish, check, doctor, console and docs

#### 13. `packages/torq-cli/src/health.ts` (Modify)

*   `REPORTED_BYTECODE_SCHEMA = 25`, with a comment.
*   As built: not added. The CLI reads the rows anyway, and a console older than schema 25 is the one whose rows lack
    `reportedBytecodeVersion`, so the rows say it without a second health read.

#### 14. `packages/torq-cli/src/commands/publish.ts` (Modify)

*   The function around line 590 (today React Native only) also runs for NitroUI, with the local version from
    `hermesVersion(result.bytecode)`. It returns warnings as well as problems.
*   For each row on this framework id and framework: registered and different → React Native refuses (unchanged),
    NitroUI warns; not registered, `reportedBytecodeVersion` set and different → warns, with the build's
    `binaryVersion`, framework id prefix and `firstSeen`.
*   An unreadable console or a schema below 25 → one `note:` that reported versions were not checked. React Native's
    existing refusal on an unreadable console is unchanged.
*   `publish` prints the warnings before signing and again in `publishNotes`; `--check` prints them in `checkNotes`
    and adds `bytecodeWarnings: { binaryVersion, source, version, local, since }[]` to each `CheckReport` platform
    (empty when none); `doctor` prints them as `warning:` lines and keeps its exit code. As built, `source` is
    `reported` or `registered` (a NitroUI build's proven version), and `version` is the build's version, so one
    entry shape covers both.

#### 15. `packages/torq-cli/test/publish.test.ts` and `packages/torq-cli/test/rn-publish.test.ts` (Modify)

*   React Native and NitroUI: a reported mismatch warns and publishes; equal versions say nothing; a registered row
    with another reported value uses the registered one; `--check --json` has `bytecodeWarnings` and exit 0; an older
    console gives the note once per run; doctor shows the warning and exits 0.

#### 16. `packages/torq-dashboard/src/routes/channel.tsx` (Modify)

*   The binaries table shows "Reported bytecode version" for a row with no registered version and a reported one.
    `packages/torq-dashboard/src/routes/channel.test.tsx` (Create; the route has no test file yet) covers both kinds
    of row.

#### 17. `e2e/run.ts` and `e2e/device/` (Modify)

*   The harness's fake device sends `bytecodeVersion`. One check: a launch reports version 99, `publish --check --json`
    from a bundle with another version returns a `bytecodeWarnings` entry and `result: "ota"`. `e2e/RESULTS.md` is
    regenerated with `--update-results`.

#### 18. Docs (Modify)

*   `apps/docs/content/docs/publishing.mdx` and `cli-reference.mdx`: the warning, `bytecodeWarnings`, and that
    registering a build turns it into a check that refuses (React Native).
*   `apps/docs/content/docs/react-native.mdx`: the same sentence where it explains the registered check.
*   `docs/designs/torq.md`: the launch request field and the `binaries` column.
*   `docs/designs/binary-registration.md`: the Future Improvement "A bytecode check on publish" points here.
*   `docs/designs/react-native.md` R14: reported versions warn; registered ones refuse.
*   `CHANGELOG.md`: one line per PR under Unreleased.

### Verification Plan

*   **Build and static checks:** `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run sync-core
    --check`.
*   **Unit tests:** `bun run test` (server on Workers and Bun, protocol, native-core, CLI, dashboard), `bun run --cwd
    packages/torq-server test:bun-target`, `swift test --package-path packages/torq-native-core/tests/swift`,
    `(cd packages/torq-native-core/tests/kotlin && ./gradlew test)`.
*   **Size:** `bun run --cwd packages/torq-server size`.
*   **End to end:** `bun run e2e` and `bun run e2e --target docker`.
*   **By hand, once (PR 2):** a Release build of the React Native proof app on an iOS simulator launches against a
    local server; the `binaries` row shows `reported_bytecode_version` 99. Not planned: a phone.
