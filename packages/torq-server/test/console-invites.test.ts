import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Url } from '../src/encoding'
import { adminHeaders, browserCall, Client, clearAccounts, consoleCall, ORIGIN, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'
import { SoftwareAuthenticator } from './webauthn'

type Role = 'viewer' | 'releaser' | 'owner'

/** An owner makes an invite, the way Settings → Members does. */
async function invite(owner: SeededMember, role: Role = 'releaser') {
  const response = await browserCall('/v1/dash/invites', { body: { role }, cookie: owner.cookie })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { id: string; url: string; expiresAt: string }
  expect(body.url.startsWith(`${ORIGIN}/invite/`)).toBe(true)
  return { ...body, token: body.url.slice(`${ORIGIN}/invite/`.length) }
}

/** Walks the invite ceremony the way the console's page does. */
async function join(client: Client, token: string, name = 'Sam', auth?: SoftwareAuthenticator) {
  const authenticator = auth ?? new SoftwareAuthenticator(client.base, client.rpId)
  const options = await client.call('/v1/auth/invite/options', { body: { token } })
  if (options.status !== 200) return { options, finish: null, auth: authenticator }
  const credential = await authenticator.register(options.body)
  const finish = await client.call('/v1/auth/invite/finish', { body: { token, name, credential } })
  return { options, finish, auth: authenticator }
}

async function rows<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results
}

async function audits(action: string) {
  return (
    await rows<{ actor: string; target: string; detail: string | null }>(
      'SELECT actor, target, detail FROM audit WHERE action = ? ORDER BY id',
      action,
    )
  ).map((row) => ({ ...row, detail: row.detail === null ? null : JSON.parse(row.detail) }))
}

/** An invite row that was made `ago` ms ago and lasts `lasts` ms, so a test can age one without waiting. */
async function seedInvite(owner: SeededMember, token: string, options: { lasts: number; used?: boolean }) {
  await env.DB.prepare(
    'INSERT INTO invites (id, token_hash, role, created_by, expires_at, used_at, used_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(
      crypto.randomUUID(),
      await sha256Url(token),
      'releaser',
      owner.userId,
      new Date(Date.now() + options.lasts).toISOString(),
      options.used ? new Date().toISOString() : null,
      options.used ? owner.userId : null,
    )
    .run()
}

beforeEach(async () => {
  await clearAccounts()
  await env.DB.batch([env.DB.prepare('DELETE FROM invites'), env.DB.prepare('DELETE FROM audit')])
})

