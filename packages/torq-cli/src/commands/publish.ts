import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  canonicalManifest,
  formatDwell,
  hermesVersion,
  parseAssetList,
  parseManifest,
  sha256Hex,
  signManifest,
  SLUG,
  type Framework,
  type Manifest,
  type Platform,
  type DashBinary,
  type DashBinaryFrameworksResponse,
  type Release,
} from 'torq-protocol'
import { AdminApi, AssetsApi, BinariesApi, ConsoleApi, RampApi } from '../api'
import {
  assetProblems,
  collectNitroAssets,
  collectRnAssets,
  readShipped,
  type CollectedAssets,
  type ShippedFile,
} from '../assets/collect'
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from '../args'
import { buildBundle, type BuildDeps, type BuildResult } from '../bundle/build'
import {
  buildRnBundle,
  NO_CLIENT,
  NO_PROVIDER,
  realRnBuildDeps,
  rnIdentity,
  type RnBuild,
  type RnBuildDeps,
  type RnIdentity,
} from '../bundle/rn/build'
import { firstImportWarning, podfileLockWarning, bundleSettingsWarnings, setupWarnings } from '../bundle/rn/setup'
import { findPackageDir } from '../bundle/resolve'
import {
  detectFramework,
  findAppRoot,
  otherUpdateSystem,
  otherUpdateSystemMessage,
  readCredential,
  readAppJson,
  readPrivateKey,
  readPublicKeys,
  readTorqConfig,
  torqJsonPath,
  type TorqConfig,
} from '../config'
import type { Context } from '../context'
import { CliError, ConsoleUnreadableError, HttpError } from '../errors'
import { containsCommit, headCommit, type Containment } from '../git'
import {
  ASSETS_SCHEMA,
  EXPERIMENTS_SCHEMA,
  errorsServerProblem,
  readHealth,
  refuseOldErrorsServer,
  requireAssetServer,
  requireExperimentServer,
  schemaOf,
} from '../health'
import { keyIdOfPrivatePem, parseServerKeyLine } from '../keys'
import { hasShipStore, realShipDoctorDeps, shipDoctorLines, type ShipDoctorDeps } from '../ship/doctor'
import { checkRefusal, readResultFile, resultProblems, updateProblems } from '../sim/result-file'
import { describePin } from './pin'
import { putBody, putLines, rampFlags, rampOptions, requireRamps, type RampOptions } from './ramp'
import { RELEASE_LIST_LIMIT } from '../releaseRef'
import { retryUpload } from '../upload-retry'

export interface PublishOptions {
  platform: 'ios' | 'android' | 'all'
  channel?: string
  rollout: number
  message?: string
  critical: boolean
  /** Store each release stopped, offered to no device: an arm for `torq experiment start`. */
  stopped: boolean
  /** `--ramp` and its companions; null without a ramp. `rollout` is then the first step. */
  ramp: RampOptions | null
  /** `paths` builds and stores a source map for each release; `none` skips it (error-reports.md, E5). */
  sourceMap: 'paths' | 'none'
  /** Stop before creating any release when a map is not stored. */
  requireSourceMap: boolean
  /** NitroUI only: publish without an asset list, so a device requires every font from its store build. */
  noAssets: boolean
  force: boolean
  dryRun: boolean
  /** Answer "can this code ship as an update?" with an exit code, and publish nothing. */
  check: boolean
  json: boolean
  /** A `torq sim check` result file that must have passed for exactly this Android update. */
  requireCheck?: string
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
  const sourceMap = stringOption(parsed.values['source-map']) ?? 'paths'
  if (sourceMap !== 'paths' && sourceMap !== 'none') throw new CliError('--source-map must be paths or none')
  const requireSourceMap = parsed.values['require-source-map'] === true
  if (requireSourceMap && sourceMap === 'none')
    throw new CliError('--require-source-map cannot be used with --source-map none')
  const channel = stringOption(parsed.values.channel)
  if (channel !== undefined && !SLUG.test(channel)) {
    throw new CliError('--channel must match [a-z0-9-]{1,64}')
  }
  const ramp = rampOptions(parsed.values)
  if (ramp !== null && parsed.values.rollout !== undefined) throw new CliError('--ramp cannot be used with --rollout')
  if (ramp !== null && stopped) throw new CliError('--ramp cannot be used with --stopped')
  const platform = platformOption(parsed.values.platform, 'all')
  const requireCheck = stringOption(parsed.values['require-check'])
  if (requireCheck !== undefined) {
    if (check || parsed.values['dry-run'] === true)
      throw new CliError('--require-check cannot be used with --check or --dry-run: neither publishes')
    if (platform === 'ios')
      throw new CliError('--require-check cannot be used with --platform ios: a check covers Android only')
    if (requireCheck === '') throw new CliError('--require-check needs the path of a check result.json')
  }
  return {
    platform,
    channel,
    rollout: ramp !== null ? (ramp.steps[0] as number) : (intOption(parsed.values.rollout, 'rollout', 1, 100) ?? 100),
    message,
    critical: parsed.values.critical === true,
    stopped,
    ramp,
    sourceMap,
    requireSourceMap,
    noAssets: parsed.values['no-assets'] === true,
    force: parsed.values.force === true,
    dryRun: isDoctor || parsed.values['dry-run'] === true,
    check,
    json,
    requireCheck,
  }
}

/**
 * Why a platform's framework id can or cannot ship as an update: a device has launched a build with it (`reported`),
 * only a build registered for the channel carries it (`registered`), or neither (`no`). Null: not checked.
 */
type Known = 'reported' | 'registered' | 'no'

/** A registered build of the framework id that no device has launched yet. */
interface Unlaunched {
  binaryVersion: string
  channel: string | null
  registeredAt: string | null
  commit: string | null
}

type FrameworkEntry = DashBinaryFrameworksResponse['frameworks'][number]

/** Another framework id known for the app and platform: builds on it will not get this update. */
interface OtherFramework {
  frameworkId: string
  /** `reported` also covers an id read from the admin list, which cannot tell registered ids from launched ones. */
  source: 'reported' | 'registered'
  firstSeen: string | null
  registeredAt: string | null
  binaryVersions: string[]
}

/**
 * A build on this framework id whose Hermes bytecode version differs from the update's (reported-bytecode.md). Its
 * devices will refuse the update. Never a refusal: `reported` is what a device sent at launch, unsigned; `registered`
 * is a NitroUI build's proven version (a React Native one refuses instead, react-native.md R14).
 */
interface BytecodeWarning {
  binaryVersion: string
  source: 'reported' | 'registered'
  /** The build's version. */
  version: number
  /** The update's version: this machine's hermesc for React Native, the built bundle's header for NitroUI. */
  local: number
  /** The build's first launch; null for a registered build no device has launched. */
  since: string | null
}

/** What a React Native platform adds: step 1's findings, the build (none with `--check`), and what doctor reports. */
interface RnPart {
  identity: RnIdentity
  build: RnBuild | null
  /** Problems `publish` would stop on, which `doctor` prints and then fails on. */
  problems: string[]
  /** The ones of `problems` that the console's rows found, which no other `doctor` line says. */
  consoleProblems: string[]
}

interface Built extends BuildResult {
  platform: Platform
  framework: Framework
  /** Set for a React Native project. */
  rn: RnPart | null
  releaseId: string
  known: Known | null
  /** Why `known` is null when the console failed: the reason `doctor` prints. Null when there was nothing to ask. */
  notChecked: string | null
  /**
   * The asset list: every file a React Native bundle command wrote, or each font of a NitroUI release. Null when there
   * are none, and for NitroUI with `--no-assets`.
   */
  assets: CollectedAssets | null
  /** The earliest `firstSeen` among the binaries that reported this framework id; null when none has. */
  firstSeen: string | null
  /** The earliest time a build with this framework id was registered; null when none was. */
  registeredAt: string | null
  /** Versions of this framework id that are registered and not launched yet, for any channel. */
  unlaunched: Unlaunched[]
  /** Versions of this framework id that a device has launched, for the rebuilt-version note. */
  launched: { binaryVersion: string; firstSeen: string }[]
  /** The channels this id is registered for, when that is the only reason `known` is `no`. */
  otherChannels: string[]
  /** Some binary of this platform reported with signed answers. */
  signedBinaries: boolean
  /** Every other framework id known for the app and platform, newest first (the reach report). */
  others: OtherFramework[]
  /** Builds on this framework id whose devices will refuse the update for its bytecode version. */
  bytecodeWarnings: BytecodeWarning[]
}

const TOO_OLD_FOR_CRITICAL =
  'This server is too old for --critical. Run `torq deploy` to upgrade it (on Docker, then restart the container), then publish again.'

/** An older server refuses the manifest before it stores anything, because its parser does not know the key. */
function isUnknownManifestField(error: unknown, field: string): boolean {
  return (
    error instanceof HttpError &&
    error.status === 400 &&
    error.code === 'invalid_request' &&
    error.message.includes(`manifest: unknown field "${field}"`)
  )
}

/** What a person reads when the server is between versions: its asset routes or manifest parser are not there yet. */
const SERVER_UPDATING = 'the server is being updated; try again'

/** A 404 with no code is a console without the route; a 400 for `assets` is a parser without the key. */
function translateAssetError(error: unknown): unknown {
  if (isUnknownManifestField(error, 'assets')) return new CliError(SERVER_UPDATING)
  if (error instanceof HttpError && error.status === 404 && (error.code === null || error.detail === 'no such route'))
    return new CliError(SERVER_UPDATING)
  return error
}

type SourceMapMode = PublishOptions['sourceMap']

/** The sizes the source-map lines print: 612 B, 48 KB, 1.3 MB. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** What `doctor` and `--dry-run` say about the map: built (with its gzip size), not built, or skipped. */
function mapBuiltLine(built: Built, mode: SourceMapMode): string {
  if (mode === 'none') return 'Source map: skipped (--source-map none)'
  if (built.sourceMap) return `Source map: built, ${sizeText(built.sourceMap.byteLength)}`
  return `Source map: not built (${built.mapError ?? 'no reason given'})`
}

/**
 * Stores a map with `PUT /v1/dash/releases/<id>/source-map`. It retries a network error or a 5xx (`retryUpload`), so
 * three tries in all; any other answer ends it. Returns null when stored, else why not.
 */
