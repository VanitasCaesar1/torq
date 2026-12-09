// Send again (dashboard.md, "Notifications"): the count of messages Torq gave up on that the target list carries, and
// `POST /v1/dash/alert-targets/:id/resend`, which queues new outbox rows for them.
import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { browserCall, clearAccounts, consoleCall, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'
import { auditRows, clearChecks, DAY, HOUR, run } from './checks-helpers'
import { freshApp } from './helpers'
import { outbox, sunk, target } from './notify-helpers'

const PATH = '/v1/dash/alert-targets'
const KEY = 're_test_0123456789abcdefghijklmnopqrstuv'
const FROM = 'Torq <torq@mail.example.com>'

type Json = Record<string, any>

beforeEach(async () => {
  await clearAccounts()
  await clearChecks()
  await sunk()
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('console_url', 'name', 'email_from')").run()
})

async function call(owner: SeededMember, method: string, path: string, body?: unknown) {
  const response = await browserCall(path, { method, body, cookie: owner.cookie })
  return { status: response.status, body: (await response.json()) as Json }
}

const counts = async (owner: SeededMember): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await call(owner, 'GET', PATH)).body.targets.map((entry: Json) => [
      entry.id as string,
      entry.undelivered as number,
    ]),
  )

let numbers = 0

/** An open item that needs no message of its own (it counts as sent just now), so a run adds no outbox rows for it. */
async function item(severity: 'alert' | 'report' = 'alert'): Promise<number> {
  numbers += 1
  const at = new Date().toISOString()
  const result = await env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, title, first_at, last_at, last_notified_at)
     VALUES (?, ?, ?, ?, 'Failure rate is above 5%', ?, ?, ?)`,
  )
    .bind(freshApp(), numbers, severity === 'alert' ? 'failure_rate' : 'feedback', severity, at, at, at)
    .run()
  return result.meta.last_row_id
}

interface Seed {
  /** How long ago the row was closed. Default 1 hour. A `pending` row has none. */
  ago?: number
  /** The error it was closed with. Default a 500. `null` is a delivered row. */
  error?: string | null
  pending?: boolean
}

/** An outbox row written directly, as the send step leaves it. */
async function row(targetId: string, itemId: number, seed: Seed = {}): Promise<number> {
  const now = Date.now()
  const sentAt = seed.pending ? null : new Date(now - (seed.ago ?? HOUR)).toISOString()
  const error = seed.error === undefined ? 'answered 500' : seed.error
  const result = await env.DB.prepare(
    'INSERT INTO outbox (item_id, target_id, attempts, next_at, sent_at, error) VALUES (?, ?, 5, ?, ?, ?)',
  )
    .bind(itemId, targetId, new Date(now - 2 * HOUR).toISOString(), sentAt, seed.pending ? 'answered 500' : error)
    .run()
  return result.meta.last_row_id
}

describe('undelivered, on each target of the list', () => {
  it('counts the messages Torq gave up on, and none of the others', async () => {
    const owner = await seedMember('owner')
    const slack = await target({ name: 'releases' })
    const quiet = await target({ name: 'quiet' })
    const forQuiet = await item()
    await row(quiet, forQuiet, { error: null })

    // These count: gave up on within 7 days, for an item that is there, of a severity the target takes.
    await row(slack, await item())
    await row(slack, await item(), { ago: 6 * DAY })
    // One message tried twice: the older failed row has a later row, so the message counts once.
    const twice = await item()
    await row(slack, twice, { ago: 3 * HOUR })
    await row(slack, twice, { ago: HOUR })

    // These don't.
    await row(slack, await item(), { error: null }) // delivered
    await row(slack, await item(), { error: 'target_off' }) // closed because the target was off
    await row(slack, await item(), { error: 'item_gone' })
    await row(slack, await item(), { ago: 8 * DAY }) // older than 7 days
    const retried = await item()
    await row(slack, retried, { ago: 2 * HOUR })
    await row(slack, retried, { pending: true }) // later row, not sent yet
    const sent = await item()
    await row(slack, sent, { ago: 2 * HOUR })
    await row(slack, sent, { error: null }) // later row, delivered
    await row(slack, await item('report')) // the target takes alerts only
    const gone = await item()
    await row(slack, gone)
    await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(gone).run()
    await row(slack, 987_654) // an item that never existed

    expect(await counts(owner)).toEqual({ [slack]: 3, [quiet]: 0 })
  })

  it('follows the severities the target takes now, and does not count another target’s messages', async () => {
    const owner = await seedMember('owner')
    const both = await target({ severities: 'alert,report' })
    const other = await target()
    await row(both, await item('report'))
    await row(both, await item('alert'))
    await row(other, await item('alert'))
    expect(await counts(owner)).toEqual({ [both]: 2, [other]: 1 })
    expect((await call(owner, 'PATCH', `${PATH}/${both}`, { severities: ['alert'] })).body.target.undelivered).toBe(1)
    expect(await counts(owner)).toEqual({ [both]: 1, [other]: 1 })
  })

  it('is on the answers of add and switch, and 0 for a target nothing failed on', async () => {
    const owner = await seedMember('owner')
    const made = await call(owner, 'POST', PATH, { kind: 'slack', name: 'new', url: 'https://hooks.example/new' })
    expect(made.body.target.undelivered).toBe(0)
    const id = made.body.target.id as string
    await row(id, await item())
    const off = await call(owner, 'PATCH', `${PATH}/${id}`, { enabled: false })
    expect(off.body.target).toMatchObject({ enabled: false, undelivered: 1 })
    // A change that changes nothing answers the same.
    expect((await call(owner, 'PATCH', `${PATH}/${id}`, {})).body.target.undelivered).toBe(1)
  })
})

describe('POST /v1/dash/alert-targets/:id/resend', () => {
  it('queues one new row per message, due now, and leaves the old rows as they are', async () => {
    const owner = await seedMember('owner')
    const id = await target({ name: '#releases' })
    const first = await item()
    const second = await item()
    const old = [await row(id, first, { ago: 2 * HOUR }), await row(id, second, { ago: HOUR })]
    await row(id, await item(), { error: null })

    const before = Date.now()
    const answer = await call(owner, 'POST', `${PATH}/${id}/resend`)
    expect(answer).toEqual({ status: 200, body: { queued: 2 } })

    const rows = await outbox(id)
    expect(rows.slice(0, 3).map((entry) => [entry.id, entry.sent_at, entry.error])).toEqual([
      [old[0], expect.any(String), 'answered 500'],
      [old[1], expect.any(String), 'answered 500'],
      [expect.any(Number), expect.any(String), null],
    ])
    const queued = rows.slice(3)
    // The newest message gets the first new id, so it goes out first.
    expect(queued.map((entry) => entry.item_id)).toEqual([second, first])
    for (const entry of queued) {
      expect(entry).toMatchObject({ target_id: id, attempts: 0, sent_at: null, error: null })
      expect(Date.parse(entry.next_at)).toBeGreaterThanOrEqual(before - 1000)
      expect(Date.parse(entry.next_at)).toBeLessThanOrEqual(Date.now())
    }
    expect(old).not.toContain(queued[0]?.id)
    expect(await counts(owner)).toEqual({ [id]: 0 })
    expect(await auditRows('alert_target.resent')).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'alert_target.resent',
        target: id,
        detail: { name: '#releases', count: 2 },
      },
    ])
    expect(await env.DB.prepare("SELECT value FROM settings WHERE key = 'console_url'").first('value')).toBeTruthy()
    // Nothing is sent in the request.
    expect(await sunk()).toEqual([])
  })

  it('sends nothing and writes no audit row when no message is left, and again right after it queued some', async () => {
    const owner = await seedMember('owner')
    const id = await target()
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 0 })
    await row(id, await item())
    await row(id, await item('alert'), { error: 'target_off' })
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 1 })
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 0 })
    expect(await outbox(id)).toHaveLength(3)
    expect((await auditRows('alert_target.resent')).map((entry) => entry.detail)).toEqual([
      { name: expect.any(String), count: 1 },
    ])
  })

  it('queues the newest 50, and the rest the next time', async () => {
    const owner = await seedMember('owner')
    const id = await target()
    const items: number[] = []
    for (let i = 0; i < 55; i += 1) {
      items.push(await item())
      await row(id, items[i] as number, { ago: (55 - i) * 60_000 })
    }
    expect((await counts(owner))[id]).toBe(55)
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 50 })
    const queued = (await outbox(id)).slice(55)
    expect(queued.map((entry) => entry.item_id)).toEqual(items.slice(5).reverse())
    expect((await counts(owner))[id]).toBe(5)
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 5 })
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 0 })
    expect((await auditRows('alert_target.resent')).map((entry) => entry.detail?.count)).toEqual([50, 5])
  })

  it('queues each message once when two requests arrive together, with one audit row', async () => {
    const owner = await seedMember('owner')
    const id = await target()
    for (let i = 0; i < 3; i += 1) await row(id, await item())
    const results = await Promise.all([
      call(owner, 'POST', `${PATH}/${id}/resend`),
      call(owner, 'POST', `${PATH}/${id}/resend`),
    ])
    expect(results.map((result) => result.status)).toEqual([200, 200])
    expect(results.map((result) => result.body.queued).sort()).toEqual([0, 3])
    expect(await outbox(id)).toHaveLength(6)
    expect(await auditRows('alert_target.resent')).toHaveLength(1)
  })

  it('answers 404 for a target that is not there, and 409 for one that is off, queueing nothing', async () => {
    const owner = await seedMember('owner')
    expect((await call(owner, 'POST', `${PATH}/nope/resend`)).status).toBe(404)
    const id = await target({ enabled: false })
    await row(id, await item())
    const off = await call(owner, 'POST', `${PATH}/${id}/resend`)
    expect(off).toEqual({ status: 409, body: { error: 'conflict', message: 'switch the target on first' } })
    expect(await outbox(id)).toHaveLength(1)
    expect(await auditRows('alert_target.resent')).toEqual([])
    // On again, it works.
    await call(owner, 'PATCH', `${PATH}/${id}`, { enabled: true })
    expect((await call(owner, 'POST', `${PATH}/${id}/resend`)).body).toEqual({ queued: 1 })
  })

  it('takes no body or an empty object, and refuses a field', async () => {
    const owner = await seedMember('owner')
    const id = await target()
    await row(id, await item())
    for (const body of [{ queued: 1 }, { target: 'x' }, []]) {
      expect((await call(owner, 'POST', `${PATH}/${id}/resend`, body)).status, JSON.stringify(body)).toBe(400)
    }
    const bare = await consoleCall(`${PATH}/${id}/resend`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-torq': '1',
        origin: 'https://console.test',
        cookie: owner.cookie,
      },
    })
    expect(bare.status).toBe(200)
    expect(await bare.json()).toEqual({ queued: 1 })
    expect(await outbox(id)).toHaveLength(2)
  })
})

describe('what a run does with the new rows', () => {
  it('sends them with the next run, and the message is the item as it is then', async () => {
    const owner = await seedMember('owner')
    const id = await target({ url: 'https://hooks.example/slack' })
    const itemId = await item()
    await row(id, itemId)
    await call(owner, 'POST', `${PATH}/${id}/resend`)
    expect(await sunk()).toEqual([])
    // The item changed after the first try: the message carries what is true now.
    await env.DB.prepare("UPDATE items SET title = 'Fixed in the next release', state = 'resolved' WHERE id = ?")
      .bind(itemId)
      .run()

    await run(new Date())
    const [sent, ...rest] = await sunk()
    expect(rest).toEqual([])
    expect(sent?.url).toBe('https://hooks.example/slack')
    expect(JSON.parse(sent?.body as string).text).toContain('Fixed in the next release')
    const rows = await outbox(id)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ attempts: 1, error: null })
    expect(rows[1]?.sent_at).toEqual(expect.any(String))
    expect((await counts(owner))[id]).toBe(0)
  })

  it('goes through the retry schedule: a row that fails again is tried later and can be sent again once given up on', async () => {
    const owner = await seedMember('owner')
    const id = await target({ url: 'https://hooks.example/status/500' })
    await row(id, await item())
    await call(owner, 'POST', `${PATH}/${id}/resend`)
    const now = new Date()
    await run(now)
    const [, queued] = await outbox(id)
    expect(queued).toMatchObject({ attempts: 1, error: 'answered 500', sent_at: null })
    expect(Date.parse(queued?.next_at as string)).toBe(now.getTime() + 15 * 60_000)
    // Still being tried: not undelivered yet.
    expect((await counts(owner))[id]).toBe(0)
  })

  it('gives an email row a new Idempotency-Key, so Resend does not drop it as a repeat', async () => {
    const owner = await seedMember('owner')
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('email_from', ?)").bind(FROM).run()
    const id = await target({ kind: 'email', addresses: 'ops@example.com' })
    const original = await row(id, await item())
    await call(owner, 'POST', `${PATH}/${id}/resend`)
    const queued = (await outbox(id))[1]?.id as number
    expect(queued).not.toBe(original)

    await run(new Date(), {}, { RESEND_API_KEY: KEY })
    const [request, ...rest] = await sunk()
    expect(rest).toEqual([])
    expect(request?.url).toBe('https://api.resend.com/emails')
    expect(request?.headers['idempotency-key']).toBe(`torq-${id}-${queued}`)
    expect(request?.headers['idempotency-key']).not.toBe(`torq-${id}-${original}`)
  })
})
