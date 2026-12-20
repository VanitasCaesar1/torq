import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  canonicalAssetList,
  canonicalManifest,
  type AssetEntry,
  generateKeyPair,
  sha256Hex,
  signManifest,
  signStatement,
  statementText,
  type EndExperimentResponse,
  formatDwell,
  type Experiment,
  type Manifest,
  type PutRampRequest,
  type Ramp,
  type RampsResponse,
  type Release,
} from 'torq-protocol'
import { buildCwd } from '../../packages/torq-cli/src/bundle/build'
import { resolveNitroUI } from '../../packages/torq-cli/src/bundle/resolve'
import { readAppJson } from '../../packages/torq-cli/src/config'
import { CLI_BIN, WORK } from './paths'
import { GIT_IDENTITY } from './scaffold'
import type { LocalServer } from './server'
import { must, run, type RunResult } from './util'

export type Platform = 'ios' | 'android'

/** One file of a release that ships files: its key in the list and its bytes. */
export interface AssetFile {
  key: string
  bytes: Uint8Array
  from?: 'update' | 'binary'
}

export interface InsightRow {
  releaseId: string
  day: string
  event: string
  reason: string
  count: number
}

/** What the harness does to the server as a developer: publish, roll out, roll back, read insights. */
/** What `torq rollout` can do: raise the percentage, or one of its flags. */
export type RolloutChange = { percent: number } | 'pause' | 'unpause' | 'stop' | 'resume'

const PATCH_FOR = {
  pause: { paused: true },
  unpause: { paused: false },
  stop: { enabled: false },
  resume: { enabled: true },
} as const

/** What a ramp's publish sets besides its steps: the dwell and the launches a step needs. */
export interface RampPlan {
  dwellMinutes: number
  minSample: number
  message?: string
}

export interface World {
  readonly mode: 'cli' | 'synthetic'
  readonly appId: string
  readonly channel: string
  readonly publicKeys: string[]
  frameworkId(platform: Platform): string
  classes(platform: Platform): string[]
  images(platform: Platform): string[]
  publish(
    platform: Platform,
    options?: { rollout?: number; message?: string; critical?: boolean; stopped?: boolean },
  ): Promise<string>
  rollbackPlain(platform: Platform): Promise<void>
  rollbackTo(platform: Platform, id: string): Promise<void>
  rollbackEmbedded(platform: Platform): Promise<void>
  rollout(id: string, change: RolloutChange): Promise<void>
  /** Publishes at the ramp's first step with the ramp set: `torq publish --ramp`, or its `PUT` in a synthetic run. */
  publishWithRamp(platform: Platform, steps: number[], plan: RampPlan): Promise<string>
  /** The release's ramp as the console holds it. */
  ramp(platform: Platform, id: string): Promise<Ramp>
  /** Resumes a held ramp: unpauses the release and starts the step again. */
  resumeRamp(id: string): Promise<void>
  /** Runs the console Worker's cron trigger once, with the clock at `at`. Throws on a server that can't. */
  runCron(at: Date): Promise<void>
  /** Starts an experiment on two or three stopped releases; returns it as the server holds it. */
  startExperiment(platform: Platform, name: string, arms: string[], percent: number): Promise<Experiment>
  /** Ends a running experiment: with a winner (a release id) or with none. */
  endExperiment(platform: Platform, experiment: Experiment, change: { winner: string } | 'none'): Promise<void>
  experiments(platform: Platform): Promise<Experiment[]>
  releases(platform: Platform): Promise<Release[]>
  insights(platform: Platform): Promise<InsightRow[]>
}

export async function adminJson<T>(server: LocalServer, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${server.url}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${server.token}` },
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} answered ${response.status}: ${text}`)
  return JSON.parse(text) as T
}

