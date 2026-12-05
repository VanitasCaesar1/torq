import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Url } from '../src/encoding'
import { adminHeaders, browserCall, Client, clearAccounts, consoleCall, ORIGIN, seedMember } from './console-helpers'
import { SoftwareAuthenticator } from './webauthn'

/** Asks the console for a claim or recovery link with the admin token, and returns the token in it. */
async function link(kind: 'claim' | 'recover' = 'claim', base = ORIGIN, overrides = {}): Promise<string> {
  const response = await consoleCall('/v1/dash/' + kind, { method: 'POST', headers: adminHeaders }, overrides, base)
  expect(response.status).toBe(200)
  const { url } = (await response.json()) as { url: string }
  expect(url.startsWith(`${base}/${kind}/`)).toBe(true)
  return url.slice(`${base}/${kind}/`.length)
}

/** Walks the claim ceremony the way the console's page does. */
async function register(client: Client, token: string, name = 'Chakra', auth?: SoftwareAuthenticator) {
  const authenticator = auth ?? new SoftwareAuthenticator(client.base, client.rpId)
  const options = await client.call('/v1/auth/claim/options', { body: { token } })
  if (options.status !== 200) return { options, finish: null, auth: authenticator }
  const credential = await authenticator.register(options.body)
  const finish = await client.call('/v1/auth/claim/finish', { body: { token, name, credential } })
  return { options, finish, auth: authenticator }
}

async function signIn(client: Client, auth: SoftwareAuthenticator) {
  const options = await client.call('/v1/auth/signin/options', { body: {} })
  const credential = await auth.authenticate(options.body)
  const finish = await client.call('/v1/auth/signin/finish', { body: { credential } })
  return { options, finish }
}

async function count(table: string, where = '1 = 1'): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<{ n: number }>()
  return row?.n ?? 0
}

beforeEach(clearAccounts)

describe('claim and recovery links (admin token)', () => {
  it('makes a link that holds 32 random bytes, and stores only its SHA-256, for 15 minutes', async () => {
    const before = Date.now()
    const token = await link('claim')
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const rows = (await env.DB.prepare('SELECT token_hash, purpose, expires_at, used_at FROM claims').all())
      .results as {
      token_hash: string
      purpose: string
      expires_at: string
      used_at: string | null
    }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.token_hash).toBe(await sha256Url(token))
    expect(JSON.stringify(rows)).not.toContain(token)
    expect(rows[0]?.purpose).toBe('owner')
    expect(rows[0]?.used_at).toBeNull()
    const lifetime = Date.parse(rows[0]?.expires_at ?? '') - before
    expect(lifetime).toBeGreaterThan(14 * 60_000)
    expect(lifetime).toBeLessThanOrEqual(15 * 60_000 + 5_000)
    expect((await link('recover')).length).toBe(43)
  })

  it('belongs to the admin token alone: no credential 401, a member of any role 403', async () => {
    for (const kind of ['claim', 'recover']) {
      expect((await browserCall(`/v1/dash/${kind}`)).status).toBe(401)
      const wrong = { authorization: 'Bearer wrong' }
      expect((await consoleCall(`/v1/dash/${kind}`, { method: 'POST', headers: wrong })).status).toBe(401)
      for (const role of ['viewer', 'releaser', 'owner'] as const) {
        const member = await seedMember(role)
        const response = await browserCall(`/v1/dash/${kind}`, { cookie: member.cookie })
        expect(response.status, `${kind} as ${role}`).toBe(403)
        expect(((await response.json()) as { error: string }).error).toBe('forbidden')
      }
    }
    expect(await count('claims')).toBe(0)
  })

  it('applies the request rules to a cookie request, and none to a bearer request', async () => {
    const member = await seedMember('owner')
    const cookie = member.cookie
    const rules = [
      { name: 'no X-Torq', headers: { 'x-torq': '' }, status: 403 },
      { name: 'wrong Origin', headers: { origin: 'https://evil.example' }, status: 403 },
      { name: 'text/plain', headers: { 'content-type': 'text/plain' }, status: 415 },
      { name: 'a form', headers: { 'content-type': 'application/x-www-form-urlencoded' }, status: 415 },
    ]
    for (const rule of rules) {
      const headers: Record<string, string> = {
        cookie,
        origin: ORIGIN,
        'x-torq': '1',
        'content-type': 'application/json',
      }
      Object.assign(headers, rule.headers)
      if (headers['x-torq'] === '') delete headers['x-torq']
      const response = await consoleCall('/v1/dash/claim', { method: 'POST', headers, body: '{}' })
      expect(response.status, rule.name).toBe(rule.status)
    }
    // The admin token sends none of them, and does not need to.
    expect((await consoleCall('/v1/dash/claim', { method: 'POST', headers: adminHeaders })).status).toBe(200)
  })

  it('refuses a claim link once an owner with a passkey exists, and still makes a recovery link', async () => {
    await seedMember('owner', { withPasskey: true })
    const response = await consoleCall('/v1/dash/claim', { method: 'POST', headers: adminHeaders })
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toBe('conflict')
    expect((await consoleCall('/v1/dash/recover', { method: 'POST', headers: adminHeaders })).status).toBe(200)
  })

  it('makes a claim link while the only owner has no passkey, and for viewers who do', async () => {
    await seedMember('owner')
    await seedMember('viewer', { withPasskey: true })
    expect((await consoleCall('/v1/dash/claim', { method: 'POST', headers: adminHeaders })).status).toBe(200)
  })
})

