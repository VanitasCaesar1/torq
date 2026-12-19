import { beforeEach, describe, expect, it } from 'vitest'
import { recordErrorGroups, type ErrorReport } from '../src/error-groups'
import { limitKey } from '../src/rate-limit'
import { freshIp, freshIp6, startInFreshLimitWindow } from './helpers'
import { env } from './target'

const day = () => new Date().toISOString().slice(0, 10)
const app = 'groups-app'

interface GroupRow {
  key: string
  top: number
  sample: string
  reports: number
  failed: number
  err: number
  first_day: string
  last_day: string
}

/** A release id no other test used. */
const release = () => crypto.randomUUID()

const groupsOf = async (releaseId: string) =>
  (
    await env.DB.prepare(
      'SELECT key, top, sample, reports, failed, err, first_day, last_day FROM error_groups WHERE release_id = ? ORDER BY key',
    )
      .bind(releaseId)
      .all<GroupRow>()
  ).results

const keysOf = async (releaseId: string) => (await groupsOf(releaseId)).map((row) => row.key)

const record = (releaseId: string, reasons: string[], options: { failed?: boolean; ip?: string } = {}) =>
  recordErrorGroups(
    env as never,
    app,
    options.ip ?? freshIp(),
    reasons.map((reason): ErrorReport => [releaseId, reason, options.failed ?? false]),
  )

/** Today's `usage` counter for a release's new groups. */
async function charged(releaseId: string): Promise<number | null> {
  return (
    (await env.DB.prepare('SELECT value FROM usage WHERE day = ? AND key = ?').bind(day(), `eg:${releaseId}`).first<{
      value: number
    }>()) ?? { value: null }
  ).value
}

const setCharged = (releaseId: string, value: number) =>
  env.DB.prepare(
    'INSERT INTO usage (day, key, value) VALUES (?, ?, ?) ON CONFLICT (day, key) DO UPDATE SET value = excluded.value',
  )
    .bind(day(), `eg:${releaseId}`, value)
    .run()

/** `n` groups for a release, `reports` each, the first `lowest` of them with fewer. */
async function seedGroups(releaseId: string, count: number, reports: (index: number) => [number, string]) {
  await env.DB.batch(
    Array.from({ length: count }, (_, i) => {
      const [n, lastDay] = reports(i)
      return env.DB.prepare("INSERT INTO error_groups VALUES (?, ?, ?, ?, ?, 0, 0, '2026-01-01', ?)").bind(
        releaseId,
        `${1000 + i}`,
        1000 + i,
        `${1000 + i}`,
        n,
        lastDay,
      )
    }),
  )
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM usage WHERE key LIKE 'eg:%'"),
    env.DB.prepare("DELETE FROM settings WHERE key = 'error_daily'"),
    env.DB.prepare('DELETE FROM project_settings'),
    env.DB.prepare('DELETE FROM error_groups'),
  ])
})

