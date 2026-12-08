import { join } from 'node:path'
import {
  canonicalManifest,
  parseManifest,
  sha256Hex,
  signManifest,
  type Framework,
  type Manifest,
  type Platform,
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
import { readHealth } from '../health'
import { keyIdOfPrivatePem, parseServerKeyLine } from '../keys'
import { describePin } from './pin'

export interface PublishOptions {
  platform: 'ios' | 'android' | 'all'
  channel?: string
  rollout: number
  message?: string
  critical: boolean
  force: boolean
  dryRun: boolean
}

export function publishOptions(parsed: ParsedCommand): PublishOptions {
  const isDoctor = parsed.command === 'doctor'
  const message = stringOption(parsed.values.message)
  if (message !== undefined && message.length > 200) throw new CliError('--message must be at most 200 characters')
  return {
    platform: platformOption(parsed.values.platform, 'all'),
    channel: stringOption(parsed.values.channel),
    rollout: intOption(parsed.values.rollout, 'rollout', 1, 100) ?? 100,
    message,
    critical: parsed.values.critical === true,
    force: parsed.values.force === true,
    dryRun: isDoctor || parsed.values['dry-run'] === true,
  }
}

interface Built extends BuildResult {
  platform: Platform
  releaseId: string
  reported: boolean | null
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

export async function runPublish(ctx: Context, options: PublishOptions, deps: BuildDeps): Promise<void> {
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

  const built: Built[] = []
  for (const platform of platformsOf(options.platform)) {
    const releaseId = Bun.randomUUIDv7()
    ctx.out(`Building ${platform}`)
    const result = await buildBundle({ root, app, platform, nitro, releaseId }, deps)
    let reported: boolean | null = null
    let signedBinaries = false
    if (api) {
      const binaries = await api.binaries({ appId: config.appId, platform })
      reported = binaries.some((b) => b.frameworkId === result.frameworkId)
      signedBinaries = binaries.some((b) => b.signedAnswers === true)
    }
    built.push({ ...result, platform, releaseId, reported, signedBinaries })
  }

  // `--force` skips the framework id check below and none of these.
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
    return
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
    try {
      await (api as AdminApi).createRelease({
        manifest: text,
        signature,
        bundle: item.bytecode,
        rolloutPercent: options.rollout,
      })
    } catch (error) {
      if (options.critical && isUnknownCriticalField(error)) throw new CliError(TOO_OLD_FOR_CRITICAL)
      throw error
    }
    ctx.out(`Published ${item.platform} release ${item.releaseId} (channel ${channel}, rollout ${options.rollout}%)`)
    if (item.reported === false)
      ctx.out('  warning: no device has reported this framework id; no device will receive it')
  }
}
