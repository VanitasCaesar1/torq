import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  MAX_BUILD_NUMBER_FLOOR,
  hermesSourceHash,
  sha256Hex,
  type Framework,
  type Platform,
  type RegisterBinaryRequest,
  type RegisterBinaryResponse,
} from 'torq-protocol'
import { BinariesApi, ShipApi } from '../api'
import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import { readArtifact, type ArtifactInfo } from '../artifact/read'
import { diffSources, type Source } from 'torq-rn-fingerprint'
import { buildBundle, type BuildDeps } from '../bundle/build'
import { firstDifference } from '../bundle/compare'
import { resolveEnvFile } from '../bundle/nitro-config'
import { buildRnBundle, realRnBuildDeps, rnIdentity, type RnBuildDeps } from '../bundle/rn/build'
import type { NitroUI } from '../bundle/resolve'
import { detectFramework, findAppRoot, readAppJson, readCredential, readTorqConfig, type TorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireRegisterServer, requireShipServer } from '../health'
import {
  appleStoreHighest,
  playStoreHighest,
  projectBuildNumber,
  realNumberDeps,
  takeBuildNumber,
  type NumberDeps,
} from '../ship/numbers'
import { realSleep } from '../ship/stores/play'
import { consoleUrl } from './console'

/** With `banner: false` the release id is not in the output, so any value does. */
const PLACEHOLDER_RELEASE_ID = '00000000-0000-7000-8000-000000000000'

const OUTSIDE_GIT =
  'this checkout is not in a git repository with a commit, so no commit is recorded and the ancestry check cannot protect this build'

/** What `register` read and proved. */
export interface Proof {
  info: ArtifactInfo
  framework: Framework
  frameworkId: string
  engine: string
  /** What was proved, for the line `register` prints. */
  proved: string
  warnings: string[]
}

/** What the React Native branch of `proveArtifact` needs from the checkout. */
export interface RnProofInput {
  config: TorqConfig
  expo: boolean
  deps: RnBuildDeps
  skipBundleParity: boolean
}

const describeSource = (source: Source) => `${source.id} (${source.type})`

/** The lines that name what differs between a build's fingerprint sources and the checkout's. */
function sourceLines(build: Source[], checkout: Source[]): string[] {
  return diffSources(build, checkout).map((item) => {
    if (item.op === 'added') return `  only in this checkout: ${describeSource(item.source)}`
    if (item.op === 'removed') return `  only in the build:     ${describeSource(item.source)}`
    return `  changed:               ${describeSource(item.after)}`
  })
}

/**
 * Steps 2 to 4 of `register`: reads the artifact, checks that its config block belongs to `appId`, then builds the
 * bundle from `root` and accepts the artifact only when its embedded bundle is byte-equal to that build. Equal bytecode
 * is equal app code, so the framework id of the build is the artifact's.
 */
export async function proveArtifact(
  input: {
    root: string
    artifact: string
    appId: string
    /** The NitroUI of a NitroUI checkout. */
    nitro?: NitroUI
    /** The env file the build used, absolute, for a NitroUI checkout, by the artifact's platform and with a warning. */
    envFile?: (platform: 'ios' | 'android') => { file: string | undefined; warning: string | null }
    /** Set for a React Native checkout. */
    rn?: RnProofInput
    progress?: (line: string) => void
  },
  deps: Pick<BuildDeps, 'split' | 'compile'>,
): Promise<Proof> {
  const { root, artifact, appId, rn } = input
  const info = await readArtifact(artifact, undefined, rn ? 'react-native' : 'nitro-ui')
  if (info.config.appId !== appId) {
    throw new CliError(
      `this build's Torq config block names app "${info.config.appId}", but torq.json has appId "${appId}"; register the build of this app`,
    )
  }
  if (info.framework === 'react-native') {
    if (!rn) {
      throw new CliError(
        'this is a React Native build, but this checkout is a NitroUI app; run `torq binaries register` in the React Native app that made it',
      )
    }
    return proveRn({ ...input, rn }, info)
  }
  const nitro = input.nitro
  if (!nitro) throw new CliError('this checkout is a React Native app, but this build is not one')
  const app = await readAppJson(root)
  input.progress?.(`Building ${info.platform}`)
  const envFile = input.envFile?.(info.platform)
  const bare = await buildBundle(
    {
      root,
      app,
      platform: info.platform,
      nitro,
      releaseId: PLACEHOLDER_RELEASE_ID,
      sourceMap: false,
      banner: false,
      envFile: envFile?.file,
    },
    deps,
  )
  const offset = firstDifference(bare.bytecode, info.bundle)
  if (offset !== -1) {
    throw new CliError(
      [
        `this build's embedded bundle was not built from this checkout`,
        `  embedded bundle sha256: ${info.bundleSha256}`,
        `  this checkout's build:  ${await sha256Hex(bare.bytecode)}`,
        `  first differing byte:   ${offset}`,
        'Run `torq binaries register` in the checkout, with the same dependencies and the same Release settings, that made the build, on the machine that built it. Register the exact file you upload to the store.',
      ].join('\n'),
    )
  }
  return {
    info,
    framework: 'nitro-ui',
    frameworkId: bare.frameworkId,
    engine: `nitro-ui@${nitro.cliVersion}`,
    proved: "embedded bundle equals this checkout's build",
    warnings: envFile?.warning ? [envFile.warning] : [],
  }
}

