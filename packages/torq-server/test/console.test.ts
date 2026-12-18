import { describe, expect, it } from 'vitest'
import { consoleCall, env, TARGET } from './target'
import { newServerKey } from './server-key-helpers'

describe('console Worker routes', () => {
  it('health returns ok, the version, the schema number and the checks status', async () => {
    const response = await consoleCall('/v1/health')
    expect(response.status).toBe(200)
    const schema = Math.max(...env.TEST_MIGRATIONS.map((m) => Number.parseInt(m.name, 10)))
    // No run has finished yet, so `checks.lastOk` reads as never.
    expect(await response.json()).toEqual({
      ok: true,
      version: 'test',
      schema,
      protocol: 2,
      target: TARGET,
      moving: false,
      checks: { lastOk: null, skipped: 0 },
    })
  })

  it('reports the key fields only when there is no DEVICE binding, as on Docker', async () => {
    const key = await newServerKey()
    const keys = { TORQ_SERVER_KEY_A: key.secret, TORQ_SERVER_KEY_CURRENT: 'A' as const }
    // On Cloudflare the device Worker has the keys and the console has none: a console with DEVICE reports `protocol` only.
    const bound = (await (await consoleCall('/v1/health', {}, keys)).json()) as Record<string, unknown>
    expect(bound.protocol).toBe(2)
    for (const name of [
      'serverKey',
      'serverKeySlot',
      'previousServerKeyId',
      'previousServerKeySlot',
      'serverKeyError',
    ]) {
      expect(bound).not.toHaveProperty(name)
    }
    const docker = await consoleCall('/v1/health', {}, { ...keys, DEVICE: undefined })
    expect(await docker.json()).toMatchObject({
      ok: true,
      protocol: 2,
      serverKey: `${key.keyId}:${key.spki}`,
      serverKeySlot: 'A',
      previousServerKeyId: null,
      previousServerKeySlot: null,
      checks: { lastOk: null, skipped: 0 },
    })
  })

  it('answers the wrong method and unknown API paths in the error shape', async () => {
    const wrong = await consoleCall('/v1/health', { method: 'POST' })
    expect(wrong.status).toBe(405)
    expect(((await wrong.json()) as { error: string }).error).toBe('method_not_allowed')
    // The device routes live on the other Worker.
    for (const path of ['/v1/launch', '/v1/admin/releases', '/v1/nothing']) {
      const missing = await consoleCall(path)
      expect(missing.status).toBe(404)
      expect(((await missing.json()) as { error: string }).error).toBe('not_found')
    }
  })

  it('serves the placeholder page, and the same page for a path the console routes itself', async () => {
    for (const path of ['/', '/releases/abc']) {
      const response = await consoleCall(path, { headers: { accept: 'text/html' } })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(await response.text()).toContain('Torq Console')
    }
  })

  it('never puts a secret in a response', async () => {
    const texts = [await (await consoleCall('/v1/health')).text(), await (await consoleCall('/')).text()]
    for (const text of texts) {
      expect(text).not.toContain(env.TORQ_AUTH_SECRET)
      expect(text).not.toContain(env.TORQ_ADMIN_TOKEN)
    }
  })
})

describe('console Worker bindings', () => {
  it('shares the migrated database and holds its own secrets', async () => {
    // The setup file migrates DB, including 0004's tables.
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'members'",
    ).all()
    expect(results).toHaveLength(1)
    expect(env.TORQ_AUTH_SECRET).toBe('test-auth-secret')
    expect(env.BUNDLES).toBeDefined()
  })
})