describe('parsing a reason', () => {
  it('keys a group by the first 3 frames, or by the fewer an error has, and keeps the sample and the top', async () => {
    const id = release()
    await record(id, ['js_error@3217.3301.40.7.8', 'js_error@9', 'js_error@9.8', 'js_error@1.2.3'])
    expect(await groupsOf(id)).toEqual([
      { key: '1.2.3', top: 1, sample: '1.2.3', reports: 1, failed: 0, err: 0, first_day: day(), last_day: day() },
      {
        key: '3217.3301.40',
        top: 3217,
        sample: '3217.3301.40.7.8',
        reports: 1,
        failed: 0,
        err: 0,
        first_day: day(),
        last_day: day(),
      },
      { key: '9', top: 9, sample: '9', reports: 1, failed: 0, err: 0, first_day: day(), last_day: day() },
      { key: '9.8', top: 9, sample: '9.8', reports: 1, failed: 0, err: 0, first_day: day(), last_day: day() },
    ])
  })

  it('reads 0123 and 123 as one frame, in one request and across two', async () => {
    const id = release()
    await record(id, ['js_error@0123.5', 'js_error@123.5'])
    expect(await groupsOf(id)).toMatchObject([{ key: '123.5', sample: '123.5', reports: 1 }])
    await record(id, ['js_error@000123.0005'])
    expect(await groupsOf(id)).toMatchObject([{ key: '123.5', reports: 2 }])
  })

  it('drops an error with a frame of 2^31 or more, and keeps 2^31 - 1', async () => {
    const id = release()
    await record(id, ['js_error@2147483648', 'js_error@1.2147483648', 'js_error@4294967295', 'js_error@9999999999'])
    expect(await groupsOf(id)).toEqual([])
    await record(id, ['js_error@2147483647'])
    expect(await keysOf(id)).toEqual(['2147483647'])
  })

  it("reads the device's reasons: the strings errorFrames.test.ts builds, whole", async () => {
    // The same strings as `packages/nitro-ui-torq/test/errorFrames.test.ts` and `tests/vectors/error-reasons.json`.
    const id = release()
    await record(id, [
      'js_error@3930.3978.146',
      'js_error@3217.3301',
      'js_error@2147483647.2147483646.2147483645.2147483644.2147483643.2147483642.2147483641.2147483640',
    ])
    expect(await groupsOf(id)).toMatchObject([
      { key: '2147483647.2147483646.2147483645', top: 2147483647, reports: 1 },
      { key: '3217.3301', top: 3217, sample: '3217.3301', reports: 1 },
      { key: '3930.3978.146', top: 3930, sample: '3930.3978.146', reports: 1 },
    ])
    expect((await groupsOf(id))[0]?.sample).toBe(
      '2147483647.2147483646.2147483645.2147483644.2147483643.2147483642.2147483641.2147483640',
    )
  })

  it('ignores reasons that do not match the form', async () => {
    const id = release()
    await record(id, [
      'js_error',
      'js_error@',
      'js_error@1.',
      'js_error@.1',
      'js_error@1..2',
      'js_error@-1',
      'js_error@1.2.3.4.5.6.7.8.9',
      'js_error@12345678901',
      'js_error@1.2 ',
      ' js_error@1',
      'js_error@1e3',
      'Js_error@1',
    ])
    expect(await groupsOf(id)).toEqual([])
  })

  it('counts the same key twice in a request as 1 report, failed when any of them was', async () => {
    const id = release()
    await recordErrorGroups(env as never, app, freshIp(), [
      [id, 'js_error@5.6.7.1', false],
      [id, 'js_error@5.6.7.2', true],
      [id, 'js_error@5.6.7.3', false],
    ])
    expect(await groupsOf(id)).toMatchObject([{ key: '5.6.7', sample: '5.6.7.1', reports: 1, failed: 1 }])
  })

  it('puts failed keys first and uses only 5 keys', async () => {
    const id = release()
    const errors: ErrorReport[] = [
      ...[1, 2, 3, 4, 5].map((n): ErrorReport => [id, `js_error@${n}`, false]),
      [id, 'js_error@6', true],
      [id, 'js_error@7', true],
    ]
    await recordErrorGroups(env as never, app, freshIp(), errors)
    expect(await keysOf(id)).toEqual(['1', '2', '3', '6', '7'])
    expect((await groupsOf(id)).filter((row) => row.failed === 1).map((row) => row.key)).toEqual(['6', '7'])
  })

  it('counts a key once for each release', async () => {
    const [a, b] = [release(), release()]
    await recordErrorGroups(env as never, app, freshIp(), [
      [a, 'js_error@1.2', false],
      [b, 'js_error@1.2', true],
    ])
    expect(await groupsOf(a)).toMatchObject([{ reports: 1, failed: 0 }])
    expect(await groupsOf(b)).toMatchObject([{ reports: 1, failed: 1 }])
    expect(await charged(a)).toBe(1)
    expect(await charged(b)).toBe(1)
  })

  it('writes nothing, and uses none of the IP limit, for a request with nothing that parses', async () => {
    const id = release()
    const ip = freshIp()
    for (let i = 0; i < 25; i++) await record(id, ['js_error@x'], { ip })
    await record(id, ['js_error@1'], { ip })
    expect(await keysOf(id)).toEqual(['1'])
  })

  it('returns the row counts of its read and its batch, and 0 when it writes nothing', async () => {
    const id = release()
    expect((await record(id, ['js_error@bad'])).meta).toEqual({ rows_read: 0, rows_written: 0 })
    const { meta } = await record(id, ['js_error@1.2.3'])
    expect(meta.rows_written).toBeGreaterThan(0)
    expect(meta.rows_read).toBeGreaterThanOrEqual(0)
  })
})

