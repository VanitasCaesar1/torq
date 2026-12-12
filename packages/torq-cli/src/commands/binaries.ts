import { resolve } from 'node:path'
import { sha256Hex, type Framework, type Platform, type RegisterBinaryRequest } from 'torq-protocol'
import { BinariesApi } from '../api'
import { stringOption, type ParsedCommand } from '../args'
import { readArtifact, type ArtifactInfo } from '../artifact/read'
import { buildBundle, type BuildDeps } from '../bundle/build'
import { firstDifference } from '../bundle/compare'
import type { NitroUI } from '../bundle/resolve'
import { findAppRoot, readAppJson, readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireRegisterServer } from '../health'
import { consoleUrl } from './console'

/** The framework this CLI registers builds for. React Native comes with its own design. */
const FRAMEWORK = 'nitro-ui' as Framework

/** With `banner: false` the release id is not in the output, so any value does. */
const PLACEHOLDER_RELEASE_ID = '00000000-0000-7000-8000-000000000000'

const OUTSIDE_GIT =
  'this checkout is not in a git repository with a commit, so no commit is recorded and the ancestry check cannot protect this build'

/** What `register` read and proved. */
interface Proof {
  info: ArtifactInfo
  frameworkId: string
  engine: string
}

/**
 * Steps 2 to 4 of `register`: reads the artifact, checks that its config block belongs to `appId`, then builds the
 * bundle from `root` and accepts the artifact only when its embedded bundle is byte-equal to that build. Equal bytecode
 * is equal app code, so the framework id of the build is the artifact's.
 */
