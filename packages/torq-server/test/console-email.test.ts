// Email targets (dashboard.md, "Notifications"): the Resend call a run and Send test make, the address limit, the key's
// whereabouts, and that email follows the outbox, retry, switched-off and severity rules of the other kinds.
import { env } from './target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SEND_LIMIT } from '../src/checks/alerts'
import type { RunOptions } from '../src/checks/run'
import { deliver, RESEND_URL } from '../src/alerts/deliver'
import { emailMessage, testNotice } from '../src/alerts/message'
import { auditRows, clearChecks, counting, counts, itemOf, markPruned, release, run } from './checks-helpers'
import { browserCall, clearAccounts, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'
import { freshApp } from './helpers'
import { outbox, report, sunk, target, targetState } from './alerts-helpers'

const KEY = 're_test_0123456789abcdefghijklmnopqrstuv'
const FROM = 'Torq <torq@mail.example.com>'
const CONSOLE = 'https://console.test'
const BAD = { applied: 80, failed: 20 }
const PATH = '/v1/dash/alert-targets'

type Json = Record<string, any>

beforeEach(async () => {
  await clearAccounts()
  await clearChecks()
  await sunk()
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('console_url', 'name', 'email_from')").run()
})

afterEach(() => vi.restoreAllMocks())

const base = () => new Date()
const at = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000)

async function configure(from: string | null = FROM): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('console_url', ?)").bind(CONSOLE).run()
  if (from !== null) {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('email_from', ?)").bind(from).run()
  }
}

/** One run with the Resend key bound, as the console Worker has it once `torq console email` has stored one. */
const send = (now: Date, options: RunOptions = {}, key: string | null = KEY) =>
  run(now, options, { RESEND_API_KEY: key ?? undefined })

async function failingApp() {
  const app = freshApp()
  const id = await release({ appId: app, percent: 40 })
  await counts(id, BAD)
  return { app, id }
}

/** A `fetch` for `options.fetch` that records its calls and answers with the mode it is in. */
function stub(initial: number | 'throw' = 500) {
  const calls: { url: string; init: RequestInit }[] = []
  let mode = initial
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    if (mode === 'throw') throw new TypeError(`connection refused for Authorization: Bearer ${KEY}`)
    return new Response(`{"message":"bad key ${KEY}"}`, { status: mode })
  }) as typeof fetch
  return {
    fn,
    calls,
    set(next: number | 'throw') {
      mode = next
    },
  }
}

async function owner(): Promise<SeededMember> {
  return seedMember('owner')
}

async function call(member: SeededMember, method: string, path: string, body?: unknown) {
  const response = await browserCall(path, { method, body, cookie: member.cookie })
  return { status: response.status, body: (await response.json()) as Json }
}

const add = (member: SeededMember, body: Json = {}) =>
  call(member, 'POST', PATH, { kind: 'email', name: 'on call', addresses: ['ops@example.com'], ...body })

