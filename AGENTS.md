# AGENTS.md

Guidance for coding agents working in this repository. People should read [CONTRIBUTING.md](CONTRIBUTING.md); this is
the same ground, shorter.

## What Torq is

Over-the-air JavaScript updates for NitroUI and React Native apps, self-hosted on the developer's own Cloudflare
account. The CLI signs and publishes bundles to a Worker; the native module on the device verifies them, runs them, and
falls back to the last good bundle when an update fails in its first 5 seconds.

## Sims

`torq sim` checks an update on a real Android build, on an emulator, a phone or a sim host (`torq sim-host`, a Linux
server of the developer's). The code is in `packages/torq-cli/src/sim` and `src/commands/sim*.ts`, the live page in
`packages/torq-dashboard/src/sim`, and the host's image in `packages/torq-cli/docker/sim`. `scripts/sim-proof.ts` and
`scripts/sim-host-proof.ts` prove them on real emulators in CI (Linux with KVM). The designs are
`docs/designs/simulators.md` and `docs/designs/sim-host.md`.

## Map

- `packages/torq-protocol`: manifest format, signing, shared types. Private; bundled into the CLI.
- `packages/torq-server`: the device Worker and the console Worker (both on one D1 + R2), the migrations, and the Docker
  entry (`src/bun.ts` and the `Dockerfile`). Private; the Workers are bundled into the CLI, and the image is built from
  this folder and pushed by the owner.
- `packages/torq-cli`: the `torq` command. Published to npm as `torq-cli`.
- `packages/torq-rn-fingerprint`: a React Native project's native fingerprint (Torq's framework id for React Native
  builds) and the program that writes `torq-binary.json`. Private; bundled into the CLI, whose build also writes
  `dist/ExpoConfigLoader.js` beside `bin.js`. Its test fixtures are project templates as their authors ship them.
- `packages/torq-native-core`: the device code both SDKs share (the Swift and Kotlin store and verification, and the
  framework-neutral TypeScript), with its native tests and vectors. Private. Edit shared device code here, then run
  `bun run sync-core`: the published packages hold generated copies, and CI fails when one differs.
- `packages/nitro-ui-torq`: the Swift and Kotlin native module and `<TorqProvider>`. Published as `nitro-ui-torq`.
- `packages/react-native-torq`: the Nitro module spec, the Android module and the JavaScript (`<TorqProvider>`, error
  capture, the runtime) for React Native apps. Published as `react-native-torq`. Its `src/core` is a generated copy of the core; `bun run
  build` writes `scripts/` (the identity-resource writer) from `torq-rn-fingerprint`, and `bun run specs` regenerates
  `nitrogen/generated`.
