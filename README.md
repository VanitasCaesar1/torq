<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-white.svg">
    <img src="assets/logo.svg" width="320" alt="Torq">
  </picture>
</p>

<p align="center">
  <strong>Over-the-air JavaScript updates for <a href="https://github.com/margelo/nitro-ui">NitroUI</a>, React Native and Expo apps.</strong><br>
  Signed, staged, counted and rolled back automatically, on your own Cloudflare account or server.<br>
  React Native and Expo apps use <code>react-native-torq</code>: see
  <a href="https://torq.vestapowered.in/docs/react-native/">React Native and Expo</a>.
</p>

<p align="center">
  <a href="https://github.com/VanitasCaesar1/torq/actions/workflows/ci.yml"><img src="https://github.com/VanitasCaesar1/torq/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/torq-cli"><img src="https://img.shields.io/npm/v/torq-cli?label=torq-cli" alt="torq-cli on npm"></a>
  <a href="https://www.npmjs.com/package/nitro-ui-torq"><img src="https://img.shields.io/npm/v/nitro-ui-torq?label=nitro-ui-torq" alt="nitro-ui-torq on npm"></a>
  <a href="e2e/RESULTS.md"><img src="https://img.shields.io/badge/e2e-310%2F310%20passing-brightgreen" alt="End-to-end checks: 310 of 310 passing"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://torq.vestapowered.in/"><b>Website</b></a> ·
  <a href="https://torq.vestapowered.in/docs/">Docs</a> ·
  <a href="https://torq.vestapowered.in/docs/how-it-works/">How it works</a> ·
  <a href="https://torq.vestapowered.in/docs/limitations/">Limitations</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

A bug in production should not wait for store review. Torq ships the JavaScript fix to devices on their next launch,
proves each update healthy within 5 seconds, and puts any device whose update fails back on its last good bundle,
on its own. Then it tells you how many devices downloaded it, ran it, or went back, and why.

```sh
bunx torq-cli init  # installs the packages, writes the signing keys and config
bunx torq deploy    # your server, on your Cloudflare account
bunx torq publish --rollout 10
```

## Why Torq

| | |
| --- | --- |
| **Signed end to end** | Every bundle is signed with your ECDSA P-256 key. A device runs it only after checking the signature, the SHA-256, the Hermes bytecode version and the framework id, for its own app, platform and channel. The server signs its launch answers too, so a binary built with signed answers ignores a forged rollback or a replayed update. |
| **Rolls itself back** | An update that throws, or dies before it has run 5 seconds, goes back to the last good bundle, and that device never retries it. Failures come back with a reason: `load_error`, `js_error`, `not_marked`. |
| **Rollouts you control** | Start at 10%, raise, pause, stop. Raising only adds devices, so nobody flips between versions. `torq rollback` returns everyone to a release or to the embedded bundle. |
| **Health you can read** | `torq insights` prints downloads, healthy launches, failures and their reasons, failure rate and adoption, per release and per day. |
| **A console for your team** | A web console with passkey sign-in shows each release, its health and its alerts, and lets members pause, raise, stop or roll back. Background checks open an alert when a release fails too often, and notify Slack, Discord, a webhook or email. |
| **Hear from your users** | People can send feedback from the app with a screenshot, and your team replies from the console. Announcements reach the app through the launch answer, with a hook and an optional banner. |
| **You own all of it** | Torq hosts nothing. One command deploys two Workers, a D1 database and an R2 bucket to your Cloudflare account, or writes a Docker Compose folder for your own server. The free tier covers about 25,000 daily active devices on a release day; Workers Paid ($5 a month) goes far past that. |
| **Open by design** | MIT licensed and typed end to end. The [design doc](docs/designs/torq.md) has a verification plan, and the [end-to-end harness](e2e/README.md) runs every part of it that needs no phone. |

## How it works

```mermaid
sequenceDiagram
    participant Dev as You (torq CLI)
    participant W as Your Worker (D1 + R2)
    participant App as Device (nitro-ui-torq)
    Dev->>W: publish signed bundle + manifest
    App->>W: launch: app, platform, channel, framework id
    W-->>App: newest eligible release
    App->>W: download bundle
    App->>App: verify signature, SHA-256, bytecode, framework id
    Note over App: next launch runs the update
    alt healthy within 5 s
        App->>W: applied
    else throws or dies within 5 s
        App->>App: back to the last good bundle
        App->>W: failed, with the reason
    end
    Dev->>W: torq insights / rollout / rollback
```

Eight packages, one repo:

- [`nitro-ui-torq`](packages/nitro-ui-torq): the NitroUI native module (Swift and Kotlin) and `<TorqProvider>`. It
  verifies and stores updates, loads the right bundle at launch and falls back when an update fails.
