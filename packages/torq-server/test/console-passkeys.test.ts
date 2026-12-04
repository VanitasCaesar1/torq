import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Url } from '../src/encoding'
import {
  adminHeaders,
  browserCall,
  Client,
  clearAccounts,
  consoleCall,
  recheck,
  seedMember,
  signUp,
  type SignedUp,
} from './console-helpers'
import { b64u, SoftwareAuthenticator } from './webauthn'

async function rows<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results
}

async function audits(action: string) {
  return rows<{ actor: string; target: string; detail: string | null }>(
    'SELECT actor, target, detail FROM audit WHERE action = ? ORDER BY id',
    action,
  )
}

const passkeysOf = (userId: string) => rows<{ id: string }>('SELECT id FROM passkeys WHERE user_id = ?', userId)

/** Sets the session's last passkey check to `msAgo` before now, or clears it. */
async function setReauth(client: Client, msAgo: number | null) {
  await env.DB.prepare('UPDATE sessions SET reauth_at = ? WHERE id_hash = ?')
    .bind(
      msAgo === null ? null : new Date(Date.now() - msAgo).toISOString(),
      await sha256Url(client.sessionToken ?? ''),
    )
    .run()
}

/** Walks the add-a-passkey ceremony with a new authenticator, the way Settings → Passkeys does. */
async function addPasskey(client: Client, auth = new SoftwareAuthenticator(client.base, client.rpId)) {
  const options = await client.call('/v1/dash/passkeys/options', { body: {} })
  if (options.status !== 200) return { options, finish: null, auth }
  const credential = await auth.register(options.body)
  const finish = await client.call('/v1/dash/passkeys/finish', { body: { credential } })
  return { options, finish, auth }
}

const list = (client: Client) => client.call('/v1/dash/passkeys', { method: 'GET' })
const remove = (client: Client, id: string) => client.call(`/v1/dash/passkeys/${id}`, { method: 'DELETE' })

beforeEach(async () => {
  await clearAccounts()
  await env.DB.batch([env.DB.prepare('DELETE FROM invites'), env.DB.prepare('DELETE FROM audit')])
})

describe('GET /v1/dash/passkeys', () => {
  it('lists only the caller’s passkeys, oldest first, with createdAt and lastUsedAt', async () => {
    const sam = await signUp('viewer', 'Sam')
    const eve = await signUp('releaser', 'Eve')
    expect((await addPasskey(sam.client)).finish?.status).toBe(200)
    const mine = await list(sam.client)
    expect(mine.status).toBe(200)
    const ids = (mine.body.passkeys as { id: string }[]).map((p) => p.id)
    expect(ids).toHaveLength(2)
    expect(ids).toEqual(
      (await passkeysOf(sam.userId)).map((row) => row.id).sort((a, b) => ids.indexOf(a) - ids.indexOf(b)),
    )
    expect(ids[0]).toBe(b64u(sam.auth.credentialId))
    expect(Object.keys(mine.body.passkeys[0]).sort()).toEqual(['createdAt', 'id', 'lastUsedAt'])
    expect(mine.body.passkeys[0].createdAt <= mine.body.passkeys[1].createdAt).toBe(true)

    const theirs = await list(eve.client)
    expect(theirs.body.passkeys).toHaveLength(1)
    expect(theirs.body.passkeys[0].id).toBe(b64u(eve.auth.credentialId))
    for (const id of ids) expect(JSON.stringify(theirs.body)).not.toContain(id)
  })

  it('has a null lastUsedAt until the passkey is used, then the time it was', async () => {
    const sam = await signUp('viewer')
    expect((await list(sam.client)).body.passkeys[0].lastUsedAt).toBeNull()
    expect(await recheck(sam)).toBe(200)
    const [passkey] = (await list(sam.client)).body.passkeys
    expect(typeof passkey.lastUsedAt).toBe('string')
  })

  it('is open to every role with a session, and to nothing else', async () => {
    for (const role of ['viewer', 'releaser', 'owner'] as const) {
      const member = await signUp(role)
      expect((await list(member.client)).status, role).toBe(200)
    }
    const admin = await consoleCall('/v1/dash/passkeys', { headers: adminHeaders })
    expect(admin.status).toBe(403)
    expect((await consoleCall('/v1/dash/passkeys')).status).toBe(401)
  })

  it('does not care about the passkey check: a stale one still lists', async () => {
    const sam = await signUp('viewer')
    await setReauth(sam.client, null)
    expect((await list(sam.client)).status).toBe(200)
  })
})

