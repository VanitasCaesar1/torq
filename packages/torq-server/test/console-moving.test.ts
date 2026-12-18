// Moving mode (`src/moving.ts`), console Worker: it serves health only and answers every other API route 503 `moving`.
// The device Worker's side is in `moving.test.ts`. `TORQ_MOVING` is passed per call, so the same tests run on Workers and
// on Bun, and no other test sees the variable.
import { describe, expect, it } from 'vitest'
import { consoleCall, TARGET } from './target'

const MOVING = { TORQ_MOVING: '1' } as const
const REFUSED = { error: 'moving', message: 'This server is moving to Docker; try again after cut-over' }

async function expectMoving(response: Response): Promise<void> {
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual(REFUSED)
}

describe('the console Worker in moving mode', () => {
  it('reports moving: true and where the server runs in its health', async () => {
    const response = await consoleCall('/v1/health', {}, MOVING)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, moving: true, target: TARGET })
  })

  it('answers sign-in and the dashboard API with 503 moving', async () => {
    await expectMoving(await consoleCall('/v1/auth/sign-in/options', { method: 'POST', body: '{}' }, MOVING))
    await expectMoving(await consoleCall('/v1/dash/me', {}, MOVING))
    await expectMoving(await consoleCall('/v1/admin/releases', {}, MOVING))
  })

  it('answers a write to health, and a route that does not exist, with 503 moving', async () => {
    await expectMoving(await consoleCall('/v1/health', { method: 'POST' }, MOVING))
    await expectMoving(await consoleCall('/v1/nothing', {}, MOVING))
  })

  it('has no bundles route, so a bundle request is refused too', async () => {
    await expectMoving(await consoleCall('/v1/bundles/abc', {}, MOVING))
  })

  it('answers a refusal with the security headers and no caching', async () => {
    const response = await consoleCall('/v1/dash/me', {}, MOVING)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('still loads its static files, which the assets layer serves without the API', async () => {
    const response = await consoleCall('/', {}, MOVING)
    expect(response.status).toBe(200)
  })

  it('serves the dashboard API again when TORQ_MOVING is not set', async () => {
    expect((await consoleCall('/v1/dash/me')).status).toBe(401)
  })
})
