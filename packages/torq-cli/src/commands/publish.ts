import { join } from 'node:path'
import {
  canonicalManifest,
  parseManifest,
  sha256Hex,
  signManifest,
  type Framework,
  type Manifest,
  type Platform,
  type Release,
} from 'torq-protocol'
import { AdminApi } from '../api'
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import { buildBundle, type BuildDeps, type BuildResult } from '../bundle/build'
import { findPackageDir } from '../bundle/resolve'
import {
  findAppRoot,
  readCredential,
  readAppJson,
  readPrivateKey,
  readPublicKeys,
  readTorqConfig,
  type TorqConfig,
} from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { EXPERIMENTS_SCHEMA, readHealth, requireExperimentServer, schemaOf } from '../health'
import { keyIdOfPrivatePem, parseServerKeyLine } from '../keys'
import { describePin } from './pin'

export interface PublishOptions {
  platform: 'ios' | 'android' | 'all'
  channel?: string
  rollout: number
  message?: string
  critical: boolean
  /** Store each release stopped, offered to no device: an arm for `torq experiment start`. */
  stopped: boolean
  force: boolean
  dryRun: boolean
  /** Answer "can this code ship as an update?" with an exit code, and publish nothing. */
  check: boolean
  json: boolean
}

export function publishOptions(parsed: ParsedCommand): PublishOptions {
  const isDoctor = parsed.command === 'doctor'
  const message = stringOption(parsed.values.message)
  if (message !== undefined && message.length > 200) throw new CliError('--message must be at most 200 characters')
  const check = parsed.values.check === true
  const json = parsed.values.json === true
  if (check && (parsed.values.force === true || parsed.values['dry-run'] === true))
    throw new CliError('--check cannot be used with --force or --dry-run')
  if (json && !check) throw new CliError('--json needs --check')
  const stopped = parsed.values.stopped === true
  if (stopped && parsed.values.rollout !== undefined) throw new CliError('--stopped cannot be used with --rollout')
  return {
    platform: platformOption(parsed.values.platform, 'all'),
    channel: stringOption(parsed.values.channel),
    rollout: intOption(parsed.values.rollout, 'rollout', 1, 100) ?? 100,
    message,
    critical: parsed.values.critical === true,
    stopped,
    force: parsed.values.force === true,
    dryRun: isDoctor || parsed.values['dry-run'] === true,
    check,
    json,
  }
}

interface Built extends BuildResult {
  platform: Platform
  releaseId: string
  reported: boolean | null
  /** The earliest `firstSeen` among the binaries that reported this framework id; null when none has. */
  firstSeen: string | null
  /** Some binary of this platform reported with signed answers. */
  signedBinaries: boolean
}

/** The framework this CLI publishes for. Torq 0.3 adds React Native; until then every release is NitroUI. */
const FRAMEWORK = 'nitro-ui' as Framework

const TOO_OLD_FOR_CRITICAL =
  'This server is too old for --critical. Run `torq deploy` to upgrade it (on Docker, then restart the container), then publish again.'

/** An older server refuses the manifest before it stores anything, because its parser does not know the key. */
function isUnknownCriticalField(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 400 &&
    error.code === 'invalid_request' &&
    error.message.includes('manifest: unknown field "critical"')
  )
}

function describe(built: Built, critical: boolean): string[] {
  const { requires } = built
  const reported = built.reported === null ? 'not checked (no server or admin token)' : built.reported ? 'yes' : 'no'
  return [
    `${built.platform}:`,
    `  framework id: ${built.frameworkId}`,
    `  reported by devices: ${reported}`,
    `  bytecode: ${built.bytecode.byteLength} bytes`,
    `  requires: ${requires.classes.length} classes, ${requires.images.length} images, ${requires.fonts.length} fonts`,
    ...(critical ? ['  critical: yes'] : []),
    ...requires.classes.map((c) => `    class ${c}`),
    ...requires.images.map((n) => `    image ${n}`),
    ...requires.fonts.map((n) => `    font ${n}`),
  ]
}

