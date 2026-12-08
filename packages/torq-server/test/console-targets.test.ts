import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { adminHeaders, browserCall, clearAccounts, consoleCall, ORIGIN, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'
import { auditRows, clearChecks } from './checks-helpers'
import { outbox, sunk, target, verifies } from './notify-helpers'

beforeEach(async () => {
  await clearAccounts()
  await clearChecks()
  await sunk()
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('console_url', 'name')").run()
})

const PATH = '/v1/dash/alert-targets'
const HOOK = 'https://hooks.slack.com/services/T000/B000/not-a-real-key'

type Json = Record<string, any>

async function call(
  owner: SeededMember,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Json }> {
  const response = await browserCall(path, { method, body, cookie: owner.cookie })
  return { status: response.status, body: (await response.json()) as Json }
}

const add = (owner: SeededMember, body: Json = {}) =>
  call(owner, 'POST', PATH, { kind: 'slack', name: 'releases', url: HOOK, ...body })

describe('who may use the alert target routes', () => {
  it('belong to owners with a session: viewers, releasers and the admin token get 403, nobody 401', async () => {
    const id = await target()
    const routes: [string, string, unknown][] = [
      ['GET', PATH, undefined],
      ['POST', PATH, { kind: 'slack', name: 'x', url: HOOK }],
      ['PATCH', `${PATH}/${id}`, { enabled: false }],
      ['DELETE', `${PATH}/${id}`, undefined],
      ['POST', `${PATH}/${id}/test`, {}],
      ['POST', `${PATH}/${id}/resend`, {}],
    ]
    for (const [method, path, body] of routes) {
      for (const role of ['viewer', 'releaser'] as const) {
        const member = await seedMember(role)
        expect(
          (await browserCall(path, { method, body, cookie: member.cookie })).status,
          `${role} ${method} ${path}`,
        ).toBe(403)
      }
      const admin = await consoleCall(path, {
        method,
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      expect(admin.status, `admin ${method} ${path}`).toBe(403)
      expect((await browserCall(path, { method, body })).status, `nobody ${method} ${path}`).toBe(401)
    }
    expect(await outbox()).toEqual([])
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_targets').first<{ n: number }>())?.n).toBe(1)
    expect(await auditRows('alert_target.changed', 'alert_target.updated', 'alert_target.resent')).toEqual([])
    expect(await sunk()).toEqual([])
  })

  it('refuse a body that is not JSON, and a change sent without the console page’s headers', async () => {
    const owner = await seedMember('owner')
    const plain = await browserCall(PATH, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      cookie: owner.cookie,
      body: undefined,
    })
    expect(plain.status).toBe(415)
    const noHeader = await consoleCall(PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ kind: 'slack', name: 'x', url: HOOK }),
    })
    expect(noHeader.status).toBe(403)
  })
})

