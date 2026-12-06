// D1 reports `meta.rows_read`; the SQLite adapter reports 0 (see `d1-sqlite.ts`), so the cost bound is checked on Cloudflare only.
import { describe, expect, it } from 'vitest'
import { queryCandidates } from '../../src/launch'
import { env } from '../target'
import { freshApp, launchBody, patchRelease, publish } from '../helpers'

describe('launch query cost (A7)', () => {
  it('reads about 21 rows for a known binary with 25 enabled releases, and few for an unknown one', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    const known = launchBody({ appId: app }) // binaryVersion 1.0.0, registered by the first publish
    const knownResult = await queryCandidates(env as never, known)
    expect(knownResult.results).toHaveLength(20)
    expect(knownResult.meta.rows_read).toBeLessThanOrEqual(23)
    const unknown = launchBody({ appId: app }, { binaryVersion: '9.9.9/9' })
    const unknownResult = await queryCandidates(env as never, unknown)
    expect(unknownResult.results).toHaveLength(0)
    expect(unknownResult.meta.rows_read).toBeLessThanOrEqual(4)
  })

  it('still reads at most 23 rows with the 5 newest releases paused, and offers none of them', async () => {
    const app = freshApp()
    for (let i = 0; i < 25; i++) await publish({ appId: app })
    const pausedIds: string[] = []
    for (let i = 0; i < 5; i++) {
      const { id } = await publish({ appId: app })
      expect((await patchRelease(id, { paused: true })).status).toBe(200)
      pausedIds.push(id)
    }
    const result = await queryCandidates(env as never, launchBody({ appId: app }))
    expect(result.results).toHaveLength(20)
    expect(result.results.filter((r) => pausedIds.includes(r.id))).toEqual([])
    expect(result.meta.rows_read).toBeLessThanOrEqual(23)
  })
})
