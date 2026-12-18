import { describe, expect, test } from 'bun:test'
import { backend, pushableInstall, pushWorkflow, rows, runsOf, startPush, uploadApns, workflowOf } from './helpers'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const hello = { type: 'push', title: 'Good morning', body: 'Here is your day' }

async function ready(steps: unknown[] = [hello]) {
  const run = await startPush()
  await uploadApns(run.server)
  await pushWorkflow(run.server, workflowOf(steps, { key: 'morning' }))
  return run
}

type Started = Awaited<ReturnType<typeof ready>>

/** A user with a phone. The zone is the user's own, or the phone's when `own` is false. */
async function person(run: Started, userId: string, timezone: string, own: boolean) {
  const install = await pushableInstall(run.server, { timezone: own ? 'UTC' : timezone })
  await run.server.env.DB.prepare('UPDATE notify_installs SET user_id = ? WHERE install_id = ?')
    .bind(userId, install.installId)
    .run()
  if (own) await backend(run.server, `/users/${userId}`, { method: 'PUT', body: { timezone } })
  return install
}

const createSchedule = (run: Started, body: Record<string, unknown>) =>
  backend(run.server, '/schedules', { method: 'POST', body: { workflow: 'morning', recipients: ['u_ny'], ...body } })

const listed = async (run: Started) =>
  (
    (await (await backend(run.server, '/schedules')).json()) as {
      items: { id: string; nextAt: string | null; lastAt: string | null }[]
    }
  ).items

/** Runs slices every hour between `fromHour` and `toHour` UTC of each day in the range, and answers each one. */
async function ride(run: Started, from: string, days: number, fromHour = 5, toHour = 17) {
  const start = Date.parse(from)
  for (let day = 0; day < days; day++) {
    for (let hour = fromHour; hour <= toHour; hour++) {
      const now = new Date(start + day * DAY + hour * HOUR)
      await run.engine.slice(now)
      await run.engine.slice(now)
    }
  }
}

const sentAt = async (run: Started) => {
  const messages = await rows<{ recipient: string; created_at: string }>(
    run.server,
    "SELECT recipient, created_at FROM notify_messages WHERE channel = 'push' ORDER BY created_at, recipient",
  )
  const by: Record<string, string[]> = {}
  for (const message of messages) (by[message.recipient] ??= []).push(message.created_at)
  return by
}

