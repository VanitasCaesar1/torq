<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-white.svg">
    <img src="assets/logo.svg" width="160" alt="Torq">
  </picture>
</p>

Over-the-air JavaScript updates and update health counts for
[NitroUI](https://github.com/margelo/nitro-ui) apps. Ship a JavaScript fix
without a store release, roll it out to a percentage of devices, roll it back,
and see how many devices downloaded it, run it, or went back because it failed.

Docs: [vanitascaesar1.github.io/torq](https://vanitascaesar1.github.io/torq/)

Torq hosts nothing. You deploy the server to your own Cloudflare account with
one command. It is open source under the MIT license.

Torq is not affiliated with Margelo or NitroUI.

## How it works

- `nitro-ui-torq`: a NitroUI native module and `<TorqProvider>`. It verifies and
  stores updates, loads the right bundle at launch, and goes back to the last
  good bundle when an update fails.
- `torq-server`: a Cloudflare Worker with a D1 database and an R2 bucket.
- `torq-cli` (command `torq`): deploys the server, builds, signs and publishes
  updates, and controls rollouts and rollbacks.
- `torq-protocol`: the manifest format, signing and shared types.

Updates are signed with your ECDSA P-256 key. A device only runs bundles signed
with a key built into its binary, for its app id, platform, channel and native
framework id.

## Set up an existing app

You need a NitroUI 0.3.x app, a Cloudflare account with R2 enabled, Bun 1.4 or
later (macOS on Apple Silicon or Linux x64), and `bunx wrangler@4.170.0 login`
done. The packages are not on npm yet (see Status); until they are, install the
tarballs that `bun run pack` writes to `dist/packs/`.

1. `bun add nitro-ui-torq` and `bun add -d torq-cli`.
2. `bunx torq init` writes `torq.json`, a primary and a backup signing key in
   `.torq/` (ignored by git), and the framework pin.
3. `bunx torq deploy` creates the database, bucket and Worker, then prints a
   config block for `Info.plist` and one for `AndroidManifest.xml`.
4. Paste both blocks, add `registerTorqLoader()` to `AppDelegate.swift`, change
   `MainActivity` to extend `TorqActivity`, and wrap the root component in
   `<TorqProvider>`.
5. Ship a store build and launch it once, so the server knows its framework id.

To ship a fix, run `bunx torq publish`. Use `--rollout 10` for a staged rollout,
`torq insights` for per-release counts and failure rates, and `torq rollback` to
go back.

## Documentation

- [docs/designs/torq.md](docs/designs/torq.md): the design (v4), with the
  verification plan.
- `apps/docs`: the documentation site (Next.js and Fumadocs, built for the
  `/torq` base path). Its pages are in
  [apps/docs/content/docs](apps/docs/content/docs): getting started, client
  setup, publishing, framework pin, rollouts and rollbacks, insights,
  self-hosting and costs, how it works, CLI reference and limitations. The
  `docs` workflow publishes it to
  [vanitascaesar1.github.io/torq](https://vanitascaesar1.github.io/torq/) on
  every push to `main` that changes it; `bun run --cwd apps/docs build` builds
  it locally.
- [e2e/README.md](e2e/README.md) and [e2e/RESULTS.md](e2e/RESULTS.md): the
  end-to-end harness and its latest results.
- [RELEASING.md](RELEASING.md): how the owner publishes both packages to npm.
- [docs/upstream/nitro-ui-bundle-hooks.md](docs/upstream/nitro-ui-bundle-hooks.md):
  a proposal for bundle hooks in NitroUI.

## Status

Version 0.1.0 is on npm as [`torq-cli`](https://www.npmjs.com/package/torq-cli)
and [`nitro-ui-torq`](https://www.npmjs.com/package/nitro-ui-torq).

Verified:

- Unit tests for `torq-protocol`, `torq-server` (Workers runtime), `torq-cli`
  and `nitro-ui-torq`, plus the Swift (XCTest) and Kotlin (JVM) tests of the
  native store and verification code. CI runs them on Linux and macOS.
- The end-to-end harness (`bun run e2e`): 138 of 138 checks against the built
  Worker under `wrangler dev --local`, the real `torq` CLI on a fresh
  `create-nitro-ui@0.3.0` app, and the Swift and Kotlin native code driven by
  the client's launch JavaScript. See [e2e/RESULTS.md](e2e/RESULTS.md). It
  models the app host and lifecycle; it is not a phone.
- Packing: `bun run smoke:pack` installs both tarballs into a fresh NitroUI app
  and runs typecheck, `nitro-ui prepare`, `torq init`, `doctor` and
  `publish --dry-run` for both platforms.
- iOS Simulator, Release build of a `create-nitro-ui@0.3.0` app with the packed
  tarballs and a local server: embedded launch, update downloaded and run on the
  next launch, a failing update falling back to the previous release, and
  `rollback`, `rollback --to` and `rollback --embedded`.
- A real Cloudflare account: `torq deploy` from the published tarballs created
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

## Development

```sh
bun install
bun run typecheck
bun run test
```

## License

[MIT](LICENSE)
