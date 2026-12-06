import { env } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { randomToken } from '../src/encoding'
import { adminHeaders, browserCall, clearAccounts, consoleCall, seedMember } from './console-helpers'
import type { SeededMember } from './console-helpers'

type Role = 'viewer' | 'releaser' | 'owner'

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

const roleOf = async (userId: string) =>
  (await rows<{ role: string }>('SELECT role FROM members WHERE user_id = ?', userId))[0]?.role

const ownerCount = async () => (await rows('SELECT user_id FROM members WHERE role = ?', 'owner')).length

async function addPasskey(userId: string) {
  await env.DB.prepare('INSERT INTO passkeys (id, user_id, public_key, sign_count, created_at) VALUES (?, ?, ?, 0, ?)')
    .bind(randomToken(16), userId, new Uint8Array([1]).buffer, new Date().toISOString())
    .run()
}

function change(by: SeededMember, id: string, role: unknown) {
  return browserCall(`/v1/dash/members/${id}`, { method: 'PATCH', body: { role }, cookie: by.cookie })
}

function remove(by: SeededMember, id: string) {
  return browserCall(`/v1/dash/members/${id}`, { method: 'DELETE', cookie: by.cookie })
}

beforeEach(async () => {
  await clearAccounts()
  await env.DB.batch([env.DB.prepare('DELETE FROM invites'), env.DB.prepare('DELETE FROM audit')])
})