export async function bundleOf(server: LocalServer, release: Release): Promise<Uint8Array> {
  const response = await fetch(`${server.url}/v1/bundles/${release.bundleSha256}`)
  if (!response.ok) throw new Error(`bundle ${release.bundleSha256} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

abstract class HttpWorld {
  abstract readonly mode: 'cli' | 'synthetic'
  abstract readonly appId: string
  abstract readonly channel: string
  constructor(protected readonly server: LocalServer) {}

  async releases(platform: Platform): Promise<Release[]> {
    const query = new URLSearchParams({ appId: this.appId, platform, channel: this.channel, limit: '100' })
    return (await adminJson<{ releases: Release[] }>(this.server, `/v1/admin/releases?${query}`)).releases
  }

  async experiments(platform: Platform): Promise<Experiment[]> {
    const query = new URLSearchParams({ appId: this.appId, platform, channel: this.channel })
    return (await adminJson<{ experiments: Experiment[] }>(this.server, `/v1/admin/experiments?${query}`)).experiments
  }

  async insights(platform: Platform): Promise<InsightRow[]> {
    const query = new URLSearchParams({ appId: this.appId, platform, channel: this.channel, days: '90' })
    return (await adminJson<{ rows: InsightRow[] }>(this.server, `/v1/admin/insights?${query}`)).rows
  }

  async ramp(platform: Platform, id: string): Promise<Ramp> {
    const query = new URLSearchParams({ appId: this.appId, platform, channel: this.channel, releases: id })
    const found = (await adminJson<RampsResponse>(this.server, `/v1/dash/ramps?${query}`)).ramps[0]
    if (!found) throw new Error(`release ${id} has no ramp`)
    return found
  }

  async runCron(at: Date): Promise<void> {
    if (!this.server.runCron)
      throw new Error(`the ${this.server.target} target cannot run the cron trigger at a set time`)
    await this.server.runCron(at)
  }
}

/** The real `torq` binary, run as a child process in the app folder. */
export interface PublishCheckReport {
  result: 'ota' | 'store_build' | 'error'
  platforms: {
    platform: Platform
    ota: boolean
    frameworkId: string
    firstSeen: string | null
    source: 'reported' | 'registered' | null
    registeredAt: string | null
    bytecodeWarnings: {
      binaryVersion: string
      source: 'reported' | 'registered'
      version: number
      local: number
      since: string | null
    }[]
  }[]
  error: { message: string } | null
}

export class CliWorld extends HttpWorld implements World {
  readonly mode = 'cli' as const
  readonly channel = 'production'
  readonly appId: string
  readonly publicKeys: string[]
  private readonly ids = new Map<Platform, { frameworkId: string; classes: string[]; images: string[] }>()

  private constructor(
    server: LocalServer,
    readonly root: string,
    appId: string,
    publicKeys: string[],
  ) {
    super(server)
    this.appId = appId
    this.publicKeys = publicKeys
  }

  static async create(server: LocalServer, root: string): Promise<CliWorld> {
    const config = JSON.parse(await Bun.file(join(root, 'torq.json')).text()) as { appId: string }
    const keys = (await Bun.file(join(root, '.torq/public-key.txt')).text())
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const world = new CliWorld(server, root, config.appId, keys)
    await world.readDoctor()
    return world
  }

  torq(args: string[], logName?: string): Promise<RunResult> {
    return run(['bun', CLI_BIN, ...args], {
      cwd: this.root,
      env: { TORQ_ADMIN_TOKEN: this.server.token },
      log: logName,
    })
  }

  /** Runs git in the app, as the harness's own identity and without a prompt. */
  git(...args: string[]): Promise<RunResult> {
    return must(['git', ...GIT_IDENTITY, ...args], { cwd: this.root, env: { GIT_TERMINAL_PROMPT: '0' } })
  }

  /** `torq publish --check --json` for one platform: its exit code and the one object it printed. */
  async publishCheck(platform: Platform): Promise<{ code: number; stderr: string; report: PublishCheckReport }> {
    const r = await this.torq(['publish', '--check', '--json', '--platform', platform])
    return { code: r.code, stderr: r.stderr, report: JSON.parse(r.stdout) as PublishCheckReport }
  }

  /**
   * A store build of the app, as `torq binaries register` reads it: `E2E.app` in the app folder, with the `main.hbc`
   * NitroUI's own `bundleStaticFramework` writes and an XML Info.plist holding the binary version and the app's Torq
   * block. It also makes sure torq.json names the console, which `register` needs. Returns the version it reports.
   */
  async writeStoreBuild(): Promise<{ folder: string; binaryVersion: string }> {
    const binaryVersion = '9.0.0/90'
    const nitro = await resolveNitroUI(this.root)
    const app = await readAppJson(this.root)
    const out = join(WORK, 'store-build')
    await rm(out, { recursive: true, force: true })
    await mkdir(out, { recursive: true })
    const reference = join(out, 'reference.ts')
    await Bun.write(
      reference,
      `import { join } from "node:path";
       const { bundleStaticFramework } = await import(join(process.argv[2], "src/release.ts"));
       const [, , , entry, out, platform, compiler] = process.argv;
       await bundleStaticFramework(entry, join(out, "main.hbc"), join(out, "framework.c"), join(out, "assets"), platform, compiler === "true");`,
    )
    await must(
      ['bun', reference, nitro.bundlerDir, join(this.root, app.entry), out, 'ios', String(app.reactCompiler)],
      { cwd: buildCwd(this.root, app, 'ios') },
    )
    const folder = join(this.root, 'E2E.app')
    await rm(folder, { recursive: true, force: true })
    await mkdir(folder, { recursive: true })
    await cp(join(out, 'main.hbc'), join(folder, 'main.hbc'))
    const { signedAnswers } = this.nativeConfig()
    await Bun.write(
      join(folder, 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>dev.torq.e2e</string>
  <key>CFBundleShortVersionString</key>
  <string>9.0.0</string>
  <key>CFBundleVersion</key>
  <string>90</string>
  <key>Torq</key>
  <dict>
    <key>Server</key>
    <string>${this.server.url}</string>
    <key>AppId</key>
    <string>${this.appId}</string>
    <key>Channel</key>
    <string>${this.channel}</string>${signedAnswers ? '\n    <key>SignedAnswers</key>\n    <true/>' : ''}
  </dict>
</dict>
</plist>
`,
    )
    const path = join(this.root, 'torq.json')
    const config = JSON.parse(await Bun.file(path).text()) as Record<string, unknown>
    if (config.console !== this.server.consoleUrl) {
      await Bun.write(path, `${JSON.stringify({ ...config, console: this.server.consoleUrl }, null, 2)}\n`)
    }
    return { folder: 'E2E.app', binaryVersion }
  }

  /** Runs `fn` with torq.json's `server` set to `url`, then puts the file back. */
  async withServer<T>(url: string, fn: () => Promise<T>): Promise<T> {
    const path = join(this.root, 'torq.json')
    const original = await Bun.file(path).text()
    await Bun.write(path, JSON.stringify({ ...JSON.parse(original), server: url }))
    try {
      return await fn()
    } finally {
      await Bun.write(path, original)
    }
  }

  async mustTorq(args: string[]): Promise<RunResult> {
    const result = await this.torq(args)
    if (result.code !== 0)
      throw new Error(`torq ${args.join(' ')} failed (exit ${result.code}):\n${result.stderr || result.stdout}`)
    return result
  }

  /** `torq doctor` prints the framework id and requirements per platform. */
  async readDoctor(): Promise<string> {
    const out = (await this.mustTorq(['doctor'])).stdout
    for (const platform of ['ios', 'android'] as const) {
      const block = out.split(new RegExp(`^${platform}:$`, 'm'))[1]?.split(/^\w+:$/m)[0] ?? ''
      const frameworkId = /framework id: ([0-9a-f]{64})/.exec(block)?.[1]
      if (!frameworkId) throw new Error(`torq doctor printed no framework id for ${platform}:\n${out}`)
      this.ids.set(platform, {
        frameworkId,
        classes: [...block.matchAll(/^ {4}class (\S+)$/gm)].map((m) => m[1] as string),
        images: [...block.matchAll(/^ {4}image (\S+)$/gm)].map((m) => m[1] as string),
      })
    }
    return out
  }

  /** `SignedAnswers` and `MinStatementSeq` as `torq deploy` and `torq keys certify` print them: from `torq.json`, read now. */
  nativeConfig(): { signedAnswers: boolean; minStatementSeq: number } {
    const config = JSON.parse(readFileSync(join(this.root, 'torq.json'), 'utf8')) as {
      signedAnswers?: boolean
      minStatementSeq?: number
    }
    return { signedAnswers: config.signedAnswers === true, minStatementSeq: config.minStatementSeq ?? 0 }
  }

  frameworkId(platform: Platform): string {
    return this.ids.get(platform)?.frameworkId as string
  }
  classes(platform: Platform): string[] {
    return this.ids.get(platform)?.classes ?? []
  }
  images(platform: Platform): string[] {
    return this.ids.get(platform)?.images ?? []
  }

  async publish(
    platform: Platform,
    options: { rollout?: number; message?: string; critical?: boolean; stopped?: boolean } = {},
  ): Promise<string> {
    const args = ['publish', '--platform', platform]
    if (options.stopped) args.push('--stopped')
    if (options.rollout !== undefined) args.push('--rollout', String(options.rollout))
    if (options.message) args.push('--message', options.message)
    if (options.critical) args.push('--critical')
    const out = (await this.mustTorq(args)).stdout
    const id = /Published \w+ release (?:v\d+ \()?([0-9a-f-]{36})/.exec(out)?.[1]
    if (!id) throw new Error(`torq publish printed no release id:\n${out}`)
    return id
  }

  async publishWithRamp(platform: Platform, steps: number[], plan: RampPlan): Promise<string> {
    const args = ['publish', '--platform', platform, '--ramp', steps.join(',')]
    args.push('--dwell', formatDwell(plan.dwellMinutes), '--min-launches', String(plan.minSample))
    if (plan.message) args.push('--message', plan.message)
    const out = (await this.mustTorq(args)).stdout
    const id = /Published \w+ release (?:v\d+ \()?([0-9a-f-]{36})/.exec(out)?.[1]
    if (!id) throw new Error(`torq publish printed no release id:\n${out}`)
    return id
  }

  async resumeRamp(id: string): Promise<void> {
    await this.mustTorq(['rollout', id, '--resume-ramp'])
  }

  /** A release's label as `torq releases` prints it (`v13`), to name it in rollout and rollback. */
  async labelRef(platform: Platform, id: string): Promise<string> {
    const table = (await this.mustTorq(['releases', '--platform', platform, '--limit', '100'])).stdout
    const line = table.split('\n').find((l) => l.includes(id)) ?? ''
    const label = /^v(\d+)\s/.exec(line)?.[1]
    if (label === undefined) throw new Error(`torq releases printed no label for ${id}:\n${table}`)
    return `v${label}`
  }

  async rollbackPlain(platform: Platform): Promise<void> {
    await this.mustTorq(['rollback', '--platform', platform])
  }
  async rollbackTo(platform: Platform, id: string): Promise<void> {
    await this.mustTorq(['rollback', '--platform', platform, '--to', id])
  }
  async rollbackEmbedded(platform: Platform): Promise<void> {
    await this.mustTorq(['rollback', '--platform', platform, '--embedded'])
  }
  async rollout(id: string, change: RolloutChange): Promise<void> {
    const flag = typeof change === 'string' ? [`--${change}`] : ['--percent', String(change.percent)]
    await this.mustTorq(['rollout', id, ...flag])
  }
  async startExperiment(platform: Platform, name: string, arms: string[], percent: number): Promise<Experiment> {
    await this.mustTorq([
      'experiment',
      'start',
      name,
      '--platform',
      platform,
      '--arms',
      arms.join(','),
      '--percent',
      String(percent),
    ])
    const found = (await this.experiments(platform)).find((e) => e.name === name && e.state === 'running')
    if (!found) throw new Error(`experiment ${name} is not running after torq experiment start`)
    return found
  }
  async endExperiment(platform: Platform, experiment: Experiment, change: { winner: string } | 'none'): Promise<void> {
    const flag = change === 'none' ? ['--none'] : ['--winner', change.winner]
    await this.mustTorq(['experiment', 'end', experiment.name, '--platform', platform, ...flag])
  }
}

/** What a synthetic app is: NitroUI by default, or a React Native app (a fingerprint as its framework id). */
export interface SyntheticOptions {
  framework?: 'react-native'
  appId?: string
  /**
   * The release keys of a checkout made by `torq init`: releases are signed with `privatePem`, and a phone trusts
   * `publicKeys` (`<keyId>:<base64 SPKI>` lines, as `.torq/public-key.txt` holds them). Default: a generated key.
   */
  keys?: { keyId: string; privatePem: string; publicKeys: string[] }
}

/**
 * Releases signed with a generated key, bundles that only carry a Hermes header. For runs without a NitroUI app, and
 * for React Native apps, whose releases the harness cannot build.
 */
export class SyntheticWorld extends HttpWorld implements World {
  readonly mode = 'synthetic' as const
  readonly channel = 'production'
  readonly appId: string
  readonly framework: 'nitro-ui' | 'react-native'
  readonly publicKeys: string[]
  private readonly ids: Record<Platform, string> = {
    ios: randomBytes(32).toString('hex'),
    android: randomBytes(32).toString('hex'),
  }
  private lastSeq = 0

  private constructor(
    server: LocalServer,
    private readonly keys: { keyId: string; privatePem: string },
    publicKeys: string[],
    options: SyntheticOptions,
  ) {
    super(server)
    this.publicKeys = publicKeys
    this.appId = options.appId ?? 'synthetic'
    this.framework = options.framework ?? 'nitro-ui'
  }

  static async create(server: LocalServer, options: SyntheticOptions = {}): Promise<SyntheticWorld> {
    if (options.keys) return new SyntheticWorld(server, options.keys, options.keys.publicKeys, options)
    const keys = await generateKeyPair()
    return new SyntheticWorld(server, keys, [`${keys.keyId}:${keys.publicSpkiBase64}`], options)
  }

  /**
   * What `torq keys certify` does for a real app, done here with this world's release key: signs a statement for the
   * server key (a `<keyId>:<base64 SPKI>` line) and uploads it with the admin token. Returns its `seq`.
   */
  async certify(serverKeyLine: string): Promise<number> {
    const seq = Math.max(Math.floor(Date.now() / 1000), this.lastSeq + 1)
    const statement = statementText({
      appId: this.appId,
      key: serverKeyLine.slice(serverKeyLine.indexOf(':') + 1),
      seq,
      server: this.server.url,
      v: 1,
    })
    const signature = await signStatement(statement, this.keys.privatePem)
    await adminJson(this.server, `/v1/admin/server-statements/${this.appId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ statement, signature }),
    })
    this.lastSeq = seq
    return seq
  }

  frameworkId(platform: Platform): string {
    return this.ids[platform]
  }
  classes(): string[] {
    // A React Native release requires no classes or images (react-native.md, section 8).
    return this.framework === 'react-native' ? [] : ['glass.LiquidGlass']
  }
  images(): string[] {
    return []
  }

  /**
   * Publishes a release that ships files, the way `torq publish` does through the console routes: asks which hashes the
   * server lacks, uploads those files, stores the list, then creates the release with `assets` in its manifest.
   * Files with the same bytes under two keys are one upload. Returns the release id, the list's hash and each file's hash.
   */
  async publishWithAssets(
    platform: Platform,
    files: AssetFile[],
    options: { message?: string; fonts?: string[] } = {},
  ): Promise<{ id: string; listSha256: string; hashes: Record<string, string> }> {
    const entries: AssetEntry[] = []
    const bytesOf = new Map<string, Uint8Array>()
    const hashes: Record<string, string> = {}
    for (const file of files) {
      const sha256 = await sha256Hex(file.bytes)
      hashes[file.key] = sha256
      bytesOf.set(sha256, file.bytes)
      entries.push({ key: file.key, sha256, size: file.bytes.byteLength, from: file.from ?? 'update' })
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : 1))
    const list = new TextEncoder().encode(canonicalAssetList({ v: 1, files: entries }))
    const listSha256 = await sha256Hex(list)
    const { missing } = await adminJson<{ missing: string[] }>(this.server, '/v1/dash/assets/missing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: [...bytesOf.keys(), listSha256] }),
    })
    const put = (sha256: string, bytes: Uint8Array, query = '') =>
      adminJson(this.server, `/v1/dash/assets/${sha256}${query}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      })
    for (const sha256 of missing) {
      if (sha256 !== listSha256) await put(sha256, bytesOf.get(sha256) as Uint8Array)
    }
    if (missing.includes(listSha256)) await put(listSha256, list, '?kind=list')
    const id = await this.publish(platform, {
      message: options.message,
      assets: { sha256: listSha256, size: list.byteLength },
      fonts: options.fonts,
    })
    return { id, listSha256, hashes }
  }

  async publish(
    platform: Platform,
    options: {
      rollout?: number
      message?: string
      critical?: boolean
      stopped?: boolean
      assets?: { sha256: string; size: number }
      fonts?: string[]
    } = {},
  ): Promise<string> {
    const id = Bun.randomUUIDv7()
    const bundle = new Uint8Array(256)
    bundle.set([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0])
    bundle.set(randomBytes(200), 12)
    const manifest: Manifest = {
      v: 1,
      id,
      keyId: this.keys.keyId,
      appId: this.appId,
      platform,
      channel: this.channel,
      frameworkId: this.ids[platform],
      bundle: { sha256: await sha256Hex(bundle), size: bundle.byteLength },
      ...(this.framework === 'react-native' ? { framework: 'react-native' as const } : {}),
      requires: { classes: this.classes(), images: [], fonts: options.fonts ?? [] },
      ...(options.assets ? { assets: options.assets } : {}),
      createdAt: new Date().toISOString(),
      ...(options.message ? { message: options.message } : {}),
      ...(options.critical ? { critical: true as const } : {}),
    }
    const text = canonicalManifest(manifest)
    const form = new FormData()
    form.set('manifest', text)
    form.set('signature', await signManifest(text, this.keys.privatePem))
    if (options.stopped) form.set('stopped', '1')
    else form.set('rolloutPercent', String(options.rollout ?? 100))
    form.set('bundle', new Blob([bundle]), 'main.hbc')
    await adminJson(this.server, '/v1/admin/releases', { method: 'POST', body: form })
    return id
  }

  private post(body: object): Promise<unknown> {
    return adminJson(this.server, '/v1/admin/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  private target(platform: Platform) {
    return { appId: this.appId, platform, channel: this.channel }
  }
  async rollbackPlain(platform: Platform): Promise<void> {
    const newest = (await this.releases(platform)).find((r) => r.enabled)
    if (!newest) return
    // The newest release is an arm of a running experiment: end it, stopping every arm, as `torq rollback` does.
    if (typeof newest.experimentId === 'string') {
      const experiment = (await this.experiments(platform)).find((e) => e.id === newest.experimentId)
      if (experiment?.state === 'running') {
        await this.end(experiment.id, { none: true, rollback: true })
        return
      }
    }
    await this.patch(newest.id, { enabled: false })
  }
  private end(id: string, body: object): Promise<EndExperimentResponse> {
    return adminJson(this.server, `/v1/admin/experiments/${id}/end`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  async startExperiment(platform: Platform, name: string, arms: string[], percent: number): Promise<Experiment> {
    const answer = await adminJson<{ experiment: Experiment }>(this.server, '/v1/admin/experiments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...this.target(platform), name, arms, percent }),
    })
    return answer.experiment
  }
  async endExperiment(_platform: Platform, experiment: Experiment, change: { winner: string } | 'none'): Promise<void> {
    await this.end(experiment.id, change === 'none' ? { none: true } : change)
  }
  async rollbackTo(platform: Platform, id: string): Promise<void> {
    await this.post({ ...this.target(platform), to: id })
  }
  async rollbackEmbedded(platform: Platform): Promise<void> {
    await this.post(this.target(platform))
  }
  private patch(id: string, body: object): Promise<unknown> {
    return adminJson(this.server, `/v1/admin/releases/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  async rollout(id: string, change: RolloutChange): Promise<void> {
    const body = typeof change === 'object' ? { rolloutPercent: change.percent } : PATCH_FOR[change]
    await this.patch(id, body)
  }
  async publishWithRamp(platform: Platform, steps: number[], plan: RampPlan): Promise<string> {
    const id = await this.publish(platform, { rollout: steps[0] as number, message: plan.message })
    const body: PutRampRequest = { steps, dwellMinutes: plan.dwellMinutes, minSample: plan.minSample }
    await adminJson(this.server, `/v1/dash/releases/${id}/ramp`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return id
  }
  async resumeRamp(id: string): Promise<void> {
    await adminJson(this.server, `/v1/dash/releases/${id}/ramp/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  }
}
