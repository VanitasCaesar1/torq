import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sha256Hex, type StoreUpload } from 'torq-protocol'
import { BinariesApi, ShipApi } from '../api'
import { platformOption, stringOption, type ParsedCommand } from '../args'
import { readArtifact, type ArtifactInfo } from '../artifact/read'
import { detectFramework, readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireShipServer } from '../health'
import { androidPackage, type NumberDeps } from '../ship/numbers'
import { connectPlay, type PlayOutcome } from '../ship/stores/play'
import { formatTable } from '../table'
import { consoleUrl } from './console'

/** The only track Torq uploads to: it makes no production releases (ship.md, non-goals). */
const TRACK = 'internal'
/** The server keeps the first 1,000 characters of a `detail`. */
const MAX_DETAIL = 1_000

type Sleep = (ms: number) => Promise<void>

const OUTCOME_NOTE: Record<PlayOutcome, string> = {
  released: 'released on the internal track',
  draft: 'uploaded, not installable until the app is published',
  not_released: 'uploaded but not released',
}

/** The versionCode of an Android build: the number after the last `/` of `<versionName>/<versionCode>`. */
function buildNumberOf(info: ArtifactInfo): number {
  const match = /\/(\d+)$/.exec(info.binaryVersion)
  const number = match === null ? NaN : Number(match[1])
  if (!Number.isSafeInteger(number) || number < 1)
    throw new CliError(`${info.binaryVersion} has no versionCode, so Play would refuse it`)
  return number
}

/**
 * Stops unless the server has a registration for this build: its app, platform, version, channel and embedded bundle
 * (and, for React Native, the framework id the build carries). `--force` skips this and records `forced`.
 */
async function requireRegistration(
  ctx: Context,
  url: string,
  token: string,
  appId: string,
  info: ArtifactInfo,
): Promise<void> {
  const rows = await new BinariesApi(url, token, ctx.fetch).binaryRows(appId, info.platform, info.config.channel)
  const found = (rows ?? []).some(
    (row) =>
      row.binaryVersion === info.binaryVersion &&
      row.channel === info.config.channel &&
      row.bundleSha256 === info.bundleSha256 &&
      (info.frameworkId === undefined || row.frameworkId === info.frameworkId),
  )
  if (!found) {
    throw new CliError(
      `the server has no registration for ${info.platform} ${info.binaryVersion} on channel ${info.config.channel} with this file's embedded bundle. Run \`torq binaries register ${'<file>'}\` in the checkout that made it, or pass --force to upload without one`,
    )
  }
}

/** `torq submit upload <file.aab> [--track internal] [--force] [--json]`. */
async function upload(ctx: Context, parsed: ParsedCommand, sleep: Sleep): Promise<number> {
  const json = parsed.values.json === true
  const force = parsed.values.force === true
  const track = stringOption(parsed.values.track) ?? TRACK
  if (track !== TRACK) throw new CliError(`--track must be ${TRACK}: Torq makes no production releases`)
  const file = resolve(ctx.cwd, parsed.positionals[0] as string)

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)

  const info = await readArtifact(file, undefined, detectFramework(root).framework)
  if (info.kind !== 'aab') {
    throw new CliError(
      info.platform === 'ios'
        ? 'uploads to TestFlight are not available yet; `torq submit upload` takes an Android App Bundle (.aab)'
        : 'Google Play takes an Android App Bundle (.aab), not an .apk',
    )
  }
  if (info.config.appId !== config.appId) {
    throw new CliError(
      `this build's Torq config block names app "${info.config.appId}", but torq.json has appId "${config.appId}"`,
    )
  }
  const buildNumber = buildNumberOf(info)
  if (force) ctx.err('warning: the registration check was skipped (--force); the upload is recorded as forced')
  else await requireRegistration(ctx, url, token, config.appId, info)

  const play = await connectPlay({ root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret }, sleep)
  if (play === null)
    throw new CliError('no Play key is stored. Run `torq credentials import-play-key --json-key <file>`')
  const packageName = info.bundleId
  await play.client.canRelease(play.token, packageName)

  const aab = new Uint8Array(await readFile(file))
  const api = new ShipApi(url, token, ctx.fetch)
  const git = await headCommit(root)
  const { id } = await api.storeUploads.create({
    appId: config.appId,
    platform: 'android',
    binaryVersion: info.binaryVersion,
    buildNumber,
    channel: info.config.channel,
    store: 'play',
    artifactSha256: await sha256Hex(aab),
    artifactSize: aab.byteLength,
    commit: git?.commit ?? null,
    forced: force,
  })
  if (!json) ctx.out(`Uploading ${packageName} versionCode ${buildNumber} to the ${TRACK} track`)

  let result: Awaited<ReturnType<typeof play.client.uploadToInternal>>
  try {
    result = await play.client.uploadToInternal(play.token, packageName, aab)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const detail = (ctx.mask?.(message) ?? message).slice(0, MAX_DETAIL)
    // The record is updated before the command exits; a failure to update it must not hide the upload's own error.
    await api.storeUploads.update(id, { state: 'failed', detail }).catch((failure: unknown) => {
      ctx.err(
        `warning: could not record the failure on the server (${failure instanceof Error ? failure.message : String(failure)})`,
      )
    })
    if (json) ctx.out(JSON.stringify({ result: 'error', id, error: { message: detail } }))
    ctx.err(`torq: ${detail}`)
    return 1
  }
  const detail =
    result.outcome === 'not_released'
      ? `${OUTCOME_NOTE.not_released}: the ${TRACK} track holds versionCode ${result.trackVersionCode}, which is higher`
      : OUTCOME_NOTE[result.outcome]
  await api.storeUploads.update(id, {
    state: 'ready',
    storeRef: `versionCode ${result.versionCode}, ${TRACK} track, ${result.outcome}`,
    detail,
  })
  if (json) {
    ctx.out(
      JSON.stringify({
        result: 'uploaded',
        id,
        packageName,
        versionCode: result.versionCode,
        track,
        outcome: result.outcome,
        released: result.outcome === 'released',
        detail,
      }),
    )
  } else {
    ctx.out(`versionCode ${result.versionCode}: ${detail}`)
  }
  return 0
}

