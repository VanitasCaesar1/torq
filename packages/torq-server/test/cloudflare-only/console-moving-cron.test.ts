// The console's cron trigger in moving mode (`src/moving.ts`). `TORQ_MOVING` is a Worker variable, so the cron reads it
// from its own env; the Bun target's timer reads `ServerConfig.moving` instead, which `test-bun/server.test.ts` covers.
import { describe, expect, it } from 'vitest'
import { env, runScheduled } from '../target'

const runs = () => env.DB.prepare('SELECT COUNT(*) AS n FROM check_runs').first('n')

describe('the console’s scheduled()', () => {
  it('does nothing in moving mode: no pass, no check_runs row, no lease', async () => {
    const before = await runs()
    await runScheduled(new Date(), { TORQ_MOVING: '1' })
    expect(await runs()).toBe(before)
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM lease WHERE name = 'checks'").first('n')).toBe(0)
  })

  it('runs a pass when TORQ_MOVING is not set', async () => {
    const before = (await runs()) as number
    await runScheduled(new Date())
    expect(await runs()).toBe(before + 1)
  })
})