describe('the per-IP limit', () => {
  it('writes nothing from the 21st request from one IP in a minute', async () => {
    await startInFreshLimitWindow()
    const id = release()
    const ip = freshIp()
    for (let i = 1; i <= 20; i++) await record(id, [`js_error@${i}`], { ip })
    expect(await groupsOf(id)).toHaveLength(20)
    await record(id, ['js_error@21'], { ip })
    expect(await groupsOf(id)).toHaveLength(20)
    expect(await keysOf(id)).not.toContain('21')
    // Another address is not limited.
    await record(id, ['js_error@22'])
    expect(await groupsOf(id)).toHaveLength(21)
  }, 20_000)

  it('counts two addresses of one /64 as one, and two /64s as two', async () => {
    await startInFreshLimitWindow()
    const id = release()
    const prefix = '2001:db8:0:1'
    for (let i = 1; i <= 10; i++) await record(id, [`js_error@${i}`], { ip: freshIp6(prefix) })
    for (let i = 11; i <= 20; i++) await record(id, [`js_error@${i}`], { ip: freshIp6(prefix) })
    await record(id, ['js_error@21'], { ip: freshIp6(prefix) })
    expect(await groupsOf(id)).toHaveLength(20)
    await record(id, ['js_error@22'], { ip: freshIp6('2001:db8:0:2') })
    expect(await groupsOf(id)).toHaveLength(21)
  }, 20_000)
})