describe('adding a passkey', () => {
  it('without a passkey check in the last 5 minutes gets 403 reauth_required, at options and at finish', async () => {
    const sam = await signUp('viewer')
    for (const msAgo of [null, 5 * 60_000 + 1000, 60 * 60_000]) {
      await setReauth(sam.client, msAgo)
      const options = await sam.client.call('/v1/dash/passkeys/options', { body: {} })
      expect(options.status, String(msAgo)).toBe(403)
      expect(options.body.error).toBe('reauth_required')
      const finish = await sam.client.call('/v1/dash/passkeys/finish', { body: { credential: { id: 'x' } } })
      expect(finish.status, String(msAgo)).toBe(403)
      expect(finish.body.error).toBe('reauth_required')
    }
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect(await audits('passkey.added')).toEqual([])
  })

  it('works just inside the 5 minutes, and after reauth/finish', async () => {
    const sam = await signUp('viewer')
    await setReauth(sam.client, 4 * 60_000)
    expect((await addPasskey(sam.client)).finish?.status).toBe(200)

    await setReauth(sam.client, 60 * 60_000)
    expect((await addPasskey(sam.client)).options.status).toBe(403)
    expect(await recheck(sam)).toBe(200)
    const added = await addPasskey(sam.client)
    expect(added.finish?.status).toBe(200)
    expect(await passkeysOf(sam.userId)).toHaveLength(3)
  })

  it('reads the passkey check from the session row, never from the cache cookie', async () => {
    const sam = await signUp('viewer')
    // A GET puts the signed cache cookie in the jar. It carries the role, and must not carry a passkey check.
    await sam.client.call('/v1/dash/me', { method: 'GET' })
    expect([...sam.client.jar.keys()].some((name) => name.includes('cache'))).toBe(true)
    await setReauth(sam.client, null)
    expect((await addPasskey(sam.client)).options.status).toBe(403)
  })

  it('stores the passkey and writes passkey.added in the same batch, and the new passkey signs in', async () => {
    const sam = await signUp('releaser')
    const { options, finish, auth } = await addPasskey(sam.client)
    expect(options.status).toBe(200)
    // The member's existing passkey is excluded, so an authenticator won't register it twice.
    expect(options.body.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([b64u(sam.auth.credentialId)])
    expect(options.body.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' })
    expect(finish?.status).toBe(200)
    expect(finish?.body.passkey).toMatchObject({ id: b64u(auth.credentialId), lastUsedAt: null })
    expect(await audits('passkey.added')).toEqual([
      { actor: `user:${sam.userId}`, target: b64u(auth.credentialId), detail: null },
    ])
    expect((await list(sam.client)).body.passkeys).toHaveLength(2)

    const fresh = new Client()
    const signin = await fresh.call('/v1/auth/signin/options', { body: {} })
    const credential = await auth.authenticate(signin.body)
    expect((await fresh.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(200)
    expect((await fresh.call('/v1/dash/me', { method: 'GET' })).body.member.id).toBe(sam.userId)
  })

  it('refuses a passkey that is already registered, and writes nothing', async () => {
    const sam = await signUp('viewer')
    const eve = await signUp('viewer')
    const again = await addPasskey(eve.client, eve.auth)
    expect(again.finish?.status).toBe(409)
    expect(again.finish?.body.error).toBe('conflict')
    const others = await addPasskey(sam.client, eve.auth)
    expect(others.finish?.status).toBe(409)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect(await audits('passkey.added')).toEqual([])
  })

  it('stops at 10 passkeys, at options and at finish', async () => {
    const sam = await signUp('viewer')
    const insert = (n: number) =>
      env.DB.prepare(
        'INSERT INTO passkeys (id, user_id, public_key, sign_count, created_at) VALUES (?, ?, ?, 0, ?)',
      ).bind(`extra-${n}`, sam.userId, new Uint8Array([1]).buffer, new Date().toISOString())
    await env.DB.batch([8, 7, 6, 5, 4, 3, 2, 1].map(insert)) // with the first: 9
    const auth = new SoftwareAuthenticator(sam.client.base, sam.client.rpId)
    const options = await sam.client.call('/v1/dash/passkeys/options', { body: {} })
    expect(options.status).toBe(200)
    const credential = await auth.register(options.body)
    // Someone adds the tenth while this ceremony is open.
    await insert(9).run()
    const finish = await sam.client.call('/v1/dash/passkeys/finish', { body: { credential } })
    expect(finish.status).toBe(409)
    expect(finish.body.message).toBe('a member can have up to 10 passkeys')
    expect(await passkeysOf(sam.userId)).toHaveLength(10)
    expect((await sam.client.call('/v1/dash/passkeys/options', { body: {} })).status).toBe(409)
    expect(await audits('passkey.added')).toEqual([])
  })

  it('writes nothing when the passkey can not be verified, and a challenge works once', async () => {
    const sam = await signUp('viewer')
    const auth = new SoftwareAuthenticator(sam.client.base, sam.client.rpId)
    const options = await sam.client.call('/v1/dash/passkeys/options', { body: {} })
    const credential = await auth.register(options.body)
    const forged = {
      ...credential,
      response: { ...credential.response, clientDataJSON: credential.response.clientDataJSON.slice(2) },
    }
    const bad = await sam.client.call('/v1/dash/passkeys/finish', { body: { credential: forged } })
    expect(bad.status).toBe(400)
    // The challenge was spent by the failed try, so even the good answer needs a new ceremony.
    const retry = await sam.client.call('/v1/dash/passkeys/finish', { body: { credential } })
    expect(retry.status).toBe(400)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect((await addPasskey(sam.client)).finish?.status).toBe(200)
  })

  it('takes only a challenge made for this session: not another member’s, not an invite’s', async () => {
    const sam = await signUp('viewer')
    const eve = await signUp('viewer')
    const auth = new SoftwareAuthenticator(sam.client.base, sam.client.rpId)
    const options = await sam.client.call('/v1/dash/passkeys/options', { body: {} })
    const credential = await auth.register(options.body)
    // Eve answers with Sam's challenge cookie.
    eve.client.jar.set('__Host-torq_challenge', sam.client.jar.get('__Host-torq_challenge') ?? '')
    const stolen = await eve.client.call('/v1/dash/passkeys/finish', { body: { credential } })
    expect(stolen.status).toBe(400)
    expect(await passkeysOf(eve.userId)).toHaveLength(1)

    // An invite's challenge can't add a passkey to a signed-in member.
    const inviter = await seedMember('owner')
    const made = await browserCall('/v1/dash/invites', { body: { role: 'viewer' }, cookie: inviter.cookie })
    const token = ((await made.json()) as { url: string }).url.split('/').pop()
    const invite = await sam.client.call('/v1/auth/invite/options', { body: { token } })
    const inviteCredential = await new SoftwareAuthenticator(sam.client.base, sam.client.rpId).register(invite.body)
    const wrong = await sam.client.call('/v1/dash/passkeys/finish', { body: { credential: inviteCredential } })
    expect(wrong.status).toBe(400)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
  })

  it('is for a browser session: the admin token gets 403, and a cookie request must follow the request rules', async () => {
    const sam = await signUp('viewer')
    for (const path of ['/v1/dash/passkeys/options', '/v1/dash/passkeys/finish']) {
      const admin = await consoleCall(path, {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(admin.status, path).toBe(403)
      const noHeader = await sam.client.call(path, { body: {}, headers: { 'x-torq': '' } })
      expect(noHeader.status, path).toBe(403)
    }
  })

  it('is not unlocked by another member’s passkey check', async () => {
    const sam = await signUp('viewer')
    const eve = await signUp('viewer')
    await setReauth(sam.client, null)
    const options = await sam.client.call('/v1/auth/reauth/options', { body: {} })
    const credential = await eve.auth.authenticate({ ...options.body, allowCredentials: undefined })
    const finish = await sam.client.call('/v1/auth/reauth/finish', { body: { credential } })
    expect([401, 403]).toContain(finish.status)
    expect((await addPasskey(sam.client)).options.status).toBe(403)
  })
})

describe('DELETE /v1/dash/passkeys/:id', () => {
  it('without a passkey check in the last 5 minutes gets 403 reauth_required, and removes nothing', async () => {
    const sam = await signUp('viewer')
    expect((await addPasskey(sam.client)).finish?.status).toBe(200)
    const [first] = (await list(sam.client)).body.passkeys
    await setReauth(sam.client, 6 * 60_000)
    const response = await remove(sam.client, first.id)
    expect(response.status).toBe(403)
    expect(response.body.error).toBe('reauth_required')
    expect(await passkeysOf(sam.userId)).toHaveLength(2)
    expect(await recheck(sam)).toBe(200)
    expect((await remove(sam.client, first.id)).status).toBe(200)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
  })

  it('removes the passkey, writes passkey.removed, and the passkey can no longer sign in', async () => {
    const sam = await signUp('viewer')
    const second = await addPasskey(sam.client)
    const id = b64u(second.auth.credentialId)
    expect((await remove(sam.client, id)).status).toBe(200)
    expect((await list(sam.client)).body.passkeys.map((p: { id: string }) => p.id)).toEqual([
      b64u(sam.auth.credentialId),
    ])
    expect(await audits('passkey.removed')).toEqual([{ actor: `user:${sam.userId}`, target: id, detail: null }])
    const fresh = new Client()
    const options = await fresh.call('/v1/auth/signin/options', { body: {} })
    const credential = await second.auth.authenticate(options.body)
    expect((await fresh.call('/v1/auth/signin/finish', { body: { credential } })).status).toBe(401)
  })

  it('with another member’s passkey id gets 404 and removes nothing', async () => {
    const sam = await signUp('viewer')
    const eve = await signUp('viewer')
    expect((await addPasskey(eve.client)).finish?.status).toBe(200)
    const evesIds = (await list(eve.client)).body.passkeys.map((p: { id: string }) => p.id)
    for (const id of evesIds) {
      const response = await remove(sam.client, id)
      expect(response.status).toBe(404)
      expect(response.body.error).toBe('not_found')
    }
    expect(await passkeysOf(eve.userId)).toHaveLength(2)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect(await audits('passkey.removed')).toEqual([])
    expect((await remove(sam.client, 'no-such-passkey')).status).toBe(404)
  })

  it('can’t remove the last passkey: 409, and it stays', async () => {
    const sam = await signUp('viewer')
    const only = b64u(sam.auth.credentialId)
    const response = await remove(sam.client, only)
    expect(response.status).toBe(409)
    expect(response.body.error).toBe('conflict')
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect(await audits('passkey.removed')).toEqual([])
  })

  it('can’t remove the last two at once: one request wins, one passkey is left', async () => {
    const sam = await signUp('viewer')
    expect((await addPasskey(sam.client)).finish?.status).toBe(200)
    const ids = (await list(sam.client)).body.passkeys.map((p: { id: string }) => p.id)
    const statuses = (await Promise.all(ids.map((id: string) => remove(sam.client, id)))).map((r) => r.status)
    expect(statuses.sort()).toEqual([200, 409])
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
    expect(await audits('passkey.removed')).toHaveLength(1)
  })

  it('is for a browser session: the admin token gets 403', async () => {
    const sam = await signUp('viewer')
    const response = await consoleCall(`/v1/dash/passkeys/${b64u(sam.auth.credentialId)}`, {
      method: 'DELETE',
      headers: adminHeaders,
    })
    expect(response.status).toBe(403)
    expect(await passkeysOf(sam.userId)).toHaveLength(1)
  })
})

describe('the team and passkey routes together', () => {
  it('a removed member’s passkey changes stop at once', async () => {
    const owner = await signUp('owner', 'Owner')
    const sam: SignedUp = await signUp('viewer', 'Sam')
    const removed = await owner.client.call(`/v1/dash/members/${sam.userId}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect((await addPasskey(sam.client)).options.status).toBe(401)
    expect(await passkeysOf(sam.userId)).toEqual([])
  })
})