/**
 * The React Native proof (react-native.md, section 8). First the fingerprint: the resource's must equal the checkout's,
 * or updates published from this checkout would never reach the build. Then the bundle: the checkout's, built the way
 * the store build was, must equal the embedded one, unless `skipBundleParity`.
 */
async function proveRn(
  input: { root: string; rn: RnProofInput; progress?: (line: string) => void },
  info: ArtifactInfo,
): Promise<Proof> {
  const { root, rn } = input
  const platform = info.platform
  input.progress?.(`Fingerprinting ${platform}`)
  const identity = await rnIdentity({ root, config: rn.config, platform }, rn.deps, { lenient: true })
  const buildSources = info.sources ?? []
  if (info.engine !== identity.engine) {
    throw new CliError(
      `this build's fingerprint engine is ${info.engine}, and this CLI computes ${identity.engine}, so the two cannot be compared and updates published from this checkout will not reach this build. Use the torq-cli that matches the react-native-torq in the build`,
    )
  }
  if (info.frameworkId !== identity.frameworkId) {
    throw new CliError(
      [
        "updates published from this checkout will not reach this build: its fingerprint is not this checkout's",
        `  build's fingerprint:    ${info.frameworkId}`,
        `  this checkout's:        ${identity.frameworkId}`,
        ...sourceLines(buildSources, identity.sources),
        'Run `torq binaries register` from the commit, with the same dependencies and environment, that made the build.',
      ].join('\n'),
    )
  }
  if (identity.engineProblem !== null) throw new CliError(`${platform}: ${identity.engineProblem}`)
  const warnings: string[] = []
  if (rn.skipBundleParity) {
    warnings.push(
      'the bundle parity check was skipped (--skip-bundle-parity): Torq did not check that this checkout builds the bundle this build runs',
    )
    return {
      info,
      framework: 'react-native',
      frameworkId: identity.frameworkId,
      engine: identity.engine,
      proved: "fingerprint equals this checkout's; bundle parity skipped",
      warnings,
    }
  }
  input.progress?.(`Building ${platform}`)
  const build = await buildRnBundle(
    {
      root,
      config: rn.config,
      platform,
      expo: rn.expo,
      releaseId: PLACEHOLDER_RELEASE_ID,
      sourceMap: false,
      identity,
      store: true,
    },
    rn.deps,
  )
  try {
    // Not the whole file: hermesc records the absolute path of its input in the bytecode, and Xcode's and Gradle's
    // folders differ from machine to machine, so the bytes of the same JavaScript never match across build folders
    // (react-native.md, PR 8, 2026-12-13). The header's source hash is the SHA-1 of the compiled JavaScript, and the
    // version names the bytecode format, so equal both means this checkout bundles the code the build runs.
    const embeddedHash = hermesSourceHash(info.bundle)
    const builtHash = hermesSourceHash(build.bytecode)
    const causes =
      'Likely causes: another commit; bundle settings the build uses that torq.json lacks (`bundle` in torq.json); environment such as EXPO_PUBLIC_* variables; another hermesc. Run it in the checkout and environment that made the build, or pass --skip-bundle-parity when the bundle step cannot be repeated here.'
    if (build.bytecodeVersion !== info.bytecodeVersion) {
      throw new CliError(
        [
          `this build's embedded bundle was not built from this checkout`,
          `  embedded bytecode version: ${info.bytecodeVersion}`,
          `  this checkout's build:     ${build.bytecodeVersion}`,
          causes,
        ].join('\n'),
      )
    }
    if (embeddedHash === null || embeddedHash !== builtHash) {
      throw new CliError(
        [
          `this build's embedded bundle was not built from this checkout`,
          `  embedded bundle source hash: ${embeddedHash}`,
          `  this checkout's build:       ${builtHash}`,
          causes,
        ].join('\n'),
      )
    }
  } finally {
    await rm(build.tmp, { recursive: true, force: true })
  }
  return {
    info,
    framework: 'react-native',
    frameworkId: identity.frameworkId,
    engine: identity.engine,
    proved: "fingerprint and bundle source equal this checkout's",
    warnings,
  }
}