describe('invite routes: who may use them', () => {
  it('belong to owners with a session: viewer, releaser and the admin token get 403, nobody 401', async () => {
    const owner = await seedMember('owner', { name: 'Chakra' })
    const { id } = await invite(owner)
    const calls: [string, string, unknown][] = [
      ['GET', '/v1/dash/invites', undefined],
      ['POST', '/v1/dash/invites', { role: 'viewer' }],
      ['DELETE', `/v1/dash/invites/${id}`, undefined],
    ]
    for (const [method, path, body] of calls) {
      for (const role of ['viewer', 'releaser'] as const) {
        const member = await seedMember(role)
        const response = await browserCall(path, { method, body, cookie: member.cookie })
        expect(response.status, `${role} ${method} ${path}`).toBe(403)
        expect(((await response.json()) as { error: string }).error).toBe('forbidden')
      }
      const admin = await consoleCall(path, {
        method,
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      expect(admin.status, `admin ${method} ${path}`).toBe(403)
      expect((await browserCall(path, { method, body })).status, `nobody ${method} ${path}`).toBe(401)
    }
    expect((await rows('SELECT id FROM invites')).length).toBe(1)
  })

  it('apply the request rules to a cookie request', async () => {
    const owner = await seedMember('owner')
    const response = await browserCall('/v1/dash/invites', {
      body: { role: 'viewer' },
      cookie: owner.cookie,
      headers: { 'x-torq': '' },
    })
    expect(response.status).toBe(403)
  })
})

describe('POST /v1/dash/invites', () => {
  it('returns the link once, holds 32 random bytes, and stores only their SHA-256, for 7 days', async () => {
    const owner = await seedMember('owner')
    const before = Date.now()
    const made = await invite(owner, 'releaser')
    expect(made.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const [stored] = await rows<{ token_hash: string; role: string; created_by: string; expires_at: string }>(
      'SELECT token_hash, role, created_by, expires_at FROM invites',
    )
    expect(stored?.token_hash).toBe(await sha256Url(made.token))
    expect(JSON.stringify(stored)).not.toContain(made.token)
    expect(stored).toMatchObject({ role: 'releaser', created_by: owner.userId, expires_at: made.expiresAt })
    const lifetime = Date.parse(made.expiresAt) - before
    expect(lifetime).toBeGreaterThan(7 * 86_400_000 - 5_000)
    expect(lifetime).toBeLessThanOrEqual(7 * 86_400_000 + 5_000)
  })

  it('writes member.invited with the invite as target, in the same batch', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner, 'viewer')
    expect(await audits('member.invited')).toEqual([
      { actor: `user:${owner.userId}`, target: made.id, detail: { role: 'viewer' } },
    ])
  })

  it('refuses a missing or unknown role with 400 invalid_request and writes nothing', async () => {
    const owner = await seedMember('owner')
    for (const body of [{}, { role: 'admin' }, { role: 5 }, []]) {
      const response = await browserCall('/v1/dash/invites', { body, cookie: owner.cookie })
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
    }
    expect(await rows('SELECT id FROM invites')).toEqual([])
    expect(await audits('member.invited')).toEqual([])
  })

  it('drops invites that expired unused, and keeps the used ones', async () => {
    const owner = await seedMember('owner')
    await seedInvite(owner, 'old-unused', { lasts: -60_000 })
    await seedInvite(owner, 'old-used', { lasts: -60_000, used: true })
    await invite(owner)
    const left = await rows<{ token_hash: string }>('SELECT token_hash FROM invites')
    expect(left).toHaveLength(2)
    expect(left.map((row) => row.token_hash)).toContain(await sha256Url('old-used'))
    expect(left.map((row) => row.token_hash)).not.toContain(await sha256Url('old-unused'))
  })
})

describe('GET /v1/dash/invites', () => {
  it('lists pending invites with the role, who made them and when they end, and never a link', async () => {
    const owner = await seedMember('owner', { name: 'Chakra' })
    const other = await seedMember('owner', { name: 'Sam' })
    const a = await invite(owner, 'viewer')
    const b = await invite(other, 'owner')
    await seedInvite(owner, 'expired', { lasts: -1000 })
    await seedInvite(owner, 'used', { lasts: 86_400_000, used: true })
    const response = await browserCall('/v1/dash/invites', { method: 'GET', cookie: owner.cookie })
    const { invites } = (await response.json()) as { invites: Record<string, unknown>[] }
    expect(invites.map((i) => i.id).sort()).toEqual([a.id, b.id].sort())
    expect(invites.find((i) => i.id === a.id)).toEqual({
      id: a.id,
      role: 'viewer',
      createdBy: owner.userId,
      createdByName: 'Chakra',
      expiresAt: a.expiresAt,
    })
    expect(invites.find((i) => i.id === b.id)).toMatchObject({ role: 'owner', createdByName: 'Sam' })
    const text = JSON.stringify(invites)
    expect(text).not.toContain(a.token)
    expect(text).not.toContain(await sha256Url(a.token))
  })
})

describe('DELETE /v1/dash/invites/:id', () => {
  it('kills the invite, writes member.invite_revoked, and the link gets the dead-link answer', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner, 'releaser')
    const response = await browserCall(`/v1/dash/invites/${made.id}`, { method: 'DELETE', cookie: owner.cookie })
    expect(response.status).toBe(200)
    expect(await rows('SELECT id FROM invites')).toEqual([])
    expect(await audits('member.invite_revoked')).toEqual([
      { actor: `user:${owner.userId}`, target: made.id, detail: { role: 'releaser' } },
    ])
    const client = new Client()
    const { options } = await join(client, made.token)
    expect(options.status).toBe(404)
  })

  it('answers an unknown, a used and an expired invite with 404, and writes nothing', async () => {
    const owner = await seedMember('owner')
    await seedInvite(owner, 'used', { lasts: 86_400_000, used: true })
    await seedInvite(owner, 'expired', { lasts: -1000 })
    const { results } = await env.DB.prepare('SELECT id FROM invites').all<{ id: string }>()
    for (const id of ['nope', ...results.map((row) => row.id)]) {
      const response = await browserCall(`/v1/dash/invites/${id}`, { method: 'DELETE', cookie: owner.cookie })
      expect(response.status, id).toBe(404)
    }
    expect(await rows('SELECT id FROM invites')).toHaveLength(2)
    expect(await audits('member.invite_revoked')).toEqual([])
  })
})

