import { canonicalManifest, sha256Hex, type LaunchEvent, type LaunchRequest, type Manifest } from 'torq-protocol'
import { call as deviceCall } from './target'

export const FRAMEWORK = 'a'.repeat(64)
export const TOKEN = 'test-token'

export function uuidv4(): string {
  return crypto.randomUUID()
}

let counter = 0
/** A UUID that satisfies the manifest's UUIDv7 rule and sorts by creation order. */
export function uuidv7(): string {
  counter += 1
  const time = Date.now().toString(16).padStart(12, '0')
  const rand = crypto.randomUUID().replace(/-/g, '')
  const seq = counter.toString(16).padStart(3, '0').slice(-3)
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${seq}-8${rand.slice(0, 3)}-${rand.slice(3, 15)}`
}

/** A fresh app id per test: the pool does not isolate storage between tests. */
export function freshApp(): string {
  return `app-${crypto.randomUUID().slice(0, 12)}`
}

/**
 * Sends a request to the Worker. A string body gets `content-type: application/json` unless the caller set a type,
 * as a real client would. FormData and binary bodies are left alone, so `postRelease()`'s multipart upload keeps its
 * boundary. A test of a wrong content type passes its own header.
 */
export function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (typeof init.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'application/json')
  return deviceCall(path, { ...init, headers })
}

export function admin(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${TOKEN}`)
  return call(path, { ...init, headers })
}

export function patchRelease(id: string, body: unknown): Promise<Response> {
  return admin(`/v1/admin/releases/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
}

export interface Target {
  appId: string
  platform?: 'ios' | 'android'
  channel?: string
  frameworkId?: string
  /** The framework of the binary or the release. Left out, it is NitroUI's. */
  framework?: 'react-native'
}

export interface PublishOptions extends Target {
  rolloutPercent?: number
  bytes?: Uint8Array
  message?: string
  critical?: true
  /** Publish with `stopped: "1"`: the release is stored with `enabled = 0`, offered to no device. */
  stopped?: true
  /** The release id, for a test that uploads something keyed by it first. A UUIDv7 is made when it is left out. */
  id?: string
  /** The manifest's `assets` reference, checked and stored as given. */
  assets?: { sha256: string; size: number }
}

const registered = new Set<string>()

/**
 * Makes the default test binary ("1.0.0") known for a target before anything is published, so
 * releases published afterwards are newer than the binary and a later `launch` is not a first launch.
 * Tests of first-launch behaviour call `launch` with a new `binaryVersion` or a fresh app instead.
 */
async function registerBinary(target: Target): Promise<void> {
  const key = [
    target.appId,
    target.platform ?? 'ios',
    target.frameworkId ?? FRAMEWORK,
    target.framework ?? '',
    '1.0.0',
  ].join('|')
  if (registered.has(key)) return
  registered.add(key)
  await call('/v1/launch', { method: 'POST', body: JSON.stringify(launchBody(target)) })
}

export async function publish(options: PublishOptions): Promise<{ id: string; sha256: string }> {
  await registerBinary(options)
  const bytes = options.bytes ?? new TextEncoder().encode(`bundle-${crypto.randomUUID()}`)
  const sha256 = await sha256Hex(bytes)
  const id = options.id ?? uuidv7()
  const manifest: Manifest = {
    v: 1,
    id,
    keyId: 'deadbeef',
    appId: options.appId,
    platform: options.platform ?? 'ios',
    channel: options.channel ?? 'production',
    frameworkId: options.frameworkId ?? FRAMEWORK,
    ...(options.framework ? { framework: options.framework } : {}),
    bundle: { sha256, size: bytes.byteLength },
    ...(options.assets ? { assets: options.assets } : {}),
    requires: { classes: [], images: [], fonts: [] },
    createdAt: new Date().toISOString(),
    ...(options.message ? { message: options.message } : {}),
    ...(options.critical ? { critical: true as const } : {}),
  }
  const response = await postRelease(canonicalManifest(manifest), 'sig', bytes, options.rolloutPercent, options.stopped)
  if (response.status !== 200) throw new Error(`publish failed: ${response.status} ${await response.text()}`)
  return { id, sha256 }
}

export function postRelease(
  manifest: string,
  signature: string,
  bytes: Uint8Array,
  rolloutPercent?: number,
  stopped?: true,
): Promise<Response> {
  const form = new FormData()
  form.set('manifest', manifest)
  form.set('signature', signature)
  form.set('bundle', new File([bytes], 'main.hbc'))
  if (rolloutPercent !== undefined) form.set('rolloutPercent', String(rolloutPercent))
  if (stopped) form.set('stopped', '1')
  return admin('/v1/admin/releases', { method: 'POST', body: form })
}

export function launchBody(target: Target, overrides: Partial<LaunchRequest> = {}): LaunchRequest {
  return {
    appId: target.appId,
    platform: target.platform ?? 'ios',
    channel: target.channel ?? 'production',
    installId: uuidv4(),
    binaryVersion: '1.0.0',
    frameworkId: target.frameworkId ?? FRAMEWORK,
    ...(target.framework ? { framework: target.framework } : {}),
    currentUpdateId: null,
    failedUpdateIds: [],
    events: [],
    ...overrides,
  }
}

let ips = 0
/** An IPv4 address no other call in this file used, so the per-IP limit on launches with error frames never links two tests. */
export function freshIp(): string {
  ips += 1
  return `198.51.${Math.floor(ips / 250) % 250}.${(ips % 250) + 1}`
}

/** An IPv6 address inside the /64 `prefix` (such as `2001:db8:0:1`), different on each call. */
export function freshIp6(prefix: string): string {
  ips += 1
  return `${prefix}::${ips.toString(16)}`
}

/**
 * Waits for the next minute when this one has under 10 seconds left. The Workers runtime's rate-limit binding counts
 * in 60-second windows aligned to the clock, so a test that fills a limit near a window's end would see the count reset
 * part way. The Bun target's limiter starts its window at the first request and never needs the wait.
 */
export async function startInFreshLimitWindow(): Promise<void> {
  const into = Date.now() % 60_000
  if (into > 50_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - into + 100))
}

/** A launch from a fresh address, so tests never share the per-IP limit. */
export async function launch(
  target: Target,
  overrides: Partial<LaunchRequest> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await call('/v1/launch', {
    method: 'POST',
    headers: { 'cf-connecting-ip': freshIp() },
    body: JSON.stringify(launchBody(target, overrides)),
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
  }
}

/** The UTC day `n` days before today, as YYYY-MM-DD, so event days stay inside the insights window. */
export function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
}

export function event(updateId: string, type: LaunchEvent['type'], day = daysAgo(0), reason?: string): LaunchEvent {
  return { id: uuidv4(), type, updateId, day, ...(reason ? { reason } : {}) }
}

export async function insightRows(target: Target, days = 90): Promise<Record<string, unknown>[]> {
  const query = new URLSearchParams({
    appId: target.appId,
    platform: target.platform ?? 'ios',
    channel: target.channel ?? 'production',
    days: String(days),
  })
  const response = await admin(`/v1/admin/insights?${query}`)
  return ((await response.json()) as { rows: Record<string, unknown>[] }).rows
}
