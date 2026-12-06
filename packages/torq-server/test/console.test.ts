import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import worker from '../src/console'

/** Sends a request to the console Worker with the console project's bindings. */
function consoleCall(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`https://console.test${path}`, init), env)
}

describe('console Worker routes', () => {
  it('health returns ok, the version, the schema number and the checks status', async () => {
    const response = await consoleCall('/v1/health')
    expect(response.status).toBe(200)
    const schema = Math.max(...env.TEST_MIGRATIONS.map((m) => Number.parseInt(m.name, 10)))
    // No run has finished yet, so `checks.lastOk` reads as never.
    expect(await response.json()).toEqual({ ok: true, version: 'test', schema, checks: { lastOk: null, skipped: 0 } })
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

  it('reaches the device Worker through the DEVICE binding', async () => {
    const response = await (env.DEVICE as Fetcher).fetch('https://device/v1/health')
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true)
  })
})