- `apps/docs`: the website and docs (Next.js 16, Fumadocs, a static export served at https://torq.vestapowered.in).
- `e2e`: the end-to-end harness. `e2e/RESULTS.md` is its latest tracked result. It runs React Native devices (headless
  launches, native fatals) as well as NitroUI ones.
- `docs/designs/torq.md`: the approved design and verification plan. It is the source of truth for behaviour.

## Commands

```sh
bun install
bun run typecheck                                            # tsc -b across the workspace
bun run lint                                                 # oxlint, with type information for the promise rules
bun run test                                                 # unit tests; the server's run in the Workers runtime, then `bun test` for the Docker entry; the fingerprint package also runs a Node test (Node 22.11 or later)
bun run --cwd packages/torq-server test:bun-target           # the same server suite on the Bun target (SQLite, a folder, in-memory limits)
bun run --cwd packages/torq-server size                      # build both Workers; hold worker.js to its size limit
bun run sync-core --check                                    # the SDKs' copies of the core match it; `bun run sync-core` rewrites them
swift test --package-path packages/torq-native-core/tests/swift # iOS native store and verification
(cd packages/torq-native-core/tests/kotlin && ./gradlew test) # Android native store and verification
(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)   # Android load hook
(cd packages/react-native-torq/tests/kotlin && ./gradlew test) # React Native Android: launch gate and rollback decisions
bun run smoke:pack                                           # pack both packages and install them into a fresh app
bun run smoke:pack -- --native ios                           # also a Release build of that app (or android); after changes to nitro-ui-torq's or the core's ios and android folders
bun run smoke:pack -- --framework react-native               # the same for a React Native 0.89 app; add --native ios|android for a Release build, --rn 0.88 for the oldest supported React Native, --expo 58|59 for the Expo plugin (prebuild twice, then the build)
bun scripts/rn-device-proof.ts --platform ios|android        # builds the device proof app, starts a local server, publishes six releases and prints the steps; boots no device
bun run e2e                                                  # end-to-end harness; no phone or Cloudflare account
bun run e2e --target docker                                  # the same harness against `bun dist/bun.js`, no container
docker build --tag torq-server:ci packages/torq-server       # the image, after `bun run --cwd packages/torq-server build`; needs Docker (CI's `docker` job runs it)
bun run --cwd apps/docs dev                                  # docs site at http://localhost:3000/
```

Bun is pinned to 1.4.5 in CI. Run the checks that match what you changed, and report which ones you ran. CI runs the
React Native builds in three jobs, `rn-smoke` (Android, React Native 0.89 and 0.88), `rn-ios` (iOS) and
`rn-expo-builds` (Expo 58 and 59, each on iOS and Android); the `native` job is NitroUI only.

## Rules that protect users

These are deliberate. Do not relax them without a change to `docs/designs/torq.md` that the owner approves.

- A device runs a bundle only after checking its ECDSA P-256 signature, its SHA-256, the Hermes bytecode version and
  the framework id, and the SHA-256 of every file the update ships, for its own app id, platform and channel.
- An update that throws or dies within its 5-second health window is rolled back and never retried on that device. In a
  React Native app, a launch that shows no screen does not count as an attempt and does not fail the update; its errors
  are reported. In a React Native app, an unhandled promise rejection is reported and never fails an update.
- Rollout percentages only go up. Lowering one is refused.
- `torq publish` refuses a framework id that no device has reported and no build registered for that channel carries
  (`--force` overrides, and no device gets it). It also refuses, unless `--force`, code whose checkout does not contain
  the commit of a registered build on that framework id and channel that no device has launched yet, and the bytes of
  a stopped release that devices failed (a device remembers a failure by release id).
- Signing keys and the admin token live in `.torq/`, which git ignores. Never commit, print or log them.
- Store credentials stay on the machine that builds (docs/designs/ship.md): no Torq command sends one to the Torq
  server, prints it, logs it or puts it in `--json` output, and child processes Torq starts run without Torq's own
  secrets in their environment. The one exception is `torq credentials export --ci`, which writes only to a pipe or
  a file, never to a terminal.
- A sim build (docs/designs/simulators.md) trusts only the throwaway key made for it and asks only
  `127.0.0.1` for updates. `torq binaries register`, `torq submit upload` and `torq build` refuse one. Its key may
  travel with it; no `torq sim` command reads the developer's signing key or the admin token of their Torq server.

## Conventions

- TypeScript: single quotes, no semicolons, 120-character lines, set in `.prettierrc.json`. Run `bun run format` before
  you commit; CI runs `bun run format:check`. It covers code (`ts`, `tsx`, `js`, `mjs`, `cjs`, `json`, `css`, `yml`),
  not Markdown or MDX.
- Lint: `bun run lint` (oxlint, `.oxlintrc.json`) runs its correctness rules and, with type information, refuses a
  promise nobody awaits or catches. Mark one you mean to leave running with `void`. CI runs it.
- Server tests (`packages/torq-server/test`) import `env`, `call`, `consoleCall` and `runScheduled` from `test/target.ts`,
  never from `cloudflare:*`, so one suite runs on the Workers runtime and on Bun. A test that needs the Workers runtime
  (D1's `rows_read`, a service binding, the cron trigger) goes in `test/cloudflare-only/`, which the Bun run skips.
- Comments and docs: plain, short sentences that say what the code does and why.
- Behaviour changes update the matching page in `apps/docs/content/docs` in the same change.
- The logo (`apps/docs/scripts/logo.py`) and the hero clip (`apps/docs/scripts/car-loop.py` and `car-lines.py`) are
  generated. Change the script, not its output.
- Only `bun e2e/run.ts --update-results` rewrites `e2e/RESULTS.md`. Do not edit it by hand.
- Next's dev server rewrites `apps/docs/next-env.d.ts`; don't commit that change.
- Releases to npm are made by the owner ([RELEASING.md](RELEASING.md)). Do not publish.

## Git and GitHub

- One change per pull request. Split unrelated work into separate branches from `main` before committing; stack a
  pull request on another only when it needs that code, and say so in its description.
- Branches are `<area>/<short-topic>`. Commit subjects follow `Area: what changed` (see `git log`), at most 72
  characters, with the why in the body. Every commit builds and passes the checks.
- Use `.github/pull_request_template.md` and the issue templates. Say which checks you ran and what you did not
  verify, and link issues with `Fixes #n`.
- Use the Git identity of the person you work for. No AI author or co-author: no `Co-authored-by` trailer for an AI,
  and no "Generated with" line in commits or pull request descriptions.
- Commit, push, open, merge or close pull requests only when the person you work for asks. Never push to `main` or
  force-push a shared branch.
- The same goes for issues: open, comment on, label or close one only when asked. When you find something worth
  tracking, draft the issue (title and body) and let them file it or tell you to.
- Label issues you file or triage with the repo's scheme: one kind (`bug`, `enhancement`, `maintenance`), `area:`
  labels, `os:` when platform specific, `urgency:` for bugs, and a `triage:` state (see CONTRIBUTING.md).
- Report security problems privately (Security tab, "Report a vulnerability"), never in a public issue.