describe('claim', () => {
  it('creates the first owner in one batch, and signs them in', async () => {
    const client = new Client()
    const token = await link()
    const { options, finish } = await register(client, token, '  Chakra  ')
    expect(options.status).toBe(200)
    expect(options.body.rp).toEqual({ id: 'console.test', name: 'Torq console.test' })
    expect(options.body.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' })
    expect(options.body.attestation).toBe('none')
    expect(options.body.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toEqual([-7, -257])
    expect(options.body.timeout).toBe(60_000)
    expect(finish?.status).toBe(200)

    const session = finish?.response.headers.getSetCookie().find((c) => c.startsWith('__Host-torq_session=')) as string
    expect(session).toContain('Max-Age=2592000')
    for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) expect(session).toContain(attribute)

    const me = await client.call('/v1/dash/me', { method: 'GET' })
    expect(me.body.member).toMatchObject({ name: 'Chakra', role: 'owner' })

    expect(await count('users')).toBe(1)
    expect(await count('members', "role = 'owner'")).toBe(1)
    expect(await count('passkeys')).toBe(1)
    const spent = await env.DB.prepare('SELECT used_at FROM claims').first<{ used_at: string | null }>()
    expect(spent?.used_at).not.toBeNull()
    // The member's id is the 16-byte user handle, and the passkey is theirs.
    const passkey = await env.DB.prepare('SELECT user_id FROM passkeys').first<{ user_id: string }>()
    expect(passkey?.user_id).toBe(me.body.member.id)
    expect(options.body.user.id).toBe(me.body.member.id)
  })

  it('writes owner.claimed by admin-token in the same batch, with the new member as its target', async () => {
    const client = new Client()
    const { finish } = await register(client, await link())
    expect(finish?.status).toBe(200)
    const me = await client.call('/v1/dash/me', { method: 'GET' })
    const rows = (
      await env.DB.prepare('SELECT actor, action, target, detail FROM audit WHERE action LIKE ?').bind('owner.%').all()
    ).results as { actor: string; action: string; target: string; detail: string }[]
    const mine = rows.filter((r) => r.target === me.body.member.id)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ actor: 'admin-token', action: 'owner.claimed' })
    expect(JSON.parse(mine[0]?.detail ?? '')).toEqual({ name: 'Chakra' })
  })

  it('stores a session by its hash, and starts reauth_at at sign-in', async () => {
    const client = new Client()
    await register(client, await link())
    const token = client.sessionToken as string
    const row = await env.DB.prepare('SELECT * FROM sessions').first<Record<string, string | null>>()
    expect(row?.id_hash).toBe(await sha256Url(token))
    expect(JSON.stringify(row)).not.toContain(token)
    expect(row?.reauth_at).toBe(row?.refreshed_at)
    // No IP address and no user agent are stored anywhere.
    expect(Object.keys(row ?? {}).sort()).toEqual(['expires_at', 'id_hash', 'reauth_at', 'refreshed_at', 'user_id'])
  })

  it('is single use: the second finish and a second options call both get 404', async () => {
    const token = await link()
    const first = await register(new Client(), token)
    expect(first.finish?.status).toBe(200)
    const again = await register(new Client(), token)
    expect(again.options.status).toBe(404)
    expect((again.options.body as { error: string }).error).toBe('not_found')
  })

  it('refuses a second finish with the same token and a fresh challenge, and creates nothing more', async () => {
    const token = await link()
    const a = new Client()
    const b = new Client()
    // Both browsers fetch options while the link is still good, then finish one after the other.
    const optionsA = await a.call('/v1/auth/claim/options', { body: { token } })
    const optionsB = await b.call('/v1/auth/claim/options', { body: { token } })
    const authA = new SoftwareAuthenticator(a.base, a.rpId)
    const authB = new SoftwareAuthenticator(b.base, b.rpId)
    const doneA = await a.call('/v1/auth/claim/finish', {
      body: { token, name: 'A', credential: await authA.register(optionsA.body) },
    })
    const doneB = await b.call('/v1/auth/claim/finish', {
      body: { token, name: 'B', credential: await authB.register(optionsB.body) },
    })
    expect(doneA.status).toBe(200)
    // The link is spent: the loser is told it is dead, and nothing of B was written.
    expect(doneB.status).toBe(404)
    expect(await count('users')).toBe(1)
    expect(await count('passkeys')).toBe(1)
    expect(await count('sessions')).toBe(1)
  })

  it('expires after 15 minutes', async () => {
    const token = await link()
    await env.DB.prepare('UPDATE claims SET expires_at = ?')
      .bind(new Date(Date.now() - 1000).toISOString())
      .run()
    const { options } = await register(new Client(), token)
    expect(options.status).toBe(404)
    expect(await count('users')).toBe(0)
  })

  it('answers an unknown token like a used one, and a missing token with 400', async () => {
    const client = new Client()
    expect((await client.call('/v1/auth/claim/options', { body: { token: 'nope' } })).status).toBe(404)
    expect((await client.call('/v1/auth/claim/options', { body: {} })).status).toBe(400)
  })

  it('commits only after the passkey verifies: bad answers write nothing and leave the link usable', async () => {
    const token = await link()
    const client = new Client()
    const options = await client.call('/v1/auth/claim/options', { body: { token } })
    const auth = new SoftwareAuthenticator(client.base, client.rpId)
    const credential = await auth.register(options.body)

    // A signature over the wrong challenge: the options of another request.
    const other = new Client()
    const otherOptions = await other.call('/v1/auth/claim/options', { body: { token } })
    const wrong = await new SoftwareAuthenticator(client.base, client.rpId).register({
      ...options.body,
      challenge: otherOptions.body.challenge,
    })
    const badChallenge = await client.call('/v1/auth/claim/finish', {
      body: { token, name: 'Chakra', credential: wrong },
    })
    expect(badChallenge.status).toBe(400)
    expect(badChallenge.body.error).toBe('invalid_request')
    expect(await count('users')).toBe(0)
    expect(await count('sessions')).toBe(0)
    expect(await count('claims', 'used_at IS NOT NULL')).toBe(0)

    // The challenge was used up, so a new page load starts again, with the same link.
    const retry = await register(client, token)
    expect(retry.finish?.status).toBe(200)
    expect(credential.id).not.toBe(retry.auth.credentialId)
  })

  it('refuses a registration from the wrong origin and one without user verification', async () => {
    const token = await link()
    const client = new Client()
    const options = await client.call('/v1/auth/claim/options', { body: { token } })
    const phisher = new SoftwareAuthenticator('https://evil.example', client.rpId)
    const forged = await phisher.register(options.body)
    expect(
      (await client.call('/v1/auth/claim/finish', { body: { token, name: 'X', credential: forged } })).status,
    ).toBe(400)

    const again = await client.call('/v1/auth/claim/options', { body: { token } })
    const noUv = new SoftwareAuthenticator(client.base, client.rpId, { uv: false })
    const credential = await noUv.register(again.body)
    expect((await client.call('/v1/auth/claim/finish', { body: { token, name: 'X', credential } })).status).toBe(400)
    expect(await count('users')).toBe(0)
  })

  it('a cancelled passkey prompt (options, then nothing) leaves the link usable', async () => {
    const token = await link()
    const client = new Client()
    expect((await client.call('/v1/auth/claim/options', { body: { token } })).status).toBe(200)
    expect((await client.call('/v1/auth/claim/options', { body: { token } })).status).toBe(200)
    expect((await register(new Client(), token)).finish?.status).toBe(200)
  })

  it('needs the finish to name the same link its options came from, and a challenge cookie', async () => {
    const tokenA = await link()
    const tokenB = await link()
    const client = new Client()
    const options = await client.call('/v1/auth/claim/options', { body: { token: tokenA } })
    const credential = await new SoftwareAuthenticator(client.base, client.rpId).register(options.body)
    expect(
      (await client.call('/v1/auth/claim/finish', { body: { token: tokenB, name: 'X', credential } })).status,
    ).toBe(400)
    const naked = new Client()
    expect((await naked.call('/v1/auth/claim/finish', { body: { token: tokenA, name: 'X', credential } })).status).toBe(
      400,
    )
    expect(await count('users')).toBe(0)
  })

  it('takes a name of 1 to 60 characters and refuses anything else with 400 invalid_request', async () => {
    for (const name of ['', '   ', 'x'.repeat(61), 'é'.repeat(61), 42, null, undefined]) {
      const token = await link()
      const client = new Client()
      const options = await client.call('/v1/auth/claim/options', { body: { token } })
      const credential = await new SoftwareAuthenticator(client.base, client.rpId).register(options.body)
      const finish = await client.call('/v1/auth/claim/finish', { body: { token, name, credential } })
      expect(finish.status, String(name)).toBe(400)
      expect(finish.body.error).toBe('invalid_request')
      await clearAccounts()
    }
    expect(await count('users')).toBe(0)
    // 60 characters is fine, counted as characters rather than bytes.
    const { finish } = await register(new Client(), await link(), 'é'.repeat(60))
    expect(finish?.status).toBe(200)
    expect((await env.DB.prepare('SELECT name FROM users').first<{ name: string }>())?.name).toBe('é'.repeat(60))
  })

  it('keeps the link usable after a refused name, and the challenge too', async () => {
    const token = await link()
    const client = new Client()
    const options = await client.call('/v1/auth/claim/options', { body: { token } })
    const credential = await new SoftwareAuthenticator(client.base, client.rpId).register(options.body)
    expect((await client.call('/v1/auth/claim/finish', { body: { token, name: '', credential } })).status).toBe(400)
    // The same answer, with a name this time: the challenge was not spent by the 400.
    expect((await client.call('/v1/auth/claim/finish', { body: { token, name: 'Chakra', credential } })).status).toBe(
      200,
    )
  })

  it('is refused with 409 when an owner with a passkey exists, at options and at finish', async () => {
    const token = await link()
    expect((await register(new Client(), token)).finish?.status).toBe(200)
    // A second claim link made before the owner existed is dead on arrival.
    await env.DB.prepare("INSERT INTO claims (token_hash, purpose, expires_at) VALUES (?, 'owner', ?)")
      .bind(await sha256Url('second'), new Date(Date.now() + 600_000).toISOString())
      .run()
    const refused = await new Client().call('/v1/auth/claim/options', { body: { token: 'second' } })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('conflict')
  })

  it('is refused at finish too, when another claim made an owner after this one started', async () => {
    const [tokenA, tokenB] = [await link(), await link()]
    const a = new Client()
    const b = new Client()
    const optionsA = await a.call('/v1/auth/claim/options', { body: { token: tokenA } })
    const optionsB = await b.call('/v1/auth/claim/options', { body: { token: tokenB } })
    const done = await a.call('/v1/auth/claim/finish', {
      body: {
        token: tokenA,
        name: 'A',
        credential: await new SoftwareAuthenticator(a.base, a.rpId).register(optionsA.body),
      },
    })
    expect(done.status).toBe(200)
    const late = await b.call('/v1/auth/claim/finish', {
      body: {
        token: tokenB,
        name: 'B',
        credential: await new SoftwareAuthenticator(b.base, b.rpId).register(optionsB.body),
      },
    })
    expect(late.status).toBe(409)
    expect(await count('users')).toBe(1)
    // The refused claim's link is not spent.
    expect(await count('claims', 'used_at IS NULL')).toBe(1)
  })

  it('does not count an owner without a passkey as an owner', async () => {
    await seedMember('owner')
    const { finish } = await register(new Client(), await link())
    expect(finish?.status).toBe(200)
  })

  it('refuses a passkey that is already registered, rolls everything back and keeps the link', async () => {
    const auth = new SoftwareAuthenticator(ORIGIN, 'console.test')
    const first = new Client()
    await register(first, await link('recover'), 'One', auth)
    const token = await link('recover')
    const second = new Client()
    const options = await second.call('/v1/auth/claim/options', { body: { token } })
    // The same credential id again.
    const reuse = await auth.register(options.body)
    const done = await second.call('/v1/auth/claim/finish', { body: { token, name: 'Two', credential: reuse } })
    expect(done.status).toBe(409)
    expect(await count('users')).toBe(1)
    expect(await count('claims', 'used_at IS NULL')).toBe(1)
  })

  it('prunes expired challenges when it stores a new one', async () => {
    await env.DB.prepare(
      "INSERT INTO auth_challenges (id, kind, challenge, expires_at) VALUES ('old', 'registration', 'c', ?)",
    )
      .bind(new Date(Date.now() - 1000).toISOString())
      .run()
    await new Client().call('/v1/auth/signin/options', { body: {} })
    expect(await count('auth_challenges', "id = 'old'")).toBe(0)
  })
})

