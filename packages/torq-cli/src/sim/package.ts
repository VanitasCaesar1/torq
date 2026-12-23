// The update under test (docs/designs/simulators.md, "The signed package"): what `torq publish` would build, signed with
// the sim build's own key. It asks no server and no console, and it reads no key of the project's.
import { rm } from 'node:fs/promises'
import { sha256Hex, type Framework } from 'torq-protocol'
import { AdminApi, AssetsApi } from '../api'
import {
  assetProblems,
  collectNitroAssets,
  collectRnAssets,
  readShipped,
  type CollectedAssets,
} from '../assets/collect'
import { buildBundle, type BuildDeps } from '../bundle/build'
import { buildRnBundle, type RnBuildDeps } from '../bundle/rn/build'
import { signedRelease, uploadAssets } from '../commands/publish'
import { readAppJson, type TorqConfig } from '../config'
import { CliError } from '../errors'
import { SIM_CHANNEL } from './build'
import type { SignedPackage } from './types'

export interface PackageInput {
  root: string
  /** The project's torq.json: its `nativeSalt` and `bundle` change what is built. */
  config: TorqConfig
  framework: Framework
  expo: boolean
  /** From `sim.json`. `publicKey` is `<keyId>:<base64 SPKI>`. */
  build: { appId: string; publicKey: string; privateKey: string }
  /** As `torq publish --no-assets`, for NitroUI. */
  noAssets?: boolean
  /** Whole statements to run before the app's code. */
  prelude?: string
  /** Also make the source map. The bytecode is the same with it and without. */
  sourceMap?: boolean
}

export async function makeSignedPackage(
  input: PackageInput,
  deps: { build: BuildDeps; rnBuild: RnBuildDeps },
): Promise<SignedPackage> {
  const { config, framework, build } = input
  if (config.appId !== build.appId)
    throw new CliError(`the sim build is for app "${build.appId}", and torq.json says "${config.appId}"`)
  const releaseId = Bun.randomUUIDv7()
  const made =
    framework === 'nitro-ui'
      ? await nitroCode(input, releaseId, deps.build)
      : await rnCode(input, releaseId, deps.rnBuild)
  const problems = made.assets === null ? [] : assetProblems(made.assets)
  if (problems.length > 0) throw new CliError(problems.join('\n'))
  const { text, signature } = await signedRelease(
    { releaseId, platform: 'android', framework, ...made },
    {
      keyId: build.publicKey.slice(0, build.publicKey.indexOf(':')),
      appId: build.appId,
      channel: SIM_CHANNEL,
      createdAt: new Date().toISOString(),
    },
    build.privateKey,
  )
  return {
    platform: 'android',
    releaseId,
    manifest: text,
    signature,
    bytecode: made.bytecode,
    bundleSha256: await sha256Hex(made.bytecode),
    assets: made.assets,
    frameworkId: made.frameworkId,
    codeSha256: made.codeSha256,
    assetsSha256: made.assets?.sha256 ?? null,
    sourceMap: made.sourceMap,
  }
}

type Code = Pick<SignedPackage, 'bytecode' | 'assets' | 'frameworkId' | 'codeSha256' | 'sourceMap'> & {
  requires: Parameters<typeof signedRelease>[0]['requires']
}

async function nitroCode(input: PackageInput, releaseId: string, deps: BuildDeps): Promise<Code> {
  const { root, prelude } = input
  const built = await buildBundle(
    {
      root,
      app: await readAppJson(root),
      platform: 'android',
      nitro: await deps.resolve(root),
      releaseId,
      sourceMap: input.sourceMap === true,
      prelude,
    },
    deps,
  )
  const { bytecode, frameworkId, codeSha256, requires, sourceMap } = built
  const assets = input.noAssets === true ? null : await collectNitroAssets(built.fonts)
  return { bytecode, frameworkId, codeSha256, requires, assets, sourceMap }
}

async function rnCode(input: PackageInput, releaseId: string, deps: RnBuildDeps): Promise<Code> {
  const { root, config, expo, prelude } = input
  const built = await buildRnBundle(
    { root, config, platform: 'android', expo, releaseId, sourceMap: input.sourceMap === true, prelude },
    deps,
  )
  try {
    const { bytecode, frameworkId, codeSha256, sourceMap } = built
    return {
      bytecode,
      frameworkId,
      codeSha256,
      sourceMap,
      requires: {
        classes: [],
        images: [],
        fonts: [],
        reportsFrames: built.reportsFrames,
        hasAssetsMarker: built.hasAssetsMarker,
      },
      assets: await inMemory(await collectRnAssets(built.assetsDir, 'android')),
    }
  } finally {
    await rm(built.tmp, { recursive: true, force: true })
  }
}

/** The files' bytes instead of paths into the bundler's temporary folder, so that folder can go now. */
async function inMemory(assets: CollectedAssets | null): Promise<CollectedAssets | null> {
  if (assets === null) return null
  const shipped = await Promise.all(
    assets.shipped.map(async (file) => ({ sha256: file.sha256, size: file.size, bytes: await readShipped(file) })),
  )
  return { ...assets, shipped }
}

/** Publishes the package at 100% on the local server, its files first. */
export async function uploadPackage(
  admin: { url: string; token: string },
  item: SignedPackage,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  if (item.assets !== null)
    await uploadAssets(new AssetsApi(admin.url, admin.token, doFetch), { platform: item.platform, assets: item.assets })
  await new AdminApi(admin.url, admin.token, doFetch).createRelease({
    manifest: item.manifest,
    signature: item.signature,
    bundle: item.bytecode,
    rolloutPercent: 100,
  })
}