/** The `binary` object of the JSON output. */
export interface BinaryReport {
  platform: Platform
  binaryVersion: string
  appId: string
  channel: string
  commit: string | null
  minSeq: number | null
  frameworkId: string
  framework: Framework
  engine: string
  bytecodeVersion: number
  bundleSha256: string
  signedAnswers: boolean
}

/** The `binary` of a proved build, as `register` sends it. `minSeq` is filled in once the server answers. */
export function binaryReport(proof: Proof, commit: string | null): BinaryReport {
  const { info } = proof
  return {
    platform: info.platform,
    binaryVersion: info.binaryVersion,
    appId: info.config.appId,
    channel: info.config.channel,
    commit,
    minSeq: null,
    frameworkId: proof.frameworkId,
    framework: proof.framework,
    engine: proof.engine,
    bytecodeVersion: info.bytecodeVersion,
    bundleSha256: info.bundleSha256,
    signedAnswers: info.config.signedAnswers,
  }
}

interface RegisterReport {
  result: 'registered' | 'already_registered' | 'checked' | 'error'
  binary: BinaryReport | null
  warnings: string[]
  error: { message: string } | null
  /** False when the build kept a floor it already had (another channel, or a launch). Null when nothing was registered. */
  floorSet: boolean | null
  /** When the build's floor was taken. Null when nothing was registered, or the console is older than this field. */
  floorAt: string | null
}

const short = (hash: string) => `${hash.slice(0, 6)}…`

/** The block `register` prints once the build is read and proved. */
function describeBinary(info: ArtifactInfo, binary: BinaryReport, proved: string, dirty: boolean): string[] {
  const answers = info.config.signedAnswers ? ', signed answers' : ''
  const commit =
    binary.commit === null
      ? 'none'
      : `${binary.commit.slice(0, 7)}${dirty ? ' (uncommitted changes in the working tree)' : ''}`
  return [
    `${binary.platform} ${binary.binaryVersion} (${info.bundleId}, channel ${binary.channel}${answers})`,
    `  framework id: ${short(binary.frameworkId)}  (${binary.engine}, proved: ${proved})`,
    `  bytecode: Hermes ${binary.bytecodeVersion}, ${info.bundle.byteLength.toLocaleString('en-US')} bytes, sha256 ${short(binary.bundleSha256)}`,
    `  commit: ${commit}`,
  ]
}

/**
 * Sends the registration of a proved build to the console, once the server is known to be new enough, and returns the
 * console's address with its answer. `root` is the checkout's.
 */
export async function registerArtifact(
  ctx: Context,
  root: string,
  binary: BinaryReport,
): Promise<{ url: string; answer: RegisterBinaryResponse }> {
  const { url } = await consoleUrl(ctx)
  const token = await readCredential(root, ctx)
  await requireRegisterServer(ctx, url)
  const request: RegisterBinaryRequest = {
    appId: binary.appId,
    platform: binary.platform,
    frameworkId: binary.frameworkId,
    binaryVersion: binary.binaryVersion,
    framework: binary.framework,
    engine: binary.engine,
    bytecodeVersion: binary.bytecodeVersion,
    bundleSha256: binary.bundleSha256,
    signedAnswers: binary.signedAnswers,
    channel: binary.channel,
    commit: binary.commit,
  }
  return { url, answer: await new BinariesApi(url, token, ctx.fetch).register(request) }
}

