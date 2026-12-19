import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { adminHeaders, browserCall, Client, clearAccounts, consoleCall, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'

async function rows<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results
}

const stored = async () =>
  Object.fromEntries(
    (await rows<{ key: string; value: string }>('SELECT key, value FROM settings')).map((r) => [r.key, r.value]),
  )

async function changes() {
  return (
    await rows<{ actor: string; target: string | null; detail: string }>(
      "SELECT actor, target, detail FROM audit WHERE action = 'settings.changed' ORDER BY id",
    )
  ).map((row) => ({ ...row, detail: JSON.parse(row.detail) }))
}

const get = (owner: SeededMember) => browserCall('/v1/dash/settings', { method: 'GET', cookie: owner.cookie })
const patch = (owner: SeededMember, body: unknown) =>
  browserCall('/v1/dash/settings', { method: 'PATCH', body, cookie: owner.cookie })

beforeEach(async () => {
  await clearAccounts()
  await env.DB.batch([env.DB.prepare('DELETE FROM settings'), env.DB.prepare('DELETE FROM audit')])
})

describe('settings routes: who may use them', () => {
  it('belong to owners with a session: viewer, releaser and the admin token get 403, nobody 401', async () => {
    for (const method of ['GET', 'PATCH']) {
      for (const role of ['viewer', 'releaser'] as const) {
        const member = await seedMember(role)
        const response = await browserCall('/v1/dash/settings', {
          method,
          body: method === 'GET' ? undefined : { name: 'X' },
          cookie: member.cookie,
        })
        expect(response.status, `${role} ${method}`).toBe(403)
      }
      const admin = await consoleCall('/v1/dash/settings', {
        method,
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify({ name: 'X' }),
      })
      expect(admin.status, `admin ${method}`).toBe(403)
      expect((await browserCall('/v1/dash/settings', { method })).status, `nobody ${method}`).toBe(401)
    }
    expect(await stored()).toEqual({})
    expect(await changes()).toEqual([])
  })
})

describe('GET /v1/dash/settings', () => {
  it('answers with the defaults when nothing is stored: the host as the name, 180 days, 500 reports, 200 MB', async () => {
    const owner = await seedMember('owner')
    const response = await get(owner)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      name: 'console.test',
      retentionDays: 180,
      emailFrom: null,
      feedbackDailyReports: 500,
      feedbackDailyBytes: 209_715_200,
      errorDaily: 2000,
      launchNewBinaries: 1000,
      launchNewEmbeddedRows: 5000,
    })
    expect(await stored()).toEqual({})
  })

  it('answers with what is stored', async () => {
    const owner = await seedMember('owner')
    await env.DB.batch(
      Object.entries({
        name: 'Field apps',
        retention_days: '30',
        email_from: 'Torq <torq@example.com>',
        feedback_daily_reports: '40',
        feedback_daily_bytes: '1000',
      }).map(([key, value]) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').bind(key, value)),
    )
    expect(await (await get(owner)).json()).toEqual({
      name: 'Field apps',
      retentionDays: 30,
      emailFrom: 'Torq <torq@example.com>',
      feedbackDailyReports: 40,
      feedbackDailyBytes: 1000,
      errorDaily: 2000,
      launchNewBinaries: 1000,
      launchNewEmbeddedRows: 5000,
    })
  })
})