describe('POST /v1/dash/alert-targets', () => {
  it('adds a target that takes alerts, records who added it, and never returns the address', async () => {
    const owner = await seedMember('owner')
    const made = await add(owner)
    expect(made.status).toBe(200)
    expect(made.body).toEqual({
      target: {
        id: expect.any(String),
        kind: 'slack',
        name: 'releases',
        severities: ['alert'],
        enabled: true,
        createdBy: `user:${owner.userId}`,
        lastError: null,
        lastErrorAt: null,
        undelivered: 0,
      },
    })
    expect(JSON.stringify(made.body)).not.toContain('slack.com')
    const stored = await env.DB.prepare('SELECT url, secret, created_by FROM alert_targets').first()
    expect(stored).toEqual({ url: HOOK, secret: null, created_by: `user:${owner.userId}` })
    expect(await auditRows('alert_target.changed')).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'alert_target.changed',
        target: made.body.target.id,
        detail: { change: 'added', kind: 'slack', name: 'releases' },
      },
    ])
  })

  it('gives a webhook a signing secret, once, and no other kind one', async () => {
    const owner = await seedMember('owner')
    const hook = await add(owner, {
      kind: 'webhook',
      name: 'ci',
      url: 'https://ci.example/torq',
      severities: ['report', 'alert'],
    })
    expect(hook.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(hook.body.target.severities).toEqual(['alert', 'report'])
    expect(
      await env.DB.prepare('SELECT secret FROM alert_targets WHERE id = ?').bind(hook.body.target.id).first('secret'),
    ).toBe(hook.body.secret)
    expect(
      (await add(owner, { kind: 'discord', url: 'https://discord.com/api/webhooks/1/x' })).body,
    ).not.toHaveProperty('secret')
    const listed = await call(owner, 'GET', PATH)
    expect(JSON.stringify(listed.body)).not.toContain('whsec_')
    expect(JSON.stringify(listed.body)).not.toContain('ci.example')
    expect(JSON.stringify(listed.body)).not.toContain('discord.com')

    // The secret signs what the webhook sends: a message to it can be checked with the secret the owner was shown.
    await call(owner, 'POST', `${PATH}/${hook.body.target.id}/test`, {})
    const [sent] = await sunk()
    expect(await verifies(sent?.headers['x-torq-signature'], hook.body.secret, sent?.body as string)).toBe(true)
  })

  it('remembers the console’s address for the links in messages, and changes it only when it differs', async () => {
    const owner = await seedMember('owner')
    await add(owner)
    const value = () => env.DB.prepare("SELECT value FROM settings WHERE key = 'console_url'").first('value')
    expect(await value()).toBe(ORIGIN)
    await add(owner, { name: 'again' })
    expect(await value()).toBe(ORIGIN)
  })

  it('lists the targets in the order they were added, with what has failed', async () => {
    const owner = await seedMember('owner')
    const first = await add(owner, { name: 'one' })
    await add(owner, { name: 'two', severities: ['alert', 'report'] })
    await env.DB.prepare("UPDATE alert_targets SET last_error = 'answered 500', last_error_at = ? WHERE id = ?")
      .bind('2026-12-01T10:42:00.000Z', first.body.target.id)
      .run()
    const listed = await call(owner, 'GET', PATH)
    expect(listed.body.targets.map((entry: Json) => entry.name)).toEqual(['one', 'two'])
    expect(listed.body.targets[0]).toMatchObject({ lastError: 'answered 500', lastErrorAt: '2026-12-01T10:42:00.000Z' })
    expect(listed.body.targets[1].severities).toEqual(['alert', 'report'])
  })

  it('refuses what is not a name, a kind, a public https link or a list of severities', async () => {
    const owner = await seedMember('owner')
    const bad: [string, Json][] = [
      ['a name that is empty', { name: '  ' }],
      ['a name that is too long', { name: 'x'.repeat(61) }],
      ['a name that is not text', { name: 7 }],
      ['no kind', { kind: undefined }],
      ['email, which has no route yet', { kind: 'email', addresses: ['a@b.test'] }],
      ['a kind that does not exist', { kind: 'sms' }],
      ['an http link', { url: 'http://hooks.example/x' }],
      ['no link', { url: undefined }],
      ['a link that is not a link', { url: 'not a url' }],
      ['a link with a login in it', { url: 'https://user:pass@hooks.example/x' }],
      ['localhost', { url: 'https://localhost/x' }],
      ['a private address', { url: 'https://10.0.0.5/x' }],
      ['the metadata address', { url: 'https://169.254.169.254/latest' }],
      ['an IPv6 address', { url: 'https://[::1]/x' }],
      ['an internal name', { url: 'https://db.internal/x' }],
      ['a name with no dot', { url: 'https://intranet/x' }],
      ['a link that is too long', { url: `https://hooks.example/${'x'.repeat(2100)}` }],
      ['no severities', { severities: [] }],
      ['a severity that does not exist', { severities: ['alert', 'reminder'] }],
      ['severities that are not a list', { severities: 'alert' }],
      ['a field that is not known', { secret: 'whsec_mine' }],
    ]
    for (const [what, change] of bad) {
      const response = await add(owner, change)
      expect(response.status, what).toBe(400)
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_targets').first<{ n: number }>())?.n).toBe(0)
    expect(await auditRows()).toEqual([])
  })
})