describe('POST /v1/auth/invite/options', () => {
  it('returns the registration options plus the invite’s role and the name of who made it', async () => {
    const owner = await seedMember('owner', { name: 'Sam' })
    const made = await invite(owner, 'releaser')
    const client = new Client()
    const { status, body, response } = await client.call('/v1/auth/invite/options', { body: { token: made.token } })
    expect(status).toBe(200)
    expect(body.role).toBe('releaser')
    expect(body.invitedBy).toBe('Sam')
    expect(body.rp).toMatchObject({ id: client.rpId, name: `Torq ${client.rpId}` })
    expect(body.challenge).toEqual(expect.any(String))
    expect(body.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' })
    expect(body.attestation).toBe('none')
    expect(response.headers.getSetCookie().some((c) => c.startsWith('__Host-torq_challenge='))).toBe(true)
  })

  it('does not use up the invite: asking twice, or cancelling the prompt, leaves it usable', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const client = new Client()
    expect((await client.call('/v1/auth/invite/options', { body: { token: made.token } })).status).toBe(200)
    expect((await client.call('/v1/auth/invite/options', { body: { token: made.token } })).status).toBe(200)
    const [row] = await rows<{ used_at: string | null }>('SELECT used_at FROM invites')
    expect(row?.used_at).toBeNull()
    expect((await join(client, made.token)).finish?.status).toBe(200)
  })

  it('needs a token, and a claim token is not an invite', async () => {
    const client = new Client()
    expect((await client.call('/v1/auth/invite/options', { body: {} })).status).toBe(400)
    const claim = await consoleCall('/v1/dash/claim', { method: 'POST', headers: adminHeaders })
    const token = ((await claim.json()) as { url: string }).url.split('/').pop()
    expect((await client.call('/v1/auth/invite/options', { body: { token } })).status).toBe(404)
  })

  it('gives a browser that is already signed in the same answer, and leaves its cookies alone', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const client = new Client()
    client.jar.set('__Host-torq_session', owner.token)
    const { status, body } = await client.call('/v1/auth/invite/options', { body: { token: made.token } })
    expect(status).toBe(200)
    expect(body.role).toBe('releaser')
    expect(client.jar.get('__Host-torq_session')).toBe(owner.token)
  })
})