describe('limitKey', () => {
  it('keys an address the way the limit counts it', () => {
    expect(limitKey('192.0.2.1')).toBe('192.0.2.1')
    expect(limitKey('::ffff:192.0.2.1')).toBe('192.0.2.1')
    expect(limitKey('::FFFF:192.0.2.1')).toBe('192.0.2.1')
    expect(limitKey('2001:db8:0:1:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:0:1::/64')
    expect(limitKey('2001:DB8:0:1::1')).toBe('2001:db8:0:1::/64')
    expect(limitKey('2001:0db8:0000:0001:0000:0000:0000:0001')).toBe('2001:db8:0:1::/64')
    expect(limitKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(limitKey('2001:db8:1:2:3::')).toBe('2001:db8:1:2::/64')
    expect(limitKey('::1')).toBe('0:0:0:0::/64')
    expect(limitKey('::')).toBe('0:0:0:0::/64')
    expect(limitKey('fe80::a:b:c:d')).toBe('fe80:0:0:0::/64')
    expect(limitKey('1:2:3:4:5:6:7::')).toBe('1:2:3:4::/64')
    expect(limitKey('unknown')).toBe('unknown')
  })

  it('keeps anything that is not an address as it is', () => {
    for (const text of [
      '',
      'not-an-ip',
      'a:b',
      '1:2:3:4:5:6:7',
      'g::1',
      '12345::1',
      '1:2:3:4:5:6:7:8:9',
      '1::2:3:4:5:6:7:8:9',
    ]) {
      expect(limitKey(text), text).toBe(text)
    }
  })
})

describe('budgets and the switch', () => {
  it('counts an existing group even when the budgets are spent', async () => {
    const id = release()
    await record(id, ['js_error@1.2.3'])
    await setCharged(id, 100)
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('error_daily', '0')").run()
    await record(id, ['js_error@1.2.3'], { failed: true })
    expect(await groupsOf(id)).toMatchObject([{ key: '1.2.3', reports: 2, failed: 1, last_day: day() }])
    // A new key is not taken, and nothing is charged.
    await record(id, ['js_error@4.5.6'])
    expect(await keysOf(id)).toEqual(['1.2.3'])
    expect(await charged(id)).toBe(100)
  })

  it('stops new groups at 100 a day for one release, while another release still gets its own', async () => {
    const [a, b] = [release(), release()]
    await setCharged(a, 99)
    await record(a, ['js_error@1', 'js_error@2', 'js_error@3'])
    // The counter is checked before the request's own charge, so the request that crosses 100 is taken whole.
    expect(await keysOf(a)).toEqual(['1', '2', '3'])
    expect(await charged(a)).toBe(102)
    await record(a, ['js_error@4'])
    expect(await keysOf(a)).toEqual(['1', '2', '3'])
    expect(await charged(a)).toBe(102)
    await record(b, ['js_error@4'])
    expect(await keysOf(b)).toEqual(['4'])
  })

  it('adds at most 5 groups once the deployment sum is 1,999, and none after that', async () => {
    const [seeded, id] = [release(), release()]
    await setCharged(seeded, 1999)
    await record(id, ['js_error@1', 'js_error@2', 'js_error@3', 'js_error@4', 'js_error@5', 'js_error@6'])
    expect(await groupsOf(id)).toHaveLength(5)
    expect(await charged(id)).toBe(5)
    await record(id, ['js_error@7'])
    expect(await keysOf(id)).toEqual(['1', '2', '3', '4', '5'])
    expect(await charged(id)).toBe(5)
  })

  it('takes the deployment budget from the error_daily setting, and 0 stops new groups', async () => {
    const id = release()
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('error_daily', '0')").run()
    await record(id, ['js_error@1'])
    expect(await groupsOf(id)).toEqual([])
    expect(await charged(id)).toBeNull()
    await env.DB.prepare("UPDATE settings SET value = '1' WHERE key = 'error_daily'").run()
    await record(id, ['js_error@1', 'js_error@2'])
    expect(await keysOf(id)).toEqual(['1', '2'])
    await record(id, ['js_error@3'])
    expect(await keysOf(id)).toEqual(['1', '2'])
  })

  it("does not count another day's charges", async () => {
    const id = release()
    await env.DB.prepare("INSERT INTO usage (day, key, value) VALUES ('2020-01-01', ?, 100)").bind(`eg:${id}`).run()
    await record(id, ['js_error@1'])
    expect(await keysOf(id)).toEqual(['1'])
    await env.DB.prepare("DELETE FROM usage WHERE day = '2020-01-01'").run()
  })

  it('does not charge the other usage keys, and the sum reads only eg: keys', async () => {
    const id = release()
    await env.DB.prepare("INSERT INTO usage (day, key, value) VALUES (?, 'reports', 100000)").bind(day()).run()
    await record(id, ['js_error@1'])
    expect(await keysOf(id)).toEqual(['1'])
    await env.DB.prepare("DELETE FROM usage WHERE key = 'reports'").run()
  })

  it('stops every write for an app whose project_settings row has error_reports = 0', async () => {
    const id = release()
    await record(id, ['js_error@1.2.3'])
    await env.DB.prepare('INSERT INTO project_settings (app_id, error_reports) VALUES (?, 0)').bind(app).run()
    await record(id, ['js_error@1.2.3', 'js_error@4.5.6'])
    expect(await groupsOf(id)).toMatchObject([{ key: '1.2.3', reports: 1 }])
    expect(await charged(id)).toBe(1)
    await env.DB.prepare('UPDATE project_settings SET error_reports = 1 WHERE app_id = ?').bind(app).run()
    await record(id, ['js_error@1.2.3', 'js_error@4.5.6'])
    expect(await groupsOf(id)).toMatchObject([
      { key: '1.2.3', reports: 2 },
      { key: '4.5.6', reports: 1 },
    ])
  })

  it('counts an app with no project_settings row, or a row for another app, as on', async () => {
    const id = release()
    await env.DB.prepare('INSERT INTO project_settings (app_id, error_reports) VALUES (?, 0)').bind('another-app').run()
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM project_settings WHERE app_id = ?')
          .bind(app)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0)
    await record(id, ['js_error@1'])
    expect(await keysOf(id)).toEqual(['1'])
  })
})

describe('a full release', () => {
  it('replaces the group with the fewest reports, which the new one inherits as err', async () => {
    const id = release()
    await seedGroups(id, 100, (i) => (i === 40 ? [2, '2026-06-01'] : [10 + i, '2026-06-01']))
    await record(id, ['js_error@7.7.7.1'], { failed: true })
    const groups = await groupsOf(id)
    expect(groups).toHaveLength(100)
    expect(groups.find((row) => row.key === '1040')).toBeUndefined()
    expect(groups.find((row) => row.key === '7.7.7')).toEqual({
      key: '7.7.7',
      top: 7,
      sample: '7.7.7.1',
      reports: 3,
      failed: 1,
      err: 2,
      first_day: day(),
      last_day: day(),
    })
    expect(await charged(id)).toBe(1)
  })

  it('takes the oldest last_day among groups with the fewest reports', async () => {
    const id = release()
    await seedGroups(id, 100, (i) => (i === 10 ? [3, '2026-05-01'] : i === 11 ? [3, '2026-04-01'] : [50, '2026-01-01']))
    await record(id, ['js_error@8'])
    const keys = await keysOf(id)
    expect(keys).toContain('8')
    expect(keys).not.toContain('1011')
    expect(keys).toContain('1010')
    expect(keys).toHaveLength(100)
  })

  it('takes two new keys in one request, each replacing the then-fewest group', async () => {
    const id = release()
    await seedGroups(id, 100, (i) => [i + 1, '2026-06-01'])
    await record(id, ['js_error@1', 'js_error@2'])
    const groups = await groupsOf(id)
    expect(groups).toHaveLength(100)
    // Groups 1000 and 1001 had 1 and 2 reports. The first new key took the 1-report group and carries 1 as its err. It
    // has 2 reports, as 1001 does, but 1001's last_day is older, so the second key took 1001.
    expect(groups.find((row) => row.key === '1')).toMatchObject({ reports: 2, err: 1 })
    expect(groups.find((row) => row.key === '2')).toMatchObject({ reports: 3, err: 2 })
    expect(groups.some((row) => row.key === '1000' || row.key === '1001')).toBe(false)
    expect(await charged(id)).toBe(2)
  })

  it('does not evict once the release has spent its budget for the day', async () => {
    const id = release()
    await seedGroups(id, 100, () => [5, '2026-06-01'])
    await setCharged(id, 100)
    await record(id, ['js_error@9'])
    expect(await keysOf(id)).not.toContain('9')
    expect(await charged(id)).toBe(100)
  })

  it('does not evict into a key that exists, and counts it as a report', async () => {
    const id = release()
    await seedGroups(id, 100, (i) => [5 + i, '2026-06-01'])
    await record(id, ['js_error@1000'])
    expect(await groupsOf(id)).toHaveLength(100)
    expect((await groupsOf(id)).find((row) => row.key === '1000')).toMatchObject({ reports: 6, err: 0 })
    expect(await charged(id)).toBeNull()
  })

  it('fills the last free slot, then evicts for the next new key of the same request', async () => {
    const id = release()
    await seedGroups(id, 99, () => [50, '2026-06-01'])
    await record(id, ['js_error@1', 'js_error@2'])
    const groups = await groupsOf(id)
    expect(groups).toHaveLength(100)
    // The first key took the free slot. A key never evicts itself, but the second one, with the fewest reports in the
    // release, replaced the first.
    expect(groups.find((row) => row.key === '2')).toMatchObject({ reports: 2, err: 1 })
    expect(groups.some((row) => row.key === '1')).toBe(false)
  })
})