describe('PATCH /v1/dash/alert-targets/:id', () => {
  it('switches a target off and on, writing `alert_target.updated` with what changed', async () => {
    const owner = await seedMember('owner')
    const { body } = await add(owner, { name: 'releases' })
    const id = body.target.id
    const off = await call(owner, 'PATCH', `${PATH}/${id}`, { enabled: false })
    expect(off.status).toBe(200)
    expect(off.body.target).toMatchObject({ id, enabled: false, severities: ['alert'] })
    const on = await call(owner, 'PATCH', `${PATH}/${id}`, { enabled: true })
    expect(on.body.target.enabled).toBe(true)
    expect((await auditRows('alert_target.updated')).map((row) => [row.actor, row.target, row.detail])).toEqual([
      [`user:${owner.userId}`, id, { name: 'releases', enabled: false }],
      [`user:${owner.userId}`, id, { name: 'releases', enabled: true }],
    ])
  })

  it('changes what a target sends, in one row with both fields when both change', async () => {
    const owner = await seedMember('owner')
    const { body } = await add(owner)
    const id = body.target.id
    const both = await call(owner, 'PATCH', `${PATH}/${id}`, { severities: ['report', 'alert'], enabled: false })
    expect(both.body.target).toMatchObject({ severities: ['alert', 'report'], enabled: false })
    await call(owner, 'PATCH', `${PATH}/${id}`, { severities: ['report'] })
    expect((await call(owner, 'GET', PATH)).body.targets[0].severities).toEqual(['report'])
    expect((await auditRows('alert_target.updated')).map((row) => row.detail)).toEqual([
      { name: 'releases', enabled: false, severities: ['alert', 'report'] },
      { name: 'releases', severities: ['report'] },
    ])
  })

  it('refuses an empty `severities`, a value that is not allowed and every field it does not know', async () => {
    const owner = await seedMember('owner')
    const id = (await add(owner)).body.target.id
    const bad: Json[] = [
      { severities: [] },
      { severities: ['reminder'] },
      { severities: ['alert', 'alert', 'nope'] },
      { severities: 'alert' },
      { severities: null },
      { enabled: 'no' },
      { enabled: 0 },
      { enabled: null },
      { name: 'renamed' },
      { url: 'https://hooks.example/other' },
      { addresses: ['a@b.test'] },
      { secret: 'whsec_x' },
      { enabled: false, name: 'renamed' },
    ]
    for (const body of bad) {
      expect((await call(owner, 'PATCH', `${PATH}/${id}`, body)).status, JSON.stringify(body)).toBe(400)
    }
    const row = await env.DB.prepare('SELECT name, url, enabled, severities FROM alert_targets WHERE id = ?')
      .bind(id)
      .first()
    expect(row).toEqual({ name: 'releases', url: HOOK, enabled: 1, severities: 'alert' })
    expect(await auditRows('alert_target.updated')).toEqual([])
    const array = await browserCall(`${PATH}/${id}`, { method: 'PATCH', body: [], cookie: owner.cookie })
    expect(array.status).toBe(400)
  })

  it('answers 200 and writes no audit row when nothing changes', async () => {
    const owner = await seedMember('owner')
    const { body } = await add(owner, { severities: ['alert', 'report'] })
    const id = body.target.id
    for (const change of [
      {},
      { enabled: true },
      { severities: ['alert', 'report'] },
      { severities: ['report', 'alert'] },
    ]) {
      const response = await call(owner, 'PATCH', `${PATH}/${id}`, change)
      expect(response.status, JSON.stringify(change)).toBe(200)
      expect(response.body.target).toEqual(body.target)
    }
    expect(await auditRows('alert_target.updated')).toEqual([])
  })

  it('writes one audit row when two identical requests race', async () => {
    const owner = await seedMember('owner')
    const id = (await add(owner)).body.target.id
    const results = await Promise.all([
      call(owner, 'PATCH', `${PATH}/${id}`, { enabled: false }),
      call(owner, 'PATCH', `${PATH}/${id}`, { enabled: false }),
    ])
    expect(results.map((result) => result.status)).toEqual([200, 200])
    expect(await auditRows('alert_target.updated')).toHaveLength(1)
  })

  it('answers 404 for a target that does not exist', async () => {
    const owner = await seedMember('owner')
    expect((await call(owner, 'PATCH', `${PATH}/nope`, { enabled: false })).status).toBe(404)
  })
})

