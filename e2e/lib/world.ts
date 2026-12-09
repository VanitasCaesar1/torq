import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalManifest,
  generateKeyPair,
  sha256Hex,
  signManifest,
  signStatement,
  statementText,
  type Manifest,
  type Release,
} from 'torq-protocol'
import { CLI_BIN } from './paths'
import type { LocalServer } from './server'
import { run, type RunResult } from './util'

export type Platform = 'ios' | 'android'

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

export interface World {
  readonly mode: 'cli' | 'synthetic'
  readonly appId: string
  readonly channel: string
  readonly publicKeys: string[]
  frameworkId(platform: Platform): string
  classes(platform: Platform): string[]
  images(platform: Platform): string[]
  publish(platform: Platform, options?: { rollout?: number; message?: string; critical?: boolean }): Promise<string>
  rollbackPlain(platform: Platform): Promise<void>
  rollbackTo(platform: Platform, id: string): Promise<void>
  rollbackEmbedded(platform: Platform): Promise<void>
  rollout(id: string, change: RolloutChange): Promise<void>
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

export function hermesVersionOf(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true)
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

  async insights(platform: Platform): Promise<InsightRow[]> {
    const query = new URLSearchParams({ appId: this.appId, platform, channel: this.channel, days: '90' })
    return (await adminJson<{ rows: InsightRow[] }>(this.server, `/v1/admin/insights?${query}`)).rows
  }
}

/** The real `torq` binary, run as a child process in the app folder. */
export interface PublishCheckReport {
  result: 'ota' | 'store_build' | 'error'
  platforms: { platform: Platform; ota: boolean; frameworkId: string; firstSeen: string | null }[]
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

  /** `torq publish --check --json` for one platform: its exit code and the one object it printed. */
  async publishCheck(platform: Platform): Promise<{ code: number; stderr: string; report: PublishCheckReport }> {
    const r = await this.torq(['publish', '--check', '--json', '--platform', platform])
    return { code: r.code, stderr: r.stderr, report: JSON.parse(r.stdout) as PublishCheckReport }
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
    options: { rollout?: number; message?: string; critical?: boolean } = {},
  ): Promise<string> {
    const args = ['publish', '--platform', platform]
    if (options.rollout !== undefined) args.push('--rollout', String(options.rollout))
    if (options.message) args.push('--message', options.message)
    if (options.critical) args.push('--critical')
    const out = (await this.mustTorq(args)).stdout
    const id = /Published \w+ release (?:v\d+ \()?([0-9a-f-]{36})/.exec(out)?.[1]
    if (!id) throw new Error(`torq publish printed no release id:\n${out}`)
    return id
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
}

/** Releases signed with a generated key, bundles that only carry a Hermes header. For runs without a NitroUI app. */
export class SyntheticWorld extends HttpWorld implements World {
  readonly mode = 'synthetic' as const
  readonly channel = 'production'
  readonly appId = 'synthetic'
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
  ) {
    super(server)
    this.publicKeys = publicKeys
  }

  static async create(server: LocalServer): Promise<SyntheticWorld> {
    const keys = await generateKeyPair()
    return new SyntheticWorld(server, keys, [`${keys.keyId}:${keys.publicSpkiBase64}`])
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
    return ['glass.LiquidGlass']
  }
  images(): string[] {
    return []
  }

  async publish(
    platform: Platform,
    options: { rollout?: number; message?: string; critical?: boolean } = {},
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
      requires: { classes: this.classes(), images: [], fonts: [] },
      createdAt: new Date().toISOString(),
      ...(options.message ? { message: options.message } : {}),
      ...(options.critical ? { critical: true as const } : {}),
    }
    const text = canonicalManifest(manifest)
    const form = new FormData()
    form.set('manifest', text)
    form.set('signature', await signManifest(text, this.keys.privatePem))
    form.set('rolloutPercent', String(options.rollout ?? 100))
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
    if (newest) await this.patch(newest.id, { enabled: false })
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
}