describe('member routes: who may use them', () => {
  it('belong to owners with a session: viewer, releaser and the admin token get 403, nobody 401', async () => {
    await seedMember('owner')
    const target = await seedMember('viewer')
    const calls: [string, string, unknown][] = [
      ['GET', '/v1/dash/members', undefined],
      ['PATCH', `/v1/dash/members/${target.userId}`, { role: 'owner' }],
      ['DELETE', `/v1/dash/members/${target.userId}`, undefined],
    ]
    for (const [method, path, body] of calls) {
      for (const role of ['viewer', 'releaser'] as const) {
        const member = await seedMember(role)
        const response = await browserCall(path, { method, body, cookie: member.cookie })
        expect(response.status, `${role} ${method}`).toBe(403)
      }
      const admin = await consoleCall(path, {
        method,
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      expect(admin.status, `admin ${method}`).toBe(403)
      expect((await browserCall(path, { method, body })).status, `nobody ${method}`).toBe(401)
    }
    expect(await roleOf(target.userId)).toBe('viewer')
  })
})

describe('GET /v1/dash/members', () => {
  it('returns id, name, role, the passkey count and the newest session refresh', async () => {
    const owner = await seedMember('owner', { name: 'Chakra', withPasskey: true })
    const sam = await seedMember('releaser', { name: 'Sam', now: new Date('2026-12-01T10:00:00.000Z') })
    await addPasskey(sam.userId)
    await addPasskey(sam.userId)
    // A second, newer session: lastSeenAt is the newest refresh, not the first.
    await env.DB.prepare(
      'INSERT INTO sessions (id_hash, user_id, expires_at, refreshed_at, reauth_at) VALUES (?, ?, ?, ?, NULL)',
    )
      .bind(randomToken(8), sam.userId, '2027-01-01T00:00:00.000Z', '2026-12-04T08:30:00.000Z')
      .run()
    const response = await browserCall('/v1/dash/members', { method: 'GET', cookie: owner.cookie })
    expect(response.status).toBe(200)
    const { members } = (await response.json()) as { members: Record<string, unknown>[] }
    expect(members).toHaveLength(2)
    expect(members.find((m) => m.id === sam.userId)).toEqual({
      id: sam.userId,
      name: 'Sam',
      role: 'releaser',
      passkeys: 2,
      lastSeenAt: '2026-12-04T08:30:00.000Z',
    })
    expect(members.find((m) => m.id === owner.userId)).toMatchObject({ name: 'Chakra', role: 'owner', passkeys: 1 })
    expect(Object.keys(members[0] ?? {}).sort()).toEqual(['id', 'lastSeenAt', 'name', 'passkeys', 'role'])
  })

  it('has a null lastSeenAt for a member with no session, and a zero count with no passkey', async () => {
    const owner = await seedMember('owner')
    const quiet = await seedMember('viewer', { name: 'Quiet' })
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(quiet.userId).run()
    const { members } = (await (
      await browserCall('/v1/dash/members', { method: 'GET', cookie: owner.cookie })
    ).json()) as { members: Record<string, unknown>[] }
    expect(members.find((m) => m.id === quiet.userId)).toMatchObject({ lastSeenAt: null, passkeys: 0 })
  })

  it('leaves out a user that is not a member, and lists in the order people joined', async () => {
    const first = await seedMember('owner', { name: 'First' })
    const second = await seedMember('viewer', { name: 'Second' })
    const third = await seedMember('viewer', { name: 'Third' })
    for (const [member, at] of [
      [first, '2026-01-01'],
      [second, '2026-02-01'],
      [third, '2026-03-01'],
    ] as const) {
      await env.DB.prepare('UPDATE members SET created_at = ? WHERE user_id = ?').bind(at, member.userId).run()
    }
    await env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)')
      .bind('stray', 'Stray', new Date().toISOString())
      .run()
    const { members } = (await (
      await browserCall('/v1/dash/members', { method: 'GET', cookie: first.cookie })
    ).json()) as { members: { id: string }[] }
    expect(members.map((m) => m.id)).toEqual([first.userId, second.userId, third.userId])
  })
})

describe('PATCH /v1/dash/members/:id', () => {
  it('changes the role, returns the member, and writes member.role with from and to', async () => {
    const owner = await seedMember('owner')
    const sam = await seedMember('viewer', { name: 'Sam' })
    const response = await change(owner, sam.userId, 'releaser')
    expect(response.status).toBe(200)
    expect(((await response.json()) as { member: unknown }).member).toMatchObject({
      id: sam.userId,
      name: 'Sam',
      role: 'releaser',
    })
    expect(await roleOf(sam.userId)).toBe('releaser')
    expect(await audits('member.role')).toEqual([
      { actor: `user:${owner.userId}`, target: sam.userId, detail: { from: 'viewer', to: 'releaser', name: 'Sam' } },
    ])
    expect((await change(owner, sam.userId, 'owner')).status).toBe(200)
    expect(await roleOf(sam.userId)).toBe('owner')
  })

  it('writes nothing for the role a member already has', async () => {
    const owner = await seedMember('owner')
    const sam = await seedMember('viewer')
    const response = await change(owner, sam.userId, 'viewer')
    expect(response.status).toBe(200)
    expect(((await response.json()) as { member: { role: string } }).member.role).toBe('viewer')
    expect(await audits('member.role')).toEqual([])
    // An owner staying owner is a no-op too, even the last one.
    expect((await change(owner, owner.userId, 'owner')).status).toBe(200)
    expect(await audits('member.role')).toEqual([])
  })

  it('refuses an unknown role with 400, an unknown member with 404, and writes nothing', async () => {
    const owner = await seedMember('owner')
    const sam = await seedMember('viewer')
    for (const role of ['admin', undefined, 3]) {
      const response = await change(owner, sam.userId, role)
      expect(response.status, String(role)).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
    }
    const missing = await change(owner, 'nobody', 'owner')
    expect(missing.status).toBe(404)
    expect(await audits('member.role')).toEqual([])
    expect(await roleOf(sam.userId)).toBe('viewer')
  })

  it('in sequence: two owners, one demotes the other, then the last owner’s demotion is refused', async () => {
    const a = await seedMember('owner', { name: 'A' })
    const b = await seedMember('owner', { name: 'B' })
    expect((await change(a, b.userId, 'viewer')).status).toBe(200)
    expect(await roleOf(b.userId)).toBe('viewer')
    const refused = await change(a, a.userId, 'releaser')
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { error: string }).error).toBe('conflict')
    expect(await roleOf(a.userId)).toBe('owner')
    expect(await audits('member.role')).toHaveLength(1)
    // The demoted owner is a viewer now and can not undo it.
    expect((await change(b, a.userId, 'viewer')).status).toBe(403)
  })

  it('lets an owner demote themselves while another owner remains', async () => {
    const a = await seedMember('owner')
    const b = await seedMember('owner')
    expect((await change(a, a.userId, 'viewer')).status).toBe(200)
    expect(await roleOf(a.userId)).toBe('viewer')
    expect(await roleOf(b.userId)).toBe('owner')
  })

  it('can’t leave zero owners when owners demote each other at the same time', async () => {
    const owners = [await seedMember('owner'), await seedMember('owner'), await seedMember('owner')]
    const requests = owners.flatMap((by) =>
      owners.filter((to) => to !== by).map((to) => change(by, to.userId, 'viewer')),
    )
    const statuses = (await Promise.all(requests)).map((response) => response.status)
    expect(await ownerCount()).toBeGreaterThanOrEqual(1)
    // Every request is a success, a refused last-owner demotion, or the demoted owner's own 403. A repeat demotion of
    // someone already demoted is a success that writes nothing, so the audit rows count the owners that were lost.
    for (const status of statuses) expect([200, 403, 409]).toContain(status)
    expect((await audits('member.role')).length).toBe(3 - (await ownerCount()))
  })

  it('can’t leave zero owners when two owners demote each other at once', async () => {
    const a = await seedMember('owner')
    const b = await seedMember('owner')
    const statuses = (await Promise.all([change(a, b.userId, 'viewer'), change(b, a.userId, 'viewer')])).map(
      (response) => response.status,
    )
    expect(statuses.filter((status) => status === 200)).toHaveLength(1)
    expect(await ownerCount()).toBe(1)
  })
})

