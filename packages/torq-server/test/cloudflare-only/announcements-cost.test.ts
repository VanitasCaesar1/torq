// D1 reports `meta.rows_read`; the SQLite adapter reports 0 (see `d1-sqlite.ts`), so the cost bound is checked on Cloudflare only.
import { describe, expect, it } from 'vitest'
import { queryAnnouncements } from '../../src/announcements'
import { at, announce } from '../announcement-helpers'
import { freshApp } from '../helpers'
import { env } from '../target'

describe('the announcements read cost', () => {
  it('reads current announcements only: 100 ended ones add nothing', async () => {
    const quiet = freshApp()
    const busy = freshApp()
    for (const appId of [quiet, busy]) {
      await announce({ appId, title: 'one', startsAt: at(-20) })
      await announce({ appId, title: 'two', startsAt: at(-10) })
    }
    for (let i = 0; i < 100; i++)
      await announce({ appId: busy, title: `old ${i}`, startsAt: at(-5000 - i), endsAt: at(-60 - i) })
    const without = await queryAnnouncements(env as never, quiet, new Date())
    const withEnded = await queryAnnouncements(env as never, busy, new Date())
    expect(withEnded.results.map((r) => r.title)).toEqual(['two', 'one'])
    // The scan reads one index entry past the app's range to see it has ended, and what sits there depends on the random
    // app ids, so the two can differ by one. 100 ended announcements would add 100 or more.
    expect(withEnded.meta.rows_read).toBeLessThanOrEqual(without.meta.rows_read + 1)
    // An index entry and a row for each of the two, and nothing else.
    expect(withEnded.meta.rows_read).toBeLessThanOrEqual(6)
    // An app with only ended announcements reads next to nothing.
    const onlyEnded = freshApp()
    for (let i = 0; i < 100; i++) await announce({ appId: onlyEnded, startsAt: at(-5000 - i), endsAt: at(-60 - i) })
    const none = await queryAnnouncements(env as never, onlyEnded, new Date())
    expect(none.results).toEqual([])
    expect(none.meta.rows_read).toBeLessThanOrEqual(2)
  })
})
