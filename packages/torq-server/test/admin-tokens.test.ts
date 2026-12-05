import { env } from 'cloudflare:workers'
import { canonicalManifest, sha256Hex, type Manifest } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { call, FRAMEWORK, freshApp, publish, uuidv7 } from './helpers'
import { auditFor, lastUsed, seedToken, type SeededToken } from './token-helpers'

// The device Worker's /v1/admin routes take the admin token, and personal and service tokens within their role
// (dashboard.md, "Request rules" and "Permissions"). Audit rows name who acted: `pat:<id>` or `svc:<id>`.

type Who = Pick<SeededToken, 'headers'>

function as(who: Who, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  for (const [name, value] of Object.entries(who.headers)) headers.set(name, value)
  return call(path, { ...init, headers })
}

const json = (body: unknown): RequestInit => ({ method: 'PATCH', body: JSON.stringify(body) })

/** Uploads a release the way `torq publish` does, with the given credential. */
async function upload(who: Who, appId: string): Promise<{ response: Response; id: string }> {
  const bytes = new TextEncoder().encode(`bundle-${crypto.randomUUID()}`)
  const id = uuidv7()
  const manifest: Manifest = {
    v: 1,
    id,
    keyId: 'deadbeef',
    appId,
    platform: 'ios',
    channel: 'production',
    frameworkId: FRAMEWORK,
    bundle: { sha256: await sha256Hex(bytes), size: bytes.byteLength },
    requires: { classes: [], images: [], fonts: [] },
    createdAt: new Date().toISOString(),
  }
  const form = new FormData()
  form.set('manifest', canonicalManifest(manifest))
  form.set('signature', 'sig')
  form.set('bundle', new File([bytes], 'main.hbc'))
  return { response: await as(who, '/v1/admin/releases', { method: 'POST', body: form }), id }
}

const percentOf = (id: string) =>
  env.DB.prepare('SELECT rollout_percent FROM releases WHERE id = ?').bind(id).first<number>('rollout_percent')

const channelQuery = (appId: string) => `appId=${appId}&platform=ios&channel=production`