- [`react-native-torq`](packages/react-native-torq): the same for React Native and Expo apps, with an Expo config plugin.
  See [React Native and Expo](https://torq.vestapowered.in/docs/react-native/).
- [`torq-cli`](packages/torq-cli) (command `torq`): deploys the server, builds, signs and publishes updates, and runs
  rollouts, rollbacks and insights. It also builds and uploads store apps, sends notifications, and moves a
  Cloudflare server to Docker.
- [`torq-server`](packages/torq-server): the device and console Workers, bundled into the CLI, and the Docker image.
- [`torq-protocol`](packages/torq-protocol): the manifest format, signing and shared types.
- [`torq-native-core`](packages/torq-native-core): the Swift and Kotlin device code both SDKs share. Private.
- [`torq-rn-fingerprint`](packages/torq-rn-fingerprint): a React Native project's native fingerprint, which is its
  framework id. Private, bundled into the CLI.
- [`torq-dashboard`](packages/torq-dashboard): the web app the console Worker serves. Private, shipped inside the CLI.

## Try an update before users get it

```sh
bunx torq sim check --serial emulator-5554
```

`torq sim check` runs the update your checkout would publish on a real Android build of the app, on an emulator or a
phone, and says whether it is healthy. It publishes nothing. If your computer can't run an emulator, a sim host on your
own Linux server can, with a live page where you or an AI agent use the app. Android only. See
[Simulators](https://torq.vestapowered.in/docs/sims/), [Sim host](https://torq.vestapowered.in/docs/sim-host/) and
[Sims for agents](https://torq.vestapowered.in/docs/sims-for-agents/).

## Set up an existing app

You need a NitroUI 0.3.x app (its iOS build needs Xcode 27), a Cloudflare account with R2 enabled, Bun 1.4 or later
(macOS on Apple Silicon or Linux x64), and `bunx wrangler@4.170.0 login` done. To run the server on your own host
instead, see [Self-hosting on Docker](https://torq.vestapowered.in/docs/self-hosting-docker/).

1. `bunx torq-cli init` installs `nitro-ui-torq` and `torq-cli`, writes `torq.json`, a primary and a backup signing key
   in `.torq/` (ignored by git), and the framework pin.
2. `bunx torq deploy` creates the database, bucket and two Workers (device and console) and the server's signing key,
   then prints a config block for `Info.plist` and one for `AndroidManifest.xml`. `bunx torq console claim` makes you
   the console's owner.
3. Paste both blocks, add `registerTorqLoader()` to `AppDelegate.swift`, change `MainActivity` to extend
   `TorqActivity`, and wrap the root component in `<TorqProvider>`.
4. Ship a store build and launch it once, so the server knows its framework id.

To ship a fix, run `bunx torq publish`. Use `--rollout 10` for a staged rollout, `torq insights` for per-release counts
and failure rates, and `torq rollback` to go back. The [docs](https://torq.vestapowered.in/docs/) cover each
step in full.

## Verified

Version 0.6.2 is on npm as [`torq-cli`](https://www.npmjs.com/package/torq-cli),
[`nitro-ui-torq`](https://www.npmjs.com/package/nitro-ui-torq) and
[`react-native-torq`](https://www.npmjs.com/package/react-native-torq). Avoid 0.2.0, whose iOS module does not compile in
an app ([#86](https://github.com/VanitasCaesar1/torq/pull/86)). The tests, the end-to-end harness and the pack
smoke run in CI on every change. The native, store-test (Swift and Kotlin), React Native and console jobs run when the code they cover changes.

- Unit tests (`bun run test`) for `torq-protocol`, `torq-server` (on the Workers runtime and on Bun), `torq-cli`, the
  console, `nitro-ui-torq`, `react-native-torq`, `torq-rn-fingerprint` and `torq-native-core`.
- The Swift (XCTest) and Kotlin (JVM) tests of the native store and verification code.
- The end-to-end harness (`bun run e2e`): 310 of 310 checks against the built Workers under `wrangler dev --local`,
  the real `torq` CLI on a fresh `create-nitro-ui@0.3.0` app, and the Swift and Kotlin native code driven by the
  client's launch JavaScript. See [e2e/RESULTS.md](e2e/RESULTS.md). It models the app host and lifecycle; it is not a
  phone.
- Packing: `bun run smoke:pack` installs the tarballs into a fresh NitroUI app and runs typecheck,
  `nitro-ui prepare`, `torq init`, `doctor`, `publish --dry-run` for both platforms and the Docker deploy target.
  `--native ios|android` also makes the client-setup changes and compiles a Release build; CI runs Android, and the
  iOS build is a release step on a Mac with Xcode 27. `--framework react-native` installs the packs into a fresh
  React Native app, bundles it with Metro and runs `torq init`, `keys certify`, `doctor` and `publish --dry-run`
  (`--rn 0.88` for the oldest supported version, `--expo 58|59` for the Expo plugin).
- CI also runs `rn-smoke` (Android, React Native 0.89 and 0.88), `rn-ios`, `rn-expo-builds` (Expo 58 and 59, each on
  iOS and Android), `bun-target` (the server suite on Bun) and `docker` (the image). The `native` job covers NitroUI
  only.

On 9 December 2026, with the 0.3.0 packages on an app store build made with `nitro-ui-torq@0.2.1` from npm (iOS
Simulator, Release build, against a fresh `torq deploy` of the 0.3.0 server on Cloudflare):

- Moving from 0.2.1 to 0.3.0 kept the framework id, with the pin and without it, so `torq publish` accepted the new
  JavaScript for the 0.2.1 binary.
- A release published with `--critical` showed as `critical` in `torq releases` and in `useTorq().pendingUpdate`, and a
  "Restart to update" banner calling `applyUpdate()` restarted into it in 22 ms.
- `Torq.reload()` one second into an update's first run waited for the health mark, restarted 5 seconds after the first
  render, and `torq insights` counted no failure for that update.
- With `waitOnLaunch={3000}`, the first launch after publishing showed the new release, not the one before it. After
  `torq rollback --embedded`, the first launch showed the embedded bundle.
- A crashing update started with `applyUpdate()` went back to the previous update within 40 ms, was counted as
  `js_error`, and was not tried again.

On 8 December 2026, with the 0.2.0 packages from npm and the iOS fix that 0.2.1 ships:

- A real Cloudflare account: `torq deploy` created the database, bucket, both Workers and the server key, and
  certified the app. `publish` refused a framework id no device had reported.
- iOS Simulator, Release build, against that server:
  - an update downloaded under a signed answer and ran on the next launch;
  - a crashing update went back to the last good one and was counted as `js_error`;
  - `rollback`, `rollback --to` and `rollback --embedded` worked, and a failed update was never retried.
- Signed answers on that build:
  - a proxy forged a rollback answer that kept the real signature, and the device ignored it with `bad_signature`;
  - an unsigned answer was ignored with `unsigned`;
  - after `torq keys rotate-server`, the device took the new key on its first launch and ran a later update.
- Announcements showed in the app's banner. Feedback arrived with a screenshot taken on the device, and the reply
  showed in the app.
- Upgrading a 0.1.0 deployment: its release survived `torq deploy`, 0.1.0 binaries got the old answer format, and new
  binaries got signed answers.
- Docker: the published server image ran with `docker compose up` behind Caddy on HTTPS. Its answers verified, a
  tampered answer failed with the right reason, and a bundle downloaded with a matching SHA-256.
- Android: a Release APK with the 0.2.0 module builds.

With 0.1.0, an Android Emulator (API 36, arm64) Release APK against a real Cloudflare server ran an update, fell back
from a crashing one (counted as `js_error`), and followed `rollback --to` and `rollback --embedded`.

On 19 December 2026, Expo 58 store builds of an app already on both stores were made with `torq build --submit`,
reached TestFlight and the Google Play internal track, and a tester's phone on each platform downloaded and applied
a published update (release v3, no failure). See `packages/torq-cli/src/ship/PROVEN.md`. A React Native device proof
ran on a simulator and an emulator on 13 December against a local `wrangler dev` server.

Not verified yet: a NitroUI build on a physical iPhone or Android phone, and the 0.2 and 0.3 Android runs on an
emulator.

## What Torq does not do

It never ships native code. A React Native update can also ship new images and fonts; a NitroUI update can ship fonts
but not a new image or SVG. It supports NitroUI 0.3.x, React Native 0.88 and 0.89, and Expo SDK 58 and 59 (through `react-native-torq`), and
its server runs on Cloudflare or in Docker.
Launch answers are signed only for binaries built with signed answers; older binaries trust whoever can intercept
the connection to stop updates or send devices back to the embedded bundle, though never to run unsigned code. Every limit and risk is listed in
[Limitations](https://torq.vestapowered.in/docs/limitations/), because you should know them before you rely
on it.

## Documentation

- [Website and docs](https://torq.vestapowered.in/): getting started, client setup, React Native and Expo,
  publishing, builds and store uploads, simulators, sim host, sims for agents, update assets, framework pin, rollouts
  and rollbacks, guarded rollouts, experiments, insights, errors and source maps, the console, checks and alerts,
  Knock, notifications, feedback, self-hosting and costs, self-hosting on Docker, moving to Docker, how it works, CLI
  reference and limitations.
  Also as [llms.txt](https://torq.vestapowered.in/llms.txt) for coding agents.
- [docs/designs/torq.md](docs/designs/torq.md): the design, with the verification plan.
- [e2e/README.md](e2e/README.md) and [e2e/RESULTS.md](e2e/RESULTS.md): the end-to-end harness and its latest results.
- [docs/upstream/nitro-ui-bundle-hooks.md](docs/upstream/nitro-ui-bundle-hooks.md): a proposal for bundle hooks in
  NitroUI that would remove Torq's two workarounds.
- [RELEASING.md](RELEASING.md): how the owner publishes all three packages to npm.

## Contributing

```sh
bun install
bun run typecheck
bun run test
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers the native tests, the end-to-end harness, the docs site, the code style and
how to change the design. [AGENTS.md](AGENTS.md) is the same ground in short form for coding agents.

## License

[MIT](LICENSE). Torq is not affiliated with Margelo or NitroUI.