describe('recovery', () => {
  it('adds an owner beside one who has a passkey, and writes owner.recovered', async () => {
    const existing = await seedMember('owner', { withPasskey: true })
    const client = new Client()
    const { finish } = await register(client, await link('recover'), 'Second owner')
    expect(finish?.status).toBe(200)
    expect(await count('members', "role = 'owner'")).toBe(2)
    expect(await count('users', `id = '${existing.userId}'`)).toBe(1)
    const row = await env.DB.prepare("SELECT actor, action FROM audit WHERE action = 'owner.recovered'").first()
    expect(row).toEqual({ actor: 'admin-token', action: 'owner.recovered' })
  })

  it('replaces an owner who has no passkey: their membership, user and sessions go', async () => {
    const lost = await seedMember('owner')
    const viewer = await seedMember('viewer')
    expect(await count('sessions', `user_id = '${lost.userId}'`)).toBe(1)
    const client = new Client()
    const { finish } = await register(client, await link('recover'), 'New owner')
    expect(finish?.status).toBe(200)
    expect(await count('members', `user_id = '${lost.userId}'`)).toBe(0)
    expect(await count('users', `id = '${lost.userId}'`)).toBe(0)
    expect(await count('sessions', `user_id = '${lost.userId}'`)).toBe(0)
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: lost.cookie } })).status).toBe(401)
    // Everyone else stays.
    expect(await count('members', `user_id = '${viewer.userId}'`)).toBe(1)
    expect(await count('members', "role = 'owner'")).toBe(1)
    expect((await client.call('/v1/dash/me', { method: 'GET' })).body.member.role).toBe('owner')
  })

  it('is single use and expires like a claim link', async () => {
    const token = await link('recover')
    expect((await register(new Client(), token)).finish?.status).toBe(200)
    expect((await register(new Client(), token)).options.status).toBe(404)
    const late = await link('recover')
    await env.DB.prepare('UPDATE claims SET expires_at = ? WHERE used_at IS NULL')
      .bind(new Date(Date.now() - 1000).toISOString())
      .run()
    expect((await register(new Client(), late)).options.status).toBe(404)
  })
})

