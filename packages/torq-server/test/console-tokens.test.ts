import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { sha256Url } from '../src/encoding'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { FRAMEWORK, freshApp } from './helpers'
import { auditFor, lastUsed, seedBareMember, seedToken, type SeededToken } from './token-helpers'

// Personal and service tokens: the routes under /v1/dash/tokens, the bearer check, and what a token may reach
// (dashboard.md, "Permissions" and "Tokens and `torq login`").

const HOUR = 60 * 60 * 1000

async function post(member: SeededMember, body: unknown) {
  const response = await browserCall('/v1/dash/tokens', { body, cookie: member.cookie })
  return { status: response.status, body: (await response.json()) as any, response }
}

async function list(member: SeededMember) {
  const response = await browserCall('/v1/dash/tokens', { method: 'GET', cookie: member.cookie })
  return { status: response.status, body: (await response.json()) as any }
}

async function revoke(member: SeededMember, id: string) {
  const response = await browserCall(`/v1/dash/tokens/${id}`, { method: 'DELETE', cookie: member.cookie })
  return { status: response.status, body: (await response.json()) as any }
}

/** A request the way a CLI makes it: a bearer header and JSON, with no cookie, `X-Torq` or `Origin`. */
function bearer(
  who: Pick<SeededToken, 'headers'> | 'admin',
  path: string,
  init: { method?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = who === 'admin' ? { authorization: `Bearer ${ADMIN_TOKEN}` } : who.headers
  return consoleCall(path, {
    method: init.method ?? 'GET',
    headers: { ...headers, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

async function release(appId: string, percent = 10): Promise<string> {
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
       rollout_percent, enabled, paused, message, created_at)
     VALUES (?, ?, 'ios', 'production', ?, '{}', 'sig', ?, 1, ?, 1, 0, NULL, ?)`,
  )
    .bind(id, appId, FRAMEWORK, 'a'.repeat(64), percent, new Date().toISOString())
    .run()
  return id
}

const raise = (who: Pick<SeededToken, 'headers'> | 'admin', id: string, percent: number) =>
  bearer(who, `/v1/dash/releases/${id}`, { method: 'PATCH', body: { rolloutPercent: percent } })

describe('POST /v1/dash/tokens', () => {
  it('makes a personal token for the caller, shows it once, and stores only its hash', async () => {
    const member = await seedMember('viewer')
    const { status, body, response } = await post(member, { kind: 'pat', label: '  laptop ' })
    expect(status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(body.token).toMatch(/^torq_pat_[A-Za-z0-9_-]{43}$/)
    expect(body).toMatchObject({ kind: 'pat', label: 'laptop', role: null, createdBy: member.userId, lastUsedAt: null })
    expect(body.createdByName).toBe(member.name)

    const row = await env.DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(body.id).first<Record<string, unknown>>()
    expect(row).toMatchObject({
      hash: await sha256Url(body.token),
      user_id: member.userId,
      role: null,
      revoked_at: null,
    })
    // The plaintext is nowhere in the database.
    expect(JSON.stringify(row)).not.toContain(body.token)
    const audit = await env.DB.prepare('SELECT detail FROM audit WHERE target = ?')
      .bind(body.id)
      .all<{ detail: string }>()
    expect(JSON.stringify(audit.results)).not.toContain(body.token)
  })

  it('lets an owner make a service token with a role of viewer or releaser, and nobody else', async () => {
    const owner = await seedMember('owner')
    for (const role of ['viewer', 'releaser'] as const) {
      const { status, body } = await post(owner, { kind: 'svc', label: `ci-${role}`, role })
      expect(status).toBe(200)
      expect(body.token).toMatch(/^torq_svc_[A-Za-z0-9_-]{43}$/)
      expect(body).toMatchObject({ kind: 'svc', role, createdBy: owner.userId })
      const row = await env.DB.prepare('SELECT user_id FROM tokens WHERE id = ?').bind(body.id).first()
      expect(row).toEqual({ user_id: null })
    }
    // Never an owner, and a role is required.
    expect((await post(owner, { kind: 'svc', label: 'ci', role: 'owner' })).status).toBe(400)
    expect((await post(owner, { kind: 'svc', label: 'ci' })).status).toBe(400)
    for (const role of ['viewer', 'releaser'] as const) {
      const member = await seedMember(role)
      const refused = await post(member, { kind: 'svc', label: 'ci', role: 'viewer' })
      expect(refused.status, role).toBe(403)
      expect(refused.body.token).toBeUndefined()
    }
  })

  it('refuses a bad body: kind, label, a personal token with a role, and non-JSON', async () => {
    const member = await seedMember('releaser')
    for (const body of [
      {},
      { kind: 'admin', label: 'x' },
      { kind: 'pat' },
      { kind: 'pat', label: '' },
      { kind: 'pat', label: '   ' },
      { kind: 'pat', label: 'a'.repeat(81) },
      { kind: 'pat', label: 'two\nlines' },
      { kind: 'pat', label: 5 },
      { kind: 'pat', label: 'x', role: 'viewer' },
      [],
    ]) {
      expect((await post(member, body)).status, JSON.stringify(body)).toBe(400)
    }
    const text = await browserCall('/v1/dash/tokens', {
      cookie: member.cookie,
      headers: { 'content-type': 'text/plain' },
    })
    expect(text.status).toBe(415)
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM tokens WHERE created_by = ?')
      .bind(member.userId)
      .first('n')
    expect(count).toBe(0)
  })

  it('writes token.created with the caller as the actor, in the same batch as the token', async () => {
    const owner = await seedMember('owner')
    const personal = await post(owner, { kind: 'pat', label: 'laptop' })
    const service = await post(owner, { kind: 'svc', label: 'github-actions', role: 'releaser' })
    expect(await auditFor('token.created', personal.body.id)).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'token.created',
        target: personal.body.id,
        detail: { kind: 'pat', label: 'laptop' },
      },
    ])
    expect(await auditFor('token.created', service.body.id)).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'token.created',
        target: service.body.id,
        detail: { kind: 'svc', label: 'github-actions', role: 'releaser' },
      },
    ])
    // A refused request writes no audit row.
    await post(owner, { kind: 'svc', label: 'nope', role: 'owner' })
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'token.created' AND actor = ?")
      .bind(`user:${owner.userId}`)
      .first('n')
    expect(rows).toBe(2)
  })

  it('is session only: no token of any kind can make a token', async () => {
    const releaser = await seedToken('pat', 'releaser')
    const ownerToken = await seedToken('pat', 'owner')
    const service = await seedToken('svc', 'releaser')
    const created = "SELECT COUNT(*) AS n FROM audit WHERE action = 'token.created'"
    const before = await env.DB.prepare(created).first('n')
    for (const who of [releaser, ownerToken, service, 'admin' as const]) {
      const label = typeof who === 'string' ? who : who.kind
      const personal = await bearer(who, '/v1/dash/tokens', { method: 'POST', body: { kind: 'pat', label: 'x' } })
      expect(personal.status, label).toBe(403)
      const svc = await bearer(who, '/v1/dash/tokens', {
        method: 'POST',
        body: { kind: 'svc', label: 'x', role: 'viewer' },
      })
      expect(svc.status, label).toBe(403)
    }
    expect(await env.DB.prepare(created).first('n')).toBe(before)
  })

  it('applies the browser rules to a cookie request', async () => {
    const member = await seedMember('viewer')
    const send = (headers: Record<string, string>) =>
      consoleCall('/v1/dash/tokens', {
        method: 'POST',
        body: '{"kind":"pat","label":"x"}',
        headers: { 'content-type': 'application/json', cookie: member.cookie, ...headers },
      })
    expect((await send({})).status).toBe(403)
    expect((await send({ 'x-torq': '1', origin: 'https://evil.test' })).status).toBe(403)
    expect((await send({ 'x-torq': '1', origin: 'https://console.test' })).status).toBe(200)
  })
})

describe('GET /v1/dash/tokens', () => {
  it('lists a member’s own personal tokens, newest first, never the secret, and not revoked ones', async () => {
    const member = await seedMember('viewer')
    const first = await post(member, { kind: 'pat', label: 'first' })
    const second = await post(member, { kind: 'pat', label: 'second' })
    const gone = await post(member, { kind: 'pat', label: 'gone' })
    await revoke(member, gone.body.id)
    const { status, body } = await list(member)
    expect(status).toBe(200)
    const ids = body.tokens.map((t: { id: string }) => t.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids)).toEqual(new Set([first.body.id, second.body.id]))
    for (const token of body.tokens) {
      expect(Object.keys(token).sort()).toEqual([
        'createdAt',
        'createdBy',
        'createdByName',
        'id',
        'kind',
        'label',
        'lastUsedAt',
        'role',
      ])
    }
    expect(JSON.stringify(body)).not.toContain(first.body.token)
  })

  it('shows another member’s personal tokens to no one, and service tokens to owners only', async () => {
    const owner = await seedMember('owner')
    const other = await seedMember('owner')
    const viewer = await seedMember('viewer')
    const releaser = await seedMember('releaser')
    const mine = await post(owner, { kind: 'pat', label: 'mine' })
    const theirs = await post(other, { kind: 'pat', label: 'theirs' })
    const svc = await post(owner, { kind: 'svc', label: 'ci', role: 'viewer' })
    // The database is shared by every test in this file, so the lists are read for these ids and for who owns the rest.
    const tokensOf = async (m: SeededMember) =>
      (await list(m)).body.tokens as { id: string; kind: string; createdBy: string }[]
    const ownerList = await tokensOf(owner)
    expect(ownerList.map((t) => t.id)).toEqual(expect.arrayContaining([mine.body.id, svc.body.id]))
    expect(ownerList.map((t) => t.id)).not.toContain(theirs.body.id)
    expect(ownerList.filter((t) => t.kind === 'pat').every((t) => t.createdBy === owner.userId)).toBe(true)
    const otherList = await tokensOf(other)
    expect(otherList.map((t) => t.id)).toEqual(expect.arrayContaining([theirs.body.id, svc.body.id]))
    expect(otherList.map((t) => t.id)).not.toContain(mine.body.id)
    for (const member of [viewer, releaser]) expect(await tokensOf(member)).toEqual([])
    const own = await post(viewer, { kind: 'pat', label: 'v' })
    expect((await tokensOf(viewer)).map((t) => t.id)).toEqual([own.body.id])
  })

  it('is refused to a token and to nobody', async () => {
    expect((await bearer(await seedToken('pat', 'viewer'), '/v1/dash/tokens')).status).toBe(403)
    expect((await bearer(await seedToken('svc', 'viewer'), '/v1/dash/tokens')).status).toBe(403)
    expect((await bearer('admin', '/v1/dash/tokens')).status).toBe(403)
    expect((await consoleCall('/v1/dash/tokens')).status).toBe(401)
  })
})

describe('DELETE /v1/dash/tokens/:id', () => {
  it('revokes the caller’s own personal token, which then gets a 401, and writes token.revoked', async () => {
    const member = await seedMember('releaser')
    const made = await post(member, { kind: 'pat', label: 'laptop' })
    const headers = { authorization: `Bearer ${made.body.token}` }
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(200)

    expect(await revoke(member, made.body.id)).toEqual({ status: 200, body: { ok: true } })
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(401)
    expect(await auditFor('token.revoked', made.body.id)).toEqual([
      {
        actor: `user:${member.userId}`,
        action: 'token.revoked',
        target: made.body.id,
        detail: { kind: 'pat', label: 'laptop' },
      },
    ])
    expect((await list(member)).body.tokens).toEqual([])
  })

  it('answers a second revoke with 404 and writes no second audit row', async () => {
    const member = await seedMember('viewer')
    const made = await post(member, { kind: 'pat', label: 'x' })
    expect((await revoke(member, made.body.id)).status).toBe(200)
    expect((await revoke(member, made.body.id)).status).toBe(404)
    expect((await revoke(member, 'no-such-token')).status).toBe(404)
    expect(await auditFor('token.revoked', made.body.id)).toHaveLength(1)
  })

  it('does not touch another member’s personal token, even an owner’s revoke', async () => {
    const owner = await seedMember('owner')
    const viewer = await seedMember('viewer')
    const theirs = await post(viewer, { kind: 'pat', label: 'theirs' })
    expect((await revoke(owner, theirs.body.id)).status).toBe(404)
    expect((await revoke(await seedMember('viewer'), theirs.body.id)).status).toBe(404)
    expect(
      (await consoleCall('/v1/dash/me', { headers: { authorization: `Bearer ${theirs.body.token}` } })).status,
    ).toBe(200)
    expect(await auditFor('token.revoked', theirs.body.id)).toEqual([])
  })

  it('lets an owner revoke a service token, writes its role in the audit row, and refuses everyone else', async () => {
    const owner = await seedMember('owner')
    const svc = await post(owner, { kind: 'svc', label: 'github-actions', role: 'releaser' })
    const headers = { authorization: `Bearer ${svc.body.token}` }
    for (const role of ['viewer', 'releaser'] as const) {
      expect((await revoke(await seedMember(role), svc.body.id)).status, role).toBe(403)
    }
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(200)
    expect(await auditFor('token.revoked', svc.body.id)).toEqual([])

    expect((await revoke(owner, svc.body.id)).status).toBe(200)
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(401)
    expect(await auditFor('token.revoked', svc.body.id)).toEqual([
      {
        actor: `user:${owner.userId}`,
        action: 'token.revoked',
        target: svc.body.id,
        detail: { kind: 'svc', label: 'github-actions', role: 'releaser' },
      },
    ])
  })

  it('is session only: a token cannot revoke by id, not even itself', async () => {
    const pat = await seedToken('pat', 'owner')
    const svc = await seedToken('svc', 'releaser')
    for (const who of [pat, svc, 'admin' as const]) {
      for (const target of [pat, svc]) {
        const response = await bearer(who, `/v1/dash/tokens/${target.id}`, { method: 'DELETE' })
        expect(response.status).toBe(403)
      }
    }
    expect((await bearer(pat, '/v1/dash/me')).status).toBe(200)
    expect((await bearer(svc, '/v1/dash/me')).status).toBe(200)
  })
})

describe('DELETE /v1/dash/tokens/self', () => {
  const self = (who: Pick<SeededToken, 'headers'> | 'admin') =>
    bearer(who, '/v1/dash/tokens/self', { method: 'DELETE' })

  it('lets a personal token revoke itself, then answers 401 to it at once', async () => {
    const member = await seedMember('releaser')
    const made = await post(member, { kind: 'pat', label: 'laptop' })
    const headers = { authorization: `Bearer ${made.body.token}` }
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(200)

    const response = await self({ headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(401)
    expect((await self({ headers })).status).toBe(401)
    const row = await env.DB.prepare('SELECT revoked_at FROM tokens WHERE id = ?').bind(made.body.id).first()
    expect(row?.revoked_at).toEqual(expect.any(String))
    // The member's own list no longer shows it, and the member is untouched.
    expect((await list(member)).body.tokens).toEqual([])
  })

  it('lets a service token revoke itself, whatever its role', async () => {
    for (const role of ['viewer', 'releaser'] as const) {
      const svc = await seedToken('svc', role, { label: `ci-${role}` })
      expect((await bearer(svc, '/v1/dash/me')).status, role).toBe(200)
      expect((await self(svc)).status, role).toBe(200)
      expect((await bearer(svc, '/v1/dash/me')).status, role).toBe(401)
    }
  })

  it('writes token.revoked once, with the token as actor and target, and the same detail as a revoke by id', async () => {
    const pat = await seedToken('pat', 'owner', { label: 'laptop' })
    const svc = await seedToken('svc', 'releaser', { label: 'github-actions' })
    await self(pat)
    await self(svc)
    await self(pat)
    expect(await auditFor('token.revoked', pat.id)).toEqual([
      { actor: `pat:${pat.id}`, action: 'token.revoked', target: pat.id, detail: { kind: 'pat', label: 'laptop' } },
    ])
    expect(await auditFor('token.revoked', svc.id)).toEqual([
      {
        actor: `svc:${svc.id}`,
        action: 'token.revoked',
        target: svc.id,
        detail: { kind: 'svc', label: 'github-actions', role: 'releaser' },
      },
    ])
  })

  it('reaches no other token: not the member’s other tokens, not another member’s', async () => {
    const member = await seedMember('owner')
    const first = await post(member, { kind: 'pat', label: 'first' })
    const second = await post(member, { kind: 'pat', label: 'second' })
    const svc = await post(member, { kind: 'svc', label: 'ci', role: 'viewer' })
    const other = await seedToken('pat', 'owner')
    const bearerOf = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })

    // The request names nobody: a body, a query or an id in the address changes nothing.
    const response = await bearer(bearerOf(first.body.token), `/v1/dash/tokens/self?id=${second.body.id}`, {
      method: 'DELETE',
      body: { id: second.body.id, tokenId: other.id },
    })
    expect(response.status).toBe(200)
    expect((await bearer(bearerOf(second.body.token), '/v1/dash/me')).status).toBe(200)
    expect((await bearer(bearerOf(svc.body.token), '/v1/dash/me')).status).toBe(200)
    expect((await bearer(other, '/v1/dash/me')).status).toBe(200)
    expect(await auditFor('token.revoked', second.body.id, svc.body.id, other.id)).toEqual([])
    expect(await auditFor('token.revoked', first.body.id)).toHaveLength(1)
  })

  it('refuses a browser session and the admin token, and revokes nothing', async () => {
    const member = await seedMember('owner')
    const own = await post(member, { kind: 'pat', label: 'laptop' })
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'token.revoked'").first('n')

    const session = await browserCall('/v1/dash/tokens/self', { method: 'DELETE', cookie: member.cookie })
    expect(session.status).toBe(403)
    expect((await self('admin')).status).toBe(403)

    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'token.revoked'").first('n')).toBe(
      before,
    )
    expect((await consoleCall('/v1/dash/me', { headers: { authorization: `Bearer ${own.body.token}` } })).status).toBe(
      200,
    )
    const pats = (await list(member)).body.tokens.filter((t: { kind: string }) => t.kind === 'pat')
    expect(pats.map((t: { id: string }) => t.id)).toEqual([own.body.id])
  })

  it('answers 401 to no credential, a bad one, an already revoked token and a removed member’s token', async () => {
    expect((await browserCall('/v1/dash/tokens/self', { method: 'DELETE' })).status).toBe(401)
    expect((await self({ headers: { authorization: 'Bearer torq_pat_nothing-like-a-real-token' } })).status).toBe(401)
    const revoked = await seedToken('pat', 'viewer', { revokedAt: new Date().toISOString() })
    expect((await self(revoked)).status).toBe(401)
    expect(await auditFor('token.revoked', revoked.id)).toEqual([])

    const gone = await seedToken('pat', 'viewer')
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(gone.userId).run()
    expect((await self(gone)).status).toBe(401)
    expect(await auditFor('token.revoked', gone.id)).toEqual([])
  })

  it('refuses other methods on the route with 405', async () => {
    const pat = await seedToken('pat', 'viewer')
    expect((await bearer(pat, '/v1/dash/tokens/self')).status).toBe(405)
    expect((await bearer(pat, '/v1/dash/tokens/self', { method: 'POST', body: {} })).status).toBe(405)
    expect((await bearer(pat, '/v1/dash/me')).status).toBe(200)
  })
})

describe('the token check', () => {
  it('answers 401 for a missing, malformed, unknown or revoked token', async () => {
    const live = await seedToken('svc', 'viewer')
    const revoked = await seedToken('svc', 'viewer', { revokedAt: new Date().toISOString() })
    const revokedPat = await seedToken('pat', 'owner', { revokedAt: new Date().toISOString() })
    const cases: Record<string, Record<string, string>> = {
      none: {},
      empty: { authorization: 'Bearer ' },
      basic: { authorization: `Basic ${live.token}` },
      raw: { authorization: live.token },
      unknown: { authorization: 'Bearer torq_svc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      noPrefix: { authorization: `Bearer ${live.token.slice('torq_svc_'.length)}` },
      wrongPrefix: { authorization: `Bearer torq_pat_${live.token.slice('torq_svc_'.length)}` },
      revoked: revoked.headers,
      revokedPersonal: revokedPat.headers,
    }
    for (const [name, headers] of Object.entries(cases)) {
      const response = await consoleCall('/v1/dash/me', { headers })
      expect(response.status, name).toBe(401)
    }
    expect((await consoleCall('/v1/dash/me', { headers: live.headers })).status).toBe(200)
  })

  it('refuses a personal token the moment its member is removed', async () => {
    const owner = await seedMember('owner')
    const member = await seedMember('releaser')
    const made = await post(member, { kind: 'pat', label: 'laptop' })
    const headers = { authorization: `Bearer ${made.body.token}` }
    const id = await release(freshApp())
    expect((await raise({ headers }, id, 20)).status).toBe(200)

    const removed = await browserCall(`/v1/dash/members/${member.userId}`, { method: 'DELETE', cookie: owner.cookie })
    expect(removed.status).toBe(200)
    expect((await consoleCall('/v1/dash/me', { headers })).status).toBe(401)
    expect((await raise({ headers }, id, 30)).status).toBe(401)
    expect(
      await env.DB.prepare('SELECT rollout_percent FROM releases WHERE id = ?').bind(id).first('rollout_percent'),
    ).toBe(20)
  })

  it('refuses it when the members row is deleted directly, with the token row still there', async () => {
    const token = await seedToken('pat', 'owner')
    expect((await bearer(token, '/v1/dash/me')).status).toBe(200)
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(token.userId).run()
    expect((await bearer(token, '/v1/dash/me')).status).toBe(401)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tokens WHERE id = ?').bind(token.id).first('n')).toBe(1)
  })

  it('gives a personal token its member’s role at the time of the request', async () => {
    const owner = await seedMember('owner')
    const member = await seedMember('releaser')
    const made = await post(member, { kind: 'pat', label: 'laptop' })
    const token = { headers: { authorization: `Bearer ${made.body.token}` } }
    const id = await release(freshApp())
    expect((await raise(token, id, 20)).status).toBe(200)
    const me = await (await bearer(token, '/v1/dash/me')).json<any>()
    expect(me.member).toEqual({ id: member.userId, name: member.name, role: 'releaser' })

    const demoted = await browserCall(`/v1/dash/members/${member.userId}`, {
      method: 'PATCH',
      body: { role: 'viewer' },
      cookie: owner.cookie,
    })
    expect(demoted.status).toBe(200)
    expect((await raise(token, id, 30)).status).toBe(403)
    expect((await bearer(token, '/v1/dash/me')).status).toBe(200)
    expect(
      await env.DB.prepare('SELECT rollout_percent FROM releases WHERE id = ?').bind(id).first('rollout_percent'),
    ).toBe(20)
  })

  it('knows no member behind the admin token or a service token', async () => {
    const svc = await seedToken('svc', 'viewer')
    for (const who of [svc, 'admin' as const]) {
      const me = await (await bearer(who, '/v1/dash/me')).json<any>()
      expect(me.member).toBeNull()
    }
  })

  it('keeps the admin token working as before', async () => {
    const id = await release(freshApp())
    expect((await bearer('admin', '/v1/dash/me')).status).toBe(200)
    expect((await raise('admin', id, 20)).status).toBe(200)
    expect((await auditFor('release.rollout', id)).map((r) => r.actor)).toEqual(['admin-token'])
    expect((await consoleCall('/v1/dash/me', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
  })

  it('never reads a cookie when a bearer header is present', async () => {
    const member = await seedMember('owner')
    const response = await consoleCall('/v1/dash/me', {
      headers: { authorization: 'Bearer torq_pat_nope', cookie: member.cookie },
    })
    expect(response.status).toBe(401)
  })
})

describe('what a token may do', () => {
  it('limits a personal token to its member’s role', async () => {
    const id = await release(freshApp())
    const viewer = await seedToken('pat', 'viewer')
    const releaser = await seedToken('pat', 'releaser')
    const owner = await seedToken('pat', 'owner')
    expect((await bearer(viewer, '/v1/dash/projects')).status).toBe(200)
    expect((await raise(viewer, id, 20)).status).toBe(403)
    expect(
      await env.DB.prepare('SELECT rollout_percent FROM releases WHERE id = ?').bind(id).first('rollout_percent'),
    ).toBe(10)
    expect((await raise(releaser, id, 20)).status).toBe(200)
    expect((await raise(owner, id, 30)).status).toBe(200)
    expect((await auditFor('release.rollout', id)).map((r) => r.actor)).toEqual([
      `pat:${releaser.id}`,
      `pat:${owner.id}`,
    ])
  })

  it('limits a service token to its role: a viewer reads, a releaser writes, and neither reaches an owner route', async () => {
    const id = await release(freshApp())
    const viewer = await seedToken('svc', 'viewer')
    const releaser = await seedToken('svc', 'releaser')
    expect((await bearer(viewer, `/v1/dash/releases/${id}`)).status).toBe(200)
    expect((await bearer(viewer, '/v1/dash/audit')).status).toBe(200)
    expect((await raise(viewer, id, 20)).status).toBe(403)
    const rolled = await bearer(viewer, '/v1/dash/rollback', {
      method: 'POST',
      body: { appId: 'a', platform: 'ios', channel: 'production', embedded: true },
    })
    expect(rolled.status).toBe(403)
    expect((await raise(releaser, id, 20)).status).toBe(200)
    expect((await auditFor('release.rollout', id)).map((r) => r.actor)).toEqual([`svc:${releaser.id}`])
    for (const who of [viewer, releaser]) {
      expect((await bearer(who, '/v1/dash/settings')).status).toBe(403)
    }
  })

  it('refuses every session-only route to every kind of token, an owner’s personal token included', async () => {
    const tokens = [
      await seedToken('pat', 'owner'),
      await seedToken('pat', 'releaser'),
      await seedToken('svc', 'releaser'),
    ]
    const routes: [string, string, unknown?][] = [
      ['GET', '/v1/dash/members'],
      ['PATCH', '/v1/dash/members/x', { role: 'viewer' }],
      ['DELETE', '/v1/dash/members/x'],
      ['GET', '/v1/dash/invites'],
      ['POST', '/v1/dash/invites', { role: 'viewer' }],
      ['DELETE', '/v1/dash/invites/x'],
      ['GET', '/v1/dash/settings'],
      ['PATCH', '/v1/dash/settings', { name: 'x' }],
      ['GET', '/v1/dash/passkeys'],
      ['POST', '/v1/dash/passkeys/options', {}],
      ['DELETE', '/v1/dash/passkeys/x'],
      ['GET', '/v1/dash/tokens'],
      ['POST', '/v1/dash/tokens', { kind: 'pat', label: 'x' }],
      ['DELETE', '/v1/dash/tokens/x'],
      // The admin token's own routes are not for tokens either.
      ['POST', '/v1/dash/claim', {}],
      ['POST', '/v1/dash/recover', {}],
    ]
    for (const who of tokens) {
      for (const [method, path, body] of routes) {
        const response = await bearer(who, path, { method, body })
        expect(response.status, `${who.kind} ${method} ${path}`).toBe(403)
      }
    }
  })

  it('takes a token request without the browser’s X-Torq header or Origin', async () => {
    const id = await release(freshApp())
    const token = await seedToken('svc', 'releaser')
    const response = await consoleCall(`/v1/dash/releases/${id}`, {
      method: 'PATCH',
      headers: { ...token.headers, 'content-type': 'application/json' },
      body: '{"rolloutPercent":20}',
    })
    expect(response.status).toBe(200)
    // A JSON content type is still required.
    const text = await consoleCall(`/v1/dash/releases/${id}`, {
      method: 'PATCH',
      headers: { ...token.headers, 'content-type': 'text/plain' },
      body: '{"rolloutPercent":30}',
    })
    expect(text.status).toBe(415)
  })
})

describe('last_used_at', () => {
  it('is stamped on a token’s first use, and at most once an hour after that', async () => {
    const token = await seedToken('svc', 'viewer')
    expect(await lastUsed(token.id)).toBeNull()

    const before = Date.now()
    expect((await bearer(token, '/v1/dash/me')).status).toBe(200)
    const first = await lastUsed(token.id)
    expect(first).not.toBeNull()
    expect(Date.parse(first as string)).toBeGreaterThanOrEqual(before - 1000)

    // Inside the hour nothing is written, whatever the request is.
    const recent = new Date(Date.now() - 10 * 60_000).toISOString()
    await env.DB.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').bind(recent, token.id).run()
    expect((await bearer(token, '/v1/dash/me')).status).toBe(200)
    expect((await bearer(token, '/v1/dash/audit')).status).toBe(200)
    expect(await lastUsed(token.id)).toBe(recent)

    // An hour old is stale, so the next request writes.
    const stale = new Date(Date.now() - HOUR - 60_000).toISOString()
    await env.DB.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').bind(stale, token.id).run()
    expect((await bearer(token, '/v1/dash/me')).status).toBe(200)
    const after = await lastUsed(token.id)
    expect(after).not.toBe(stale)
    expect(Date.parse(after as string)).toBeGreaterThan(Date.parse(stale) + HOUR)
  })

  it('is stamped for an allowed or a refused request, and never for a revoked token or the wrong secret', async () => {
    const viewer = await seedToken('svc', 'viewer')
    const id = await release(freshApp())
    expect((await raise(viewer, id, 20)).status).toBe(403)
    expect(await lastUsed(viewer.id)).not.toBeNull()

    const revoked = await seedToken('svc', 'viewer', { revokedAt: new Date().toISOString() })
    expect((await bearer(revoked, '/v1/dash/me')).status).toBe(401)
    expect(await lastUsed(revoked.id)).toBeNull()
    const removed = await seedToken('pat', 'viewer')
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(removed.userId).run()
    expect((await bearer(removed, '/v1/dash/me')).status).toBe(401)
    expect(await lastUsed(removed.id)).toBeNull()
  })

  it('shows in the token list', async () => {
    const owner = await seedMember('owner')
    const made = await post(owner, { kind: 'pat', label: 'laptop' })
    expect((await list(owner)).body.tokens[0].lastUsedAt).toBeNull()
    await consoleCall('/v1/dash/me', { headers: { authorization: `Bearer ${made.body.token}` } })
    expect((await list(owner)).body.tokens[0].lastUsedAt).toEqual(expect.any(String))
  })
})

describe('the tokens table', () => {
  it('refuses the shapes the design rules out', async () => {
    const insert = (kind: string, userId: string | null, role: string | null) =>
      env.DB.prepare(
        `INSERT INTO tokens (id, hash, kind, user_id, role, label, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'x', 'u', '2026-12-01T00:00:00.000Z')`,
      )
        .bind(crypto.randomUUID(), crypto.randomUUID(), kind, userId, role)
        .run()
    const member = await seedBareMember('viewer')
    await expect(insert('svc', null, 'owner')).rejects.toThrow(/CHECK/i)
    await expect(insert('svc', null, null)).rejects.toThrow(/CHECK/i)
    await expect(insert('svc', member, 'viewer')).rejects.toThrow(/CHECK/i)
    await expect(insert('pat', null, null)).rejects.toThrow(/CHECK/i)
    await expect(insert('pat', member, 'viewer')).rejects.toThrow(/CHECK/i)
    await expect(insert('other', member, null)).rejects.toThrow(/CHECK/i)
    await insert('pat', member, null)
    await insert('svc', null, 'releaser')
  })
})