async function uploadMap(api: ConsoleApi, releaseId: string, gzip: Uint8Array<ArrayBuffer>): Promise<string | null> {
  const sha256 = await sha256Hex(gzip)
  try {
    await retryUpload(() => api.putSourceMap(releaseId, gzip, sha256))
    return null
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && (error.code === null || error.detail === 'no such route'))
      return 'this server is too old to store source maps; run `torq deploy` to upgrade it'
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Publish pipeline step 8a (error-reports.md, E8): keeps each platform's map in `.torq/maps/<id>.map.gz` and stores it
 * before any release is created, so a failure with `--require-source-map` leaves nothing published. Without that flag
 * a failure is a line of output and the publish goes on: a fix must never wait on a map.
 */
async function storeMaps(
  root: string,
  ctx: Context,
  options: PublishOptions,
  items: Built[],
  api: ConsoleApi | null,
): Promise<void> {
  if (options.sourceMap === 'none') {
    ctx.out('Source map: skipped (--source-map none)')
    return
  }
  const failures: string[] = []
  for (const item of items) {
    const { platform, releaseId } = item
    let reason: string | null
    let kept = false
    if (!item.sourceMap) {
      reason = item.mapError ?? 'no map was built'
    } else {
      const file = join('.torq', 'maps', `${releaseId}.map.gz`)
      await mkdir(join(root, '.torq', 'maps'), { recursive: true })
      await writeFile(join(root, file), item.sourceMap)
      kept = true
      reason =
        api === null
          ? 'no console address in torq.json; run `torq deploy`'
          : await uploadMap(api, releaseId, item.sourceMap)
    }
    if (reason === null) {
      ctx.out(`${platform}: Source map: ${sizeText((item.sourceMap as Uint8Array).byteLength)} stored`)
      continue
    }
    ctx.out(`${platform}: Source map: not stored (${reason})`)
    if (kept)
      ctx.out(`  Store it later with: torq source-map upload --release ${releaseId} .torq/maps/${releaseId}.map.gz`)
    failures.push(`${platform}: ${reason}`)
  }
  if (options.requireSourceMap && failures.length > 0) {
    throw new CliError(
      `--require-source-map is set and a source map was not stored, so nothing was published:\n${failures.map((f) => `  ${f}`).join('\n')}`,
    )
  }
}

/** The `known to the server` value of `doctor`. */
function knownText(built: Built): string {
  if (built.known === null) return `not checked (${built.notChecked ?? 'no server or admin token'})`
  if (built.known === 'no') return 'no'
  if (built.known === 'registered') return `registered ${shortDate(built.registeredAt ?? '')}, not launched yet`
  const since = built.firstSeen ? shortDate(built.firstSeen) : ''
  return since ? `reported since ${since}` : 'reported'
}

function describe(built: Built, critical: boolean, guard: Guard, channel: string, sourceMap: SourceMapMode): string[] {
  const { requires } = built
  const builds = built.unlaunched.map((v) => {
    const where = v.channel === null ? '' : `, channel ${v.channel}`
    const date = v.registeredAt ? ` ${shortDate(v.registeredAt)}` : ''
    // The guard checked this channel's builds only; another channel's entry of the same version is not guarded.
    const check = v.channel === channel ? (guard.results.get(v.binaryVersion) ?? 'no commit recorded') : 'not guarded'
    return `    build ${v.binaryVersion}: registered${date}${where}, not launched yet; ancestry check: ${check}`
  })
  return [
    `${built.platform}:`,
    `  framework id: ${built.frameworkId}`,
    `  known to the server: ${knownText(built)}`,
    ...builds,
    ...rebuiltNotes(built, channel).map((note) => `    note: ${note}`),
    ...reachLines(built).map((line) => `  ${line}`),
    `  bytecode: ${built.bytecode.byteLength} bytes`,
    `  ${mapBuiltLine(built, sourceMap)}`,
    // A React Native bundle has no classes, images or fonts to name: its files are the asset list's.
    ...(built.rn === null
      ? [
          `  requires: ${requires.classes.length} classes, ${requires.images.length} images, ${requires.fonts.length} fonts`,
        ]
      : []),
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

/** The problem when the stored statement is older than the one this checkout last signed, else null. */
function statementAgeProblem(config: TorqConfig, named: { seq: number } | undefined): string | null {
  if (!named || config.minStatementSeq === undefined || named.seq >= config.minStatementSeq) return null
  return `The server's statement for ${config.appId} (seq ${named.seq}) is older than the one this checkout last signed (seq ${config.minStatementSeq}). Devices that saw the newer one refuse every answer. Run \`torq keys certify\``
}

/**
 * The statement-age problem for `torq rollout` and `torq rollback`, which warn and go on. Null when the app has no
 * signed answers or this checkout has no `minStatementSeq`, when the server has no row, and when the request fails.
 */
export async function statementBehind(api: AdminApi, config: TorqConfig): Promise<string | null> {
  if (config.signedAnswers !== true || config.minStatementSeq === undefined) return null
  try {
    return statementAgeProblem(
      config,
      (await api.serverStatements()).find((s) => s.appId === config.appId),
    )
  } catch {
    return null
  }
}

/**
 * The five rules of protocol-v2.md ("CLI") for an app with `signedAnswers`. Each problem names its fix. It asks the
 * server and the installed package, and never signs anything.
 */
async function signedAnswerProblems(
  root: string,
  config: TorqConfig,
  api: AdminApi,
  ctx: Context,
  signedBinaries: boolean,
  framework: 'nitro-ui' | 'react-native',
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
      const behind = statementAgeProblem(config, named)
      if (behind) problems.push(behind)
    }
  }
  if (signedBinaries) {
    // The app's own SDK: a React Native app has react-native-torq and never nitro-ui-torq.
    const [name, minimum] = framework === 'react-native' ? ['react-native-torq', '0.5'] : ['nitro-ui-torq', '0.2']
    const dir = findPackageDir(name, root)
    if (dir) {
      const pkg = (await Bun.file(join(dir, 'package.json')).json()) as { torq?: { protocol?: unknown } }
      const protocol = pkg.torq?.protocol
      if (typeof protocol !== 'number' || protocol < 2) {
        problems.push(
          `Binaries with signed answers exist, and the installed ${name} does not support protocol v2: an update built with it would turn the check off on those binaries. Upgrade ${name} to ${minimum} or later`,
        )
      }
    } else {
      notes.push(
        `Binaries with signed answers exist, but ${name} is not installed here, so its protocol support could not be checked`,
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

/** How a NitroUI project is built: its app.json, the resolved NitroUI and the build steps. */
interface NitroSetup {
  app: Awaited<ReturnType<typeof readAppJson>>
  nitro: Awaited<ReturnType<BuildDeps['resolve']>>
  deps: BuildDeps
}

/** How a React Native project is built. */
interface RnSetup {
  expo: boolean
  deps: RnBuildDeps
  /** False for `--check`, which stops before bundling (section 8, step 1). */
  bundle: boolean
  /** `doctor`: a problem is recorded and printed, not thrown. */
  lenient: boolean
  /** The folders the bundle command wrote to; the caller removes them when it is done with the assets. */
  tmpDirs: string[]
}

interface FindingsOptions {
  platform: PublishOptions['platform']
  /** Exactly one of `nitro` and `rn` is set. */
  nitro: NitroSetup | null
  rn: RnSetup | null
  /** Build each platform's source map too (never with `--check`). */
  sourceMap: boolean
  /** Where "Building ios" goes. */
  progress: (line: string) => void
  /** Where a note goes: the console is old or unread. With `--check --json` it is stderr, so stdout stays one object. */
  note: (line: string) => void
  /** `--no-assets`: a NitroUI release lists no fonts. */
  noAssets?: boolean
  /** Called with each platform as soon as it is checked, so a caller can report what was done before an error. */
  onBuilt?: (built: Built) => void
  /** A platform that is built already (`--require-check`): it is published as it is, not built again. */
  prebuilt?: Built
}

const NO_CONSOLE_NOTE =
  'note: torq.json has no console, so registered builds look like launched ones; run torq deploy to add it'

/** A registered version counts for the channel it was registered for; a launched one counts for every channel. */
function classify(entry: FrameworkEntry | undefined, channel: string): Pick<Built, 'known' | 'otherChannels'> {
  if (!entry) return { known: 'no', otherChannels: [] }
  if (entry.source === 'reported' || entry.firstSeen !== null) return { known: 'reported', otherChannels: [] }
  const registered = entry.versions.filter((v) => v.registeredAt !== null)
  if (registered.some((v) => v.channel === channel)) return { known: 'registered', otherChannels: [] }
  const others = registered.map((v) => v.channel).filter((c): c is string => c !== null && c !== channel)
  return { known: 'no', otherChannels: [...new Set(others)] }
}

/** When an id last showed up: the later of its first launch and its registration. */
const newestOf = (entry: { firstSeen: string | null; registeredAt: string | null }): number =>
  Math.max(entry.firstSeen ? Date.parse(entry.firstSeen) : 0, entry.registeredAt ? Date.parse(entry.registeredAt) : 0)

/** The other ids of the console's framework list, newest first. */
function othersOf(frameworks: FrameworkEntry[], own: string): OtherFramework[] {
  return frameworks
    .filter((f) => f.frameworkId !== own)
    .map((f) => ({
      frameworkId: f.frameworkId,
      source: f.source,
      firstSeen: f.firstSeen,
      registeredAt: f.registeredAt,
      binaryVersions: [...new Set(f.versions.map((v) => v.binaryVersion))],
    }))
    .sort((a, b) => newestOf(b) - newestOf(a) || a.frameworkId.localeCompare(b.frameworkId))
}

/** The other ids of the admin list, which names no versions and counts every id as reported. */
function othersOfAdmin(rows: { frameworkId: string; firstSeen: string }[], own: string): OtherFramework[] {
  const byId = new Map<string, OtherFramework>()
  for (const row of rows) {
    if (row.frameworkId === own) continue
    const seen = byId.get(row.frameworkId)
    if (!seen) {
      byId.set(row.frameworkId, {
        frameworkId: row.frameworkId,
        source: 'reported',
        firstSeen: row.firstSeen,
        registeredAt: null,
        binaryVersions: [],
      })
    } else if (seen.firstSeen === null || Date.parse(row.firstSeen) < Date.parse(seen.firstSeen)) {
      seen.firstSeen = row.firstSeen
    }
  }
  return [...byId.values()].sort((a, b) => newestOf(b) - newestOf(a) || a.frameworkId.localeCompare(b.frameworkId))
}

/** How many other ids the reach report names per platform. */
const REACH_LIMIT = 5

const REACH_CHANNEL_NOTE =
  'note: Torq does not record which channel a device uses, so the builds listed above are those of every channel'

/** The reach line of one platform (D8): the other framework ids, newest first, at most five. Empty with none. */
function reachLines(item: Built): string[] {
  if (item.others.length === 0) return []
  const shown = item.others.slice(0, REACH_LIMIT).map((o) => {
    const id = `${o.frameworkId.slice(0, 4)}…`
    return o.binaryVersions.length > 0 ? `${id} (${o.binaryVersions.join(', ')})` : id
  })
  const more = item.others.length - shown.length
  if (more > 0) shown.push(`and ${more} more`)
  return [`builds on other framework ids won't get this update: ${shown.join(', ')}`]
}

const NO_REQUIREMENTS = { classes: [], images: [], fonts: [], reportsFrames: false, hasAssetsMarker: false }

/** The refusal for a bundle without `__torqClient`, which `doctor` also prints as a problem. */

/** `doctor`'s problem for a bundle whose code never renders `TorqProvider`. */

/**
 * What only a React Native project asks of the console (section 8, step 1). The grouped read names no framework and no
 * bytecode version, so the rows of the plain read do: the reach report drops the ids whose builds are another framework's,
 * and a registered build on this fingerprint with another bytecode version stops `publish` (the device would refuse
 * the update). The plain read holds the newest 100 builds, so an id it does not show stays in the report.
 * Returns the reason when the read could not be answered and `--force` or `doctor` went on without it, else null.
 */
async function rnConsoleChecks(
  binaries: BinariesApi,
  config: TorqConfig,
  item: Built,
  rn: RnPart,
  options: {
    mode: 'check' | 'publish' | 'doctor'
    force: boolean
    note: (line: string) => void
    /** Why an earlier platform's read failed: this platform does not ask again, and says it was not checked either. */
    failed: string | null
    /** Gets the rows, for the warnings on versions devices reported. */
    rows: (rows: DashBinary[]) => void
  },
): Promise<string | null> {
  const skipped = (reason: string): string => {
    const forced = options.force && options.mode === 'publish'
    options.note(
      `note: ${item.platform}: the Hermes bytecode versions of registered builds were not checked (${reason})${forced ? '; publishing because of --force' : ''}`,
    )
    return reason
  }
  if (options.failed !== null) return skipped(options.failed)
  let rows: Awaited<ReturnType<BinariesApi['binaryRows']>>
  try {
    rows = await binaries.binaryRows(config.appId, item.platform)
  } catch (error) {
    // `--force` goes on past a console that cannot be read, as the grouped read does; a refused credential still stops.
    if (error instanceof ConsoleUnreadableError) {
      if (options.mode !== 'doctor' && !options.force) {
        throw new CliError(
          `the console at ${error.consoleUrl} could not be read (${error.reason}), so the Hermes bytecode versions of registered builds were not checked; try again${options.mode === 'publish' ? ', or pass --force' : ''}`,
        )
      }
      return skipped(error.reason)
    }
    if (options.mode !== 'doctor') throw error
    return skipped(error instanceof Error ? error.message : String(error))
  }
  if (rows === null) return null
  options.rows(rows)
  const framework = item.framework
  const own = new Set(rows.filter((row) => row.framework === framework).map((row) => row.frameworkId))
  const foreign = new Set(rows.filter((row) => row.framework !== framework).map((row) => row.frameworkId))
  item.others = item.others.filter((other) => own.has(other.frameworkId) || !foreign.has(other.frameworkId))
  const have = rn.identity.bytecodeVersion
  if (have === null) return null
  for (const row of rows) {
    if (row.frameworkId !== item.frameworkId || row.framework !== framework) continue
    if (row.bytecodeVersion === null || row.bytecodeVersion === have) continue
    const problem = `${item.platform}: build ${row.binaryVersion} on this fingerprint was built with Hermes bytecode version ${row.bytecodeVersion}, and this machine's hermesc writes version ${have}. A device on that build would refuse the update. Publish with the hermes-compiler the store build used.`
    if (options.mode !== 'doctor') throw new CliError(problem)
    rn.problems.push(problem)
    rn.consoleProblems.push(problem)
  }
  return null
}

/** The text `publish`, `--check` and `doctor` print for one warning, after `<platform>: warning: `. */
function bytecodeWarningText(item: Built, w: BytecodeWarning): string {
  const id = `framework id ${item.frameworkId.slice(0, 8)}…`
  const ours =
    item.framework === 'react-native'
      ? `this machine's hermesc writes version ${w.local}`
      : `this update's bytecode is version ${w.local}`
  if (w.source === 'registered') {
    return `build ${w.binaryVersion} (${id}) was registered with Hermes bytecode version ${w.version}, and ${ours}. Devices on that build will refuse this update. Build it with the NitroUI version the store build used.`
  }
  const since = w.since ? ` since ${shortDate(w.since)}` : ''
  const fix =
    item.framework === 'react-native'
      ? 'Publish with the hermes-compiler the store build used, or register the build with `torq binaries register`.'
      : 'Build it with the NitroUI version the store build used.'
  return `devices on build ${w.binaryVersion} (${id}) reported Hermes bytecode version ${w.version}${since}, and ${ours}. Those devices will refuse this update. ${fix}`
}

/**
 * The warnings for one platform from the console's binary rows (reported-bytecode.md). A registered React Native build
 * is left to the refusal in `rnConsoleChecks`; a registered NitroUI build warns; a build with no registered version
 * warns on the version its devices reported. Null when the console is older than schema 25 and has no reported versions.
 */
function bytecodeWarningsOf(rows: DashBinary[], item: Built, local: number): BytecodeWarning[] | null {
  if (rows.length > 0 && rows.every((row) => !('reportedBytecodeVersion' in row))) return null
  const warnings: BytecodeWarning[] = []
  for (const row of rows) {
    if (row.frameworkId !== item.frameworkId || row.framework !== item.framework) continue
    if (row.bytecodeVersion !== null) {
      if (item.framework === 'nitro-ui' && row.bytecodeVersion !== local) {
        warnings.push({
          binaryVersion: row.binaryVersion,
          source: 'registered',
          version: row.bytecodeVersion,
          local,
          since: row.firstSeen,
        })
      }
    } else if (typeof row.reportedBytecodeVersion === 'number' && row.reportedBytecodeVersion !== local) {
      warnings.push({
        binaryVersion: row.binaryVersion,
        source: 'reported',
        version: row.reportedBytecodeVersion,
        local,
        since: row.firstSeen,
      })
    }
  }
  return warnings
}

/**
 * The part of a platform's build that needs no server: NitroUI's bundle, or for React Native the fingerprint and
 * hermesc (section 8, step 1). `bundlePlatform` finishes it.
 */
async function startPlatform(
  root: string,
  config: TorqConfig,
  platform: Platform,
  options: FindingsOptions,
): Promise<Built> {
  const releaseId = Bun.randomUUIDv7()
  const { nitro, rn } = options
  options.progress(`${rn !== null && !rn.bundle ? 'Checking' : 'Building'} ${platform}`)
  let identity: RnIdentity | null = null
  let result: BuildResult
  if (rn !== null) {
    identity = await rnIdentity({ root, config, platform }, rn.deps, { lenient: rn.lenient })
    result = {
      frameworkId: identity.frameworkId,
      requires: NO_REQUIREMENTS,
      bytecode: new Uint8Array(0),
      codeSha256: '',
      fonts: [],
    }
  } else {
    const { app, nitro: resolved, deps } = nitro as NitroSetup
    result = await buildBundle({ root, app, platform, nitro: resolved, releaseId, sourceMap: options.sourceMap }, deps)
  }
  return {
    ...result,
    platform,
    framework: rn !== null ? 'react-native' : 'nitro-ui',
    rn:
      identity === null
        ? null
        : {
            identity,
            build: null,
            problems: [identity.engineProblem, identity.hermescProblem].filter((p): p is string => p !== null),
            consoleProblems: [],
          },
    releaseId,
    assets: null,
    known: null,
    notChecked: null,
    firstSeen: null,
    registeredAt: null,
    unlaunched: [],
    launched: [],
    otherChannels: [],
    signedBinaries: false,
    others: [],
    bytecodeWarnings: [],
  }
}

/** A React Native platform's bundle, and the asset list of either framework. */
async function bundlePlatform(root: string, config: TorqConfig, item: Built, options: FindingsOptions): Promise<void> {
  const { nitro, rn } = options
  const { platform, releaseId } = item
  if (rn !== null && item.rn !== null && rn.bundle && item.rn.identity.hermesc !== null) {
    const build = await buildRnBundle(
      {
        root,
        config,
        platform,
        expo: rn.expo,
        releaseId,
        sourceMap: options.sourceMap,
        identity: item.rn.identity,
        requireClient: !rn.lenient,
      },
      rn.deps,
    )
    rn.tmpDirs.push(build.tmp)
    item.rn.build = build
    Object.assign(item, {
      bytecode: build.bytecode,
      codeSha256: build.codeSha256,
      requires: { ...NO_REQUIREMENTS, reportsFrames: build.reportsFrames, hasAssetsMarker: build.hasAssetsMarker },
      ...(build.sourceMap ? { sourceMap: build.sourceMap } : {}),
      ...(build.mapError !== undefined ? { mapError: build.mapError } : {}),
    })
    if (!build.hasClient) item.rn.problems.push(NO_CLIENT)
    if (rn.lenient && !build.rendersProvider) item.rn.problems.push(NO_PROVIDER)
    item.assets = await collectRnAssets(build.assetsDir, platform)
  } else if (nitro !== null && !options.noAssets) {
    item.assets = await collectNitroAssets(item.fonts)
  }
}

/**
 * `publish --require-check`: refuses before the private key is read and before any request, unless the result passed
 * and names exactly this app and this Android update. Returns the Android build, so the bytes compared are the bytes
 * that are signed.
 */
async function requireCheck(
  ctx: Context,
  root: string,
  config: TorqConfig,
  given: { file: string; force: boolean },
  options: FindingsOptions,
): Promise<Built> {
  const checked = await readResultFile(resolve(ctx.cwd, given.file), given.file)
  const early = resultProblems(checked, config.appId)
  if (early.length > 0) throw checkRefusal(given.file, early, given.force)
  const item = await startPlatform(root, config, 'android', options)
  await bundlePlatform(root, config, item, options)
  const differences = updateProblems(checked, {
    codeSha256: item.codeSha256,
    assetsSha256: item.assets?.sha256 ?? null,
    frameworkId: item.frameworkId,
  })
  if (differences.length > 0) throw checkRefusal(given.file, differences, given.force)
  return item
}

/**
 * What `publish`, `doctor` and `--check` all need before they sign anything: each platform's bundle and whether the
 * server knows its framework id, by a device's launch or a registered build (iOS, then Android), then the
 * signed-answer rules, once. It reads the console's framework list; with no console, or a 0.4 console, it reads the
 * admin list, where every id counts as reported.
 */
async function collectFindings(
  root: string,
  config: TorqConfig,
  api: AdminApi | null,
  binaries: BinariesApi | null,
  ctx: Context,
  options: FindingsOptions & { channel: string; mode: 'check' | 'publish' | 'doctor'; force: boolean },
): Promise<Findings> {
  const built: Built[] = []
  let adminNoted = false
  // Set once the console fails in a way `--force` or `doctor` goes on from; later platforms do not ask again.
  let unreadable: string | null = null
  /** Why the plain read of registered builds (React Native) failed, once it has. */
  let rowsUnreadable: string | null = null
  /** Set once a note said the versions devices reported were not checked; later platforms say nothing more. */
  let reportedNoted = false
  const reportedNotChecked = (platform: Platform, reason: string) => {
    if (reportedNoted) return
    reportedNoted = true
    options.note(`note: ${platform}: the Hermes bytecode versions devices reported were not checked (${reason})`)
  }
  const warnFromRows = (item: Built, rows: DashBinary[], local: number | null) => {
    if (local === null) return
    const warnings = bytecodeWarningsOf(rows, item, local)
    if (warnings === null) reportedNotChecked(item.platform, 'the console is older than 0.6.1; run `torq deploy`')
    else item.bytecodeWarnings = warnings
  }
  for (const platform of platformsOf(options.platform)) {
    const prebuilt = options.prebuilt?.platform === platform ? options.prebuilt : null
    const item = prebuilt ?? (await startPlatform(root, config, platform, options))
    if (api) {
      let frameworks: FrameworkEntry[] | null = null
      if (binaries && unreadable === null) {
        try {
          frameworks = await binaries.binaryFrameworks(config.appId, platform)
        } catch (error) {
          const failure =
            error instanceof ConsoleUnreadableError
              ? { reason: error.reason, url: error.consoleUrl }
              : error instanceof HttpError && options.mode === 'doctor'
                ? { reason: error.message, url: null }
                : null
          // A 401 or 403 stops `publish` even with `--force`: the upload would be refused too.
          if (failure === null) throw error
          if (options.mode === 'doctor') {
            unreadable = failure.reason
          } else if (options.force) {
            unreadable = failure.reason
            options.note(
              `note: the console could not be read (${failure.reason}), so registered builds were not checked; publishing because of --force`,
            )
          } else {
            throw new CliError(
              `the console at ${failure.url} could not be read (${failure.reason}), so registered builds were not checked; try again${options.mode === 'publish' ? ', or pass --force' : ''}`,
            )
          }
        }
      }
      if (unreadable !== null) {
        item.notChecked = unreadable
      } else if (frameworks !== null) {
        const entry = frameworks.find((f) => f.frameworkId === item.frameworkId)
        Object.assign(item, classify(entry, options.channel))
        item.firstSeen = entry?.firstSeen ?? null
        item.registeredAt = entry?.registeredAt ?? null
        for (const v of entry?.versions ?? []) {
          if (v.firstSeen !== null) {
            // A version registered for several channels comes once per channel; keep the earliest launch.
            const seen = item.launched.find((l) => l.binaryVersion === v.binaryVersion)
            if (seen === undefined) item.launched.push({ binaryVersion: v.binaryVersion, firstSeen: v.firstSeen })
            else if (v.firstSeen < seen.firstSeen) seen.firstSeen = v.firstSeen
          } else if (v.registeredAt !== null) {
            item.unlaunched.push({
              binaryVersion: v.binaryVersion,
              channel: v.channel,
              registeredAt: v.registeredAt,
              commit: v.commit,
            })
          }
        }
        item.signedBinaries = frameworks.some((f) => f.signedAnswers)
        item.others = othersOf(frameworks, item.frameworkId)
        if (item.rn !== null && binaries !== null) {
          const failed = await rnConsoleChecks(binaries, config, item, item.rn, {
            mode: options.mode,
            force: options.force,
            note: options.note,
            failed: rowsUnreadable,
            rows: (rows) => warnFromRows(item, rows, item.rn?.identity.bytecodeVersion ?? null),
          })
          if (failed !== null) {
            // Later platforms do not read the rows again, but still read their grouped list: it decides
            // `signedBinaries`, and so the protocol v2 refusal that --force does not pass. Without the rows, the ids of
            // other frameworks cannot be told apart.
            rowsUnreadable = failed
            item.others = []
          }
        } else if (item.rn === null && binaries !== null) {
          // NitroUI reads the rows only for these warnings, so a failure is a note and never stops anything.
          try {
            const rows = await binaries.binaryRows(config.appId, platform)
            if (rows !== null) warnFromRows(item, rows, hermesVersion(item.bytecode))
          } catch (error) {
            const reason =
              error instanceof ConsoleUnreadableError
                ? error.reason
                : error instanceof Error
                  ? error.message
                  : String(error)
            reportedNotChecked(platform, reason)
          }
        }
      } else {
        // No console, or a 0.4 one: the admin list names ids only registered too, and they count as reported.
        if (!adminNoted) options.note(NO_CONSOLE_NOTE)
        adminNoted = true
        const rows = await api.binaries({ appId: config.appId, platform })
        const same = rows.filter((b) => b.frameworkId === item.frameworkId)
        item.known = same.length > 0 ? 'reported' : 'no'
        for (const b of same) {
          if (item.firstSeen === null || Date.parse(b.firstSeen) < Date.parse(item.firstSeen))
            item.firstSeen = b.firstSeen
        }
        item.signedBinaries = rows.some((b) => b.signedAnswers === true)
        item.others = othersOfAdmin(rows, item.frameworkId)
      }
    }
    // Bundling comes after the console checks, which can stop the publish: Metro takes a while.
    if (prebuilt === null) await bundlePlatform(root, config, item, options)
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
          options.rn !== null ? 'react-native' : 'nitro-ui',
        )
      : { problems: [], notes: [] }
  return { built, answerProblems, answerNotes }
}

/** What the ancestry guard (binary-registration.md D14) found for one platform. */
interface Guard {
  /** Why `publish` and `--check` refuse, one message each. */
  refusals: string[]
  /** Facts that do not refuse: a registered build with no commit. */
  notes: string[]
  /** Per guarded version, what `doctor` prints. */
  results: Map<string, string>
}

const shortCommit = (commit: string) => commit.slice(0, 7)

/**
 * The guard: a registered build that no device has launched, on this channel, is offered the release on its first
 * launch, so the release must not be older than that build's commit. Checks every such version against HEAD.
 * `withForce` says whether a refusal may suggest `--force`, which `--check` does not take.
 */
async function ancestryGuard(root: string, item: Built, channel: string, withForce: boolean): Promise<Guard> {
  const guard: Guard = { refusals: [], notes: [], results: new Map() }
  const here = item.unlaunched.filter((v) => v.channel === channel)
  for (const v of here) {
    if (v.commit === null) {
      guard.notes.push(
        `build ${v.binaryVersion} was registered outside git; Torq cannot check this release is not older`,
      )
    }
  }
  const guarded = here.filter((v): v is Unlaunched & { commit: string; registeredAt: string } => {
    return v.commit !== null && v.registeredAt !== null
  })
  if (guarded.length === 0) return guard
  const since = guarded.map((v) => v.registeredAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0] as string
  const orForce = withForce ? ', or pass --force' : ''
  const prefix = `${item.platform}: `
  for (const v of guarded) {
    const outcome: Containment = await containsCommit(root, v.commit, since)
    if (outcome === 'ok') {
      guard.results.set(v.binaryVersion, `HEAD contains commit ${shortCommit(v.commit)}`)
    } else if (outcome === 'not_contained') {
      const head = (await headCommit(root))?.commit
      guard.results.set(v.binaryVersion, `HEAD does not contain commit ${shortCommit(v.commit)}`)
      const ending = withForce
        ? `Publish from a checkout that contains ${shortCommit(v.commit)}, publish old-line fixes to their own channel, or pass --force.`
        : `Publish from a checkout that contains ${shortCommit(v.commit)}, or publish old-line fixes to their own channel.`
      guard.refusals.push(
        `${prefix}build ${v.binaryVersion} (channel ${channel}) was registered from commit ${shortCommit(v.commit)} and no device has launched it yet. This checkout${head ? ` (${shortCommit(head)})` : ''} does not contain that commit, so this release may be older than the code ${v.binaryVersion} ships with, and its devices would be offered it on their first launch. ${ending}`,
      )
    } else if (outcome === 'no_git') {
      guard.results.set(v.binaryVersion, 'not a git checkout')
      guard.refusals.push(
        `${prefix}not a git checkout, so Torq cannot show this code is not older than build ${v.binaryVersion}; publish from the repository${orForce}`,
      )
      break
    } else {
      guard.results.set(v.binaryVersion, `fetching history from origin failed (${outcome.fetchFailed})`)
      guard.refusals.push(
        `${prefix}this clone is shallow and fetching its history from origin failed (${outcome.fetchFailed}), so Torq cannot show this release is not older than build ${v.binaryVersion}. Fetch the full history (actions/checkout \`fetch-depth: 0\`)${orForce}`,
      )
      break
    }
  }
  return guard
}

/**
 * D15: a registered version that is not launched yet, and a build of the same marketing version with another build
 * number that a device launched after the registration. The uploaded file may not be the registered one.
 */
function rebuiltNotes(item: Built, channel: string): string[] {
  const marketing = (version: string) => version.slice(0, Math.max(version.indexOf('/'), 0))
  const notes: string[] = []
  for (const v of item.unlaunched) {
    if (v.channel !== channel || v.registeredAt === null || !v.binaryVersion.includes('/')) continue
    for (const other of item.launched) {
      if (other.binaryVersion === v.binaryVersion || marketing(other.binaryVersion) !== marketing(v.binaryVersion))
        continue
      if (Date.parse(other.firstSeen) <= Date.parse(v.registeredAt)) continue
      notes.push(
        `devices first reported ${other.binaryVersion} on this framework id after ${v.binaryVersion} was registered. If the store build is ${other.binaryVersion}, the uploaded file was not the registered one: register the file you upload. ${v.binaryVersion} stays registered.`,
      )
    }
  }
  return notes
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `8 Dec`, in UTC. Empty when the server's date does not parse. */
function shortDate(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`
}

/** Whether the framework id can ship as an update: a device launched it, or a build registered for the channel has it. */
const isOta = (item: Built): boolean => item.known === 'reported' || item.known === 'registered'

function checkLine(item: Built): string {
  if (item.known === 'registered') {
    const date = item.registeredAt ? ` ${shortDate(item.registeredAt)}` : ''
    return `${item.platform}: can ship as an update (framework id ${item.frameworkId} registered${date}, no device has launched it yet)`
  }
  if (item.known !== 'reported') {
    if (item.otherChannels.length > 0) {
      const channels = item.otherChannels.join(' and ')
      return `${item.platform}: needs a store build (framework id ${item.frameworkId} is registered for channel${item.otherChannels.length > 1 ? 's' : ''} ${channels} only)`
    }
    return `${item.platform}: needs a store build (no device has reported framework id ${item.frameworkId})`
  }
  const since = item.firstSeen ? shortDate(item.firstSeen) : ''
  return `${item.platform}: can ship as an update (framework id ${item.frameworkId} reported${since ? ` since ${since}` : ''})`
}

/** The registered builds that no device has launched, on the channel being published. */
const waiting = (item: Built, channel: string): Unlaunched[] => item.unlaunched.filter((v) => v.channel === channel)

/** The notes `--check` prints under a platform's line; `guard` adds the registered-outside-git one. */
function checkNotes(item: Built, channel: string, guard: Guard): string[] {
  return [
    ...waiting(item, channel).map(
      (v) => `build ${v.binaryVersion} is registered; its devices get this update from their first launch.`,
    ),
    ...rebuiltNotes(item, channel),
    ...guard.notes,
  ]
}

/** The notes `publish` prints after "Published": the registered-build note (D7), then D15 and the outside-git one. */
function publishNotes(item: Built, channel: string, guard: Guard): string[] {
  return [
    ...waiting(item, channel).map(
      (v) =>
        `build ${v.binaryVersion} is registered and no device has launched it yet. Its devices are offered this release from their first launch.`,
    ),
    ...rebuiltNotes(item, channel),
    ...guard.notes,
  ]
}

const NO_GUARD: Guard = { refusals: [], notes: [], results: new Map() }

/** The guard for every platform that has something to guard, in platform order. */
async function guardAll(
  root: string,
  built: Built[],
  channel: string,
  withForce: boolean,
): Promise<Map<Platform, Guard>> {
  const guards = new Map<Platform, Guard>()
  for (const item of built) guards.set(item.platform, await ancestryGuard(root, item, channel, withForce))
  return guards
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
    /** Why `ota` is true; null when it is false. */
    source: 'reported' | 'registered' | null
    registeredAt: string | null
    /** The versions of this framework id that are registered and not launched yet. */
    unlaunched: Unlaunched[]
    /** The other framework ids known for the app and platform, newest first. */
    otherFrameworkIds: OtherFramework[]
    /** Null when none runs, with `--stopped`, and on a server older than 0.4.1. */
    experiment: CheckExperiment | null
    /** Builds whose devices will refuse this update for its bytecode version. Warnings: they never change `ota`. */
    bytecodeWarnings: BytecodeWarning[]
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
    result: message !== null ? 'error' : built.some((b) => !isOta(b)) ? 'store_build' : 'ota',
    platforms: built.map((b) => ({
      platform: b.platform,
      ota: isOta(b),
      frameworkId: b.frameworkId,
      firstSeen: b.firstSeen,
      source: b.known === 'reported' || b.known === 'registered' ? b.known : null,
      registeredAt: b.registeredAt,
      unlaunched: b.unlaunched,
      otherFrameworkIds: b.others,
      experiment: experiments.get(b.platform) ?? null,
      bytecodeWarnings: b.bytecodeWarnings,
    })),
    error: message !== null ? { message } : null,
  }
}

/**
 * `publish --check`: the checks `publish` makes before it signs, as an exit code (0, 10 or 1). It never reads the
 * private key. Every error after the arguments are read becomes exit 1, which beats 10.
 */
async function runCheck(ctx: Context, options: PublishOptions, deps: BuildDeps, rnDeps: RnBuildDeps): Promise<number> {
  const checked: Built[] = []
  let message: string
  try {
    const root = findAppRoot(ctx.cwd)
    const { framework, expo } = detectFramework(root)
    const rn: RnSetup | null =
      framework === 'react-native' ? { expo, deps: rnDeps, bundle: false, lenient: false, tmpDirs: [] } : null
    const config = await readTorqConfig(root)
    const nitro: NitroSetup | null =
      rn === null ? { app: await readAppJson(root), nitro: await deps.resolve(root), deps } : null
    if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
    const token = await readCredential(root, ctx)
    const api = new AdminApi(config.server, token, ctx.fetch)
    const binaries = config.console ? new BinariesApi(config.console, token, ctx.fetch) : null
    const channel = options.channel ?? config.channel
    const progress = options.json ? ctx.err : ctx.out
    const { built, answerProblems } = await collectFindings(root, config, api, binaries, ctx, {
      platform: options.platform,
      nitro,
      rn,
      sourceMap: false,
      progress,
      note: progress,
      onBuilt: (item) => checked.push(item),
      channel,
      mode: 'check',
      force: false,
    })
    if (answerProblems.length > 0) {
      message =
        `the server cannot sign answers that this app's binaries accept, so no update would reach them:\n` +
        answerProblems.map((p) => `  ${p}`).join('\n')
    } else {
      // `--check` takes no `--force`, so its refusals do not offer it.
      const guards = await guardAll(root, built, channel, false)
      const refusals = [...guards.values()].flatMap((g) => g.refusals)
      if (refusals.length > 0) {
        message = refusals.join('\n')
      } else {
        const experiments = await runningExperiments(ctx, config, api, channel, built, options.stopped)
        const report = checkReport(built, null, experiments)
        if (options.json) ctx.out(JSON.stringify(report))
        else {
          for (const item of built) {
            ctx.out(checkLine(item))
            for (const note of checkNotes(item, channel, guards.get(item.platform) ?? NO_GUARD))
              ctx.out(`${item.platform}: note: ${note}`)
            for (const w of item.bytecodeWarnings) ctx.out(`${item.platform}: warning: ${bytecodeWarningText(item, w)}`)
            for (const line of reachLines(item)) ctx.out(`${item.platform}: ${line}`)
            const running = experiments.get(item.platform)
            if (running) ctx.out(experimentLine(item.platform, running))
          }
          if (built.some((item) => item.others.length > 0)) ctx.out(REACH_CHANNEL_NOTE)
        }
        return report.result === 'ota' ? 0 : 10
      }
    }
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  // What was checked before the error is still printed, as `platforms` in the JSON; the exit code says it is not the answer.
  if (options.json) ctx.out(JSON.stringify(checkReport(checked, message)))
  else for (const item of checked) ctx.out(checkLine(item))
  ctx.err(`torq: ${message}`)
  return 1
}

/** `v14`, or the release id when the admin list does not have it (or has no labels). */
async function releaseName(
  api: AdminApi,
  target: { appId: string; platform: Platform; channel: string },
  releaseId: string,
): Promise<string> {
  try {
    const releases = await api.listReleases({ ...target, limit: RELEASE_LIST_LIMIT })
    const label = (releases.find((r) => r.id === releaseId) as { label?: unknown } | undefined)?.label
    return typeof label === 'number' ? `v${label}` : releaseId
  } catch {
    return releaseId
  }
}

/** A ramp that is running for a built platform's framework id, and how people name its release. */
interface RunningRamp {
  platform: Platform
  name: string
  step: number
  of: number
  percent: number
}

/** The current ramp for each built platform's framework id on the channel. Reads only. */
async function runningRamps(
  config: TorqConfig,
  api: AdminApi,
  ramps: RampApi,
  channel: string,
  built: Built[],
): Promise<RunningRamp[]> {
  const found: RunningRamp[] = []
  for (const item of built) {
    const { current } = await ramps.ramps({
      appId: config.appId,
      platform: item.platform,
      channel,
      frameworkId: item.frameworkId,
    })
    const other = current.find(
      (r) => r.platform === item.platform && r.channel === channel && r.frameworkId === item.frameworkId,
    )
    if (!other) continue
    found.push({
      platform: item.platform,
      name: await releaseName(api, { appId: config.appId, platform: item.platform, channel }, other.releaseId),
      step: other.step + 1,
      of: other.steps.length,
      percent: other.steps[other.step] as number,
    })
  }
  return found
}

/**
 * Refusals for bytes that devices already failed. A device remembers a failed update by release id, so storing the
 * bytes of a stopped release that devices failed would offer them again under a new id. One read per platform lists
 * the channel's releases of these bytes with their failed counts. An older server ignores the parameter and sends no
 * counts: then the platform is skipped with a note.
 */
async function failedBytesRefusals(
  ctx: Context,
  config: TorqConfig,
  api: AdminApi,
  channel: string,
  built: Built[],
): Promise<string[]> {
  const refusals: string[] = []
  for (const item of built) {
    const bundleSha256 = await sha256Hex(item.bytecode)
    let releases: Release[]
    try {
      releases = await api.listReleases({
        appId: config.appId,
        platform: item.platform,
        channel,
        bundleSha256,
        limit: RELEASE_LIST_LIMIT,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.out(`note: ${item.platform}: releases of these bytes were not checked for failures (${reason})`)
      continue
    }
    if (!Array.isArray(releases)) continue
    // An older server ignores the parameter and sends the newest releases, so the match is made here too.
    const stopped = releases.filter((r) => r.bundleSha256 === bundleSha256 && !r.enabled)
    if (stopped.some((r) => typeof r.failedCount !== 'number')) {
      ctx.out(`note: ${item.platform}: this server cannot say whether devices failed these bytes; run \`torq deploy\``)
      continue
    }
    const failed = stopped.filter((r) => (r.failedCount as number) > 0).sort((a, b) => b.seq - a.seq)[0]
    if (failed === undefined) continue
    const name = typeof failed.label === 'number' ? `v${failed.label} (${failed.id})` : failed.id
    const times = failed.failedCount === 1 ? 'once' : `${failed.failedCount} times`
    refusals.push(
      `${item.platform}: this bundle is byte for byte the one of release ${name}, which was stopped after devices failed it ${times}. Devices that failed it would run the same code again, because they remember a failure by release id. Change the code, or pass --force.`,
    )
  }
  return refusals
}

const ARROW = ' → '

/** What `--dry-run --ramp` prints: the plan, and what the console says about a ramp already running. */
async function describeRamp(
  ctx: Context,
  options: PublishOptions & { ramp: RampOptions },
  config: TorqConfig,
  channel: string,
  api: AdminApi | null,
  ramps: RampApi | null,
  built: Built[],
): Promise<void> {
  const { ramp } = options
  const dwell = ramp.dwellMinutes === undefined ? '24h' : formatDwell(ramp.dwellMinutes)
  ctx.out(`ramp: ${ramp.steps.map((s) => `${s}%`).join(ARROW)}, at least ${dwell} a step`)
  ctx.out('  caps and forecast: shown when the ramp starts')
  if (!config.console) {
    ctx.out('ramp: not checked (no console in torq.json)')
    return
  }
  if (!api || !ramps) {
    ctx.out('ramp: not checked (no admin token)')
    return
  }
  let running: RunningRamp[]
  try {
    running = await runningRamps(config, api, ramps, channel, built)
  } catch (error) {
    ctx.out(`ramp: not checked (${error instanceof Error ? error.message : String(error)})`)
    return
  }
  for (const item of built) {
    const other = running.find((r) => r.platform === item.platform)
    if (!other) {
      ctx.out(`${item.platform}: ramp: none is running for this framework id`)
      continue
    }
    const where = `${other.name} is on a ramp for this framework id on ${item.platform}/${channel} (step ${other.step} of ${other.of}, ${other.percent}%)`
    ctx.out(
      ramp.replace
        ? `${item.platform}: ramp: ${where}; --replace-ramp would end it`
        : `${item.platform}: ramp: ${where}; publishing would be refused without --replace-ramp`,
    )
  }
}

/**
 * The manifest of one built platform. `requires` holds the three lists (`reportsFrames` is for this command only); a
 * React Native release has them empty, and names its framework, and lists its assets when the bundle command wrote files.
 */
export async function releaseManifest(
  item: Pick<Built, 'releaseId' | 'platform' | 'frameworkId' | 'bytecode' | 'requires' | 'framework'> & {
    assets?: Pick<CollectedAssets, 'sha256' | 'size'> | null
  },
  fields: { keyId: string; appId: string; channel: string; createdAt: string; message?: string; critical?: boolean },
): Promise<Manifest> {
  return {
    v: 1,
    id: item.releaseId,
    keyId: fields.keyId,
    appId: fields.appId,
    platform: item.platform,
    channel: fields.channel,
    frameworkId: item.frameworkId,
    bundle: { sha256: await sha256Hex(item.bytecode), size: item.bytecode.byteLength },
    requires: { classes: item.requires.classes, images: item.requires.images, fonts: item.requires.fonts },
    ...(item.framework !== 'nitro-ui' ? { framework: item.framework } : {}),
    ...(item.assets ? { assets: { sha256: item.assets.sha256, size: item.assets.size } } : {}),
    createdAt: fields.createdAt,
    ...(fields.message ? { message: fields.message } : {}),
    ...(fields.critical ? { critical: true as const } : {}),
  }
}

/** The manifest of one built platform as the canonical text the server stores, checked and signed. */
export async function signedRelease(
  item: Parameters<typeof releaseManifest>[0],
  fields: Parameters<typeof releaseManifest>[1],
  privatePem: string,
): Promise<{ text: string; signature: string }> {
  const text = canonicalManifest(await releaseManifest(item, fields))
  parseManifest(text)
  return { text, signature: await signManifest(text, privatePem) }
}

/** The `doctor` lines of one React Native platform: the fingerprint, hermesc, the bundle command and the checks. */
function rnDoctorLines(root: string, item: Built, rn: RnPart, config: TorqConfig): string[] {
  const p = item.platform
  const { identity, build } = rn
  const lines = [
    `${p}: fingerprint ${identity.frameworkId}`,
    `${p}: engine ${identity.engine}`,
    `${p}: ${identity.sources.length} sources`,
    identity.hermesc !== null
      ? `${p}: hermesc ${identity.hermesc} (Hermes bytecode version ${identity.bytecodeVersion})`
      : `${p}: hermesc: ${identity.hermescProblem}`,
  ]
  const settings = config.bundle?.[p]
  lines.push(`${p}: bundle settings: ${settings === undefined ? 'template defaults' : JSON.stringify(settings)}`)
  if (build !== null) {
    const command = [build.command.node, ...build.command.args]
      .join(' ')
      .split(build.tmp)
      .join('<tmp>')
      .split(`${root}/`)
      .join('')
    lines.push(`${p}: bundle command: ${command}`)
    lines.push(
      build.hasClient
        ? `${p}: __torqClient: found`
        : `${p}: __torqClient: NOT FOUND. Import 'react-native-torq' in the app's entry file.`,
    )
    lines.push(
      build.rendersProvider
        ? `${p}: TorqProvider: rendered`
        : `${p}: TorqProvider: NOT FOUND. Wrap the app's root component in <TorqProvider>; without it a Release build never checks for updates.`,
    )
  }
  if (identity.installedEngine === null) lines.push(`${p}: engine check: react-native-torq is not installed here`)
  else if (identity.engineProblem === null) {
    lines.push(`${p}: engine check: ok (react-native-torq names ${identity.installedEngine})`)
  } else lines.push(`${p}: engine check: FAILED. ${identity.engineProblem}`)
  for (const problem of rn.consoleProblems) lines.push(`problem: ${problem}`)
  return lines
}

/** The Gradle line `torq init` prints; without it the Android build writes no index of the files it holds. */
async function gradleWarning(root: string): Promise<string[]> {
  let text: string
  try {
    text = await readFile(join(root, 'android/app/build.gradle'), 'utf8')
  } catch {
    // No android folder yet (a managed Expo app before prebuild): the plugin adds the line.
    return []
  }
  if (text.includes('torq-assets.gradle')) return []
  return [
    "warning: android/app/build.gradle does not apply react-native-torq's torq-assets.gradle, so an Android build holds no listed file but `.xml`, downloads every other file once from the update (about one request per file), and refuses any release that lists a file over 25 MiB. Add the lines `torq init` prints, or run `expo prebuild`.",
  ]
}

/** Whether an `Info.plist` under `ios/` turns `RCTUseAssetCatalog` on. */
async function usesAssetCatalog(root: string): Promise<boolean> {
  for await (const file of new Bun.Glob('ios/*/Info.plist').scan({ cwd: root })) {
    const text = await Bun.file(join(root, file)).text()
    if (/<key>RCTUseAssetCatalog<\/key>\s*<true\s*\/>/.test(text)) return true
  }
  return false
}

/** The `doctor` line about the server: does its schema take assets. A failure to read is a line, not an error. */
async function assetServerLines(ctx: Context, server: string, listed: Built[]): Promise<string[]> {
  try {
    const schema = schemaOf(await readHealth(ctx, server))
    if (schema >= ASSETS_SCHEMA) return [`server: takes update assets (schema ${schema})`]
    // A NitroUI release can go out without its list, so for it this is a warning that names the way out.
    const needed = listed.some((item) => item.assets !== null && item.rn !== null)
    const nitroOnly = !needed && listed.some((item) => item.assets !== null)
    const hint = nitroOnly ? ' A NitroUI release can also publish with --no-assets.' : ''
    return [
      `${needed ? 'problem' : 'warning'}: server: schema ${schema} is too old for update assets (needs ${ASSETS_SCHEMA}). Run \`torq deploy\` to upgrade it.${hint}`,
    ]
  } catch (error) {
    return [`server: update assets not checked (${error instanceof Error ? error.message : String(error)})`]
  }
}

const NO_CONSOLE_FOR_ASSETS =
  'torq.json has no console, which stores the asset list. Run `torq deploy` first, then publish again.'

/** "1 file", "3 files". */
function files(count: number): string {
  return `${count} file${count === 1 ? '' : 's'}`
}

/** What a list holds: its entries, and how many of them ship in the update rather than come from the app binary. */
function listSummary(assets: CollectedAssets): string {
  const binary = assets.list.files.filter((entry) => entry.from === 'binary').length
  const shipped = assets.list.files.length - binary
  const parts = [`${files(assets.list.files.length)}, ${sizeText(assets.totalBytes)}`]
  const shippedBytes = assets.list.files.reduce((sum, entry) => sum + (entry.from === 'update' ? entry.size : 0), 0)
  if (shipped > 0) parts.push(`${shipped} ship in the update (${sizeText(shippedBytes)})`)
  if (binary > 0) parts.push(`${binary} from the app binary`)
  return parts.join('; ')
}

const MARKER_PROBLEM: Record<Framework, string> = {
  'react-native':
    'this release ships files, and its JavaScript does not contain __torqAssets, so an app on it would not place them. Update react-native-torq.',
  'nitro-ui':
    'this release ships files, and its JavaScript does not contain __torqAssets, so an app on it would not place them. Update nitro-ui-torq to 0.5, or publish with --no-assets.',
}

/** The gate-4 and gate-5 problems of a list that ships files, before anything is uploaded or signed. */
function listProblems(item: Built & { assets: CollectedAssets }, config: TorqConfig): string[] {
  const problems = assetProblems(item.assets)
  if (!config.console) problems.push(NO_CONSOLE_FOR_ASSETS)
  if (item.assets.shipped.length > 0 && !item.requires.hasAssetsMarker) problems.push(MARKER_PROBLEM[item.framework])
  return problems
}

/**
 * The asset lines of `doctor` for both frameworks. A problem here fails `doctor` like the other setup problems: a React
 * Native one joins the platform's own problems, a NitroUI one is added to `problems`. Two NitroUI cases are warnings, as
 * `doctor` takes no `--no-assets`: a server older than assets, and an app on an SDK without `__torqAssets`.
 */
async function assetDoctorLines(
  ctx: Context,
  root: string,
  config: TorqConfig,
  built: Built[],
  options: { noAssets: boolean },
  problems: string[],
): Promise<string[]> {
  const lines: string[] = []
  for (const item of built) {
    const p = item.platform
    const build = item.rn?.build ?? null
    if (item.assets !== null) {
      lines.push(`${p}: assets: ${listSummary(item.assets)}`)
      for (const problem of listProblems(item as Built & { assets: CollectedAssets }, config)) {
        // `doctor` has no `--no-assets`, so a NitroUI app whose SDK lacks the marker is warned, as it was before 0.5.
        if (item.rn === null && problem === MARKER_PROBLEM['nitro-ui']) {
          lines.push(`${p}: warning: ${problem}`)
          continue
        }
        lines.push(`${p}: problem: ${problem}`)
        if (item.rn !== null) item.rn.problems.push(problem)
        else problems.push(problem)
      }
    } else if (build !== null) {
      lines.push(`${p}: assets: none (the bundle command wrote no files)`)
    } else if (item.rn === null) {
      lines.push(`${p}: assets: ${options.noAssets ? 'none listed (--no-assets)' : 'none (the app imports no fonts)'}`)
    }
    if (build !== null && (build.transformers.set > 0 || build.transformers.add > 1)) {
      lines.push(
        `${p}: warning: the bundle calls setCustomSourceTransformer or addCustomSourceTransformer outside react-native-torq. A transformer that answers before Torq's hides the files an update ships; the app reports "assets:resolver" when that happens.`,
      )
    }
  }
  if (built.some((item) => item.platform === 'ios' && item.rn !== null) && (await usesAssetCatalog(root))) {
    lines.push(
      'ios: note: RCTUseAssetCatalog is on, so the app holds its images in an asset catalog, not as files. A device cannot tell which listed images its build holds, so it downloads every listed png, jpg and jpeg image once from the update, which costs about one request per image, and it refuses a release that lists one over 25 MiB, which it cannot confirm.',
    )
  }
  if (config.server) {
    for (const line of await assetServerLines(ctx, config.server, built)) {
      lines.push(line)
      if (line.startsWith('problem: ')) {
        const problem = line.slice('problem: '.length)
        for (const item of built) if (item.assets !== null) item.rn?.problems.push(problem)
      }
    }
  }
  return lines
}

/** The refusals of section 7, before anything is uploaded or signed. Only a release that lists files meets them. */
async function assetGates(ctx: Context, config: TorqConfig, built: Built[]): Promise<void> {
  const listed = built.filter((item): item is Built & { assets: CollectedAssets } => item.assets !== null)
  if (listed.length === 0) return
  try {
    await requireAssetServer(ctx, config.server as string)
  } catch (error) {
    // A NitroUI release can go out without its list; a React Native one cannot.
    if (error instanceof CliError && listed.every((item) => item.framework === 'nitro-ui')) {
      throw new CliError(`${error.message} A NitroUI release can also publish with --no-assets.`)
    }
    throw error
  }
  const problems = listed.flatMap((item) => listProblems(item, config).map((problem) => `${item.platform}: ${problem}`))
  if (problems.length > 0) throw new CliError(problems.join('\n'))
}

const FILE_UPLOADS_AT_ONCE = 4
const FREE_PLAN_REQUESTS_PER_DAY = 100_000
/** The CLI warns when its lower bound passes half of what the Workers Free plan allows in a day. */
const FREE_PLAN_WARN_REQUESTS = FREE_PLAN_REQUESTS_PER_DAY / 2
/** The requests torq.md counts for every release, before its assets. */
const RELEASE_REQUESTS = 4

const isHashMismatch = (error: unknown): boolean =>
  error instanceof HttpError && error.status === 400 && error.code === 'hash_mismatch'

/** Runs `run` on each item, `limit` at a time. The first failure stops new starts and is thrown once the rest finish. */
async function inPool<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let failure: { error: unknown } | null = null
  const worker = async (): Promise<void> => {
    while (failure === null) {
      const item = items[next++]
      if (item === undefined) return
      try {
        await run(item)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failure !== null) throw (failure as { error: unknown }).error
}

/**
 * Stores what the release ships: `missing` for the files and the list, a `PUT` for each missing file (four at a time),
 * then `PUT ?kind=list`, whose 201 or 200 is the proof the list is stored. Returns the report line. Each call retries a
 * network error or a 5xx twice (`retryUpload`), and a file or the list also a 400 `hash_mismatch`.
 */
export async function uploadAssets(
  api: AssetsApi,
  item: Pick<Built, 'platform'> & { assets: CollectedAssets },
): Promise<string> {
  const { assets } = item
  try {
    const asked = [...new Set([...assets.shipped.map((file) => file.sha256), assets.sha256])]
    const missing = new Set(await retryUpload(() => api.missing(asked)))
    const sending = assets.shipped.filter((file) => missing.has(file.sha256))
    await inPool(sending, FILE_UPLOADS_AT_ONCE, async (file: ShippedFile) => {
      const bytes = await readShipped(file)
      await retryUpload(() => api.putFile(file.sha256, bytes), { retryOn: isHashMismatch })
    })
    const answer = await retryUpload(() => api.putList(assets.sha256, assets.bytes), { retryOn: isHashMismatch })
    const listStored = missing.has(assets.sha256) && answer.stored
    const sentBytes = sending.reduce((sum, file) => sum + file.size, 0)
    // Counts are entries throughout, so two keys that share bytes count twice; the sizes are bytes sent.
    const sentEntries = assets.list.files.filter((entry) => entry.from === 'update' && missing.has(entry.sha256)).length
    const sentence =
      sending.length > 0
        ? `Uploaded ${files(sentEntries)} (${sizeText(sentBytes)})${listStored ? ' and the list' : '; the list was already stored'}`
        : listStored
          ? 'Uploaded the list'
          : 'The list was already stored'
    const shippedEntries = assets.list.files.filter((entry) => entry.from === 'update').length
    const stored = shippedEntries - sentEntries
    const binary = assets.list.files.filter((entry) => entry.from === 'binary').length
    const tail = [
      ...(stored > 0 ? [`${files(stored)} already stored`] : []),
      ...(binary > 0 ? [`${files(binary)} from the app binary`] : []),
    ]
    return `${item.platform}: Assets: ${files(assets.list.files.length)}, ${sizeText(assets.totalBytes)}. ${sentence}${tail.length > 0 ? `; ${tail.join('; ')}` : ''}.`
  } catch (error) {
    throw translateAssetError(error)
  }
}

const withCommas = (n: number): string => n.toLocaleString('en-US')

/**
 * The newest release's list on a platform and channel: its hash, and the SHA-256s of its `from: "update"` entries. Null
 * when there is no release, it names no list, or the list cannot be read.
 */
async function previousList(
  ctx: Context,
  config: TorqConfig,
  api: AdminApi,
  platform: Platform,
  channel: string,
): Promise<{ sha256: string; shipped: Set<string> } | null> {
  try {
    const [previous] = await api.listReleases({ appId: config.appId, platform, channel, limit: 1 })
    const ref = previous === undefined ? undefined : parseManifest(previous.manifest).assets
    if (ref === undefined) return null
    const response = await ctx.fetch(`${config.server}/v1/bundles/${ref.sha256}`)
    if (!response.ok) return null
    const list = parseAssetList(await response.text(), { strict: false })
    return {
      sha256: ref.sha256,
      shipped: new Set(list.files.filter((entry) => entry.from === 'update').map((entry) => entry.sha256)),
    }
  } catch {
    return null
  }
}

/** Yesterday's active devices on a platform and channel: the sum of the `active` counts of the day before today (UTC). */
async function devicesYesterday(config: TorqConfig, api: AdminApi, item: Built, channel: string): Promise<number> {
  const rows = await api.insights({ appId: config.appId, platform: item.platform, channel, days: 2 })
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  return rows.filter((row) => row.event === 'active' && row.day === yesterday).reduce((sum, row) => sum + row.count, 0)
}

/**
 * What a release that ships files costs the Workers Free plan on its first day, as a lower bound (section 7): yesterday's
 * active devices, each making 4 requests for any release, 1 for the list, and 1 for each shipped file the newest release
 * of the channel did not ship. Empty at or below 50,000 requests, and when the numbers could not be read.
 */
async function freePlanWarning(
  ctx: Context,
  config: TorqConfig,
  api: AdminApi,
  item: Built & { assets: CollectedAssets },
  channel: string,
): Promise<string[]> {
  let devices: number
  try {
    devices = await devicesYesterday(config, api, item, channel)
  } catch {
    return []
  }
  const before = await previousList(ctx, config, api, item.platform, channel)
  const fresh = item.assets.shipped.filter((file) => before === null || !before.shipped.has(file.sha256)).length
  const forAssets = 1 + fresh
  const each = RELEASE_REQUESTS + forAssets
  const total = devices * each
  if (total <= FREE_PLAN_WARN_REQUESTS) return []
  const platform = item.platform === 'ios' ? 'iOS' : 'Android'
  return [
    `${withCommas(devices)} ${platform} devices were active yesterday. Each makes at least ${each} requests for this release (${RELEASE_REQUESTS} for every release, ${forAssets} for its assets): at least ${withCommas(total)} on its first day, before other apps, channels and platforms on this account. The Workers Free plan allows ${withCommas(FREE_PLAN_REQUESTS_PER_DAY)} a day; above that, devices keep their current release until 00:00 UTC. Workers Paid lifts the limit.`,
  ]
}

/** The warnings of section 7 for a release that lists files. They never stop a publish. */
async function assetWarnings(
  ctx: Context,
  config: TorqConfig,
  api: AdminApi | null,
  built: Built[],
  channel: string,
): Promise<string[]> {
  const lines: string[] = []
  for (const item of built) {
    if (item.assets === null) continue
    const withList = item as Built & { assets: CollectedAssets }
    const warnings = [...item.assets.warnings]
    if (api !== null && config.server && item.assets.shipped.length > 0) {
      warnings.push(...(await freePlanWarning(ctx, config, api, withList, channel)))
    }
    if (item.assets.shipped.length > 50) {
      warnings.push(
        `A device that has none of the shipped files makes ${RELEASE_REQUESTS + 1 + item.assets.shipped.length} requests for this release: a new install of an old store build, an iOS app with RCTUseAssetCatalog on its first release with files, or an Android build without the asset index.`,
      )
    }
    for (const warning of warnings) lines.push(`${item.platform}: warning: ${warning}`)
  }
  return lines
}

/** The `doctor` lines that belong to the project, not a platform: the setup, the first import and the settings. */
async function rnSetupLines(
  root: string,
  expo: boolean,
  built: Built[],
  config: TorqConfig,
  deps: RnBuildDeps,
): Promise<string[]> {
  const warnings: string[] = []
  if (built.some((item) => item.platform === 'ios')) warnings.push(...(await podfileLockWarning(root)))
  warnings.push(...(await setupWarnings(root, expo)))
  if (built.some((item) => item.platform === 'android')) warnings.push(...(await gradleWarning(root)))
  const entries = new Set<string>()
  for (const item of built) {
    entries.add(await deps.entry({ root, platform: item.platform, expo, settings: config.bundle?.[item.platform] }))
  }
  for (const entry of entries) warnings.push(...(await firstImportWarning(entry)))
  warnings.push(...(await bundleSettingsWarnings(root, config.bundle === undefined ? null : config)))
  return warnings.length === 0 ? ['react-native setup: ok'] : warnings
}

/** What `doctor` has without a `torq.json`: a React Native project can be checked before `torq init`. */
const NO_CONFIG: TorqConfig = {
  appId: '',
  channel: 'production',
  server: null,
  workerName: '',
  framework: 'react-native',
}

export async function runPublish(
  ctx: Context,
  options: PublishOptions,
  deps: BuildDeps,
  rnDeps: RnBuildDeps = realRnBuildDeps,
  shipDeps: ShipDoctorDeps = realShipDoctorDeps,
): Promise<number> {
  // The folders the bundle command wrote to hold the assets until the publish ends.
  const tmpDirs: string[] = []
  try {
    return await publishRun(ctx, options, deps, rnDeps, tmpDirs, shipDeps)
  } finally {
    await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  }
}

async function publishRun(
  ctx: Context,
  options: PublishOptions,
  deps: BuildDeps,
  rnDeps: RnBuildDeps,
  tmpDirs: string[],
  shipDeps: ShipDoctorDeps,
): Promise<number> {
  // A missing app is the NitroUI path's error to report, in the form each mode prints it.
  const appRoot = (() => {
    try {
      return findAppRoot(ctx.cwd)
    } catch {
      return null
    }
  })()
  const detected = appRoot === null ? null : detectFramework(appRoot)
  const isRn = detected?.framework === 'react-native'
  // Metro takes a while, so this is refused before the build, and before `--check`.
  if (isRn && options.noAssets) {
    throw new CliError('--no-assets is for NitroUI; a React Native release always lists its assets.')
  }
  if (options.check) return runCheck(ctx, options, deps, rnDeps)
  const root = findAppRoot(ctx.cwd)
  if (isRn && options.dryRun) {
    // R16: `doctor` refuses a project with another update system, as `torq init` and the plugin do.
    const other = otherUpdateSystem(root)
    if (other !== null) throw new CliError(`torq doctor: ${otherUpdateSystemMessage(other)}`)
  }
  const hasConfig = await Bun.file(torqJsonPath(root)).exists()
  const config = isRn && options.dryRun && !hasConfig ? NO_CONFIG : await readTorqConfig(root)
  const channel = options.channel ?? config.channel
  // A key that signing would refuse stops the run here, before any build or upload. With --require-check the key is read
  // only once the result fits.
  const readKey = async () => {
    const pem = await readPrivateKey(root, ctx)
    return { privatePem: pem, keyId: await keyIdOfPrivatePem(pem) }
  }
  const none = { privatePem: null, keyId: null }
  const early = options.dryRun || options.requireCheck !== undefined ? null : await readKey()
  const rn: RnSetup | null = isRn
    ? { expo: detected.expo, deps: rnDeps, bundle: true, lenient: options.dryRun, tmpDirs }
    : null
  const nitro: NitroSetup | null =
    rn === null ? { app: await readAppJson(root), nitro: await deps.resolve(root), deps } : null
  const building: FindingsOptions = {
    platform: options.platform,
    nitro,
    rn,
    sourceMap: options.sourceMap === 'paths',
    progress: ctx.out,
    note: ctx.out,
    noAssets: options.noAssets,
  }
  if (options.requireCheck !== undefined) {
    const given = { file: options.requireCheck, force: options.force }
    building.prebuilt = await requireCheck(ctx, root, config, given, building)
    if (options.platform === 'all') ctx.out('ios: not checked (a check covers Android only)')
  }
  const { privatePem, keyId } = early ?? (options.dryRun ? none : await readKey())

  let api: AdminApi | null = null
  let binaries: BinariesApi | null = null
  let ramps: RampApi | null = null
  let maps: ConsoleApi | null = null
  let assetsApi: AssetsApi | null = null
  if (config.server) {
    try {
      const token = await readCredential(root, ctx)
      api = new AdminApi(config.server, token, ctx.fetch)
      if (config.console) binaries = new BinariesApi(config.console, token, ctx.fetch)
      if (config.console) ramps = new RampApi(config.console, token, ctx.fetch)
      if (config.console) maps = new ConsoleApi(config.console, token, ctx.fetch)
      if (config.console) assetsApi = new AssetsApi(config.console, token, ctx.fetch)
    } catch (error) {
      if (!options.dryRun) throw error
    }
  } else if (!options.dryRun) {
    throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  }

  // An older server would ignore `stopped` and store a live release, so ask before building or uploading anything.
  if (options.stopped && !options.dryRun) await requireExperimentServer(ctx, config.server as string)
  // The ramp routes are the console's, and an older server would ignore the ramp: ask before building anything.
  if (options.ramp !== null && !options.dryRun) await requireRamps(ctx, config)

  const { built, answerProblems, answerNotes } = await collectFindings(root, config, api, binaries, ctx, {
    ...building,
    channel,
    mode: options.dryRun ? 'doctor' : 'publish',
    force: options.force,
  })

  if (options.dryRun) {
    // `doctor` never refuses: it shows what the guard would say.
    const guards = await guardAll(root, built, channel, true)
    for (const item of built) {
      if (item.rn !== null) for (const line of rnDoctorLines(root, item, item.rn, config)) ctx.out(line)
      for (const line of describe(
        item,
        options.critical,
        guards.get(item.platform) ?? NO_GUARD,
        channel,
        options.sourceMap,
      ))
        ctx.out(line)
      // A warning: `doctor` does not fail on it.
      for (const w of item.bytecodeWarnings) ctx.out(`${item.platform}: warning: ${bytecodeWarningText(item, w)}`)
    }
    if (built.some((item) => item.others.length > 0)) ctx.out(REACH_CHANNEL_NOTE)
    if (options.ramp !== null) {
      await describeRamp(ctx, { ...options, ramp: options.ramp }, config, channel, api, ramps, built)
    }
    // A warning, not a refusal: `doctor` never refuses.
    if (config.server && built.some((item) => item.requires.reportsFrames)) {
      const problem = await errorsServerProblem(ctx, config.server).catch(() => null)
      if (problem !== null) ctx.out(`warning: ${problem}`)
    }
    const nitroAssetProblems: string[] = []
    const assetLines = await assetDoctorLines(
      ctx,
      root,
      config,
      built,
      { noAssets: options.noAssets },
      nitroAssetProblems,
    )
    for (const line of assetLines) ctx.out(line)
    for (const line of await assetWarnings(ctx, config, api, built, channel)) ctx.out(line)
    if (rn !== null) {
      for (const line of await rnSetupLines(root, rn.expo, built, config, rn.deps)) ctx.out(line)
    } else {
      for (const line of await describePin(root)) ctx.out(line)
    }
    if (rn === null || hasConfig) for (const line of await describeSigningKey(root, ctx)) ctx.out(line)
    // Ship's checks: warnings only, and only for a project that has a credential store. `publish` never runs them.
    if (hasShipStore(root, ctx.env)) {
      const project = detectFramework(root)
      for (const line of await shipDoctorLines(ctx, root, project, shipDeps)) ctx.out(line)
    }
    if (config.signedAnswers === true && !api) {
      ctx.out('signed answers: not checked (no server or admin token)')
    } else if (config.signedAnswers === true) {
      ctx.out(answerProblems.length === 0 ? 'signed answers: ok' : 'signed answers: problems')
      for (const problem of answerProblems) ctx.out(`  ${problem}`)
      for (const note of answerNotes) ctx.out(`  note: ${note}`)
    }
    if (answerProblems.length > 0)
      throw new CliError(`${answerProblems.length} problem(s) with signed answers; see above`)
    const rnProblems = built.reduce((sum, item) => sum + (item.rn?.problems.length ?? 0), 0)
    if (rnProblems > 0) throw new CliError(`${rnProblems} problem(s) with this React Native setup; see above`)
    if (nitroAssetProblems.length > 0) {
      throw new CliError(`${nitroAssetProblems.length} problem(s) with update assets; see above`)
    }
    return 0
  }

  if (answerProblems.length > 0) {
    throw new CliError(
      `the server cannot sign answers that this app's binaries accept, so no update would reach them:\n` +
        answerProblems.map((p) => `  ${p}`).join('\n'),
    )
  }
  // Before signing, so the releaser can stop; publishing goes on (reported-bytecode.md: a warning, never a refusal).
  for (const item of built) {
    for (const w of item.bytecodeWarnings) ctx.out(`${item.platform}: warning: ${bytecodeWarningText(item, w)}`)
  }

  const unknown = built.filter((b) => b.known === 'no')
  if (unknown.length > 0 && !options.force) {
    const lines = unknown.map((b) => {
      const only = b.otherChannels.length > 0 ? ` (registered for channel ${b.otherChannels.join(' and ')} only)` : ''
      return `  ${b.platform}: ${b.frameworkId}${only}`
    })
    throw new CliError(
      `no device has reported this framework id and no build is registered for it on channel ${channel}, so no device can run the update. A store build is needed.\n${lines.join('\n')}\nIf the store build exists, register it: torq binaries register <artifact>\nUse --force to publish anyway.`,
    )
  }

  // `--force` skips the guard and runs no git command. Nothing is uploaded before every platform passes.
  const guards = options.force ? new Map<Platform, Guard>() : await guardAll(root, built, channel, true)
  const refusals = [...guards.values()].flatMap((g) => g.refusals)
  if (refusals.length > 0) throw new CliError(refusals.join('\n'))

  // `--stopped` is checked too: an experiment starts its arms from stopped releases, which then reach devices.
  if (!options.force) {
    const failedBytes = await failedBytesRefusals(ctx, config, api as AdminApi, channel, built)
    if (failedBytes.length > 0) throw new CliError(failedBytes.join('\n'))
  }

  // A running ramp for the same framework id stops the publish here, before anything is uploaded. `--replace-ramp`
  // ends it in the same request that starts the new one.
  if (options.ramp !== null) {
    const running = await runningRamps(config, api as AdminApi, ramps as RampApi, channel, built)
    if (!options.ramp.replace && running.length > 0) {
      throw new CliError(
        running
          .map(
            (r) =>
              `${r.name} is on a ramp for this framework id on ${r.platform}/${channel} (step ${r.step} of ${r.of}, ${r.percent}%). Add --replace-ramp to end it and start this one.`,
          )
          .join('\n'),
      )
    }
  }

  // Frames in an older server's `stats` would be unknown failure reasons. The refusal comes before the map upload.
  if (!options.force && built.some((item) => item.requires.reportsFrames)) {
    await refuseOldErrorsServer(ctx, config.server as string)
  }

  // A list that ships checks the server, the keys, the count and the console before anything is uploaded or signed.
  await assetGates(ctx, config, built)
  for (const line of await assetWarnings(ctx, config, api, built, channel)) ctx.out(line)

  // The maps go up before any release exists (step 8a), so `--require-source-map` can stop with nothing published.
  await storeMaps(root, ctx, options, built, maps)

  const rampFailures: string[] = []
  // Every platform's files and list are stored before the first release is created, so a failed upload leaves nothing
  // published on one platform and missing on the other.
  const signed: { item: Built; text: string; signature: string }[] = []
  for (const item of built) {
    const fields = {
      keyId: keyId as string,
      appId: config.appId,
      channel,
      createdAt: new Date().toISOString(),
      message: options.message,
      critical: options.critical,
    }
    const { text, signature } = await signedRelease(item, fields, privatePem as string)
    // The list is stored before the release that names it, so a device that is offered the release can read it.
    if (item.assets !== null)
      ctx.out(await uploadAssets(assetsApi as AssetsApi, item as Built & { assets: CollectedAssets }))
    signed.push({ item, text, signature })
  }
  for (const { item, text, signature } of signed) {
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
      if (options.critical && isUnknownManifestField(error, 'critical')) throw new CliError(TOO_OLD_FOR_CRITICAL)
      throw translateAssetError(error)
    }
    // A server older than 0.4 sends no label, so the line is the one it always was.
    const label = (created as { label?: unknown }).label
    const where = options.stopped ? `channel ${channel}, stopped` : `channel ${channel}, rollout ${options.rollout}%`
    ctx.out(
      typeof label === 'number'
        ? `Published ${item.platform} release v${label} (${item.releaseId}) on ${where}`
        : `Published ${item.platform} release ${item.releaseId} (${where})`,
    )
    if (options.ramp !== null) {
      const name = typeof label === 'number' ? `v${label}` : item.releaseId
      try {
        const answer = await (ramps as RampApi).put(item.releaseId, putBody(options.ramp))
        for (const line of putLines(answer)) ctx.out(line)
      } catch (error) {
        const why = error instanceof HttpError ? (error.detail ?? error.message) : String(error)
        const channelFlag = options.channel === undefined ? '' : ` --channel ${channel}`
        rampFailures.push(
          `Published ${item.platform} release ${name} at ${options.rollout}%, but its ramp was not set (${why}). Set it with: torq rollout ${name} --platform ${item.platform}${channelFlag} ${rampFlags(options.ramp)}`,
        )
      }
    }
    if (item.known === 'no') ctx.out('  warning: no device has reported this framework id; no device will receive it')
    for (const w of item.bytecodeWarnings) ctx.out(`  warning: ${bytecodeWarningText(item, w)}`)
    for (const note of publishNotes(item, channel, guards.get(item.platform) ?? NO_GUARD)) ctx.out(`  note: ${note}`)
  }
  // A note, never an error: it follows every "Published" line.
  for (const item of built) for (const line of reachLines(item)) ctx.out(`${item.platform}: ${line}`)
  if (built.some((item) => item.others.length > 0)) ctx.out(REACH_CHANNEL_NOTE)
  // The release is out, so this is an error after the fact: bin.ts prints it and exits 1.
  if (rampFailures.length > 0) throw new CliError(rampFailures.join('\n'))
  return 0
}