describe('DELETE /v1/dash/members/:id', () => {
  it('removes the member with their passkeys and sessions, and writes member.removed with their name', async () => {
    const owner = await seedMember('owner')
    const sam = await seedMember('releaser', { name: 'Sam', withPasskey: true })
    expect((await remove(owner, sam.userId)).status).toBe(200)
    expect(await rows('SELECT user_id FROM members WHERE user_id = ?', sam.userId)).toEqual([])
    expect(await rows('SELECT id FROM users WHERE id = ?', sam.userId)).toEqual([])
    expect(await rows('SELECT id FROM passkeys WHERE user_id = ?', sam.userId)).toEqual([])
    expect(await rows('SELECT id_hash FROM sessions WHERE user_id = ?', sam.userId)).toEqual([])
    expect(await audits('member.removed')).toEqual([
      { actor: `user:${owner.userId}`, target: sam.userId, detail: { name: 'Sam', role: 'releaser' } },
    ])
    // The removed member's session cookie is no use, to a read or a write.
    expect((await browserCall('/v1/dash/me', { method: 'GET', cookie: sam.cookie })).status).toBe(401)
  })

  it('leaves everyone else alone, and drops only the unused invites the member made', async () => {
    const owner = await seedMember('owner')
    const sam = await seedMember('owner', { name: 'Sam' })
    const eve = await seedMember('viewer', { name: 'Eve', withPasskey: true })
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const insert = env.DB.prepare(
      'INSERT INTO invites (id, token_hash, role, created_by, expires_at, used_at, used_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    await env.DB.batch([
      insert.bind('sam-open', 'h1', 'viewer', sam.userId, future, null, null),
      insert.bind('sam-used', 'h2', 'viewer', sam.userId, future, '2026-12-01T00:00:00Z', eve.userId),
      insert.bind('owner-open', 'h3', 'viewer', owner.userId, future, null, null),
    ])
    expect((await remove(owner, sam.userId)).status).toBe(200)
    const left = (await rows<{ id: string }>('SELECT id FROM invites ORDER BY id')).map((row) => row.id)
    expect(left).toEqual(['owner-open', 'sam-used'])
    expect(await roleOf(eve.userId)).toBe('viewer')
    expect(await rows('SELECT id FROM passkeys WHERE user_id = ?', eve.userId)).toHaveLength(1)
    expect(await roleOf(owner.userId)).toBe('owner')
  })

  it('refuses the last owner with 409 and removes nothing', async () => {
    const owner = await seedMember('owner', { name: 'Chakra', withPasskey: true })
    await seedMember('viewer')
    const response = await remove(owner, owner.userId)
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toBe('conflict')
    expect(await roleOf(owner.userId)).toBe('owner')
    expect(await rows('SELECT id FROM users WHERE id = ?', owner.userId)).toHaveLength(1)
    expect(await rows('SELECT id FROM passkeys WHERE user_id = ?', owner.userId)).toHaveLength(1)
    expect(await rows('SELECT id_hash FROM sessions WHERE user_id = ?', owner.userId)).toHaveLength(1)
    expect(await audits('member.removed')).toEqual([])
  })

  it('answers an unknown member with 404 and writes nothing', async () => {
    const owner = await seedMember('owner')
    expect((await remove(owner, 'nobody')).status).toBe(404)
    expect(await audits('member.removed')).toEqual([])
  })

  it('lets an owner remove themselves while another owner remains, and then their cookie is refused', async () => {
    const a = await seedMember('owner')
    const b = await seedMember('owner')
    expect((await remove(a, a.userId)).status).toBe(200)
    expect(await roleOf(b.userId)).toBe('owner')
    expect((await browserCall('/v1/dash/members', { method: 'GET', cookie: a.cookie })).status).toBe(401)
  })

  it('can’t leave zero owners when two owners remove each other at once', async () => {
    const a = await seedMember('owner')
    const b = await seedMember('owner')
    const statuses = (await Promise.all([remove(a, b.userId), remove(b, a.userId)])).map((r) => r.status)
    expect(statuses.filter((status) => status === 200)).toHaveLength(1)
    expect(await ownerCount()).toBe(1)
    expect(await audits('member.removed')).toHaveLength(1)
  })

  it('removes a viewer or a releaser without touching the owner count', async () => {
    const owner = await seedMember('owner')
    for (const role of ['viewer', 'releaser'] as Role[]) {
      const member = await seedMember(role)
      expect((await remove(owner, member.userId)).status).toBe(200)
    }
    expect(await ownerCount()).toBe(1)
  })
})