describe('PATCH /v1/dash/settings', () => {
  it('changes only the keys sent, and writes settings.changed with them', async () => {
    const owner = await seedMember('owner')
    await patch(owner, { retentionDays: 90 })
    const response = await patch(owner, { name: '  Field apps  ' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ name: 'Field apps', retentionDays: 90, feedbackDailyReports: 500 })
    // Only the keys that were sent are stored: the rest keep their defaults, which live in code.
    expect(await stored()).toEqual({ name: 'Field apps', retention_days: '90' })
    expect(await changes()).toEqual([
      { actor: `user:${owner.userId}`, target: null, detail: { keys: ['retentionDays'] } },
      { actor: `user:${owner.userId}`, target: null, detail: { keys: ['name'] } },
    ])
  })

  it('takes any subset, and logs one row with the keys that really changed', async () => {
    const owner = await seedMember('owner')
    await patch(owner, { retentionDays: 90 })
    const response = await patch(owner, {
      name: 'A',
      retentionDays: 90,
      emailFrom: 'torq@example.com',
      feedbackDailyReports: 10,
      feedbackDailyBytes: 20,
    })
    expect(response.status).toBe(200)
    expect(await stored()).toEqual({
      name: 'A',
      retention_days: '90',
      email_from: 'torq@example.com',
      feedback_daily_reports: '10',
      feedback_daily_bytes: '20',
    })
    const last = (await changes()).at(-1)
    // retentionDays was sent with the value it already had, so it isn't a change.
    expect(last?.detail).toEqual({ keys: ['name', 'emailFrom', 'feedbackDailyReports', 'feedbackDailyBytes'] })
  })

  it('writes nothing for a request that changes nothing', async () => {
    const owner = await seedMember('owner')
    await patch(owner, { name: 'A', emailFrom: 'torq@example.com' })
    const before = await changes()
    for (const body of [
      {},
      { name: 'A' },
      { name: ' A ' },
      { emailFrom: 'torq@example.com' },
      { retentionDays: 180 },
    ]) {
      const response = await patch(owner, body)
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(await response.json()).toMatchObject({ name: 'A', retentionDays: 180 })
    }
    expect(await changes()).toEqual(before)
    expect(await stored()).toEqual({ name: 'A', email_from: 'torq@example.com' })
  })

  it('clears emailFrom with null, and null on an unset one is no change', async () => {
    const owner = await seedMember('owner')
    expect((await patch(owner, { emailFrom: null })).status).toBe(200)
    expect(await changes()).toEqual([])
    await patch(owner, { emailFrom: 'torq@example.com' })
    const response = await patch(owner, { emailFrom: null })
    expect(((await response.json()) as { emailFrom: null }).emailFrom).toBeNull()
    expect(await stored()).toEqual({})
    expect((await changes()).at(-1)?.detail).toEqual({ keys: ['emailFrom'] })
  })

  it('is what /v1/dash/me and the next passkey ceremony call the deployment', async () => {
    const owner = await seedMember('owner')
    await patch(owner, { name: 'Field apps' })
    const me = await browserCall('/v1/dash/me', { method: 'GET', cookie: owner.cookie })
    expect(((await me.json()) as { deployment: { name: string } }).deployment.name).toBe('Field apps')
    const invite = await browserCall('/v1/dash/invites', { body: { role: 'viewer' }, cookie: owner.cookie })
    const token = ((await invite.json()) as { url: string }).url.split('/').pop()
    const options = await new Client().call('/v1/auth/invite/options', { body: { token } })
    expect(options.body.rp.name).toBe('Torq Field apps')
  })

  it('refuses a bad value with 400 invalid_request, and writes nothing, not even the good keys sent with it', async () => {
    const owner = await seedMember('owner')
    const bad: unknown[] = [
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(61) },
      { name: 5 },
      { name: null },
      { retentionDays: 0 },
      { retentionDays: -1 },
      { retentionDays: 1.5 },
      { retentionDays: '30' },
      { retentionDays: 1e300 },
      { feedbackDailyReports: 0 },
      { feedbackDailyBytes: null },
      { emailFrom: '' },
      { emailFrom: 'nobody' },
      { emailFrom: 'a@b\nBcc: x@y' },
      // It is the `from` of a request to Resend, so it is one address, or one name and one address.
      { emailFrom: 'torq@localhost' },
      { emailFrom: 'a@b.co, c@d.co' },
      { emailFrom: 'Torq <a@b.co>, c@d.co' },
      { emailFrom: 'Torq <a@b.co> <c@d.co>' },
      { emailFrom: '<a@b.co>' },
      { emailFrom: 'Torq\n<a@b.co>' },
      { emailFrom: 7 },
      { colour: 'blue' },
      { name: 'Fine', colour: 'blue' },
      { name: 'Fine', retentionDays: 0 },
      [],
      'name',
    ]
    for (const body of bad) {
      const response = await patch(owner, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
    }
    expect(await stored()).toEqual({})
    expect(await changes()).toEqual([])
  })

  it('takes errorDaily from 0 to 50,000, stores it as error_daily, and refuses 50,001 and a fraction', async () => {
    const owner = await seedMember('owner')
    expect(((await (await patch(owner, { errorDaily: 0 })).json()) as { errorDaily: number }).errorDaily).toBe(0)
    expect(await stored()).toEqual({ error_daily: '0' })
    expect(((await (await patch(owner, { errorDaily: 50_000 })).json()) as { errorDaily: number }).errorDaily).toBe(
      50_000,
    )
    expect((await changes()).at(-1)?.detail).toEqual({ keys: ['errorDaily'] })
    for (const errorDaily of [50_001, -1, 1.5, '10', null]) {
      expect((await patch(owner, { errorDaily })).status, JSON.stringify(errorDaily)).toBe(400)
    }
    expect(await stored()).toEqual({ error_daily: '50000' })
    // The other whole-number keys still need 1 or more.
    expect((await patch(owner, { feedbackDailyReports: 0 })).status).toBe(400)
  })

  it('takes the two launch budgets from 1 to their maximum, stores them, and refuses 0, more and a fraction', async () => {
    const owner = await seedMember('owner')
    const read = async (body: unknown) => (await (await patch(owner, body)).json()) as Record<string, number>
    expect((await read({ launchNewBinaries: 1, launchNewEmbeddedRows: 1 })).launchNewBinaries).toBe(1)
    expect(await stored()).toEqual({ launch_new_binaries: '1', launch_new_embedded_rows: '1' })
    const top = await read({ launchNewBinaries: 100_000, launchNewEmbeddedRows: 1_000_000 })
    expect([top.launchNewBinaries, top.launchNewEmbeddedRows]).toEqual([100_000, 1_000_000])
    expect(await stored()).toEqual({ launch_new_binaries: '100000', launch_new_embedded_rows: '1000000' })
    expect((await changes()).at(-1)?.detail).toEqual({ keys: ['launchNewBinaries', 'launchNewEmbeddedRows'] })
    for (const launchNewBinaries of [0, 100_001, -1, 1.5, '10', null]) {
      expect((await patch(owner, { launchNewBinaries })).status, JSON.stringify(launchNewBinaries)).toBe(400)
    }
    for (const launchNewEmbeddedRows of [0, 1_000_001, -1, 1.5, '10', null]) {
      expect((await patch(owner, { launchNewEmbeddedRows })).status, JSON.stringify(launchNewEmbeddedRows)).toBe(400)
    }
    expect(await stored()).toEqual({ launch_new_binaries: '100000', launch_new_embedded_rows: '1000000' })
  })

  it('takes a name of exactly 60 characters', async () => {
    const owner = await seedMember('owner')
    expect((await patch(owner, { name: 'é'.repeat(60) })).status).toBe(200)
    expect((await patch(owner, { name: 'é'.repeat(61) })).status).toBe(400)
  })

  it('applies the request rules to a cookie request', async () => {
    const owner = await seedMember('owner')
    const response = await browserCall('/v1/dash/settings', {
      method: 'PATCH',
      body: { name: 'A' },
      cookie: owner.cookie,
      headers: { 'content-type': 'text/plain' },
    })
    expect(response.status).toBe(415)
    expect(await stored()).toEqual({})
  })
})