describe('the Resend call', () => {
  it('sends an alert through Resend with the key, the sender, the addresses, a subject and plain text', async () => {
    await configure()
    const { app } = await failingApp()
    await target({ kind: 'email', addresses: 'ops@example.com,lead@example.org' })
    const now = base()
    await send(now)

    const sent = await sunk()
    expect(sent).toHaveLength(1)
    const [request] = sent
    expect(request?.url).toBe('https://api.resend.com/emails')
    expect(request?.url).toBe(RESEND_URL)
    expect(request?.method).toBe('POST')
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(request?.headers['content-type']).toBe('application/json')
    expect(request?.headers['user-agent']).toBe('torq-notifier')
    // A retry of the same outbox row carries the same key, so Resend delivers it once.
    expect(request?.headers['idempotency-key']).toMatch(/^torq-[^-]+.*-\d+$/)
    const body = JSON.parse(request?.body as string)
    // Plain text only: there is no `html` part, and nothing else rides along (no cc, bcc or reply_to).
    expect(Object.keys(body).sort()).toEqual(['from', 'subject', 'text', 'to'])
    expect(body.from).toBe(FROM)
    expect(body.to).toEqual(['ops@example.com', 'lead@example.org'])
    expect(body.subject).toBe('[Torq] Failure rate is above 5%')
    const url = `${CONSOLE}/inbox/${app}/1`
    const [title, where, numbers, links] = (body.text as string).split('\n')
    expect(title).toBe('[Torq] Failure rate is above 5%')
    expect(where).toBe(`${app} · ios · production · v1`)
    expect(numbers).toMatch(/^20 of 100 \(20%\) launches failed\. .* Device counts are not authenticated\.$/)
    expect(links).toBe(`Open alert: ${url} · Pause rollout: ${url}?confirm=pause`)
    expect(body.text).not.toMatch(/[*<>]/)
    expect((await outbox())[0]).toMatchObject({ attempts: 1, sent_at: now.toISOString(), error: null })
  })

  it('sends a report to a target that takes reports, with a link to open it', async () => {
    await configure()
    const app = freshApp()
    await report(app, 'The checkout button does nothing')
    await target({ kind: 'email', severities: 'alert,report' })
    await send(base())
    const [request] = await sunk()
    const body = JSON.parse(request?.body as string)
    expect(body.subject).toBe('[Torq] The checkout button does nothing')
    expect(body.text).toContain(`Open report: ${CONSOLE}/inbox/${app}/1`)
    expect(body.text).not.toContain('Pause rollout')
  })

  it('sends one request for all the addresses of a target, so 20 messages are still 20 subrequests', async () => {
    await configure()
    for (let i = 0; i < 4; i += 1) await failingApp()
    for (let i = 0; i < 7; i += 1)
      await target({ kind: 'email', addresses: 'a@example.com,b@example.com,c@example.com' })
    const metered = counting(env.DB)
    let fetches = 0
    const counted = ((input: RequestInfo | URL, init?: RequestInit) => {
      fetches += 1
      return fetch(input, init)
    }) as typeof fetch
    const t0 = base()
    await markPruned(t0)
    const first = await run(t0, { fetch: counted }, { DB: metered.db, RESEND_API_KEY: KEY })
    expect(first.opened).toBe(4)
    expect(fetches).toBe(SEND_LIMIT)
    expect(metered.queries()).toBeLessThanOrEqual(14)
    expect(fetches + 1).toBeLessThanOrEqual(22)
    expect((await outbox()).filter((row) => row.sent_at === null)).toHaveLength(8)
    fetches = 0
    await run(at(t0, 15), { fetch: counted }, { RESEND_API_KEY: KEY })
    expect(fetches).toBe(8)
  })

  it('writes the text with no markup and no control characters, whatever the title and app id say', () => {
    const notice = {
      ...testNotice('Studio', CONSOLE, new Date()),
      type: 'torq.item' as const,
      appId: 'my-app',
      number: 3,
      kind: 'failure_rate',
      severity: 'alert',
      platform: 'ios',
      channel: 'beta',
      title: '<b>Boom</b> @everyone\r\nBcc: attacker@example.com\u2028`x` &amp;',
    }
    const { subject, text } = emailMessage(notice)
    expect(subject).not.toMatch(/[\r\n\u2028]/)
    expect(subject).toBe('[Torq] <b>Boom</b> @everyone  Bcc: attacker@example.\u200bcom `x` &amp;')
    // Plain text is not HTML: the characters stay as they came, and no line is added by a line break in the title.
    expect(text.split('\n')[0]).toBe('[Torq] <b>Boom</b> @everyone  Bcc: attacker@example.\u200bcom `x` &amp;')
    expect(text.split('\n').filter((line) => line.startsWith('Bcc'))).toEqual([])
    expect(text).not.toMatch(/[\r\u2028]/)
  })

  it('cuts a long subject to 200 characters, and says what a test is', () => {
    const long = emailMessage({ ...testNotice('Studio', CONSOLE, new Date()), title: 'x'.repeat(500) })
    expect(Array.from(long.subject)).toHaveLength(200)
    const test = emailMessage(testNotice('Studio', CONSOLE, new Date()))
    expect(test).toEqual({
      subject: '[Torq] Test message',
      text: '[Torq] Test message\nThis is a test. Nothing is wrong.',
    })
  })

  it('does not follow a redirect from Resend, and counts it as a failure', async () => {
    const calls: RequestInit[] = []
    const redirecting = (async (_url: string, init?: RequestInit) => {
      calls.push(init ?? {})
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })
    }) as unknown as typeof fetch
    const result = await deliver(
      { kind: 'email', url: null, secret: null, addresses: 'ops@example.com' },
      testNotice('Studio', CONSOLE, new Date()),
      redirecting,
      new Date(),
      { apiKey: KEY, from: FROM },
    )
    expect(calls[0]?.redirect).toBe('manual')
    expect(result).toEqual({ ok: false, error: 'answered 302' })
  })
})