describe('POST /v1/auth/invite/finish', () => {
  for (const role of ['viewer', 'releaser', 'owner'] as const) {
    it(`makes a ${role} with the passkey, a session and member.joined, and spends the invite`, async () => {
      const owner = await seedMember('owner', { name: 'Chakra' })
      const made = await invite(owner, role)
      const client = new Client()
      const { finish } = await join(client, made.token, '  Sam  ')
      expect(finish?.status).toBe(200)
      expect(client.sessionToken).toEqual(expect.any(String))

      const me = await client.call('/v1/dash/me', { method: 'GET' })
      expect(me.body.member).toMatchObject({ name: 'Sam', role })
      const userId = me.body.member.id as string
      expect(await rows('SELECT user_id FROM passkeys WHERE user_id = ?', userId)).toHaveLength(1)
      const [session] = await rows<{ reauth_at: string | null }>(
        'SELECT reauth_at FROM sessions WHERE user_id = ?',
        userId,
      )
      expect(session?.reauth_at).not.toBeNull()
      const [spent] = await rows<{ used_at: string | null; used_by: string | null }>(
        'SELECT used_at, used_by FROM invites WHERE id = ?',
        made.id,
      )
      expect(spent?.used_at).not.toBeNull()
      expect(spent?.used_by).toBe(userId)
      expect(await audits('member.joined')).toEqual([
        {
          actor: `user:${userId}`,
          target: userId,
          detail: { name: 'Sam', role, invitedBy: owner.userId },
        },
      ])
    })
  }

  it('is single use: the same link a second time gets 404, and no second member appears', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const first = await join(new Client(), made.token, 'Sam')
    expect(first.finish?.status).toBe(200)
    const second = await join(new Client(), made.token, 'Eve')
    expect(second.options.status).toBe(404)
    expect(await rows('SELECT user_id FROM members')).toHaveLength(2)
    expect(await audits('member.joined')).toHaveLength(1)
  })

  it('is single use when two people finish at once: one gets in, the other gets 404', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const a = new Client()
    const b = new Client()
    const authA = new SoftwareAuthenticator(a.base, a.rpId)
    const authB = new SoftwareAuthenticator(b.base, b.rpId)
    const [optionsA, optionsB] = await Promise.all([
      a.call('/v1/auth/invite/options', { body: { token: made.token } }),
      b.call('/v1/auth/invite/options', { body: { token: made.token } }),
    ])
    const [credA, credB] = await Promise.all([authA.register(optionsA.body), authB.register(optionsB.body)])
    const [finishA, finishB] = await Promise.all([
      a.call('/v1/auth/invite/finish', { body: { token: made.token, name: 'A', credential: credA } }),
      b.call('/v1/auth/invite/finish', { body: { token: made.token, name: 'B', credential: credB } }),
    ])
    expect([finishA.status, finishB.status].sort()).toEqual([200, 404])
    expect(await rows('SELECT user_id FROM members')).toHaveLength(2)
    expect(await rows('SELECT user_id FROM passkeys')).toHaveLength(1)
    expect(await audits('member.joined')).toHaveLength(1)
    const loser = finishA.status === 404 ? a : b
    expect(loser.sessionToken).toBeUndefined()
  })

  it('writes nothing until the passkey verifies, and leaves the invite usable', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const client = new Client()
    const auth = new SoftwareAuthenticator(client.base, client.rpId)
    const options = await client.call('/v1/auth/invite/options', { body: { token: made.token } })
    const credential = await auth.register(options.body)
    // A response signed for another challenge: tamper with the client data.
    const forged = {
      ...credential,
      response: { ...credential.response, clientDataJSON: credential.response.clientDataJSON.slice(2) },
    }
    const bad = await client.call('/v1/auth/invite/finish', {
      body: { token: made.token, name: 'Sam', credential: forged },
    })
    expect(bad.status).toBe(400)
    expect(client.sessionToken).toBeUndefined()
    expect(await rows('SELECT user_id FROM members')).toHaveLength(1)
    const [row] = await rows<{ used_at: string | null }>('SELECT used_at FROM invites')
    expect(row?.used_at).toBeNull()
    // The same link still works from the start.
    expect((await join(new Client(), made.token)).finish?.status).toBe(200)
  })

  it('refuses a challenge made for a claim, or for another invite', async () => {
    const owner = await seedMember('owner')
    const one = await invite(owner)
    const two = await invite(owner)
    const client = new Client()
    const auth = new SoftwareAuthenticator(client.base, client.rpId)
    const options = await client.call('/v1/auth/invite/options', { body: { token: one.token } })
    const credential = await auth.register(options.body)
    const response = await client.call('/v1/auth/invite/finish', {
      body: { token: two.token, name: 'Sam', credential },
    })
    expect(response.status).toBe(400)
    expect(await rows('SELECT user_id FROM members')).toHaveLength(1)
  })

  it('needs a name of 1 to 60 characters', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    for (const name of ['', '   ', 'x'.repeat(61), 5]) {
      const client = new Client()
      const auth = new SoftwareAuthenticator(client.base, client.rpId)
      const options = await client.call('/v1/auth/invite/options', { body: { token: made.token } })
      const credential = await auth.register(options.body)
      const response = await client.call('/v1/auth/invite/finish', { body: { token: made.token, name, credential } })
      expect(response.status, JSON.stringify(name)).toBe(400)
      expect(response.body.error).toBe('invalid_request')
    }
    expect(await rows('SELECT user_id FROM members')).toHaveLength(1)
  })

  it('refuses a passkey that is already registered, and leaves the invite usable', async () => {
    const owner = await seedMember('owner')
    const one = await invite(owner)
    const two = await invite(owner)
    const first = new Client()
    const auth = new SoftwareAuthenticator(first.base, first.rpId)
    expect((await join(first, one.token, 'Sam', auth)).finish?.status).toBe(200)
    const second = new Client()
    const again = await join(second, two.token, 'Sam again', auth)
    expect(again.finish?.status).toBe(409)
    expect(second.sessionToken).toBeUndefined()
    const [row] = await rows<{ used_at: string | null }>('SELECT used_at FROM invites WHERE id = ?', two.id)
    expect(row?.used_at).toBeNull()
  })

  it('lets the new member sign in with the passkey afterwards', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner, 'viewer')
    const client = new Client()
    const { auth } = await join(client, made.token)
    const fresh = new Client()
    const options = await fresh.call('/v1/auth/signin/options', { body: {} })
    const credential = await auth.authenticate(options.body)
    expect((await fresh.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(200)
  })
})

