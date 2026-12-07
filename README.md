<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-white.svg">
    <img src="assets/logo.svg" width="320" alt="Torq">
  </picture>
</p>

<p align="center">
  <strong>Over-the-air JavaScript updates for <a href="https://github.com/margelo/nitro-ui">NitroUI</a> apps.</strong><br>
  Signed, staged, counted and rolled back automatically, on your own Cloudflare account.
</p>

<p align="center">
  <a href="https://github.com/VanitasCaesar1/torq/actions/workflows/ci.yml"><img src="https://github.com/VanitasCaesar1/torq/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/torq-cli"><img src="https://img.shields.io/npm/v/torq-cli?label=torq-cli" alt="torq-cli on npm"></a>
  <a href="https://www.npmjs.com/package/nitro-ui-torq"><img src="https://img.shields.io/npm/v/nitro-ui-torq?label=nitro-ui-torq" alt="nitro-ui-torq on npm"></a>
  <a href="e2e/RESULTS.md"><img src="https://img.shields.io/badge/e2e-138%2F138%20passing-brightgreen" alt="End-to-end checks: 138 of 138 passing"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://vanitascaesar1.github.io/torq/"><b>Website</b></a> ·
  <a href="https://vanitascaesar1.github.io/torq/docs/">Docs</a> ·
  <a href="https://vanitascaesar1.github.io/torq/docs/how-it-works/">How it works</a> ·
  <a href="https://vanitascaesar1.github.io/torq/docs/limitations/">Limitations</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

A bug in production should not wait for store review. Torq ships the JavaScript fix to devices on their next launch,
proves each update healthy within 5 seconds, and puts any device whose update fails back on its last good bundle,
on its own. Then it tells you how many devices downloaded it, ran it, or went back, and why.

```sh
bun add nitro-ui-torq && bun add -d torq-cli
bunx torq init      # signing keys and config
bunx torq deploy    # your server, on your Cloudflare account
bunx torq publish --rollout 10
```

## Why Torq

| | |
| --- | --- |
| **Signed end to end** | Every bundle is signed with your ECDSA P-256 key. A device runs it only after checking the signature, the SHA-256, the Hermes bytecode version and the framework id, for its own app, platform and channel. |
| **Rolls itself back** | An update that throws, or dies before it has run 5 seconds, goes back to the last good bundle, and that device never retries it. Failures come back with a reason: `load_error`, `js_error`, `not_marked`. |
| **Rollouts you control** | Start at 10%, raise, pause, stop. Raising only adds devices, so nobody flips between versions. `torq rollback` returns everyone to a release or to the embedded bundle. |
| **Health you can read** | `torq insights` prints downloads, healthy launches, failures and their reasons, failure rate and adoption, per release and per day. |
| **You own all of it** | Torq hosts nothing. One command deploys a Worker, a D1 database and an R2 bucket to your Cloudflare account. The free tier covers about 25,000 daily active devices on a release day; Workers Paid ($5 a month) goes far past that. |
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

Four packages, one repo:

- [`nitro-ui-torq`](packages/nitro-ui-torq): the NitroUI native module (Swift and Kotlin) and `<TorqProvider>`. It
  verifies and stores updates, loads the right bundle at launch and falls back when an update fails.
- [`torq-cli`](packages/torq-cli) (command `torq`): deploys the server, builds, signs and publishes updates, and runs
  rollouts, rollbacks and insights.
- [`torq-server`](packages/torq-server): the device and console Workers, bundled into the CLI.
- [`torq-protocol`](packages/torq-protocol): the manifest format, signing and shared types.

## Set up an existing app

You need a NitroUI 0.3.x app, a Cloudflare account with R2 enabled, Bun 1.4 or later (macOS on Apple Silicon or Linux
x64), and `bunx wrangler@4.170.0 login` done.

1. `bun add nitro-ui-torq` and `bun add -d torq-cli`.
2. `bunx torq init` writes `torq.json`, a primary and a backup signing key in `.torq/` (ignored by git), and the
   framework pin.
3. `bunx torq deploy` creates the database, bucket and two Workers (device and console), then prints a config block for `Info.plist` and one for
   `AndroidManifest.xml`.
4. Paste both blocks, add `registerTorqLoader()` to `AppDelegate.swift`, change `MainActivity` to extend
   `TorqActivity`, and wrap the root component in `<TorqProvider>`.
5. Ship a store build and launch it once, so the server knows its framework id.