/** `torq binaries register <artifact> [--dry-run] [--json]`. Returns the exit code. */
async function register(ctx: Context, parsed: ParsedCommand, deps: BuildDeps, rnDeps: RnBuildDeps): Promise<number> {
  const json = parsed.values.json === true
  const dryRun = parsed.values['dry-run'] === true
  const artifact = resolve(ctx.cwd, parsed.positionals[0] as string)
  const progress = json ? ctx.err : ctx.out
  const warnings: string[] = []
  const warn = (text: string) => {
    warnings.push(text)
    if (!json) ctx.out(`warning: ${text}`)
  }
  let binary: BinaryReport | null = null
  let result: RegisterReport['result']
  let floorSet: boolean | null = null
  let floorAt: string | null = null
  try {
    const root = findAppRoot(ctx.cwd)
    const config = await readTorqConfig(root)
    const { framework, expo } = detectFramework(root)
    if (framework !== 'react-native' && parsed.values['skip-bundle-parity'] === true) {
      throw new CliError('--skip-bundle-parity applies to React Native builds only')
    }
    // A React Native app has no NitroUI, so it is looked for only when the checkout is a NitroUI app.
    const proof =
      framework === 'react-native'
        ? await proveArtifact(
            {
              root,
              artifact,
              appId: config.appId,
              rn: { config, expo, deps: rnDeps, skipBundleParity: parsed.values['skip-bundle-parity'] === true },
              progress,
            },
            deps,
          )
        : await proveArtifact(
            {
              root,
              artifact,
              appId: config.appId,
              nitro: await deps.resolve(root),
              envFile: (platform) => resolveEnvFile(root, platform, ctx.env),
              progress,
            },
            deps,
          )
    const { info } = proof
    for (const text of proof.warnings) warn(text)
    if (info.versionCodeMajor !== 0) {
      warn(
        `this build sets versionCodeMajor (${info.versionCodeMajor}), so only devices on Android 9 (API 28) or later report ${info.binaryVersion}; devices on Android 8.1 or earlier report the version code alone and match no registered row`,
      )
    }
    const git = await headCommit(root)
    binary = binaryReport(proof, git?.commit ?? null)
    if (!json) for (const line of describeBinary(info, binary, proof.proved, git?.dirty === true)) ctx.out(line)
    if (git === null) warn(OUTSIDE_GIT)
    else if (git.dirty) warn('the working tree has uncommitted changes; the recorded commit does not hold them')

    if (dryRun) {
      result = 'checked'
      if (!json) ctx.out('checked only (--dry-run): nothing was sent')
    } else {
      const { url, answer } = await registerArtifact(ctx, root, binary)
      binary.minSeq = answer.minSeq
      floorSet = answer.floorSet ?? null
      floorAt = answer.floorAt ?? null
      result = answer.alreadyRegistered ? 'already_registered' : 'registered'
      for (const other of answer.sameVersion) {
        if (other.frameworkId !== binary.frameworkId) {
          warn(
            `${binary.binaryVersion} is also ${other.source === 'reported' ? 'reported by devices' : 'registered'} with framework id ${other.frameworkId}`,
          )
        }
      }
      if (!json) {
        ctx.out(`${answer.alreadyRegistered ? 'already registered' : 'registered'} on ${url}`)
        if (answer.alreadyRegistered || answer.floorSet !== false) {
          ctx.out(
            `  floor: releases published after seq ${answer.minSeq}${answer.alreadyRegistered ? '' : ' (now)'} reach this build from its first launch`,
          )
        } else {
          // Another channel of this build, or a launched row, kept the floor it already had.
          ctx.out(
            `  floor: seq ${answer.minSeq}, taken ${answer.floorAt.slice(0, 10)} when the build was first registered or launched; releases published on ${binary.channel} since then reach this build from its first launch`,
          )
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) {
      const report: RegisterReport = {
        result: 'error',
        binary,
        warnings,
        error: { message },
        floorSet: null,
        floorAt: null,
      }
      ctx.out(JSON.stringify(report))
    }
    ctx.err(`torq: ${message}`)
    return 1
  }
  if (json) {
    const report: RegisterReport = { result, binary, warnings, error: null, floorSet, floorAt }
    ctx.out(JSON.stringify(report))
  }
  return 0
}

/** `torq binaries unregister --platform ios|android --version <v> [--framework-id <id>]`. */
async function unregister(ctx: Context, parsed: ParsedCommand): Promise<number> {
  const platform = stringOption(parsed.values.platform)
  if (platform !== 'ios' && platform !== 'android') throw new CliError('--platform must be ios or android')
  const version = stringOption(parsed.values.version)
  if (version === undefined || version === '') throw new CliError('--version is required, such as --version 2.4.0/45')
  const frameworkId = stringOption(parsed.values['framework-id'])

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireRegisterServer(ctx, url)
  const api = new BinariesApi(url, token, ctx.fetch)
  const frameworks = await api.binaryFrameworks(config.appId, platform)
  if (frameworks === null) throw new CliError('this console is too old to list builds. Run `torq deploy` to upgrade it')

  // A version registered for several channels is one entry per channel, so count distinct framework ids.
  const matches = frameworks
    .filter((f) => frameworkId === undefined || f.frameworkId === frameworkId)
    .map((f) => ({ frameworkId: f.frameworkId, versions: f.versions.filter((v) => v.binaryVersion === version) }))
    .filter((m) => m.versions.length > 0)
  if (matches.length === 0) throw new CliError(`no build ${version} is known for ${platform}`)
  if (matches.length > 1) {
    throw new CliError(
      `more than one framework id has ${version} on ${platform}. Pass --framework-id with one of:\n${matches.map((m) => `  ${m.frameworkId}`).join('\n')}`,
    )
  }
  const match = matches[0] as (typeof matches)[number]
  if (match.versions.some((v) => v.firstSeen !== null)) {
    throw new CliError(
      `devices have launched this build (${platform} ${version}, framework id ${match.frameworkId}), so it cannot be unregistered. See "Remove a wrong binary row" in the self-hosting docs`,
    )
  }
  const channels = [...new Set(match.versions.map((v) => v.channel).filter((c): c is string => c !== null))].sort()
  ctx.out(
    `Unregistering ${platform} ${version} (framework id ${match.frameworkId}${channels.length > 0 ? `, channel ${channels.join(', ')}` : ''})`,
  )
  await api.unregister({ appId: config.appId, platform, frameworkId: match.frameworkId, binaryVersion: version })
  ctx.out(
    'Unregistered. Registering the build again takes a new floor: it is offered the releases published after that.',
  )
  return 0
}

/** `torq binaries next-number --platform ios|android [--floor <n>] [--json]`: prints the number it took. */
async function nextNumber(
  ctx: Context,
  parsed: ParsedCommand,
  numberDeps: NumberDeps,
  sleep: (ms: number) => Promise<void>,
): Promise<number> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform !== 'ios' && platform !== 'android') throw new CliError('--platform must be ios or android')
  const given = intOption(parsed.values.floor, 'floor', 0, MAX_BUILD_NUMBER_FLOOR)

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const { framework } = detectFramework(root)
  const storeHighest =
    (await playStoreHighest(ctx, root, framework, platform, numberDeps, sleep)) ??
    (await appleStoreHighest(ctx, root, framework, platform, numberDeps, sleep))
  const floor = Math.max(given ?? 0, await projectBuildNumber(root, framework, platform, numberDeps), storeHighest ?? 0)
  const buildNumber = await takeBuildNumber(
    new ShipApi(url, token, ctx.fetch),
    config.appId,
    platform,
    floor,
    storeHighest,
  )
  ctx.out(parsed.values.json === true ? JSON.stringify({ buildNumber, floor }) : String(buildNumber))
  return 0
}

/** `torq binaries register | unregister | next-number`. Returns the exit code. */
export async function runBinaries(
  ctx: Context,
  parsed: ParsedCommand,
  deps: BuildDeps,
  rnDeps: RnBuildDeps = realRnBuildDeps,
  numberDeps: NumberDeps = realNumberDeps,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<number> {
  switch (parsed.subcommand) {
    case 'register':
      return register(ctx, parsed, deps, rnDeps)
    case 'unregister':
      return unregister(ctx, parsed)
    case 'next-number':
      return nextNumber(ctx, parsed, numberDeps, sleep)
    default:
      throw new CliError('expected a subcommand. Usage: torq binaries <register|unregister>')
  }
}