describe('the address limit', () => {
  it('takes 1 to 5 addresses and refuses 0 and 6', async () => {
    const member = await owner()
    const list = (count: number) => Array.from({ length: count }, (_, i) => `person${i}@example.com`)
    for (const count of [1, 5]) {
      const made = await add(member, { addresses: list(count) })
      expect(made.status, `${count} addresses`).toBe(200)
    }
    const stored = await env.DB.prepare('SELECT addresses FROM alert_targets ORDER BY rowid').all<{
      addresses: string
    }>()
    expect(stored.results.map((row) => row.addresses.split(',').length)).toEqual([1, 5])
    for (const addresses of [list(6), list(0), list(40)]) {
      const refused = await add(member, { addresses })
      expect(refused.status, `${addresses.length} addresses`).toBe(400)
      expect(refused.body.message).toBe('addresses must be a list of 1 to 5 email addresses')
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_targets').first<{ n: number }>())?.n).toBe(2)
  })

  it('counts an address given twice, in any letter case, once', async () => {
    const member = await owner()
    const made = await add(member, {
      addresses: ['a@example.com', 'A@Example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'],
    })
    expect(made.status).toBe(200)
    const row = await env.DB.prepare('SELECT addresses FROM alert_targets').first<{ addresses: string }>()
    expect(row?.addresses).toBe('a@example.com,b@example.com,c@example.com,d@example.com,e@example.com')
  })

  it('refuses anything that is not a plain address, so none can add a header or a second recipient', async () => {
    const member = await owner()
    const bad: unknown[] = [
      'ops@example.com',
      ['nobody'],
      ['a@b'],
      [''],
      ['Ops <ops@example.com>'],
      ['ops@example.com, lead@example.com'],
      ['ops@example.com\nBcc: x@example.com'],
      ['ops@example.com;x@example.org'],
      ['"a b"@example.com'],
      ['ops@exam ple.com'],
      ['ops@example.com', 7],
      [`${'a'.repeat(250)}@example.com`],
      ['é@example.com'],
      null,
      { 0: 'ops@example.com' },
    ]
    for (const addresses of bad) {
      expect((await add(member, { addresses })).status, JSON.stringify(addresses)).toBe(400)
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_targets').first<{ n: number }>())?.n).toBe(0)
    expect(await auditRows('alert_target.changed')).toEqual([])
  })

  it('needs addresses on an email target and a url on every other kind, and takes no other mix', async () => {
    const member = await owner()
    expect((await call(member, 'POST', PATH, { kind: 'email', name: 'x' })).status).toBe(400)
    const withUrl = await add(member, { url: 'https://hooks.example/x' })
    expect(withUrl.status).toBe(400)
    expect(withUrl.body.message).toBe('an email target has addresses, not a url')
    const slack = await call(member, 'POST', PATH, {
      kind: 'slack',
      name: 'x',
      url: 'https://hooks.slack.com/services/x',
      addresses: ['ops@example.com'],
    })
    expect(slack.status).toBe(400)
    expect(slack.body.message).toBe('only an email target has addresses')
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_targets').first<{ n: number }>())?.n).toBe(0)
  })

  it('adds the target with no url and no secret, records who added it, and never returns the addresses', async () => {
    const member = await owner()
    const made = await add(member, { name: 'on call', addresses: ['ops@example.com', 'lead@example.org'] })
    expect(made.status).toBe(200)
    expect(made.body).toEqual({
      target: {
        id: expect.any(String),
        kind: 'email',
        name: 'on call',
        severities: ['alert'],
        enabled: true,
        createdBy: `user:${member.userId}`,
        lastError: null,
        lastErrorAt: null,
        undelivered: 0,
      },
    })
    const stored = await env.DB.prepare('SELECT url, secret, addresses FROM alert_targets').first()
    expect(stored).toEqual({ url: null, secret: null, addresses: 'ops@example.com,lead@example.org' })
    const listed = await call(member, 'GET', PATH)
    expect(JSON.stringify(listed.body)).not.toContain('example.com')
    expect(JSON.stringify(listed.body)).not.toContain('example.org')
    // The audit row says an email target was added, not where it sends.
    const [audit] = await auditRows('alert_target.changed')
    expect(audit?.detail).toEqual({ change: 'added', kind: 'email', name: 'on call' })
    expect(JSON.stringify(await auditRows('alert_target.changed'))).not.toContain('example.com')
  })

  it('lets an email target be switched off and re-scoped, like the others, and deleted with its unsent rows', async () => {
    const member = await owner()
    const made = await add(member)
    const id = made.body.target.id as string
    const off = await call(member, 'PATCH', `${PATH}/${id}`, { enabled: false, severities: ['alert', 'report'] })
    expect(off.body.target).toMatchObject({ kind: 'email', enabled: false, severities: ['alert', 'report'] })
    expect((await auditRows('alert_target.updated'))[0]?.detail).toEqual({
      name: 'on call',
      enabled: false,
      severities: ['alert', 'report'],
    })
    await env.DB.prepare('INSERT INTO outbox (item_id, target_id, next_at) VALUES (1, ?, ?)')
      .bind(id, new Date().toISOString())
      .run()
    expect((await call(member, 'DELETE', `${PATH}/${id}`)).status).toBe(200)
    expect(await outbox(id)).toEqual([])
  })
})

describe('Send test', () => {
  it('sends a test email through Resend, to a target that is switched off too', async () => {
    const member = await owner()
    await configure()
    const made = await add(member, { addresses: ['ops@example.com', 'lead@example.org'] })
    await call(member, 'PATCH', `${PATH}/${made.body.target.id}`, { enabled: false })
    await sunk()
    const answer = await call(member, 'POST', `${PATH}/${made.body.target.id}/test`, {})
    expect(answer).toEqual({ status: 200, body: { ok: true } })
    const [request] = await sunk()
    expect(request?.url).toBe(RESEND_URL)
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`)
    expect(request?.headers['idempotency-key']).toBeUndefined()
    expect(JSON.parse(request?.body as string)).toEqual({
      from: FROM,
      to: ['ops@example.com', 'lead@example.org'],
      subject: '[Torq] Test message',
      text: '[Torq] Test message\nThis is a test. Nothing is wrong.',
    })
    expect(await outbox()).toEqual([])
  })

  it('says why when there is no sender address, and sends nothing', async () => {
    const member = await owner()
    await configure(null)
    const made = await add(member)
    await sunk()
    const answer = await call(member, 'POST', `${PATH}/${made.body.target.id}/test`, {})
    expect(answer.status).toBe(502)
    expect(answer.body.message).toBe('the target did not take the message: no_email_from')
    expect(await sunk()).toEqual([])
  })
})

describe('the key', () => {
  it('is never returned by a route, stored in the database, or logged', async () => {
    const logs: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')))
    }
    const member = await owner()
    await configure()
    const made = await add(member)
    const id = made.body.target.id as string
    await failingApp()

    // A run whose sends fail, so every place a failure is written is filled: the outbox, the target and the run.
    const failing = stub('throw')
    const t0 = base()
    const answers: unknown[] = [made.body]
    for (const minutes of [0, 15, 30, 60, 120]) {
      const finished = await send(at(t0, minutes), { fetch: failing.fn })
      answers.push(finished)
    }
    expect(failing.calls).toHaveLength(5)
    failing.set(401)
    await send(at(t0, 1000), { fetch: failing.fn })

    answers.push(await call(member, 'GET', PATH))
    answers.push(await call(member, 'POST', `${PATH}/${id}/test`, {}))
    answers.push(await call(member, 'PATCH', `${PATH}/${id}`, { enabled: false }))
    const settings = await call(member, 'GET', '/v1/dash/settings')
    answers.push(settings, await call(member, 'PATCH', '/v1/dash/settings', { emailFrom: 'torq@example.com' }))

    const stored = [
      await outbox(),
      await targetState(id),
      (await env.DB.prepare('SELECT * FROM alert_targets').all()).results,
      (await env.DB.prepare('SELECT * FROM check_runs').all()).results,
      (await env.DB.prepare('SELECT * FROM settings').all()).results,
      (await env.DB.prepare('SELECT * FROM audit').all()).results,
      (await env.DB.prepare('SELECT * FROM items').all()).results,
    ]
    for (const place of [answers, stored, logs]) {
      expect(JSON.stringify(place)).not.toContain(KEY)
      expect(JSON.stringify(place)).not.toContain('re_test_')
    }
    // What a failure says is a short phrase, not what the other side or the network answered.
    expect((await targetState(id)).last_error).toMatch(/^(could not connect|answered 401)$/)
  })

  it('is missing: an email row fails with `no_resend_key`, is tried again, and goes out once the key is stored', async () => {
    await configure()
    await failingApp()
    const hook = await target({ kind: 'email' })
    const t0 = base()
    const without = stub(200)
    await send(t0, { fetch: without.fn }, null)
    expect(without.calls).toEqual([])
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 1, sent_at: null, error: 'no_resend_key' })
    // An empty key (Docker's `.env` starts with one) counts as missing.
    await send(at(t0, 15), { fetch: without.fn }, '')
    expect(without.calls).toEqual([])
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 2, error: 'no_resend_key' })
    await send(at(t0, 30), { fetch: without.fn }, KEY)
    expect(without.calls).toHaveLength(1)
    expect(without.calls[0]?.url).toBe(RESEND_URL)
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 3, sent_at: at(t0, 30).toISOString(), error: null })
  })

  it('is not sent to a target of another kind, and the other kinds do not need it', async () => {
    await configure()
    await failingApp()
    await target({ kind: 'slack', url: 'https://hooks.example/slack' })
    await target({ kind: 'webhook', url: 'https://hooks.example/wh', secret: 'whsec_x' })
    await send(base(), {}, null)
    const sent = await sunk()
    expect(sent).toHaveLength(2)
    expect(sent.every((request) => request.headers.authorization === undefined)).toBe(true)
    expect(JSON.stringify(sent)).not.toContain(KEY)
  })

  it('is not used when the sender address is missing: the row fails with `no_email_from`', async () => {
    await configure(null)
    await failingApp()
    const hook = await target({ kind: 'email' })
    const calls = stub(200)
    await send(base(), { fetch: calls.fn })
    expect(calls.calls).toEqual([])
    expect((await outbox(hook))[0]?.error).toBe('no_email_from')
  })
})

describe('email follows the rules of every target', () => {
  it('retries at least 15, 30, 60 and 120 minutes after the first try, shows last_error from the 4th failure, then gives up', async () => {
    await configure()
    await failingApp()
    const hook = await target({ kind: 'email' })
    const failing = stub(500)
    const t0 = base()
    const options = { fetch: failing.fn }
    await send(t0, options)
    expect((await outbox(hook))[0]).toMatchObject({
      attempts: 1,
      error: 'answered 500',
      next_at: at(t0, 15).toISOString(),
    })
    await send(at(t0, 14), options)
    expect(failing.calls).toHaveLength(1)
    await send(at(t0, 15), options)
    await send(at(t0, 30), options)
    expect((await targetState(hook)).last_error).toBeNull()
    await send(at(t0, 60), options)
    expect(await targetState(hook)).toMatchObject({
      last_error: 'answered 500',
      last_error_at: at(t0, 60).toISOString(),
    })
    await send(at(t0, 120), options)
    expect((await outbox(hook))[0]).toMatchObject({ attempts: 5, sent_at: at(t0, 120).toISOString() })
    await send(at(t0, 600), options)
    expect(failing.calls).toHaveLength(5)
    // The next message that works clears last_error.
    await env.DB.prepare('DELETE FROM items').run()
    await failingApp()
    failing.set(200)
    await send(at(t0, 700), options)
    expect(await targetState(hook)).toMatchObject({ last_error: null, last_error_at: null })
  })

  it('gets no outbox rows while it is off, and its unsent rows are closed with `target_off`', async () => {
    await configure()
    await failingApp()
    const off = await target({ kind: 'email', enabled: false })
    const on = await target({ kind: 'email' })
    const failing = stub(500)
    const t0 = base()
    await send(t0, { fetch: failing.fn })
    expect(await outbox(off)).toEqual([])
    expect(failing.calls).toHaveLength(1)
    await env.DB.prepare('UPDATE alert_targets SET enabled = 0 WHERE id = ?').bind(on).run()
    await send(at(t0, 15), { fetch: failing.fn })
    expect(failing.calls).toHaveLength(1)
    expect((await outbox(on))[0]).toMatchObject({ sent_at: at(t0, 15).toISOString(), error: 'target_off' })
  })

  it('takes the severities it lists: alerts only, reports only, or both, and never a reminder', async () => {
    await configure()
    await failingApp()
    await report(freshApp(), 'It crashed')
    const waiting = freshApp()
    await release({ appId: waiting, percent: 50, updatedAt: new Date(Date.now() - 3 * 86_400_000) })
    const alerts = await target({ kind: 'email', addresses: 'alerts@example.com', severities: 'alert' })
    const reports = await target({ kind: 'email', addresses: 'reports@example.com', severities: 'report' })
    const both = await target({ kind: 'email', addresses: 'both@example.com', severities: 'alert,report' })
    await send(base())
    const sent = (await sunk()).map((request) => JSON.parse(request.body) as { to: string[]; subject: string })
    const byAddress = (address: string) => sent.filter((email) => email.to.includes(address)).map((e) => e.subject)
    expect(byAddress('alerts@example.com')).toEqual(['[Torq] Failure rate is above 5%'])
    expect(byAddress('reports@example.com')).toEqual(['[Torq] It crashed'])
    expect(byAddress('both@example.com').sort()).toEqual(['[Torq] Failure rate is above 5%', '[Torq] It crashed'])
    expect(await outbox(alerts)).toHaveLength(1)
    expect(await outbox(reports)).toHaveLength(1)
    expect(await outbox(both)).toHaveLength(2)
  })

  it('sends an alert again every 24 hours while it is open, and not while it is acknowledged', async () => {
    await configure()
    const { app, id } = await failingApp()
    await target({ kind: 'email' })
    const t0 = base()
    await send(t0)
    await send(at(t0, 23 * 60))
    expect(await sunk()).toHaveLength(1)
    await send(at(t0, 24 * 60))
    expect(await sunk()).toHaveLength(1)
    expect((await itemOf(`failure_rate:${id}`))?.app_id).toBe(app)
    await env.DB.prepare("UPDATE items SET state = 'acknowledged', quiet_until = ? WHERE app_id = ?")
      .bind(at(t0, 10 * 24 * 60).toISOString(), app)
      .run()
    await send(at(t0, 72 * 60))
    expect(await sunk()).toEqual([])
  })

  it('goes on with the other targets when an email fails, and a Slack target does not need the sender', async () => {
    await configure(null)
    await failingApp()
    const mail = await target({ kind: 'email' })
    const chat = await target({ kind: 'slack', url: 'https://hooks.example/slack' })
    await send(base())
    expect((await outbox(mail))[0]?.error).toBe('no_email_from')
    expect((await outbox(chat))[0]).toMatchObject({ attempts: 1, error: null })
    expect(await sunk()).toHaveLength(1)
  })
})