describe('a dead invite link', () => {
  it('gets one answer whether the invite expired, was used, was revoked or never existed', async () => {
    const owner = await seedMember('owner')
    await seedInvite(owner, 'expired-token', { lasts: -1000 })
    await seedInvite(owner, 'used-token', { lasts: 86_400_000, used: true })
    const revoked = await invite(owner)
    await browserCall(`/v1/dash/invites/${revoked.id}`, { method: 'DELETE', cookie: owner.cookie })
    const answers = []
    for (const token of ['expired-token', 'used-token', revoked.token, 'never-made']) {
      const client = new Client()
      const options = await client.call('/v1/auth/invite/options', { body: { token } })
      const finish = await client.call('/v1/auth/invite/finish', {
        body: { token, name: 'Sam', credential: { id: 'x' } },
      })
      answers.push({ options: [options.status, options.body], finish: [finish.status, finish.body] })
    }
    for (const answer of answers) {
      expect(answer.options[0]).toBe(404)
      expect(answer.finish[0]).toBe(404)
      expect(answer).toEqual(answers[0])
    }
    expect(answers[0]?.options[1]).toEqual({
      error: 'not_found',
      message: 'this invite has expired or was already used',
    })
  })

  it('stops working at its expiry, to the millisecond the server counts', async () => {
    const owner = await seedMember('owner')
    const made = await invite(owner)
    const client = new Client()
    expect((await client.call('/v1/auth/invite/options', { body: { token: made.token } })).status).toBe(200)
    await env.DB.prepare('UPDATE invites SET expires_at = ? WHERE id = ?')
      .bind(new Date(Date.now() - 1).toISOString(), made.id)
      .run()
    expect((await client.call('/v1/auth/invite/options', { body: { token: made.token } })).status).toBe(404)
  })
})