/** `torq submit status --platform android --build <n> [--json]`. */
async function status(ctx: Context, parsed: ParsedCommand, numbers: NumberDeps, sleep: Sleep): Promise<number> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform === 'ios') throw new CliError('iOS uploads are not available yet; only --platform android')
  if (platform !== 'android') throw new CliError('--platform android is required')
  const given = stringOption(parsed.values.build)
  const build = given !== undefined && /^\d+$/.test(given) ? Number(given) : NaN
  if (!Number.isSafeInteger(build) || build < 1) throw new CliError('--build is required: the versionCode')

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const api = new ShipApi(url, token, ctx.fetch)
  const row = (await api.storeUploads.list(config.appId, 'android')).find(
    (upload) => upload.buildNumber === build && upload.store === 'play',
  )
  if (row === undefined)
    throw new CliError(`no upload of build ${build} is recorded for ${config.appId} on Google Play`)

  const play = await connectPlay({ root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret }, sleep)
  if (play === null)
    throw new CliError('no Play key is stored. Run `torq credentials import-play-key --json-key <file>`')
  const packageName = await androidPackage(root, detectFramework(root).framework, numbers)
  if (packageName === null) throw new CliError("the project's Android package could not be found")
  const onPlay = (await play.client.versionCodes(play.token, packageName)).includes(build)

  let current: StoreUpload = row
  if (onPlay && row.state === 'uploading') {
    current = await api.storeUploads.update(row.id, {
      state: 'ready',
      storeRef: `versionCode ${build}`,
      detail: 'Play holds this versionCode',
    })
  }
  const note = onPlay
    ? row.state === 'failed'
      ? 'Play holds this versionCode although the record says failed; a later upload is a new record'
      : 'Play holds this versionCode'
    : 'Play does not hold this versionCode'
  if (parsed.values.json === true) ctx.out(JSON.stringify({ onPlay, upload: current, note }))
  else ctx.out(`build ${build}: ${current.state}. ${note}`)
  return 0
}

/** `torq submit list [--platform ios|android] [--json]`. */
async function list(ctx: Context, parsed: ParsedCommand): Promise<number> {
  const platform = platformOption(parsed.values.platform, 'all')
  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const uploads = await new ShipApi(url, token, ctx.fetch).storeUploads.list(
    config.appId,
    platform === 'all' ? undefined : platform,
  )
  if (parsed.values.json === true) {
    ctx.out(JSON.stringify({ uploads }))
  } else if (uploads.length === 0) {
    ctx.out('No uploads are recorded.')
  } else {
    ctx.out(
      formatTable(
        ['STARTED', 'PLATFORM', 'VERSION', 'BUILD', 'STORE', 'STATE', 'FORCED', 'DETAIL'],
        uploads.map((u) => [
          u.startedAt,
          u.platform,
          u.binaryVersion,
          String(u.buildNumber),
          u.store,
          u.stale ? `${u.state} (no report since ${u.updatedAt})` : u.state,
          u.forced ? 'yes' : '',
          u.detail ?? '',
        ]),
      ),
    )
  }
  return 0
}

/** `torq submit upload | status | list`. Returns the exit code. */
export async function runSubmit(
  ctx: Context,
  parsed: ParsedCommand,
  numbers: NumberDeps,
  sleep: Sleep,
): Promise<number> {
  switch (parsed.subcommand) {
    case 'upload':
      return upload(ctx, parsed, sleep)
    case 'status':
      return status(ctx, parsed, numbers, sleep)
    case 'list':
      return list(ctx, parsed)
    default:
      throw new CliError('expected a subcommand. Usage: torq submit <upload|status|list>')
  }
}