describe('sign-in and sign-out', () => {
  async function ownerWithPasskey() {
    const client = new Client()
    const { auth } = await register(client, await link(), 'Chakra')
    return { client, auth }
  }

  it('offers discoverable passkeys: no allowCredentials, user verification required', async () => {
    const response = await new Client().call('/v1/auth/signin/options', { body: {} })
    expect(response.status).toBe(200)
    expect(response.body.allowCredentials ?? []).toEqual([])
    expect(response.body.userVerification).toBe('required')
    expect(response.body.rpId).toBe('console.test')
  })

  it('opens a session with a passkey, records its use, and bumps the signature counter', async () => {
    const { auth } = await ownerWithPasskey()
    const again = new Client()
    const { finish } = await signIn(again, auth)
    expect(finish.status).toBe(200)
    expect(again.sessionToken).toBeDefined()
    expect((await again.call('/v1/dash/me', { method: 'GET' })).body.member.name).toBe('Chakra')
    const passkey = await env.DB.prepare('SELECT sign_count, last_used_at FROM passkeys').first<{
      sign_count: number
      last_used_at: string | null
    }>()
    expect(passkey?.sign_count).toBe(auth.counter)
    expect(passkey?.last_used_at).not.toBeNull()
    const session = await env.DB.prepare('SELECT reauth_at, refreshed_at FROM sessions WHERE id_hash = ?')
      .bind(await sha256Url(again.sessionToken as string))
      .first<{ reauth_at: string; refreshed_at: string }>()
    expect(session?.reauth_at).toBe(session?.refreshed_at)
  })

  it('refuses an unknown passkey, a replayed answer, and a signature from another origin, each with 401', async () => {
    const { auth } = await ownerWithPasskey()
    // A passkey the console has never seen.
    const stranger = new SoftwareAuthenticator(ORIGIN, 'console.test')
    const client = new Client()
    const options = await client.call('/v1/auth/signin/options', { body: {} })
    await stranger.register({
      challenge: options.body.challenge,
      rp: { id: 'console.test' },
      user: { id: 'AAAA' },
      pubKeyCredParams: [{ alg: -7 }],
    })
    const unknown = await client.call('/v1/auth/signin/finish', {
      body: { credential: await stranger.authenticate(options.body) },
    })
    expect(unknown.status).toBe(401)

    // The real passkey, answered twice: the challenge is single use.
    const replay = new Client()
    const replayOptions = await replay.call('/v1/auth/signin/options', { body: {} })
    const credential = await auth.authenticate(replayOptions.body)
    expect((await replay.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(200)
    expect((await replay.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(401)

    // A phishing page's origin.
    const phish = new Client()
    const phishOptions = await phish.call('/v1/auth/signin/options', { body: {} })
    const cloned = await auth.authenticate(phishOptions.body)
    const parsed = JSON.parse(atob(cloned.response.clientDataJSON.replace(/-/g, '+').replace(/_/g, '/')))
    parsed.origin = 'https://evil.example'
    cloned.response.clientDataJSON = btoa(JSON.stringify(parsed))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    expect((await phish.call('/v1/auth/signin/finish', { body: { credential: cloned } })).status).toBe(401)
    expect(phish.sessionToken).toBeUndefined()
  })

  it('refuses an answer with no challenge cookie, and a challenge of the other ceremony', async () => {
    const { auth } = await ownerWithPasskey()
    const client = new Client()
    const options = await client.call('/v1/auth/signin/options', { body: {} })
    const credential = await auth.authenticate(options.body)
    expect((await new Client().call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(401)
    // A registration challenge can't be spent on a sign-in.
    const registration = new Client()
    await registration.call('/v1/auth/claim/options', { body: { token: await link('recover') } })
    expect((await registration.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(401)
  })

  it('refuses a challenge after 5 minutes', async () => {
    const dev = { TORQ_DEV: '1' }
    const client = new Client('http://localhost', dev)
    const token = await link('claim', 'http://localhost', dev)
    const auth = new SoftwareAuthenticator('http://localhost', 'localhost')
    const options = await client.call('/v1/auth/claim/options', { body: { token } })
    const credential = await auth.register(options.body)
    const later = new Date(Date.now() + 6 * 60_000).toISOString()
    const finish = await client.call('/v1/auth/claim/finish', {
      body: { token, name: 'Late', credential },
      headers: { 'x-torq-now': later },
    })
    expect(finish.status).toBe(400)
    expect(await count('users')).toBe(0)
  })

  it('works end to end on a local test server, with the dev cookie names and no Secure flag', async () => {
    const dev = { TORQ_DEV: '1' }
    const client = new Client('http://localhost', dev)
    const token = await link('claim', 'http://localhost', dev)
    const auth = new SoftwareAuthenticator('http://localhost', 'localhost')
    const { finish } = await register(client, token, 'Local', auth)
    expect(finish?.status).toBe(200)
    const cookie = finish?.response.headers.getSetCookie().find((c) => c.startsWith('torq_session=')) as string
    expect(cookie).toBeDefined()
    expect(cookie).not.toContain('Secure')
    expect(client.jar.has('torq_session')).toBe(true)
    expect((await client.call('/v1/dash/me', { method: 'GET' })).body.member.name).toBe('Local')
    await client.call('/v1/auth/signout')
    const again = await signIn(client, auth)
    expect(again.finish.status).toBe(200)
  })

  it('signs out: the cookie stops working at once, even with its cache cookie', async () => {
    const { client } = await ownerWithPasskey()
    expect((await client.call('/v1/dash/me', { method: 'GET' })).status).toBe(200)
    const stale = client.cookie
    expect(stale).toContain('__Host-torq_cache=')
    expect((await client.call('/v1/auth/signout')).status).toBe(200)
    // The raw session cookie is useless once its row is gone, and a cache can't stand in without it.
    const sessionOnly = stale
      .split('; ')
      .filter((c) => c.startsWith('__Host-torq_session='))
      .join('; ')
    expect((await consoleCall('/v1/dash/me', { headers: { cookie: sessionOnly } })).status).toBe(401)
    expect(client.jar.has('__Host-torq_session')).toBe(false)
  })

  it('refuses a member who has been removed after their passkey was verified', async () => {
    const { auth } = await ownerWithPasskey()
    await env.DB.prepare('DELETE FROM members').run()
    const sessions = await count('sessions')
    const { finish } = await signIn(new Client(), auth)
    expect(finish.status).toBe(401)
    expect(await count('sessions')).toBe(sessions)
  })
})

describe('reauth', () => {
  async function member() {
    const client = new Client()
    const { auth } = await register(client, await link(), 'Chakra')
    return { client, auth }
  }
  const reauthAtOf = async (client: Client) =>
    (
      await env.DB.prepare('SELECT reauth_at FROM sessions WHERE id_hash = ?')
        .bind(await sha256Url(client.sessionToken as string))
        .first<{ reauth_at: string }>()
    )?.reauth_at

  it('needs a session', async () => {
    const response = await new Client().call('/v1/auth/reauth/options', { body: {} })
    expect(response.status).toBe(401)
    expect((await new Client().call('/v1/auth/reauth/finish', { body: { credential: { id: 'x' } } })).status).toBe(401)
  })

  it("lists only the member's own passkeys, and sets reauth_at to now on a good answer", async () => {
    const { client, auth } = await member()
    // A second member with their own passkey.
    const other = new Client()
    await register(other, await link('recover'), 'Other')
    const before = await reauthAtOf(client)
    const options = await client.call('/v1/auth/reauth/options', { body: {} })
    expect(options.status).toBe(200)
    expect(options.body.allowCredentials.map((c: { id: string }) => c.id)).toEqual([
      Buffer.from(auth.credentialId).toString('base64url'),
    ])
    await new Promise((resolve) => setTimeout(resolve, 5))
    const finish = await client.call('/v1/auth/reauth/finish', {
      body: { credential: await auth.authenticate(options.body) },
    })
    expect(finish.status).toBe(200)
    expect(((await reauthAtOf(client)) ?? '') > (before ?? '')).toBe(true)
  })

  it("refuses another member's credential, and leaves reauth_at alone", async () => {
    const { client } = await member()
    const other = new Client()
    const { auth: otherAuth } = await register(other, await link('recover'), 'Other')
    const before = await reauthAtOf(client)
    const options = await client.call('/v1/auth/reauth/options', { body: {} })
    // The other member's passkey, answering this session's challenge.
    const credential = await otherAuth.authenticate({ ...options.body, allowCredentials: undefined })
    const finish = await client.call('/v1/auth/reauth/finish', { body: { credential } })
    expect(finish.status).toBe(403)
    expect(await reauthAtOf(client)).toBe(before)
  })

  it('ties its challenge to the session: another session and a sign-in cannot use it', async () => {
    const { client, auth } = await member()
    const options = await client.call('/v1/auth/reauth/options', { body: {} })
    const credential = await auth.authenticate(options.body)
    // The challenge cookie is this browser's, but the session is someone else's.
    const intruder = await seedMember('owner')
    const stolen = await consoleCall('/v1/auth/reauth/finish', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-torq': '1',
        origin: ORIGIN,
        cookie: `${intruder.cookie}; __Host-torq_challenge=${client.jar.get('__Host-torq_challenge')}`,
      },
      body: JSON.stringify({ credential }),
    })
    expect(stolen.status).toBe(401)
    // A reauth challenge is not a sign-in challenge.
    const asSignIn = await new Client().call('/v1/auth/signin/finish', { body: { credential } })
    expect(asSignIn.status).toBe(401)
  })
})
