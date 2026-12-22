# Releasing

The owner runs these commands. 0.1.0 was released with them on 2026-12-04.

Packages: `nitro-ui-torq`, `react-native-torq` and `torq-cli`. `torq-protocol`, `torq-server`, `torq-native-core` and
`torq-rn-fingerprint` are private. `torq-protocol` is bundled
into `torq-cli`'s `dist/bin.js`, and the server Workers are bundled into `torq-cli/dist/server/worker.js` and `console.js`, so neither is
published and no published package depends on them. Both names were free on npm on 2026-12-04 (`npm view <name>`
returns E404).

## One-time setup

1. Create the GitHub repository and set the remote: `git remote add origin git@github.com:<owner>/torq.git`.
2. Replace the `OWNER` placeholder in the `homepage`, `bugs` and `repository` URLs of `packages/torq-cli/package.json`
   and `packages/nitro-ui-torq/package.json`, and in `packages/torq-cli/README.md`:
   `grep -rl OWNER packages/*/package.json packages/torq-cli/README.md | xargs sed -i '' 's#OWNER#<owner>#g'`
   (`sed -i` without `''` on Linux). `bun run pack -- --release` refuses to pack while `OWNER` remains.
3. `npm login` as the account that will own both names, with two-factor authentication on. If you publish under a
   scope instead, rename both packages and every `torq-cli` and `nitro-ui-torq` reference in the docs first.

## Every release

```sh
# 1. Clean tree on torq-v1 (or main) with CI green.
git status --short        # must print nothing

# 2. Bump versions together (the packages use the same number). Edit "version" in
#    packages/torq-cli/package.json, packages/nitro-ui-torq/package.json and packages/react-native-torq/package.json (and `SDK_VERSION` in `packages/react-native-torq/src/version.ts`; its test fails when it differs), and update the version the docs
#    and e2e mention if they do. Move the entries under "## Unreleased" in CHANGELOG.md into a new
#    "## 0.1.0 - <date>" section below it, and leave "## Unreleased" empty. Commit: git commit -am "Release 0.1.0"

# 3. Full checks.
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run e2e

# 3b. The docs-facts test passes (it runs in `bun run test`: it fails when a README or docs page states a supported
#     version, an end-to-end count or a package that the repository does not). Then read the landing page
#     (apps/docs/components/site) and Getting started against the CHANGELOG section being released, and update any
#     claim the release changes: a feature worth a card, a proof claim, a supported version. The package list, the
#     latest release and the end-to-end figure on the site come from the repo; supported versions are read from the
#     peer ranges, and the test lists each hand-written line to update when a range changes.

# 4. Build and pack. --release fails if the OWNER placeholder is still in a package.json or README.
bun run pack -- --release         # writes dist/packs/nitro-ui-torq-0.1.0.tgz and torq-cli-0.1.0.tgz

# 5. Smoke test exactly those tarballs in a fresh create-nitro-ui@0.3.0 app (installs, typecheck, torq init,
#    doctor, publish --dry-run for ios and android, nitro-ui prepare), then in a fresh React Native 0.89 app
#    (init, keys certify, doctor, publish --dry-run for both platforms). Publishes nothing.
bun run smoke:pack -- --no-pack
bun run smoke:pack -- --no-pack --framework react-native

# 5b. Release-build that app for iOS with the client setup done, on a Mac with Xcode 27. CI builds the Android app
#     (the `native` job) but cannot build the iOS one: GitHub's macOS images have Xcode 26 at most, and NitroUI 0.3
#     needs Xcode 27. 0.2.0 shipped an iOS module that did not compile because this step did not exist.
bun run smoke:pack -- --no-pack --native ios
#     React Native builds in CI (`rn-ios`, `rn-smoke` and `rn-expo-builds`, on macos-26 with Xcode 26 and on Linux), so
#     this step needs no Mac of its own for it.

# 6. Dry run of the upload, then publish the tarballs (never the package directories: their prepublishOnly stops that).
#    Publish nitro-ui-torq first, react-native-torq second, torq-cli last. They do not depend on each other; this
#    order is only so the docs' `bun add nitro-ui-torq` and `npm install react-native-torq` work the moment
#    `bun add -d torq-cli` does. react-native-torq is first published in the release that ships update-assets.md
#    (after update-assets PR 7); until then leave its line out.
npm publish dist/packs/nitro-ui-torq-0.1.0.tgz    --access public --tag latest --dry-run
npm publish dist/packs/react-native-torq-0.1.0.tgz --access public --tag latest --dry-run
npm publish dist/packs/torq-cli-0.1.0.tgz         --access public --tag latest --dry-run
npm publish dist/packs/nitro-ui-torq-0.1.0.tgz    --access public --tag latest
npm publish dist/packs/react-native-torq-0.1.0.tgz --access public --tag latest
npm publish dist/packs/torq-cli-0.1.0.tgz         --access public --tag latest

# 7. Tag and push.
git tag -a v0.1.0 -m "Torq 0.1.0"
git push origin HEAD v0.1.0

# 8. Create the GitHub release with generated notes. They group the merged PRs by label (.github/release.yml).
#    Check them against the CHANGELOG.md section for this version before publishing.
gh release create v0.1.0 --title "Torq 0.1.0" --generate-notes
```