To ship a fix, run `bunx torq publish`. Use `--rollout 10` for a staged rollout, `torq insights` for per-release counts
and failure rates, and `torq rollback` to go back. The [docs](https://vanitascaesar1.github.io/torq/docs/) cover each
step in full.

## Verified

Version 0.2.0 is on npm as [`torq-cli`](https://www.npmjs.com/package/torq-cli)
and [`nitro-ui-torq`](https://www.npmjs.com/package/nitro-ui-torq). The tests, the end-to-end harness and the pack
smoke run on every change. The simulator, emulator and Cloudflare runs below were made with 0.1.0, before signed launch
answers; they have not been repeated for 0.2.0.

- Unit tests for `torq-protocol`, `torq-server` (Workers runtime), `torq-cli`
  and `nitro-ui-torq`, plus the Swift (XCTest) and Kotlin (JVM) tests of the
  native store and verification code. CI runs them on Linux and macOS.
- The end-to-end harness (`bun run e2e`): 198 of 198 checks against the built
  Worker under `wrangler dev --local`, the real `torq` CLI on a fresh
  `create-nitro-ui@0.3.0` app, and the Swift and Kotlin native code driven by
  the client's launch JavaScript. See [e2e/RESULTS.md](e2e/RESULTS.md). It
  models the app host and lifecycle; it is not a phone.
- Packing: `bun run smoke:pack` installs both tarballs into a fresh NitroUI app
  and runs typecheck, `nitro-ui prepare`, `torq init`, `doctor` and
  `publish --dry-run` for both platforms.
- With 0.1.0: iOS Simulator, Release build of a `create-nitro-ui@0.3.0` app with the packed
  tarballs and a local server: embedded launch, update downloaded and run on the
  next launch, a failing update falling back to the previous release, and
  `rollback`, `rollback --to` and `rollback --embedded`.
- With 0.1.0: a real Cloudflare account. `torq deploy` from the published tarballs created
  the D1 database and R2 bucket, applied migrations and deployed the Worker.
  Against it, `publish` refused an unseen framework id, a launch registered the
  binary, a published update was served with a valid signature and a bundle
  whose SHA-256 matched, insights counted the applied and active events, the
  admin API refused a request without the token, and `rollback --embedded`
  sent devices back to the embedded bundle.
- Installing `torq-cli@0.1.0` and `nitro-ui-torq@0.1.0` from npm into a fresh
  `create-nitro-ui@0.3.0` app: typecheck, `torq init`, `doctor` and
  `nitro-ui prepare` pass.
- Android Emulator (API 36, arm64), Release APK of a `create-nitro-ui@0.3.0`
  app built with `torq-cli@0.1.0` and `nitro-ui-torq@0.1.0` from npm, talking to
  the real Cloudflare server: embedded launch, an update downloaded and run on
  the next launch, a crashing update falling back to the previous release (the
  server counted it as `js_error`), `rollback --to` and `rollback --embedded`.
  Adding `TorqProvider` and `useTorq` kept the framework id, as `torq pin`
  intends.

Not verified yet: a physical iPhone or Android phone.

## What Torq does not do

It ships JavaScript only: no native code and no new assets. It supports NitroUI 0.3.x and deploys to Cloudflare only.
Launch answers are signed only for binaries built with signed answers; older binaries trust whoever can intercept
the connection to stop updates or send devices back to the embedded bundle, though never to run unsigned code. Every limit and risk is listed in
[Limitations](https://vanitascaesar1.github.io/torq/docs/limitations/), because you should know them before you rely
on it.

## Documentation

- [Website and docs](https://vanitascaesar1.github.io/torq/): getting started, client setup, publishing, framework
  pin, rollouts and rollbacks, insights, self-hosting and costs, how it works, CLI reference and limitations. Also as
  [llms.txt](https://vanitascaesar1.github.io/torq/llms.txt) for coding agents.
- [docs/designs/torq.md](docs/designs/torq.md): the design, with the verification plan.
- [e2e/README.md](e2e/README.md) and [e2e/RESULTS.md](e2e/RESULTS.md): the end-to-end harness and its latest results.
- [docs/upstream/nitro-ui-bundle-hooks.md](docs/upstream/nitro-ui-bundle-hooks.md): a proposal for bundle hooks in
  NitroUI that would remove Torq's two workarounds.
- [RELEASING.md](RELEASING.md): how the owner publishes both packages to npm.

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
