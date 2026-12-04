# Contributing to Torq

Thanks for helping. This page covers setting up, the checks a pull request has to pass, and the parts of the repo
that follow their own rules.

## Set up

You need [Bun](https://bun.sh) 1.4.0 (CI pins it). For the native tests you also need Xcode's Swift toolchain and
JDK 17.

```sh
bun install
bun run typecheck
bun run test
```

## What is where

| Path                     | What it is                                                                     |
| ------------------------ | ------------------------------------------------------------------------------ |
| `packages/torq-protocol` | The manifest format, signing and shared types. Private; bundled into the CLI.  |
| `packages/torq-server`   | The Cloudflare Worker, with its D1 migrations. Private; bundled into the CLI.  |
| `packages/torq-cli`      | The `torq` command, published to npm as `torq-cli`.                            |
| `packages/nitro-ui-torq` | The NitroUI native module and `<TorqProvider>`, published as `nitro-ui-torq`.  |
| `apps/docs`              | The documentation site (Next.js and Fumadocs).                                 |
| `e2e`                    | The end-to-end harness: a real Worker, the real CLI and the native code.       |
| `docs/designs/torq.md`   | The approved design, with the verification plan.                               |
| `assets`                 | The logo files for the README and anywhere else outside the site.              |

## Checks

CI (`.github/workflows/ci.yml`) runs three jobs on every push and pull request. Run the ones your change touches
before you open it:

```sh
# linux: types and unit tests (the server's tests run in the Workers runtime)
bun run typecheck
bun run test

# macos: the native store and verification code
swift test --package-path packages/nitro-ui-torq/tests/swift
(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)

# pack-smoke: packs both packages, installs them into a fresh NitroUI app and runs init, doctor and publish --dry-run
bun run smoke:pack
```

For changes to the protocol, the server, the CLI or the launch code, also run the end-to-end harness. It needs no phone
and no Cloudflare account; [e2e/README.md](e2e/README.md) explains what it does.

```sh
bun run e2e
```

Run `bun e2e/run.ts --update-results` only when you mean to update the tracked `e2e/RESULTS.md`.

## Changing how Torq works

The protocol, the signing and verification rules, the server API and the rollback behaviour follow
[docs/designs/torq.md](docs/designs/torq.md). Change the design doc in the same pull request as the code, and say in
the description what changed and why. A change that weakens a check, such as accepting an unsigned bundle or a bundle
for another framework id, needs a design change first.

## Code style

TypeScript uses single quotes, no semicolons and lines up to 120 characters. There is no Prettier config in the repo,
so pass the options when you format:

```sh
bunx prettier --single-quote --no-semi --print-width 120 --write <files>
```

Keep comments and docs in plain, short sentences that say what the code does and why.

## The docs site

```sh
bun run --cwd apps/docs dev      # http://localhost:3000/torq/
bun run --cwd apps/docs build    # the static export, as GitHub Pages serves it
```

Pages are MDX in `apps/docs/content/docs`. The site is served under the `/torq` base path, so link to files in
`public/` through `withBase()`. The `docs` workflow publishes the site on every push to `main` that changes
`apps/docs`.

Next's dev server rewrites `apps/docs/next-env.d.ts`. Don't commit that change.

## The logo and the hero clip

Both are generated, so change the script and run it again rather than editing the output by hand.

- **Logo:** `apps/docs/scripts/logo.py` outlines the wordmark from Saira Expanded Bold Italic and draws the O as a
  wheel. With a variant name it rewrites `apps/docs/components/logo.tsx`, `apps/docs/public/logo*.svg` and
  `assets/logo*.svg`. The script's docstring lists the fonts and packages it needs.
- **Hero clip:** `apps/docs/scripts/car-lines.py` traces the car clip into line art. The source clip, its licence and
  the full recipe are in [apps/docs/public/video/README.md](apps/docs/public/video/README.md).

## Pull requests

Branch from `main`, keep each pull request to one change, and make sure CI is green. Describe what you checked: the
commands you ran, and the device or simulator if you tested on one. A pass on Linux or in the e2e harness is not a
pass on a phone, so say which it was.

Releases to npm are made by the owner; see [RELEASING.md](RELEASING.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
