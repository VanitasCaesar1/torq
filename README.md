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
later, and `bunx wrangler@4.170.0 login` done.

1. `bun add nitro-ui-torq` and `bun add -d torq-cli`.
2. `bunx torq init` writes `torq.json` and a signing key.
3. `bunx torq deploy` creates the database, bucket and Worker, then prints a
   config block for `Info.plist` and one for `AndroidManifest.xml`.
4. Paste both blocks, add `registerTorqLoader()` to `AppDelegate.swift`, change
   `MainActivity` to extend `TorqActivity`, and wrap the root component in
   `<TorqProvider>`.
5. Ship a store build.

To ship a fix, run `bunx torq publish`. Use `--rollout 10` for a staged rollout,
`torq insights` for per-release counts, and `torq rollback` to go back.

## Documentation

The design is in [docs/designs/torq.md](docs/designs/torq.md). The documentation
site lives in `apps/docs` and is published under `/torq` on GitHub Pages.

## Status

Under construction. The workspace and `torq-protocol` are in place; the server,
CLI, client module and docs follow the phases in the design doc.

## Development

```sh
bun install
bun run typecheck
bun run test
```

## License

[MIT](LICENSE)