describe('a token on the device Worker', () => {
  it('lets a service token with the role releaser upload, raise and roll back, as svc:<id>', async () => {
    const token = await seedToken('svc', 'releaser')
    const appId = freshApp()
    const { response, id } = await upload(token, appId)
    expect(response.status).toBe(200)
    expect(await auditFor('release.created', id)).toEqual([
      { actor: `svc:${token.id}`, action: 'release.created', target: id, detail: { percent: 100 } },
    ])

    const second = await publish({ appId, rolloutPercent: 10 })
    const raised = await as(token, `/v1/admin/releases/${second.id}`, json({ rolloutPercent: 50 }))
    expect(raised.status).toBe(200)
    expect((await auditFor('release.rollout', second.id)).map((r) => r.actor)).toEqual([`svc:${token.id}`])

    const rolled = await as(token, '/v1/admin/rollback', {
      method: 'POST',
      body: JSON.stringify({ appId, platform: 'ios', channel: 'production', to: id }),
    })
    expect(rolled.status).toBe(200)
    expect((await auditFor('release.rollback', id, second.id)).length).toBeGreaterThan(0)
    for (const row of await auditFor('release.rollback', id, second.id)) expect(row.actor).toBe(`svc:${token.id}`)
  })

  it('lets a personal token act with its member’s role, as pat:<id>', async () => {
    const token = await seedToken('pat', 'releaser')
    const { response, id } = await upload(token, freshApp())
    expect(response.status).toBe(200)
    expect((await auditFor('release.created', id)).map((r) => r.actor)).toEqual([`pat:${token.id}`])
    const raised = await as(token, `/v1/admin/releases/${id}`, json({ rolloutPercent: 100, enabled: false }))
    expect(raised.status).toBe(200)
    expect((await auditFor('release.stopped', id)).map((r) => r.actor)).toEqual([`pat:${token.id}`])
  })

  it('lets a viewer token read and refuses it every write with 403, writing nothing', async () => {
    const appId = freshApp()
    const { id } = await publish({ appId, rolloutPercent: 10 })
    const viewers = [await seedToken('svc', 'viewer'), await seedToken('pat', 'viewer')]
    for (const token of viewers) {
      for (const path of [
        `/v1/admin/releases?${channelQuery(appId)}`,
        `/v1/admin/binaries?appId=${appId}&platform=ios`,
        `/v1/admin/insights?${channelQuery(appId)}`,
      ]) {
        expect((await as(token, path)).status, `${token.kind} ${path}`).toBe(200)
      }
      expect((await upload(token, appId)).response.status, 'upload').toBe(403)
      expect((await as(token, `/v1/admin/releases/${id}`, json({ rolloutPercent: 50 }))).status, 'patch').toBe(403)
      const rolled = await as(token, '/v1/admin/rollback', {
        method: 'POST',
        body: JSON.stringify({ appId, platform: 'ios', channel: 'production' }),
      })
      expect(rolled.status, 'rollback').toBe(403)
      expect(await percentOf(id)).toBe(10)
    }
    const rows = await env.DB.prepare('SELECT actor FROM audit WHERE actor IN (?, ?)')
      .bind(`svc:${viewers[0]?.id}`, `pat:${viewers[1]?.id}`)
      .all()
    expect(rows.results).toEqual([])
  })

  it('answers 403 before it looks at the body', async () => {
    const token = await seedToken('svc', 'viewer')
    const response = await as(token, '/v1/admin/releases/whatever', { method: 'PATCH', body: 'not json' })
    expect(response.status).toBe(403)
    expect(((await response.json()) as { error: string }).error).toBe('forbidden')
  })

  it('answers 401 for a revoked token, an unknown one, and a missing or malformed header', async () => {
    const appId = freshApp()
    const revoked = await seedToken('svc', 'releaser', { revokedAt: new Date().toISOString() })
    const unknown = { headers: { authorization: 'Bearer torq_svc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }
    const path = `/v1/admin/releases?${channelQuery(appId)}`
    expect((await as(revoked, path)).status).toBe(401)
    expect((await as(unknown, path)).status).toBe(401)
    expect((await as({ headers: { authorization: 'Basic abc' } }, path)).status).toBe(401)
    expect((await call(path)).status).toBe(401)
    expect((await upload(revoked, appId)).response.status).toBe(401)
    expect(await lastUsed(revoked.id)).toBeNull()
  })

  it('answers 401 for a personal token once its member is gone, and 200 before', async () => {
    const token = await seedToken('pat', 'releaser')
    const path = `/v1/admin/releases?${channelQuery(freshApp())}`
    expect((await as(token, path)).status).toBe(200)
    await env.DB.prepare('DELETE FROM members WHERE user_id = ?').bind(token.userId).run()
    expect((await as(token, path)).status).toBe(401)
    expect((await upload(token, freshApp())).response.status).toBe(401)
  })

  it('follows a member’s role change at once', async () => {
    const token = await seedToken('pat', 'releaser')
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    expect((await as(token, `/v1/admin/releases/${id}`, json({ rolloutPercent: 20 }))).status).toBe(200)
    await env.DB.prepare("UPDATE members SET role = 'viewer' WHERE user_id = ?").bind(token.userId).run()
    expect((await as(token, `/v1/admin/releases/${id}`, json({ rolloutPercent: 30 }))).status).toBe(403)
    expect(await percentOf(id)).toBe(20)
  })

  it('still needs a JSON content type for a token’s write, and never reads a cookie', async () => {
    const token = await seedToken('svc', 'releaser')
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    const text = await as(token, `/v1/admin/releases/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'text/plain' },
      body: '{"rolloutPercent":20}',
    })
    expect(text.status).toBe(415)
    const cookie = await call(`/v1/admin/releases?${channelQuery(freshApp())}`, {
      headers: { cookie: '__Host-torq_session=abc' },
    })
    expect(cookie.status).toBe(401)
  })

  it('writes last_used_at at most once an hour', async () => {
    const token = await seedToken('svc', 'viewer')
    const path = `/v1/admin/releases?${channelQuery(freshApp())}`
    expect(await lastUsed(token.id)).toBeNull()
    expect((await as(token, path)).status).toBe(200)
    const first = await lastUsed(token.id)
    expect(first).not.toBeNull()

    const recent = new Date(Date.now() - 5 * 60_000).toISOString()
    await env.DB.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').bind(recent, token.id).run()
    expect((await as(token, path)).status).toBe(200)
    expect(await lastUsed(token.id)).toBe(recent)

    const stale = new Date(Date.now() - 61 * 60_000).toISOString()
    await env.DB.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').bind(stale, token.id).run()
    expect((await as(token, path)).status).toBe(200)
    expect(await lastUsed(token.id)).not.toBe(stale)
  })

  it('leaves the admin token as it was: it acts as admin-token and needs no tokens table row', async () => {
    const appId = freshApp()
    const { id } = await publish({ appId, rolloutPercent: 10 })
    const admin = { headers: { authorization: 'Bearer test-token' } }
    expect((await as(admin, `/v1/admin/releases/${id}`, json({ rolloutPercent: 20 }))).status).toBe(200)
    expect((await auditFor('release.rollout', id)).map((r) => r.actor)).toEqual(['admin-token'])
    expect((await auditFor('release.created', id)).map((r) => r.actor)).toEqual(['admin-token'])
  })
})