/** Dry-run lines: the signing keyId and whether `.torq/public-key.txt` has the same keyId. */
export async function describeSigningKey(root: string, ctx: Context): Promise<string[]> {
  let keyId: string
  try {
    keyId = await keyIdOfPrivatePem(await readPrivateKey(root, ctx))
  } catch (error) {
    return [`signing key: not available (${error instanceof Error ? error.message : String(error)})`]
  }
  const lines = [`signing keyId: ${keyId}`]
  let fileKeyIds: string[]
  try {
    fileKeyIds = (await readPublicKeys(root)).map((line) => line.split(':')[0] as string)
  } catch (error) {
    return [...lines, `.torq/public-key.txt: ${error instanceof Error ? error.message : String(error)}`]
  }
  const primary = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim().split('\n')[0]?.split(':')[0]
  if (primary === keyId) lines.push(`.torq/public-key.txt has the same keyId (${keyId}): yes`)
  else if (fileKeyIds.includes(keyId))
    lines.push(`.torq/public-key.txt has the same keyId (${keyId}): yes (as the backup key)`)
  else
    lines.push(
      `.torq/public-key.txt has the same keyId: NO (file has ${fileKeyIds.join(', ')}); the binary trusts the file's key, so devices would reject this signature`,
    )
  lines.push(
    'Every installed binary must list this keyId in PublicKeys / dev.torq.PUBLIC_KEYS; a mismatch shows as reason `signature` in `torq insights`.',
  )
  return lines
}

/**
 * The four rules of protocol-v2.md ("CLI") for an app with `signedAnswers`. Each problem names its fix. It asks the
 * server and the installed package, and never signs anything.
 */
async function signedAnswerProblems(
  root: string,
  config: TorqConfig,
  api: AdminApi,
  ctx: Context,
  signedBinaries: boolean,
): Promise<{ problems: string[]; notes: string[] }> {
  const problems: string[] = []
  const notes: string[] = []
  const health = await readHealth(ctx, config.server as string)
  if (health.protocol === undefined || health.protocol < 2) {
    problems.push('The server is older than protocol v2. Run `torq deploy` to upgrade it')
  } else {
    const key = health.serverKey ? parseServerKeyLine(health.serverKey) : null
    if (health.serverKeyError || !key) {
      problems.push(
        health.serverKeyError
          ? `The server cannot use its key (${health.serverKeyError}). Run \`torq deploy\` or fix the secret`
          : 'The server holds no server key. Run `torq deploy`',
      )
    } else {
      const named = (await api.serverStatements()).find((s) => s.appId === config.appId)
      const held = [key.keyId, health.previousServerKeyId]
      if (!named) {
        problems.push(`The server has no statement for ${config.appId}. Run \`torq keys certify\``)
      } else if (!held.includes(named.keyId)) {
        problems.push(
          `The statement for ${config.appId} names key ${named.keyId}, which the server does not hold. Run \`torq keys certify\``,
        )
      }
    }
  }
  if (signedBinaries) {
    const dir = findPackageDir('nitro-ui-torq', root)
    if (dir) {
      const pkg = (await Bun.file(join(dir, 'package.json')).json()) as { torq?: { protocol?: unknown } }
      const protocol = pkg.torq?.protocol
      if (typeof protocol !== 'number' || protocol < 2) {
        problems.push(
          'Binaries with signed answers exist, and the installed nitro-ui-torq does not support protocol v2: an update built with it would turn the check off on those binaries. Upgrade nitro-ui-torq to 0.2 or later',
        )
      }
    } else {
      notes.push(
        'Binaries with signed answers exist, but nitro-ui-torq is not installed here, so its protocol support could not be checked',
      )
    }
  }
  return { problems, notes }
}

interface Findings {
  built: Built[]
  answerProblems: string[]
  answerNotes: string[]
}

interface FindingsOptions {
  platform: PublishOptions['platform']
  app: Awaited<ReturnType<typeof readAppJson>>
  nitro: Awaited<ReturnType<BuildDeps['resolve']>>
  deps: BuildDeps
  /** Where "Building ios" goes. */
  progress: (line: string) => void
  /** Called with each platform as soon as it is checked, so a caller can report what was done before an error. */
  onBuilt?: (built: Built) => void
}

/**
 * What `publish`, `doctor` and `--check` all need before they sign anything: each platform's bundle and whether a
 * device has reported its framework id (iOS, then Android), then the signed-answer rules, once.
 */