export async function proveArtifact(
  input: { root: string; artifact: string; appId: string; nitro: NitroUI; progress?: (line: string) => void },
  deps: Pick<BuildDeps, 'split' | 'compile'>,
): Promise<Proof> {
  const { root, artifact, appId, nitro } = input
  const info = await readArtifact(artifact)
  if (info.config.appId !== appId) {
    throw new CliError(
      `this build's Torq config block names app "${info.config.appId}", but torq.json has appId "${appId}"; register the build of this app`,
    )
  }
  const app = await readAppJson(root)
  input.progress?.(`Building ${info.platform}`)
  const bare = await buildBundle(
    { root, app, platform: info.platform, nitro, releaseId: PLACEHOLDER_RELEASE_ID, sourceMap: false, banner: false },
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
  return { info, frameworkId: bare.frameworkId, engine: `nitro-ui@${nitro.cliVersion}` }
}

/** The `binary` object of the JSON output. */
interface BinaryReport {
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

interface RegisterReport {
  result: 'registered' | 'already_registered' | 'checked' | 'error'
  binary: BinaryReport | null
  warnings: string[]
  error: { message: string } | null
}

const short = (hash: string) => `${hash.slice(0, 6)}…`

/** The block `register` prints once the build is read and proved. */
function describeBinary(info: ArtifactInfo, binary: BinaryReport, dirty: boolean): string[] {
  const answers = info.config.signedAnswers ? ', signed answers' : ''
  const commit =
    binary.commit === null
      ? 'none'
      : `${binary.commit.slice(0, 7)}${dirty ? ' (uncommitted changes in the working tree)' : ''}`
  return [
    `${binary.platform} ${binary.binaryVersion} (${info.bundleId}, channel ${binary.channel}${answers})`,
    `  framework id: ${short(binary.frameworkId)}  (${binary.engine}, proved: embedded bundle equals this checkout's build)`,
    `  bytecode: Hermes ${binary.bytecodeVersion}, ${info.bundle.byteLength.toLocaleString('en-US')} bytes, sha256 ${short(binary.bundleSha256)}`,
    `  commit: ${commit}`,
  ]
}

/** `torq binaries register <artifact> [--dry-run] [--json]`. Returns the exit code. */
async function register(ctx: Context, parsed: ParsedCommand, deps: BuildDeps): Promise<number> {
  const json = parsed.values.json === true
  const dryRun = parsed.values['dry-run'] === true
  const artifact = resolve(ctx.cwd, parsed.positionals[0] as string)
  const progress = json ? (line: string) => console.error(line) : ctx.out
  const warnings: string[] = []
  const warn = (text: string) => {
    warnings.push(text)
    if (!json) ctx.out(`warning: ${text}`)
  }
  let binary: BinaryReport | null = null
  let result: RegisterReport['result']
  try {
    const root = findAppRoot(ctx.cwd)
    const config = await readTorqConfig(root)
    const nitro = await deps.resolve(root)
    const proof = await proveArtifact({ root, artifact, appId: config.appId, nitro, progress }, deps)
    const { info } = proof
    if (info.versionCodeMajor !== 0) {
      warn(
        `this build sets versionCodeMajor (${info.versionCodeMajor}), so only devices on Android 9 (API 28) or later report ${info.binaryVersion}; devices on Android 8.1 or earlier report the version code alone and match no registered row`,
      )
    }
    const git = await headCommit(root)
    binary = {
      platform: info.platform,
      binaryVersion: info.binaryVersion,
      appId: info.config.appId,
      channel: info.config.channel,
      commit: git?.commit ?? null,
      minSeq: null,
      frameworkId: proof.frameworkId,
      framework: FRAMEWORK,
      engine: proof.engine,
      bytecodeVersion: info.bytecodeVersion,
      bundleSha256: info.bundleSha256,
      signedAnswers: info.config.signedAnswers,
    }
    if (!json) for (const line of describeBinary(info, binary, git?.dirty === true)) ctx.out(line)
    if (git === null) warn(OUTSIDE_GIT)
    else if (git.dirty) warn('the working tree has uncommitted changes; the recorded commit does not hold them')

    if (dryRun) {
      result = 'checked'
      if (!json) ctx.out('checked only (--dry-run): nothing was sent')
    } else {
      const { url } = await consoleUrl(ctx)
      const token = await readCredential(root, ctx)
      await requireRegisterServer(ctx, url)
      const request: RegisterBinaryRequest = {
        appId: binary.appId,
        platform: binary.platform,
        frameworkId: binary.frameworkId,
        binaryVersion: binary.binaryVersion,
        framework: FRAMEWORK,
        engine: binary.engine,
        bytecodeVersion: binary.bytecodeVersion,
        bundleSha256: binary.bundleSha256,
        signedAnswers: binary.signedAnswers,
        channel: binary.channel,
        commit: binary.commit,
      }
      const answer = await new BinariesApi(url, token, ctx.fetch).register(request)
      binary.minSeq = answer.minSeq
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
        ctx.out(
          `  floor: releases published after seq ${answer.minSeq}${answer.alreadyRegistered ? '' : ' (now)'} reach this build from its first launch`,
        )
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) {
      const report: RegisterReport = { result: 'error', binary, warnings, error: { message } }
      ctx.out(JSON.stringify(report))
    }
    console.error(`torq: ${message}`)
    return 1
  }
  if (json) {
    const report: RegisterReport = { result, binary, warnings, error: null }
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

  const matches = frameworks
    .filter((f) => frameworkId === undefined || f.frameworkId === frameworkId)
    .flatMap((f) =>
      f.versions.filter((v) => v.binaryVersion === version).map((v) => ({ frameworkId: f.frameworkId, ...v })),
    )
  if (matches.length === 0) throw new CliError(`no build ${version} is known for ${platform}`)
  if (matches.length > 1) {
    throw new CliError(
      `more than one framework id has ${version} on ${platform}. Pass --framework-id with one of:\n${matches.map((m) => `  ${m.frameworkId}`).join('\n')}`,
    )
  }
  const match = matches[0] as (typeof matches)[number]
  if (match.firstSeen !== null) {
    throw new CliError(
      `devices have launched this build (${platform} ${version}, framework id ${match.frameworkId}), so it cannot be unregistered. See "Remove a wrong binary row" in the self-hosting docs`,
    )
  }
  ctx.out(`Unregistering ${platform} ${version} (framework id ${match.frameworkId})`)
  await api.unregister({ appId: config.appId, platform, frameworkId: match.frameworkId, binaryVersion: version })
  ctx.out(
    'Unregistered. Registering the build again takes a new floor: it is offered the releases published after that.',
  )
  return 0
}

/** `torq binaries register | unregister`. Returns the exit code. */
export async function runBinaries(ctx: Context, parsed: ParsedCommand, deps: BuildDeps): Promise<number> {
  switch (parsed.subcommand) {
    case 'register':
      return register(ctx, parsed, deps)
    case 'unregister':
      return unregister(ctx, parsed)
    default:
      throw new CliError('expected a subcommand. Usage: torq binaries <register|unregister>')
  }
}
