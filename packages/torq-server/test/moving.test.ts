// Moving mode (`src/moving.ts`), device Worker: it serves health and bundles and answers everything else 503 `moving`.
// The console Worker's side is in `console-moving.test.ts`, which the console project runs.
// `TORQ_MOVING` is passed per call, so the same test runs on Workers and on Bun, and no other test sees the variable.
import { describe, expect, it } from 'vitest'
import { admin, call as plainCall, freshApp, launchBody, publish } from './helpers'
import { call, TARGET } from './target'

const MOVING = { TORQ_MOVING: '1' } as const
const REFUSED = { error: 'moving', message: 'This server is moving to Docker; try again after cut-over' }

async function expectMoving(response: Response): Promise<void> {
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual(REFUSED)
}

describe('health', () => {
  it('reports moving: false and where the server runs when it is not moving', async () => {
    const device = (await (await call('/v1/health')).json()) as Record<string, unknown>
    expect(device).toMatchObject({ ok: true, target: TARGET, moving: false })
  })

  it('reports moving: true, and keeps the key fields', async () => {
    const device = (await (await call('/v1/health', {}, MOVING)).json()) as Record<string, unknown>
    expect(device).toMatchObject({ ok: true, moving: true, target: TARGET })
    expect(device).toHaveProperty('serverKey')
  })

  it('reports target docker when TORQ_TARGET is set, cloudflare when it is not', async () => {
    const docker = (await (await call('/v1/health', {}, { TORQ_TARGET: 'docker' })).json()) as { target: string }
    expect(docker.target).toBe('docker')
    const cloudflare = (await (await call('/v1/health', {}, { TORQ_TARGET: undefined })).json()) as { target: string }
    expect(cloudflare.target).toBe('cloudflare')
  })

  it('counts only the exact value 1 as moving', async () => {
    const other = (await (await call('/v1/health', {}, { TORQ_MOVING: '0' as never })).json()) as { moving: boolean }
    expect(other.moving).toBe(false)
  })
})

describe('the device Worker in moving mode', () => {
  it('serves a bundle', async () => {
    const { sha256 } = await publish({ appId: freshApp() })
    const response = await call(`/v1/bundles/${sha256}`, {}, MOVING)
    expect(response.status).toBe(200)
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
  })

  it('answers a launch with 503 moving', async () => {
    const response = await call(
      '/v1/launch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(launchBody({ appId: freshApp() })),
      },
      MOVING,
    )
    await expectMoving(response)
  })

  it('answers a publish, with or without a token, with 503 moving', async () => {
    const form = new FormData()
    form.set('manifest', '{}')
    await expectMoving(await call('/v1/admin/releases', { method: 'POST', body: form }, MOVING))
    await expectMoving(
      await call(
        '/v1/admin/releases',
        { method: 'POST', headers: { authorization: 'Bearer test-token' }, body: form },
        MOVING,
      ),
    )
  })

  it('answers a read, a patch and a rollback on the admin routes with 503 moving', async () => {
    const headers = { authorization: 'Bearer test-token' }
    await expectMoving(await call('/v1/admin/releases', { headers }, MOVING))
    await expectMoving(await call('/v1/admin/releases/x', { method: 'PATCH', headers, body: '{}' }, MOVING))
    await expectMoving(await call('/v1/admin/rollback', { method: 'POST', headers, body: '{}' }, MOVING))
    await expectMoving(await call('/v1/admin/server-statements', { headers }, MOVING))
  })

  it('answers feedback and replies with 503 moving', async () => {
    await expectMoving(await call('/v1/feedback', { method: 'POST', body: new FormData() }, MOVING))
    await expectMoving(await call('/v1/feedback/replies', {}, MOVING))
  })

  it('answers a route that does not exist, and a bundle with another method, with 503 moving', async () => {
    await expectMoving(await call('/v1/nothing', {}, MOVING))
    await expectMoving(await call('/v1/bundles/abc', { method: 'POST' }, MOVING))
    await expectMoving(await call('/v1/health', { method: 'POST' }, MOVING))
  })

  it('serves everything again when TORQ_MOVING is not set', async () => {
    const app = freshApp()
    expect((await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production`)).status).toBe(200)
    expect((await plainCall('/v1/nothing')).status).toBe(404)
  })
})