async function collectFindings(
  root: string,
  config: TorqConfig,
  api: AdminApi | null,
  ctx: Context,
  options: FindingsOptions,
): Promise<Findings> {
  const built: Built[] = []
  for (const platform of platformsOf(options.platform)) {
    const releaseId = Bun.randomUUIDv7()
    options.progress(`Building ${platform}`)
    const { app, nitro, deps } = options
    const result = await buildBundle({ root, app, platform, nitro, releaseId }, deps)
    let reported: boolean | null = null
    let firstSeen: string | null = null
    let signedBinaries = false
    if (api) {
      const binaries = await api.binaries({ appId: config.appId, platform })
      const same = binaries.filter((b) => b.frameworkId === result.frameworkId)
      reported = same.length > 0
      for (const b of same)
        if (firstSeen === null || Date.parse(b.firstSeen) < Date.parse(firstSeen)) firstSeen = b.firstSeen
      signedBinaries = binaries.some((b) => b.signedAnswers === true)
    }
    const item = { ...result, platform, releaseId, reported, firstSeen, signedBinaries }
    built.push(item)
    options.onBuilt?.(item)
  }

  // `--force` skips the framework id check and none of these.
  const { problems: answerProblems, notes: answerNotes } =
    config.signedAnswers === true && api
      ? await signedAnswerProblems(
          root,
          config,
          api,
          ctx,
          built.some((b) => b.signedBinaries),
        )
      : { problems: [], notes: [] }
  return { built, answerProblems, answerNotes }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `8 Dec`, in UTC. Empty when the server's date does not parse. */
function shortDate(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`
}

function checkLine(item: Built): string {
  if (item.reported !== true) {
    return `${item.platform}: needs a store build (no device has reported framework id ${item.frameworkId})`
  }
  const since = item.firstSeen ? shortDate(item.firstSeen) : ''
  return `${item.platform}: can ship as an update (framework id ${item.frameworkId} reported${since ? ` since ${since}` : ''})`
}

/** The running experiment on a platform's framework id: its name and its arms' labels. */
interface CheckExperiment {
  name: string
  arms: string[]
}

interface CheckReport {
  result: 'ota' | 'store_build' | 'error'
  platforms: {
    platform: Platform
    ota: boolean
    frameworkId: string
    firstSeen: string | null
    /** Null when none runs, with `--stopped`, and on a server older than 0.4.1. */
    experiment: CheckExperiment | null
  }[]
  error: { message: string } | null
}

/**
 * The running experiment for each built platform's framework id. A server older than 0.4.1 (schema below 12), or one
 * whose health can't be read, gives none and is asked nothing more. `--stopped` publishes an arm, which no experiment
 * refuses, so it asks nothing either.
 */
async function runningExperiments(
  ctx: Context,
  config: TorqConfig,
  api: AdminApi,
  channel: string,
  built: Built[],
  stopped: boolean,
): Promise<Map<Platform, CheckExperiment>> {
  const found = new Map<Platform, CheckExperiment>()
  if (stopped || built.length === 0) return found
  try {
    if (schemaOf(await readHealth(ctx, config.server as string)) < EXPERIMENTS_SCHEMA) return found
  } catch {
    return found
  }
  for (const item of built) {
    const list = await api.listExperiments({ appId: config.appId, channel, platform: item.platform, running: true })
    const running = list.find((e) => e.frameworkId === item.frameworkId)
    if (running) {
      found.set(item.platform, {
        name: running.name,
        arms: running.arms.map((arm) => (arm.label === null ? arm.releaseId : `v${arm.label}`)),
      })
    }
  }
  return found
}

function experimentLine(platform: Platform, experiment: CheckExperiment): string {
  return `${platform}: experiment ${experiment.name} is running (${experiment.arms.join(', ')}); publishing is refused until it ends.`
}

function checkReport(
  built: Built[],
  message: string | null,
  experiments: Map<Platform, CheckExperiment> = new Map(),
): CheckReport {
  return {
    result: message !== null ? 'error' : built.some((b) => b.reported !== true) ? 'store_build' : 'ota',
    platforms: built.map((b) => ({
      platform: b.platform,
      ota: b.reported === true,
      frameworkId: b.frameworkId,
      firstSeen: b.firstSeen,
      experiment: experiments.get(b.platform) ?? null,
    })),
    error: message !== null ? { message } : null,
  }
}

/**
 * `publish --check`: the checks `publish` makes before it signs, as an exit code (0, 10 or 1). It never reads the
 * private key. Every error after the arguments are read becomes exit 1, which beats 10.
 */
async function runCheck(ctx: Context, options: PublishOptions, deps: BuildDeps): Promise<number> {
  const checked: Built[] = []
  let message: string
  try {
    const root = findAppRoot(ctx.cwd)
    const app = await readAppJson(root)
    const config = await readTorqConfig(root)
    const nitro = await deps.resolve(root)
    if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
    const api = new AdminApi(config.server, await readCredential(root, ctx), ctx.fetch)
    const { built, answerProblems } = await collectFindings(root, config, api, ctx, {
      platform: options.platform,
      app,
      nitro,
      deps,
      progress: options.json ? (line) => console.error(line) : ctx.out,
      onBuilt: (item) => checked.push(item),
    })
    if (answerProblems.length === 0) {
      const experiments = await runningExperiments(
        ctx,
        config,
        api,
        options.channel ?? config.channel,
        built,
        options.stopped,
      )
      const report = checkReport(built, null, experiments)
      if (options.json) ctx.out(JSON.stringify(report))
      else {
        for (const item of built) {
          ctx.out(checkLine(item))
          const running = experiments.get(item.platform)
          if (running) ctx.out(experimentLine(item.platform, running))
        }
      }
      return report.result === 'ota' ? 0 : 10
    }
    message =
      `the server cannot sign answers that this app's binaries accept, so no update would reach them:\n` +
      answerProblems.map((p) => `  ${p}`).join('\n')
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  // What was checked before the error is still printed, as `platforms` in the JSON; the exit code says it is not the answer.
  if (options.json) ctx.out(JSON.stringify(checkReport(checked, message)))
  else for (const item of checked) ctx.out(checkLine(item))
  console.error(`torq: ${message}`)
  return 1
}

export async function runPublish(ctx: Context, options: PublishOptions, deps: BuildDeps): Promise<number> {
  if (options.check) return runCheck(ctx, options, deps)
  const root = findAppRoot(ctx.cwd)
  const app = await readAppJson(root)
  const config = await readTorqConfig(root)
  const channel = options.channel ?? config.channel
  const privatePem = options.dryRun ? null : await readPrivateKey(root, ctx)
  const nitro = await deps.resolve(root)

  let api: AdminApi | null = null
  if (config.server) {
    try {
      api = new AdminApi(config.server, await readCredential(root, ctx), ctx.fetch)
    } catch (error) {
      if (!options.dryRun) throw error
    }
  } else if (!options.dryRun) {
    throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  }

  // An older server would ignore `stopped` and store a live release, so ask before building or uploading anything.
  if (options.stopped && !options.dryRun) await requireExperimentServer(ctx, config.server as string)

  const { built, answerProblems, answerNotes } = await collectFindings(root, config, api, ctx, {
    platform: options.platform,
    app,
    nitro,
    deps,
    progress: ctx.out,
  })

  if (options.dryRun) {
    for (const item of built) for (const line of describe(item, options.critical)) ctx.out(line)
    for (const line of await describePin(root)) ctx.out(line)
    for (const line of await describeSigningKey(root, ctx)) ctx.out(line)
    if (config.signedAnswers === true && !api) {
      ctx.out('signed answers: not checked (no server or admin token)')
    } else if (config.signedAnswers === true) {
      ctx.out(answerProblems.length === 0 ? 'signed answers: ok' : 'signed answers: problems')
      for (const problem of answerProblems) ctx.out(`  ${problem}`)
      for (const note of answerNotes) ctx.out(`  note: ${note}`)
    }
    if (answerProblems.length > 0)
      throw new CliError(`${answerProblems.length} problem(s) with signed answers; see above`)
    return 0
  }

  if (answerProblems.length > 0) {
    throw new CliError(
      `the server cannot sign answers that this app's binaries accept, so no update would reach them:\n` +
        answerProblems.map((p) => `  ${p}`).join('\n'),
    )
  }

  const unreported = built.filter((b) => b.reported === false)
  if (unreported.length > 0 && !options.force) {
    const lines = unreported.map((b) => `  ${b.platform}: ${b.frameworkId}`)
    throw new CliError(
      `no device has reported this framework id, so no device can run the update. A store build is needed.\n${lines.join('\n')}\nUse --force to publish anyway.`,
    )
  }

  const keyId = await keyIdOfPrivatePem(privatePem as string)
  for (const item of built) {
    const manifest: Manifest = {
      v: 1,
      id: item.releaseId,
      keyId,
      appId: config.appId,
      platform: item.platform,
      channel,
      frameworkId: item.frameworkId,
      bundle: { sha256: await sha256Hex(item.bytecode), size: item.bytecode.byteLength },
      requires: item.requires,
      ...(FRAMEWORK !== 'nitro-ui' ? { framework: FRAMEWORK } : {}),
      createdAt: new Date().toISOString(),
      ...(options.message ? { message: options.message } : {}),
      ...(options.critical ? { critical: true as const } : {}),
    }
    const text = canonicalManifest(manifest)
    parseManifest(text)
    const signature = await signManifest(text, privatePem as string)
    let created: Release
    try {
      created = await (api as AdminApi).createRelease({
        manifest: text,
        signature,
        bundle: item.bytecode,
        rolloutPercent: options.rollout,
        stopped: options.stopped,
      })
    } catch (error) {
      if (options.critical && isUnknownCriticalField(error)) throw new CliError(TOO_OLD_FOR_CRITICAL)
      throw error
    }
    // A server older than 0.4 sends no label, so the line is the one it always was.
    const label = (created as { label?: unknown }).label
    const where = options.stopped ? `channel ${channel}, stopped` : `channel ${channel}, rollout ${options.rollout}%`
    ctx.out(
      typeof label === 'number'
        ? `Published ${item.platform} release v${label} (${item.releaseId}) on ${where}`
        : `Published ${item.platform} release ${item.releaseId} (${where})`,
    )
    if (item.reported === false)
      ctx.out('  warning: no device has reported this framework id; no device will receive it')
  }
  return 0
}
