import { keyIdOf, validateServerStatement, type HealthResponse } from 'torq-protocol'
import { HEALTH_WAIT } from '../src/health'
import { serverKeyPubOfSecret, type ServerKeyPub } from '../src/keys'
import type { RunResult, WranglerRunner } from '../src/commands/deploy'

// A fake deployment for the key tests: the device Worker's secrets, the statements it holds, and the answers that
// `/v1/health` and the statement routes give from them. The CLI asks health, so no test writes the answer by hand.

HEALTH_WAIT.timeoutMs = 40
HEALTH_WAIT.intervalMs = 5

export interface StoredStatement {
  appId: string
  seq: number
  keyId: string
  statement: string
  signature: string
  uploadedAt: string
}

export interface Cloud {
  /** The device Worker's secrets, name to value. Only the key slots have a real value. */
  device: Map<string, string>
  statements: Map<string, StoredStatement>
  /** `METHOD path` of every request the CLI sent to the fake server. */
  requests: string[]
  /** The tokens the statement routes were called with. */
  tokens: string[]
  /** Every statement upload, accepted or not. */
  uploads: { appId: string; statement: string; signature: string }[]
}

export const newCloud = (): Cloud => ({
  device: new Map(),
  statements: new Map(),
  requests: [],
  tokens: [],
  uploads: [],
})

const value = (cloud: Cloud, name: string): string => cloud.device.get(name) ?? ''

/** The key fields of health for the device Worker's secrets (protocol-v2.md, "Server", "Health"). */
export async function healthFields(cloud: Cloud): Promise<Partial<HealthResponse>> {
  const keys: Record<'A' | 'B', ServerKeyPub | null> = { A: null, B: null }
  const errors: string[] = []
  for (const slot of ['A', 'B'] as const) {
    const secret = value(cloud, `TORQ_SERVER_KEY_${slot}`)
    if (secret === '') continue
    keys[slot] = await serverKeyPubOfSecret(secret)
    if (!keys[slot]) errors.push(`TORQ_SERVER_KEY_${slot} is not a base64 PKCS #8 P-256 key`)
  }
  const named = value(cloud, 'TORQ_SERVER_KEY_CURRENT')
  const slot = named === 'A' || named === 'B' ? named : null
  const current = slot ? keys[slot] : null
  const previous = slot ? keys[slot === 'A' ? 'B' : 'A'] : null
  return {
    serverKey: current ? current.line : null,
    serverKeySlot: current ? (slot as 'A' | 'B') : null,
    previousServerKeyId: previous?.keyId ?? null,
    previousServerKeySlot: previous ? (slot === 'A' ? 'B' : 'A') : null,
    ...(errors.length > 0 ? { serverKeyError: errors.join('; ') } : {}),
  }
}

export interface CloudFetchOptions {
  /** The health body without key fields. Default: a v2 server. A function may return any response. */
  health?: (url: string) => Response | Promise<Response>
  /** A server older than protocol v2: no `protocol`, no key fields, and no statement routes. */
  v1?: boolean
  /** A server that lists statements without `signerKeyId`, as one made before it was added does. */
  noSignerKeyId?: boolean
}

/** A `fetch` that answers as the deployment in `cloud` does. */
export function cloudFetch(cloud: Cloud, options: CloudFetchOptions = {}): typeof fetch {
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = init?.method ?? 'GET'
    cloud.requests.push(`${method} ${url.pathname}`)
    if (url.pathname === '/v1/health') {
      if (options.health) {
        const base = await options.health(url.href)
        if (!base.ok) return base
        const text = await base.text()
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          return new Response(text, { status: base.status })
        }
        if (options.v1 === true) return Response.json(body)
        return Response.json({ protocol: 2, ...(body as object), ...(await healthFields(cloud)) })
      }
      const base = { ok: true, version: 'x', schema: 2 }
      if (options.v1 === true) return Response.json(base)
      return Response.json({ ...base, protocol: 2, ...(await healthFields(cloud)) })
    }
    if (options.v1 === true || !url.pathname.startsWith('/v1/admin/server-statements')) {
      return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
    }
    const headers = new Headers(init?.headers)
    const token = headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    cloud.tokens.push(token)
    if (method === 'GET') {
      const statements = [...cloud.statements.values()].map(({ appId, seq, keyId, signature, uploadedAt }) => ({
        appId,
        seq,
        keyId,
        ...(options.noSignerKeyId === true ? {} : { signerKeyId: signature.split('.')[0] }),
        uploadedAt,
      }))
      return Response.json({ statements })
    }
    const appId = decodeURIComponent(url.pathname.split('/').pop() as string)
    const { statement, signature } = JSON.parse(String(init?.body)) as { statement: string; signature: string }
    cloud.uploads.push({ appId, statement, signature })
    const parsed = validateServerStatement(statement)
    const keyId = await keyIdOf(Uint8Array.from(atob(parsed.key), (char) => char.charCodeAt(0)))
    const conflict = (message: string) => Response.json({ error: 'conflict', message }, { status: 409 })
    const current = (await healthFields(cloud)).serverKey?.split(':')[0]
    if (keyId !== current) return conflict('statement names a key other than the current one')
    const stored = cloud.statements.get(appId)
    if (stored && (parsed.seq < stored.seq || (parsed.seq === stored.seq && statement !== stored.statement))) {
      return conflict('statement seq is lower than the stored one, or equal with different text')
    }
    cloud.statements.set(appId, {
      appId,
      seq: parsed.seq,
      keyId,
      statement,
      signature,
      uploadedAt: new Date().toISOString(),
    })
    return Response.json({ appId, seq: parsed.seq, keyId })
  }
  return handler as typeof fetch
}

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

/** A fake wrangler for the device Worker's secrets only: `secret list`, `secret put` and `secret delete`. */
export function secretWrangler(
  cloud: Cloud,
  calls: { args: string[]; stdin?: string; cwd: string }[] = [],
): WranglerRunner {
  return async (args, { cwd, stdin }) => {
    calls.push({ args, stdin, cwd })
    if (args[0] !== 'secret') return ok()
    if (args[1] === 'list') {
      return ok(JSON.stringify([...cloud.device.keys()].map((name) => ({ name, type: 'secret_text' }))))
    }
    const name = args[2] as string
    if (args[1] === 'put') cloud.device.set(name, (stdin ?? '').trim())
    if (args[1] === 'delete') cloud.device.delete(name)
    return ok()
  }
}
