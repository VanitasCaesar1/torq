import type { RegisterBinaryRequest } from 'torq-protocol'
import { env } from './target'
import { adminHeaders, consoleCall } from './console-helpers'
import { FRAMEWORK } from './helpers'

/** A register request for `appId`, with the facts `torq binaries register` would send for a NitroUI build. */
export function registerBody(appId: string, overrides: Partial<RegisterBinaryRequest> = {}): RegisterBinaryRequest {
  return {
    appId,
    platform: 'ios',
    frameworkId: FRAMEWORK,
    binaryVersion: '2.0.0/7',
    framework: 'nitro-ui',
    engine: 'nitro-ui@0.3.0',
    bytecodeVersion: 96,
    bundleSha256: 'b'.repeat(64),
    signedAnswers: false,
    channel: 'production',
    commit: null,
    ...overrides,
  }
}

/** `POST /v1/dash/binaries` with the admin token, or with `headers` of another credential. */
export function register(body: unknown, headers: Record<string, string> = adminHeaders): Promise<Response> {
  return consoleCall('/v1/dash/binaries', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** `DELETE /v1/dash/binaries` for the build `register(registerBody(appId, overrides))` records. */
export function unregister(
  appId: string,
  overrides: Partial<RegisterBinaryRequest> = {},
  headers: Record<string, string> = adminHeaders,
): Promise<Response> {
  const body = registerBody(appId, overrides)
  const query = new URLSearchParams({
    appId,
    platform: body.platform,
    frameworkId: body.frameworkId,
    binaryVersion: body.binaryVersion,
  })
  return consoleCall(`/v1/dash/binaries?${query}`, { method: 'DELETE', headers })
}

/** Every column of a build's row, or null. */
export function binaryRow(
  appId: string,
  binaryVersion = '2.0.0/7',
  frameworkId = FRAMEWORK,
): Promise<Record<string, unknown> | null> {
  return env.DB.prepare('SELECT * FROM binaries WHERE app_id = ? AND binary_version = ? AND framework_id = ?')
    .bind(appId, binaryVersion, frameworkId)
    .first<Record<string, unknown>>()
}

/** The newest release `seq` in the database, which is the floor a registration takes. */
export async function newestSeq(): Promise<number> {
  return (await env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM releases').first<number>('seq')) ?? 0
}