describe('DELETE /v1/dash/alert-targets/:id', () => {
  it('removes the target and its unsent messages, and writes `alert_target.changed`', async () => {
    const owner = await seedMember('owner')
    const id = (await add(owner, { name: 'gone' })).body.target.id
    const other = await target()
    await env.DB.batch([
      env.DB.prepare("INSERT INTO outbox (item_id, target_id, next_at) VALUES (1, ?, '2026-12-01T00:00:00.000Z')").bind(
        id,
      ),
      env.DB.prepare("INSERT INTO outbox (item_id, target_id, next_at) VALUES (1, ?, '2026-12-01T00:00:00.000Z')").bind(
        other,
      ),
    ])
    expect((await call(owner, 'DELETE', `${PATH}/${id}`)).body).toEqual({ ok: true })
    expect((await call(owner, 'GET', PATH)).body.targets.map((entry: Json) => entry.id)).toEqual([other])
    expect((await outbox()).map((row) => row.target_id)).toEqual([other])
    expect((await auditRows('alert_target.changed')).at(-1)).toEqual({
      actor: `user:${owner.userId}`,
      action: 'alert_target.changed',
      target: id,
      detail: { change: 'deleted', kind: 'slack', name: 'gone' },
    })
    // Again: nothing there, and no second audit row.
    expect((await call(owner, 'DELETE', `${PATH}/${id}`)).status).toBe(404)
    expect(await auditRows('alert_target.changed')).toHaveLength(2)
  })
})

describe('POST /v1/dash/alert-targets/:id/test', () => {
  it('sends a test message to Slack and to Discord, and to a target that is off', async () => {
    const owner = await seedMember('owner')
    const slack = await target({ kind: 'slack', url: 'https://hooks.example/slack', enabled: false })
    const discord = await target({ kind: 'discord', url: 'https://hooks.example/discord' })
    expect((await call(owner, 'POST', `${PATH}/${slack}/test`, {})).body).toEqual({ ok: true })
    expect((await call(owner, 'POST', `${PATH}/${discord}/test`, {})).body).toEqual({ ok: true })
    const [first, second] = await sunk()
    expect(first?.url).toBe('https://hooks.example/slack')
    expect(JSON.parse(first?.body as string).text).toBe('*[Torq] Test message*\nThis is a test. Nothing is wrong.')
    expect(second?.url).toBe('https://hooks.example/discord')
    expect(JSON.parse(second?.body as string)).toEqual({
      content: '**[Torq] Test message**\nThis is a test. Nothing is wrong.',
      allowed_mentions: { parse: [] },
    })
    // A test creates no outbox row and no audit row, and leaves a target's last_error alone.
    expect(await outbox()).toEqual([])
    expect(await auditRows()).toEqual([])
  })

  it('sends a webhook a signed `torq.test` body', async () => {
    const owner = await seedMember('owner')
    const hook = await target({ kind: 'webhook', url: 'https://hooks.example/wh', secret: 'whsec_test' })
    await call(owner, 'POST', `${PATH}/${hook}/test`, {})
    const [sent] = await sunk()
    const body = JSON.parse(sent?.body as string)
    expect(body).toMatchObject({
      type: 'torq.test',
      deployment: 'console.test',
      item: { kind: 'test', title: 'Test message' },
    })
    expect(await verifies(sent?.headers['x-torq-signature'], 'whsec_test', sent?.body as string)).toBe(true)
  })

  it('answers 502 with a short reason when the other side refuses, and never says the address', async () => {
    const owner = await seedMember('owner')
    const hook = await target({ url: 'https://hooks.example/status/404/secret' })
    const refused = await target({ url: 'https://hooks.example/status/500' })
    const missing = await call(owner, 'POST', `${PATH}/${hook}/test`, {})
    expect(missing.status).toBe(200)
    const failed = await call(owner, 'POST', `${PATH}/${refused}/test`, {})
    expect(failed.status).toBe(502)
    expect(failed.body).toEqual({ error: 'bad_gateway', message: 'the target did not take the message: answered 500' })
    expect(JSON.stringify(failed.body)).not.toContain('hooks.example')
  })

  it('answers 404 for a target that does not exist', async () => {
    const owner = await seedMember('owner')
    expect((await call(owner, 'POST', `${PATH}/nope/test`, {})).status).toBe(404)
  })
})
