# Contributing to Torq

Thanks for helping. This page covers setting up, the checks a pull request has to pass, and the parts of the repo
that follow their own rules.

## Set up

You need [Bun](https://bun.sh) 1.4.5 (CI pins it). For the native tests you also need Xcode's Swift toolchain and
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
| `packages/torq-server`   | The Workers, the Docker entry and its `Dockerfile`, and the D1 migrations. Private. |
| `packages/torq-cli`      | The `torq` command, published to npm as `torq-cli`.                            |
| `packages/torq-rn-fingerprint` | A React Native project's native fingerprint and the program that writes `torq-binary.json`. Private; bundled into the CLI. Its Node test needs Node 22.11 or later. |
| `packages/torq-native-core` | The device code both SDKs share, with its native tests. Private; edit it here and run `bun run sync-core`. |
| `packages/nitro-ui-torq` | The NitroUI native module and `<TorqProvider>`, published as `nitro-ui-torq`.  |
| `packages/react-native-torq` | The React Native Nitro module spec, its Android module and the JavaScript, with `<TorqProvider>`, published as `react-native-torq`. `bun run specs` regenerates `nitrogen/generated`. |
| `apps/docs`              | The documentation site (Next.js and Fumadocs).                                 |
| `e2e`                    | The end-to-end harness: a real Worker, the real CLI and the native code.       |
| `docs/designs/torq.md`   | The approved design, with the verification plan.                               |
| `assets`                 | The logo files for the README and anywhere else outside the site.              |

## Checks

CI (`.github/workflows/ci.yml`) runs these jobs on every pull request and every push to main; a branch with no pull
request gets none, so open a draft to run them. Run the ones your change touches before you open it:

```sh
# linux: format, lint, types and unit tests (the server's run in the Workers runtime; the Docker entry's run under
# `bun test`), then the device Worker's size
bun run format:check
bun run typecheck
bun run sync-core --check
bun run lint
bun run test
bun run --cwd packages/torq-server size

# bun-target: the server's test suite on the Docker entry's bindings (SQLite, a folder, in-memory limits), then the
# end-to-end harness against `bun dist/bun.js`, with no container
bun run --cwd packages/torq-server test:bun-target
bun run e2e --target docker

# docker: builds the server image, runs the compose folder `torq deploy` writes and requests /v1/health over HTTPS.
# It needs Docker; the steps are in the job, so run them by hand or leave this one to CI
bun run --cwd packages/torq-server build
docker build --tag torq-server:ci packages/torq-server

# console and console-e2e: the console's scripts, build and size budget, then its WebKit screenshots, axe and passkey
# tests. Both skip when nothing the console depends on changed. The baselines come from the Playwright container, so
# run the browser tests with `bun run --cwd packages/torq-dashboard test:e2e`. A missing or changed baseline fails CI;
# make it with `bun run --cwd packages/torq-dashboard test:e2e:update` (needs Docker) and commit it, or without Docker
# take the `-actual.png` from the failed run's artifact (the dashboard README says how)
bun run --cwd packages/torq-dashboard test
bun run --cwd packages/torq-dashboard build
bun run --cwd packages/torq-dashboard budget

# macos (the Swift tests) and kotlin (the Kotlin ones, on Linux): the native store and verification code. macos skips
# when nothing under packages/torq-native-core's ios or tests folder changed; kotlin skips when nothing under the android
# or tests folder of packages/torq-native-core, packages/nitro-ui-torq or packages/react-native-torq did. The protocol's
# test vectors start both
swift test --package-path packages/torq-native-core/tests/swift
(cd packages/torq-native-core/tests/kotlin && ./gradlew test)
(cd packages/nitro-ui-torq/tests/kotlin && ./gradlew test)
(cd packages/react-native-torq/tests/kotlin && ./gradlew test)

# pack-smoke: packs both packages, installs them into a fresh NitroUI app and runs init, doctor and publish --dry-run
bun run smoke:pack

# native: the same, then the client-setup changes and a Release build of the app (iOS needs Xcode, Android the SDK).
# Run it when you change packages/nitro-ui-torq/ios or android, or packages/torq-native-core/ios or android: the Swift and Kotlin tests don't compile HybridTorq,
# TorqLoader, TorqActivity or TorqScreenshot.
bun run smoke:pack -- --native ios
bun run smoke:pack -- --native android

# rn-smoke, rn-ios and rn-expo-builds: the same for React Native, into the community template (0.89, or 0.88 with --rn)
# or the Expo bare template (--expo 58 or 59, which runs `expo prebuild` twice and builds what it wrote). Run them when
# you change packages/react-native-torq, packages/torq-native-core, packages/torq-rn-fingerprint or the CLI's React
# Native bundling. iOS needs Xcode, CocoaPods and a Ruby with `bundle`; Android needs JDK 17 and the SDK.
bun run smoke:pack -- --framework react-native --native ios
bun run smoke:pack -- --framework react-native --native android
bun run smoke:pack -- --framework react-native --rn 0.88 --native android
bun run smoke:pack -- --framework react-native --expo 59 --native android
```

The React Native device proof (react-native.md, section 12) is run by hand on one simulator and one emulator.
`bun scripts/rn-device-proof.ts --platform ios` (or `android`) builds the proof app, starts a local server, publishes
its six releases and prints the steps; it boots no device. CI does not run it.

For changes to the protocol, the server, the CLI or the launch code, also run the end-to-end harness. It needs no phone
and no Cloudflare account; [e2e/README.md](e2e/README.md) explains what it does.

```sh
bun run e2e
```

The harness also plays React Native phones: the same Swift and Kotlin stores built for the `react-native` framework,
with launches that show no screen and updates that kill the process (`e2e/README.md`). The `e2e` job in CI runs the same command, then `bun run e2e --only=move` for `torq move`. Run `bun e2e/run.ts --update-results` (and with `--target docker` for the Docker section) only when you mean to update the tracked `e2e/RESULTS.md`.

The server's tests (`packages/torq-server/test`) run on two targets, the Workers runtime and Bun, through
`test/target.ts`. Import `env`, `call`, `consoleCall` and `runScheduled` from it and never from `cloudflare:*`. A test
that only makes sense on Cloudflare, such as one that counts D1's `rows_read` or uses a service binding, goes in
`test/cloudflare-only/`; the Bun run skips that folder.

## Changing how Torq works

The protocol, the signing and verification rules, the server API and the rollback behaviour follow
[docs/designs/torq.md](docs/designs/torq.md). Change the design doc in the same pull request as the code, and say in
the description what changed and why. A change that weakens a check, such as accepting an unsigned bundle or a bundle
for another framework id, needs a design change first.

## Code style

TypeScript uses single quotes, no semicolons and lines up to 120 characters. The options are in `.prettierrc.json`, and
`.prettierignore` leaves out generated files. Format your changes before you commit; CI runs the check:

```sh
bun run format          # rewrite the files
bun run format:check    # what CI runs
```

Prettier covers code (`ts`, `tsx`, `js`, `mjs`, `cjs`, `json`, `css`, `yml`). Markdown and MDX are not formatted by it.

A commit that only reformats goes in `.git-blame-ignore-revs`, so blame shows the change before it. GitHub reads the
file on its own; for `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once.

`bun run lint` runs oxlint (`.oxlintrc.json`): its correctness rules, and, with type information, rules that refuse a
promise nobody awaits or catches. A promise you mean to leave running gets `void` in front of it, so a reader sees the
choice. CI runs the lint in the `linux` job.

Keep comments and docs in plain, short sentences that say what the code does and why.

## The docs site

```sh
bun run --cwd apps/docs dev      # http://localhost:3000/
bun run --cwd apps/docs build    # the static export, as https://torq.vestapowered.in serves it
```

Pages are MDX in `apps/docs/content/docs`. The site reads some facts from the repo when it is built: the published
packages (`apps/docs/lib/support.ts`), the latest release (`CHANGELOG.md`) and the end-to-end count (`e2e/RESULTS.md`),
so change the source, not the page. The supported React Native, Expo and NitroUI versions are read from the peer ranges
and `NITRO_UI_SUPPORTED_RANGE`, but the pages that name them are hand-written. When a range changes,
`apps/docs/lib/docs-facts.test.ts` fails on every README and MDX line that still says the old versions, a count or a
package that disagrees with the repo, and names the file and line to update. The site is served at the root of
https://torq.vestapowered.in by an assets-only Worker (`apps/docs/wrangler.jsonc`). Link to files in `public/` through
`withBase()`, so a build under a path (`DOCS_BASE_PATH`) still works. The `docs` workflow builds the site on every pull
request that changes `apps/docs`, so a page that breaks the build fails the pull request, and deploys it on every such
push to `main`. It needs the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets, for the Cloudflare account that
holds the `vestapowered.in` zone. GitHub Pages, the old home, only redirects each old address to the new domain.

Next's dev server rewrites `apps/docs/next-env.d.ts`. Don't commit that change.

## The logo and the hero clip

Both are generated, so change the script and run it again rather than editing the output by hand.

- **Logo:** `apps/docs/scripts/logo.py` outlines the wordmark from Saira Expanded Bold Italic and draws the O as a
  wheel. With a variant name it rewrites `apps/docs/components/logo.tsx`, `apps/docs/public/logo*.svg`,
  `assets/logo*.svg` and the favicon, `apps/docs/app/icon.svg`. Run `bun run format` afterwards. The script's
  docstring lists the fonts and packages it needs. The console keeps its own copies of the favicon: run
  `bun scripts/favicon.ts --png` in `packages/torq-dashboard` after it (the script's header says what the PNGs need).
- **Hero clip:** `apps/docs/scripts/car-loop.py` holds the car still on its wheels and joins the clip into a seamless
  loop, and `apps/docs/scripts/car-lines.py` traces it into line art. The source clip, its licence and the full recipe
  are in [apps/docs/public/video/README.md](apps/docs/public/video/README.md).

## Issues

- One problem or request per issue. Search open and closed issues first, and add to an existing one rather than
  opening a duplicate.
- Use the templates. A bug needs what happened, what you expected, the steps, your versions (`torq-cli`,
  `nitro-ui-torq`, NitroUI, platform and OS) and the output of `torq doctor`. A feature request starts with the
  problem it solves.
- The title states the problem ("Rollout accepts a lower percent"), not the fix.
- Labels follow nitro-ui's scheme. The template sets the kind (`bug`, `enhancement` or `maintenance`) and
  `triage: pending`. Triage then adds one or more `area:` labels (`cli`, `server`, `client`, `console`, `native`,
  `protocol`, `signing`, `rollouts`, `insights`, `framework pin`, `website`, `testing`), an `os:` label when it is
  platform specific, and an `urgency:` label for bugs, and moves `triage:` on to a state below. `upstream` marks a fix
  that needs a change in NitroUI, `regression` a break in a published version, and `agent-able` an issue a coding
  agent can check on its own.
  - `area: client` is the JavaScript in `nitro-ui-torq` that runs on the device. `area: console` is the web console:
    `torq-dashboard` and the server's `/v1/dash` routes.
  - Urgency, from most to least: `critical` (data loss, apps that won't start, a release blocker), `high` (a core
    flow is blocked or crashes, with no practical workaround), `medium` (a core flow goes wrong in some setups, and a
    workaround exists), `normal` (a reproducible defect with limited impact), `low` (minor polish). `unknown` means
    the impact still needs finding out.
  - Triage states: `needs info` waits for the reporter. `needs-decision` waits for the owner to choose between
    approaches; the issue names them, and no work starts until one is chosen. `needs human` means AI triage is done
    and a maintainer's review is next. `reviewed` means a maintainer has finished triage.
- Security problems (a way to run unsigned code, leak a key or bypass a check) go to the owner privately through
  GitHub's "Report a vulnerability" on the Security tab, not to a public issue.

## Branches and commits

- Branch from an up-to-date `main`, named `<area>/<short-topic>`: `docs/hero-clip`, `fix/rollout-percent`,
  `cli/insights-json`.
- Every commit builds and passes the checks. The subject says what changed in the repo's style, `Area: what changed`
  (for example `Docs: a sharper hero clip that plays reliably`), in 72 characters or fewer. The body says why.
- Commits carry your own Git identity. If an AI tool helped, you are still the author: no AI `Co-authored-by`
  trailer, and no "Generated with" line in commits or pull request descriptions.
- Fold fix-up commits in before you ask for review; a pull request should not carry "wip" or "fix typo" commits.
- Never commit `.torq/`, keys, admin tokens or `.env` files. Git ignores `.torq/`; keep it that way.

## Pull requests

- **One change per pull request.** A feature, a fix, a refactor or a docs change, never a mix. If your branch holds
  two changes, split it into two pull requests. Small pull requests are reviewed and merged faster.
- If a pull request needs another one's code, base it on that branch and say so at the top ("Stacked on #3"). Say
  when one must merge after another.
- Fill in the template: what changed and why, the commands you ran, and what you did not verify. A pass on Linux or
  in the e2e harness is not a pass on a phone, so say which it was. Link the issue with `Fixes #n`.
- If people who use `torq-cli` or `nitro-ui-torq` would notice the change, add a line under `## Unreleased` in
  [CHANGELOG.md](CHANGELOG.md), in plain words, ending with the pull request number.
- CI must be green. If a check fails for a reason unrelated to your change, say so in the pull request.
- Answer every review comment with a change or a reason.

Releases to npm are made by the owner; see [RELEASING.md](RELEASING.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