For a pre-release use `--tag next` in step 6 (and a version such as `0.2.0-rc.1`), then promote each package with
`npm dist-tag add nitro-ui-torq@0.2.0-rc.1 latest`, `npm dist-tag add react-native-torq@0.2.0-rc.1 latest` and `npm dist-tag add torq-cli@0.2.0-rc.1 latest`.

## Notifications and the NitroUI release

`MIN_SILENT_NITRO_IOS` in `packages/torq-server/src/notifications/payload.ts` (now `0.8.0`) is the first `nitro-ui-torq`
release whose iOS code counts only a launch that shows a screen, which is the NitroUI part of notifications' PR 2. The
release that carries that part must be at least this version, or the constant moves with it in the same change. Until
then the server skips every silent push to a NitroUI iOS install below it, because a background launch could fail a
healthy update.

## Docker images

`torq deploy` for a Docker app writes a compose file that pulls `ghcr.io/vanitascaesar1/torq-server:<version>`, where
`<version>` is the version of the `torq-cli` that wrote it. So every npm release needs an image with the same tag, and
the image must exist before the CLI is published. The `image` workflow (`.github/workflows/image.yml`) builds it for
linux/amd64 and linux/arm64 once and pushes it as `<version>-candidate`, starts each platform's image to check that it
reports the version, then tags that same digest `<version>` (the extra `-candidate` tag stays in the registry). In a
job of its own it does the same for `ghcr.io/vanitascaesar1/torq-sim:<version>`, the image that the folder of `torq
sim-host init` names, for linux/amd64, and fails when a file of Google's is in it. It is the only workflow that
publishes anything, and only the owner starts it, by hand:

```sh
# After the full checks in "Every release", and before step 6 (npm publish). <ref> is the release commit.
gh workflow run image.yml -f version=0.1.0 -f ref=<ref>
gh run watch "$(gh run list --workflow image.yml --limit 1 --json databaseId -q '.[0].databaseId')" --exit-status
```

It refuses a version that is not `torq-cli`'s at that ref. The repository's token can push only if the package lets it:
the first time, open the package's settings on GitHub (`torq-server`, and `torq-sim`), and under "Manage Actions
access" give this repository the Write role. Make each public the first time, so a host can pull it without a login.

To build and push the server's image from a machine instead (it needs Docker):

```sh
# 1. On the release commit, after the full checks in "Every release". Needs Docker, and a GitHub token with
#    write:packages: echo "$GHCR_TOKEN" | docker login ghcr.io -u <owner> --password-stdin
bun run --cwd packages/torq-server build        # writes dist/bun.js and dist/console/, which the image copies in

# 2. Build, tag with the release version (the same number as torq-cli's), and start it on its own.
docker build --tag ghcr.io/vanitascaesar1/torq-server:0.1.0 packages/torq-server
docker run --detach --name torq-check --publish 8787:8787 --env TORQ_ADMIN_TOKEN=x --env TORQ_AUTH_SECRET=x \
  --env TORQ_PUBLIC_URL=https://localhost ghcr.io/vanitascaesar1/torq-server:0.1.0
curl --retry 10 --retry-connrefused http://localhost:8787/v1/health      # {"ok":true,"version":"0.1.0",...}
docker rm --force torq-check

# 3. Push. Do this before step 6 of "Every release", so a CLI that names the tag never exists without it. This pushes
#    only this machine's platform; the workflow pushes both.
docker push ghcr.io/vanitascaesar1/torq-server:0.1.0

# 4. In the package's settings on GitHub, make `torq-server` public the first time, so a host can pull it without a login.
```

Do not tag the image `latest`: the compose file always names a version, and an upgrade is a change of that number.

## After publishing

```sh
npm view nitro-ui-torq version peerDependencies
npm view torq-cli version bin engines
docker pull ghcr.io/vanitascaesar1/torq-server:0.1.0
cd "$(mktemp -d)" && bunx create-nitro-ui@0.3.0 app && cd app && bun add nitro-ui-torq && bun add -d torq-cli \
  && bunx torq --help
```

## Notes

- `nitro-ui-torq` pins `nitro-core` to NitroUI 0.3.0's version (`1.0.0-alpha.nightly.137.gd4793c40b8b8`), because
  `nitro-ui prepare` refuses a module that resolves another one. When NitroUI moves to a new nitro-core, change the
  peer and dev dependency together, regenerate with `bun run --cwd packages/nitro-ui-torq specs`, and release.
- `nitro-ui-torq` ships TypeScript source (like NitroUI's own packages) and Nitrogen's generated files. They are
  committed, so a release needs no codegen. After changing `src/Torq.nitro.ts` run `specs` and commit the result.
- Unpublish window: npm allows `npm unpublish <pkg>@<version>` for 72 hours. After that use `npm deprecate`.
- The registry's GitHub-linked provenance (`--provenance`) needs a CI publish job with `id-token: write`; this repo
  deliberately has none, so releases are run by hand.
