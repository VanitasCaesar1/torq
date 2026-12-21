import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { sha256Hex, type StoreUpload } from 'torq-protocol'
import { BinariesApi, ShipApi } from '../api'
import { intOption, platformOption, stringOption, type ParsedCommand } from '../args'
import { readArtifact, readIpaInfoPlist, refuseSimBuild, type ArtifactInfo } from '../artifact/read'
import { detectFramework, findAppRoot, readCredential, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { requireShipServer } from '../health'
import { androidPackage, iosIdentity, type NumberDeps } from '../ship/numbers'
import { AppleError, connectApple } from '../ship/stores/apple'
import { fileDigests, uploadIpa, waitForBuild, type WaitResult } from '../ship/stores/apple-upload'
import { connectPlay, type PlayOutcome } from '../ship/stores/play'
import { formatTable } from '../table'
import { consoleUrl } from './console'

/** The only track Torq uploads to: it makes no production releases (ship.md, non-goals). */
const TRACK = 'internal'
/** The server keeps the first 1,000 characters of a `detail`. */
const MAX_DETAIL = 1_000
/** `--wait-minutes` is an hour or two at most. */
const MAX_WAIT_MINUTES = 120
const DEFAULT_WAIT_MINUTES = 30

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

/** What to do when a build's Info.plist does not answer the export compliance question. */
export const ENCRYPTION_MESSAGE = `this build's Info.plist has no ITSAppUsesNonExemptEncryption (true or false), so App Store Connect would hold it at "Missing Compliance" until someone answers by hand. Add it, build again and register that build: <key>ITSAppUsesNonExemptEncryption</key><false/> in Info.plist, or ios.infoPlist.ITSAppUsesNonExemptEncryption: false in app.json for Expo. Use true only when the app uses encryption beyond what the system provides`

/** What TestFlight needs from an `.ipa`'s `Info.plist`, which Torq checks before it makes a record. */
async function ipaFacts(file: string): Promise<{ version: string; buildNumber: number }> {
  const plist = await readIpaInfoPlist(file)
  const encryption = plist['ITSAppUsesNonExemptEncryption']
  if (typeof encryption !== 'boolean') {
    throw new CliError(ENCRYPTION_MESSAGE)
  }
  const version = plist['CFBundleShortVersionString']
  const build = plist['CFBundleVersion']
  if (typeof version !== 'string' || version === '')
    throw new CliError("this build's Info.plist has no CFBundleShortVersionString")
  if (typeof build !== 'string' || !/^\d+$/.test(build) || Number(build) < 1 || !Number.isSafeInteger(Number(build)))
    throw new CliError("this build's CFBundleVersion must be a whole number of 1 or more, as Torq's build numbers are")
  return { version, buildNumber: Number(build) }
}

/** What `torq submit upload` takes from its arguments. */
export interface UploadOptions {
  track: string
  force: boolean
  noWait: boolean
  waitMinutes: number | undefined
  json: boolean
}

/** `torq submit upload <file.aab|file.ipa> [--track internal] [--force] [--no-wait] [--wait-minutes <n>] [--json]`. */
async function upload(ctx: Context, parsed: ParsedCommand, sleep: Sleep): Promise<number> {
  const track = stringOption(parsed.values.track) ?? TRACK
  if (track !== TRACK) throw new CliError(`--track must be ${TRACK}: Torq makes no production releases`)
  const waitMinutes = intOption(parsed.values['wait-minutes'], 'wait-minutes', 1, MAX_WAIT_MINUTES)
  const noWait = parsed.values['no-wait'] === true
  if (noWait && waitMinutes !== undefined) throw new CliError('--no-wait and --wait-minutes cannot be used together')
  const file = resolve(ctx.cwd, parsed.positionals[0] as string)
  return uploadFile(
    ctx,
    file,
    { track, force: parsed.values.force === true, noWait, waitMinutes, json: parsed.values.json === true },
    sleep,
  )
}

/** The upload itself, for a file and its options: what `torq submit upload` and `torq build --submit` both run. */
export async function uploadFile(ctx: Context, file: string, options: UploadOptions, sleep: Sleep): Promise<number> {
  const { json, force, track, noWait, waitMinutes } = options

  // The file first: a sim build is refused before the console, a credential or the server is read.
  const info = await readArtifact(file, undefined, detectFramework(findAppRoot(ctx.cwd)).framework)
  refuseSimBuild(info)

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)

  if (info.kind !== 'aab' && info.kind !== 'ipa') {
    throw new CliError(
      info.platform === 'ios'
        ? 'TestFlight takes an .ipa, not an .app folder'
        : 'Google Play takes an Android App Bundle (.aab), not an .apk',
    )
  }
  if (info.config.appId !== config.appId) {
    throw new CliError(
      `this build's Torq config block names app "${info.config.appId}", but torq.json has appId "${config.appId}"`,
    )
  }
  if (info.kind === 'ipa') {
    const facts = await ipaFacts(file)
    if (force) ctx.err('warning: the registration check was skipped (--force); the upload is recorded as forced')
    else await requireRegistration(ctx, url, token, config.appId, info)
    return uploadIos(ctx, { file, root, url, token, config, info, facts, force, noWait, waitMinutes, json }, sleep)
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

interface IosUpload {
  file: string
  root: string
  url: string
  token: string
  config: { appId: string }
  info: ArtifactInfo
  facts: { version: string; buildNumber: number }
  force: boolean
  noWait: boolean
  waitMinutes: number | undefined
  json: boolean
}

export const NO_ASC_KEY =
  'no App Store Connect key is stored. Run `torq credentials import-asc-key --key-id <id> --issuer-id <id> --p8 <file>`'

const statusCommand = (build: number): string => `torq submit status --platform ios --build ${build}`

/** An App Store Connect refusal of the key, with what to change. Other errors pass as they are. */
export function explainApple(error: unknown, bundleId: string): unknown {
  if (error instanceof AppleError && error.status === 403)
    return new CliError(
      `${error.message}. The key's role cannot reach ${bundleId}: create a key with the App Manager role in App Store Connect (Users and Access, Integrations) and import it with \`torq credentials import-asc-key\``,
    )
  return error
}

/** The TestFlight half of `upload`: check the app record, send the .ipa, then wait for Apple to process it. */
async function uploadIos(ctx: Context, input: IosUpload, sleep: Sleep): Promise<number> {
  const { info, facts, json } = input
  const bundleId = info.bundleId
  const apple = await connectApple(
    { root: input.root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret },
    sleep,
  )
  if (apple === null) throw new CliError(NO_ASC_KEY)
  let appId: string | null
  try {
    appId = await apple.client.appExists(bundleId)
  } catch (error) {
    throw explainApple(error, bundleId)
  }
  if (appId === null)
    throw new CliError(
      `App Store Connect has no app with bundle id ${bundleId} that this key can see. Create the app in App Store Connect (My Apps) first, and check the key's access`,
    )

  const digests = await fileDigests(input.file)
  const api = new ShipApi(input.url, input.token, ctx.fetch)
  const git = await headCommit(input.root)
  const { id } = await api.storeUploads.create({
    appId: input.config.appId,
    platform: 'ios',
    binaryVersion: info.binaryVersion,
    buildNumber: facts.buildNumber,
    channel: info.config.channel,
    store: 'app_store',
    artifactSha256: digests.sha256,
    artifactSize: digests.size,
    commit: git?.commit ?? null,
    forced: input.force,
  })
  if (!json) ctx.out(`Uploading ${bundleId} ${facts.version} (${facts.buildNumber}) to TestFlight`)

  const mask = (message: string): string => (ctx.mask?.(message) ?? message).slice(0, MAX_DETAIL)
  const fail = async (message: string, storeRef?: string): Promise<number> => {
    const detail = mask(message)
    // The record is updated before the command exits; a failure to update it must not hide the upload's own error.
    await api.storeUploads.update(id, { state: 'failed', detail, storeRef }).catch((failure: unknown) => {
      ctx.err(
        `warning: could not record the failure on the server (${failure instanceof Error ? failure.message : String(failure)})`,
      )
    })
    if (json) ctx.out(JSON.stringify({ result: 'error', id, error: { message: detail } }))
    ctx.err(`torq: ${detail}`)
    return 1
  }

  let uploadId: string
  try {
    uploadId = await uploadIpa(apple.client, {
      path: input.file,
      fileName: basename(input.file),
      appId,
      version: facts.version,
      buildNumber: facts.buildNumber,
      digests,
    })
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const processing = 'uploaded; Apple is processing the build'
  await api.storeUploads.update(id, { state: 'processing', detail: processing })

  const report = (result: string, state: string, detail: string, storeRef?: string): void => {
    if (json)
      ctx.out(
        JSON.stringify({
          result,
          id,
          bundleId,
          version: facts.version,
          buildNumber: facts.buildNumber,
          state,
          storeRef: storeRef ?? null,
          detail,
        }),
      )
    else ctx.out(`build ${facts.buildNumber}: ${detail}`)
  }
  const later = `Check it later with \`${statusCommand(facts.buildNumber)}\``
  if (input.noWait) {
    report('processing', 'processing', `${processing}. ${later}`)
    return 0
  }

  let waited: WaitResult
  try {
    waited = await waitForBuild(apple.client, {
      appId,
      uploadId,
      version: facts.version,
      buildNumber: facts.buildNumber,
      waitMs: (input.waitMinutes ?? DEFAULT_WAIT_MINUTES) * 60_000,
    })
  } catch (error) {
    // The upload was accepted, so the record stays `processing`: a failed poll says nothing about the build.
    const message = mask(error instanceof Error ? error.message : String(error))
    if (json) ctx.out(JSON.stringify({ result: 'error', id, error: { message } }))
    ctx.err(`torq: ${message}. The upload was accepted. ${later}`)
    return 1
  }
  if (waited.outcome === 'timeout') {
    report('processing', 'processing', `Apple is still processing the build. ${later}`)
    return 0
  }
  if (waited.outcome === 'failed') {
    return fail(waited.detail, waited.build?.id)
  }
  const detail = 'processed; available in TestFlight'
  await api.storeUploads.update(id, { state: 'ready', storeRef: waited.build.id, detail })
  report('uploaded', 'ready', detail, waited.build.id)
  return 0
}

/** The iOS half of `status`: ask Apple about the build, and move an open record forward. */
async function iosStatus(
  ctx: Context,
  parsed: ParsedCommand,
  input: { root: string; api: ShipApi; row: StoreUpload; build: number },
  numbers: NumberDeps,
  sleep: Sleep,
): Promise<number> {
  const { api, row, build } = input
  const apple = await connectApple(
    { root: input.root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret },
    sleep,
  )
  if (apple === null) throw new CliError(NO_ASC_KEY)
  const identity = await iosIdentity(input.root, detectFramework(input.root).framework, numbers)
  if (identity === null) throw new CliError("the project's iOS bundle identifier could not be found")
  // The record holds `<version>/<build>`; the version is what Apple files the build under.
  const version = row.binaryVersion.slice(0, Math.max(0, row.binaryVersion.lastIndexOf('/')))
  let found
  try {
    const appId = await apple.client.appExists(identity.bundleId)
    if (appId === null) throw new CliError(`App Store Connect has no app with bundle id ${identity.bundleId}`)
    found = await apple.client.buildState(appId, version, build)
  } catch (error) {
    throw explainApple(error, identity.bundleId)
  }

  let current: StoreUpload = row
  let note = 'Apple does not list this build'
  if (found !== null) {
    note =
      found.state === 'ready'
        ? 'Apple finished processing this build'
        : found.state === 'failed'
          ? `Apple's processing ended as ${found.processingState}`
          : 'Apple is processing this build'
    const open = row.state === 'uploading' || row.state === 'processing'
    if (open && found.state === 'ready')
      current = await api.storeUploads.update(row.id, {
        state: 'ready',
        storeRef: found.id,
        detail: 'processed; available in TestFlight',
      })
    else if (open && found.state === 'failed')
      current = await api.storeUploads.update(row.id, {
        state: 'failed',
        storeRef: found.id,
        detail: `Apple's processing ended as ${found.processingState}`,
      })
    else if (row.state === 'uploading' && found.state === 'processing')
      current = await api.storeUploads.update(row.id, {
        state: 'processing',
        storeRef: found.id,
        detail: 'Apple is processing the build',
      })
  }
  if (parsed.values.json === true) ctx.out(JSON.stringify({ build: found, upload: current, note }))
  else ctx.out(`build ${build}: ${current.state}. ${note}`)
  return 0
}

/** `torq submit status --platform ios|android --build <n> [--json]`. */
async function status(ctx: Context, parsed: ParsedCommand, numbers: NumberDeps, sleep: Sleep): Promise<number> {
  const platform = platformOption(parsed.values.platform, 'all')
  if (platform !== 'android' && platform !== 'ios')
    throw new CliError('--platform ios or --platform android is required')
  const given = stringOption(parsed.values.build)
  const build = given !== undefined && /^\d+$/.test(given) ? Number(given) : NaN
  if (!Number.isSafeInteger(build) || build < 1)
    throw new CliError(`--build is required: the ${platform === 'ios' ? 'build number' : 'versionCode'}`)

  const { root, url } = await consoleUrl(ctx)
  const config = await readTorqConfig(root)
  const token = await readCredential(root, ctx)
  await requireShipServer(ctx, url)
  const api = new ShipApi(url, token, ctx.fetch)
  const storeName = platform === 'ios' ? 'app_store' : 'play'
  const row = (await api.storeUploads.list(config.appId, platform)).find(
    (upload) => upload.buildNumber === build && upload.store === storeName,
  )
  if (row === undefined)
    throw new CliError(
      `no upload of build ${build} is recorded for ${config.appId} on ${platform === 'ios' ? 'TestFlight' : 'Google Play'}`,
    )
  if (platform === 'ios') return iosStatus(ctx, parsed, { root, api, row, build }, numbers, sleep)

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