describe('schedules', () => {
  test('a daily 09:00 schedule fires at 09:00 local time in two zones, before and after each daylight-saving change', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await person(run, 'u_be', 'Europe/Berlin', false)
    const answer = await createSchedule(run, {
      recipients: ['u_ny', 'u_be'],
      scheduledAt: '2027-03-12T00:00:00Z',
      repeats: [{ frequency: 'daily', hours: 9 }],
    })
    expect(answer.status).toBe(200)
    // New York changes on 14 March and Berlin on 28 March (2027).
    await ride(run, '2027-03-12T00:00:00Z', 19)
    const sent = await sentAt(run)
    const iso = (day: string, time: string) => `2027-03-${day}T${time}:00.000Z`
    const ny = Array.from({ length: 19 }, (_, n) => 12 + n).map((day) => iso(String(day), day < 14 ? '14:00' : '13:00'))
    const be = Array.from({ length: 19 }, (_, n) => 12 + n).map((day) => iso(String(day), day < 28 ? '08:00' : '07:00'))
    expect(sent['u:u_ny']).toEqual(ny)
    expect(sent['u:u_be']).toEqual(be)
    expect(run.apns.requests).toHaveLength(38)
  })

  test('deleting a schedule stops further runs, including those already expanded for later today', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    const { id } = (await (
      await createSchedule(run, { scheduledAt: '2027-03-01T00:00:00Z', repeats: [{ frequency: 'daily', hours: 9 }] })
    ).json()) as { id: string }
    await ride(run, '2027-03-01T00:00:00Z', 2)
    expect(run.apns.requests).toHaveLength(2)
    // The next day's runs are written 14 hours ahead: at 20:00 UTC on 3 March the one for 4 March exists. The first
    // slice skips 3 March's, which is over; the second writes 4 March's.
    await run.engine.slice(new Date('2027-03-03T20:00:00Z'))
    await run.engine.slice(new Date('2027-03-03T20:00:00Z'))
    expect((await runsOf(run.server)).filter((r) => r.state === 'waiting')).toHaveLength(1)
    expect((await backend(run.server, `/schedules/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await runsOf(run.server)).filter((r) => r.state === 'waiting')).toHaveLength(0)
    await ride(run, '2027-03-04T00:00:00Z', 3)
    expect(run.apns.requests).toHaveLength(2)
    expect(await listed(run)).toEqual([])
    expect((await backend(run.server, `/schedules/${id}`, { method: 'DELETE' })).status).toBe(404)
  })

  test('the schedule is kept across a restart: next_at and last_at are in the row', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await createSchedule(run, { scheduledAt: '2027-03-01T00:00:00Z', repeats: [{ frequency: 'daily', hours: 9 }] })
    await ride(run, '2027-03-01T00:00:00Z', 1)
    const [schedule] = await listed(run)
    expect(schedule).toMatchObject({ lastAt: '2027-03-01T09:00:00.000Z', nextAt: '2027-03-02T09:00:00.000Z' })
  })

  test('a schedule with no repeats runs once at the time given, for everybody', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await person(run, 'u_be', 'Europe/Berlin', false)
    await createSchedule(run, { recipients: ['u_ny', 'u_be'], scheduledAt: '2027-03-01T12:00:00Z' })
    await run.engine.slice(new Date('2027-03-01T11:00:00Z'))
    expect(run.apns.requests).toHaveLength(0)
    await run.engine.slice(new Date('2027-03-01T12:00:00Z'))
    await run.engine.slice(new Date('2027-03-01T12:00:00Z'))
    expect(run.apns.requests).toHaveLength(2)
    expect((await listed(run))[0]?.nextAt).toBeNull()
    await ride(run, '2027-03-02T00:00:00Z', 3)
    expect(run.apns.requests).toHaveLength(2)
  })

  test('endingAt stops a repeating schedule', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await createSchedule(run, {
      scheduledAt: '2027-03-01T00:00:00Z',
      endingAt: '2027-03-03T00:00:00Z',
      repeats: [{ frequency: 'daily', hours: 9 }],
    })
    await ride(run, '2027-03-01T00:00:00Z', 6)
    // 1 and 2 March at 09:00 in New York (14:00 UTC); 3 March's is past the end.
    expect(run.apns.requests).toHaveLength(2)
    expect((await listed(run))[0]?.nextAt).toBeNull()
  })

  test('a monthly rule without dayOfMonth runs on the 1st, and a short month uses its last day', async () => {
    const run = await ready()
    const first = await createSchedule(run, {
      scheduledAt: '2027-01-15T00:00:00Z',
      repeats: [{ frequency: 'monthly', hours: 8 }],
    })
    expect(((await first.json()) as { nextAt: string }).nextAt).toBe('2027-02-01T08:00:00.000Z')
    const run2 = await ready()
    const answer = await createSchedule(run2, {
      scheduledAt: '2027-01-10T00:00:00Z',
      repeats: [{ frequency: 'monthly', dayOfMonth: 31, hours: 9 }],
    })
    const seen: (string | null)[] = [((await answer.json()) as { nextAt: string }).nextAt]
    for (const now of ['2027-01-31T00:00:00Z', '2027-02-28T00:00:00Z', '2027-03-31T00:00:00Z']) {
      await run2.engine.slice(new Date(now))
      seen.push((await listed(run2))[0]?.nextAt ?? null)
    }
    expect(seen).toEqual([
      '2027-01-31T09:00:00.000Z',
      '2027-02-28T09:00:00.000Z',
      '2027-03-31T09:00:00.000Z',
      '2027-04-30T09:00:00.000Z',
    ])
  })

  test('weekly days, intervals and hourly rules count from scheduledAt; the earliest rule wins', async () => {
    const run = await ready()
    // 6 January 2027 is a Wednesday.
    const weekly = await createSchedule(run, {
      scheduledAt: '2027-01-06T12:00:00Z',
      repeats: [{ frequency: 'weekly', days: ['tue', 'mon'], hours: 7, minutes: 30 }],
    })
    expect(((await weekly.json()) as { nextAt: string }).nextAt).toBe('2027-01-11T07:30:00.000Z')
    const everyOther = await createSchedule(run, {
      scheduledAt: '2027-01-06T12:00:00Z',
      repeats: [{ frequency: 'weekly', interval: 2, days: ['mon'] }],
    })
    // Weeks count from the week of 6 January: Monday the 4th is week 0, so the next one is the 18th.
    expect(((await everyOther.json()) as { nextAt: string }).nextAt).toBe('2027-01-18T00:00:00.000Z')
    const hourly = await createSchedule(run, {
      scheduledAt: '2027-01-06T10:10:00Z',
      repeats: [
        { frequency: 'hourly', interval: 3, minutes: 45 },
        { frequency: 'daily', hours: 23 },
      ],
    })
    // Every third hour from 10:45; the first wall time within 15 hours before the start is 19:45 on the 5th.
    expect(((await hourly.json()) as { nextAt: string }).nextAt).toBe('2027-01-05T19:45:00.000Z')
  })

  test('input is checked: past one-off times, rules, minutes, and unknown workflows', async () => {
    const run = await ready()
    const bad = async (body: Record<string, unknown>, status = 400) =>
      expect((await createSchedule(run, { scheduledAt: '2027-03-01T00:00:00Z', ...body })).status).toBe(status)
    await bad({ scheduledAt: 'tomorrow' })
    await bad({ scheduledAt: '2000-01-01T00:00:00Z' })
    await bad({ repeats: [{ frequency: 'daily', minutes: 7 }] })
    await bad({ repeats: [{ frequency: 'daily', hours: 24 }] })
    await bad({ repeats: [{ frequency: 'hourly', hours: 3 }] })
    await bad({ repeats: [{ frequency: 'daily', days: ['mon'] }] })
    await bad({ repeats: [{ frequency: 'weekly', dayOfMonth: 3 }] })
    await bad({ repeats: [{ frequency: 'monthly', dayOfMonth: 32 }] })
    await bad({ repeats: [{ frequency: 'yearly' }] })
    await bad({ repeats: Array.from({ length: 6 }, () => ({ frequency: 'daily' })) })
    await bad({ repeats: [{ frequency: 'daily' }], endingAt: '2027-02-01T00:00:00Z' })
    await bad({ recipients: [] })
    await bad({ recipients: Array.from({ length: 101 }, (_, n) => `u${n}`) })
    await bad({ data: [] })
    await bad({ surprise: 1 })
    await bad({ workflow: 'nope' }, 404)
    expect(await listed(run)).toEqual([])
    // Five rules are allowed.
    expect(
      (
        await createSchedule(run, {
          scheduledAt: '2027-03-01T00:00:00Z',
          repeats: Array.from({ length: 5 }, () => ({ frequency: 'daily' })),
        })
      ).status,
    ).toBe(200)
  })

  test('a switched-off workflow makes no runs, and the schedule goes on', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await createSchedule(run, { scheduledAt: '2027-03-01T00:00:00Z', repeats: [{ frequency: 'daily', hours: 9 }] })
    await backend(run.server, '/workflows/morning/deactivate', { method: 'POST' })
    await ride(run, '2027-03-01T00:00:00Z', 2)
    expect(run.apns.requests).toHaveLength(0)
    await backend(run.server, '/workflows/morning/activate', { method: 'POST' })
    await ride(run, '2027-03-03T00:00:00Z', 2)
    expect(run.apns.requests).toHaveLength(2)
  })

  test('a run the server was down for by over an hour is not made, and the schedule skips ahead', async () => {
    const run = await ready()
    await person(run, 'u_ny', 'America/New_York', true)
    await createSchedule(run, { scheduledAt: '2027-03-01T00:00:00Z', repeats: [{ frequency: 'daily', hours: 9 }] })
    // First slice a week later: nothing for the days gone by, and the next one is on 8 March.
    await run.engine.slice(new Date('2027-03-08T00:00:00Z'))
    expect(run.apns.requests).toHaveLength(0)
    await ride(run, '2027-03-08T00:00:00Z', 1)
    expect(run.apns.requests).toHaveLength(1)
  })

  test('schedules need notify.send, and listing needs notify.read', async () => {
    const run = await ready()
    const { seedServiceToken } = await import('./helpers')
    const viewer = await seedServiceToken(run.server, 'viewer')
    const notifier = await seedServiceToken(run.server, 'notifier')
    const body = { workflow: 'morning', recipients: ['u'], scheduledAt: '2027-03-01T00:00:00Z' }
    expect((await backend(run.server, '/schedules', { method: 'POST', body, headers: viewer })).status).toBe(403)
    expect((await backend(run.server, '/schedules', { headers: viewer })).status).toBe(200)
    const made = await backend(run.server, '/schedules', { method: 'POST', body, headers: notifier })
    expect(made.status).toBe(200)
    const { id } = (await made.json()) as { id: string }
    expect((await backend(run.server, `/schedules/${id}`, { method: 'DELETE', headers: viewer })).status).toBe(403)
    expect((await backend(run.server, `/schedules/${id}`, { method: 'DELETE', headers: notifier })).status).toBe(204)
  })
})
