import { env } from './target'
import { describe, expect, it } from 'vitest'
import { admin, call, freshApp } from './helpers'
import { seedToken } from './token-helpers'
import { certify, newReleaseKey, newServerKey, putStatement, withKeys } from './server-key-helpers'

// `PUT /v1/admin/server-statements/<appId>` stores an app's statement (protocol-v2.md, "The statement"). The server can't
// check the release key's signature, so every rule here is one it can check.

async function setup() {
  const [a, b, release] = await Promise.all([newServerKey(), newServerKey(), newReleaseKey()])
  const keys = { TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_B: b.secret }
  return { app: freshApp(), a, b, release, keys }
}

const stored = (app: string) =>
  env.DB.prepare('SELECT app_id, seq, key_id, statement, signature FROM server_statements WHERE app_id = ?')
    .bind(app)
    .first<{ app_id: string; seq: number; key_id: string; statement: string; signature: string }>()

const audit = async (app: string) =>
  (
    await env.DB.prepare(
      "SELECT actor, target, detail FROM audit WHERE action = 'server_statement.upload' AND target = ? ORDER BY rowid",
    )
      .bind(app)
      .all<{ actor: string; target: string; detail: string }>()
  ).results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as unknown }))

const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

describe('PUT /v1/admin/server-statements/:appId', () => {
  it('stores the statement as uploaded, and writes an audit row in the same batch', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release, { seq: 1_790_000_000 })
      const response = await putStatement(app, statement.text, statement.signature)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ appId: app, seq: 1_790_000_000, keyId: a.keyId })
      expect(await stored(app)).toEqual({
        app_id: app,
        seq: 1_790_000_000,
        key_id: a.keyId,
        statement: statement.text,
        signature: statement.signature,
      })
      expect(await audit(app)).toEqual([
        { actor: 'admin-token', target: app, detail: { seq: 1_790_000_000, keyId: a.keyId } },
      ])
    })
  })

  it('refuses a statement for a key other than the current one, or when the server holds no key', async () => {
    const { app, a, b, release, keys } = await setup()
    const statement = await certify(app, b, release)
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const refused = await putStatement(app, statement.text, statement.signature)
      expect(refused.status).toBe(409)
      expect(await errorOf(refused)).toBe('conflict')
    })
    const other = await certify(app, a, release)
    await withKeys({}, async () => {
      expect((await putStatement(app, other.text, other.signature)).status).toBe(409)
    })
    expect(await stored(app)).toBeNull()
    expect(await audit(app)).toEqual([])
  })

  it('refuses an appId that does not match the path, and a statement that is not one', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(freshApp(), a, release)
      expect((await putStatement(app, statement.text, statement.signature)).status).toBe(400)
      expect((await putStatement(app, '{"appId":"x"}', statement.signature)).status).toBe(400)
      expect((await putStatement(app, 'not json', statement.signature)).status).toBe(400)
      expect((await putStatement('NOT A SLUG', statement.text, statement.signature)).status).toBe(400)
      expect((await putStatement(app, statement.text, 'no-dot')).status).toBe(400)
      const missing = await admin(`/v1/admin/server-statements/${app}`, { method: 'PUT', body: '{}' })
      expect(missing.status).toBe(400)
    })
    expect(await stored(app)).toBeNull()
  })

  it('refuses a lower seq, and an equal seq with different text, and accepts a higher one or the same text', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const first = await certify(app, a, release, { seq: 2000 })
      expect((await putStatement(app, first.text, first.signature)).status).toBe(200)

      const lower = await certify(app, a, release, { seq: 1999 })
      const refusedLower = await putStatement(app, lower.text, lower.signature)
      expect(refusedLower.status).toBe(409)

      const differs = await certify(app, a, release, { seq: 2000, server: 'https://other.example' })
      expect((await putStatement(app, differs.text, differs.signature)).status).toBe(409)
      expect((await stored(app))?.statement).toBe(first.text)

      // The same text again is fine, even with a fresh signature.
      const again = await certify(app, a, release, { seq: 2000 })
      expect(again.text).toBe(first.text)
      expect((await putStatement(app, again.text, again.signature)).status).toBe(200)
      expect((await stored(app))?.signature).toBe(again.signature)

      const higher = await certify(app, a, release, { seq: 2001 })
      expect((await putStatement(app, higher.text, higher.signature)).status).toBe(200)
      expect((await stored(app))?.seq).toBe(2001)
      expect(await audit(app)).toHaveLength(3)
    })
  })

  it('uploads that run together never leave the lower seq stored, and only the stored one is audited', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const high = await certify(app, a, release, { seq: 5200 })
      const low = await certify(app, a, release, { seq: 5100 })
      const [highStatus, lowStatus] = (
        await Promise.all([putStatement(app, high.text, high.signature), putStatement(app, low.text, low.signature)])
      ).map((response) => response.status)
      // Either upload can finish first. The higher one is always taken and ends up stored. The lower one is refused
      // when it comes second; when it comes first it is taken, audited, and then replaced.
      expect(highStatus).toBe(200)
      expect([200, 409]).toContain(lowStatus)
      expect((await stored(app))?.seq).toBe(5200)
      const audited = (await audit(app)).map((row) => (row.detail as { seq: number }).seq)
      expect(audited).toEqual(lowStatus === 409 ? [5200] : [5100, 5200])
    })
  })

  it('refuses a seq more than a day ahead of the server clock, and takes one just inside it', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const now = Math.floor(Date.now() / 1000)
      const far = await certify(app, a, release, { seq: now + 86_400 + 60 })
      const refused = await putStatement(app, far.text, far.signature)
      expect(refused.status).toBe(400)
      expect(await stored(app)).toBeNull()
      const near = await certify(app, a, release, { seq: now + 86_400 - 60 })
      expect((await putStatement(app, near.text, near.signature)).status).toBe(200)
    })
  })

  it('moves an app to the new key after a rotation, with a higher seq', async () => {
    const { app, a, b, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const first = await certify(app, a, release, { seq: 3000 })
      await putStatement(app, first.text, first.signature)
    })
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'B' }, async () => {
      const second = await certify(app, b, release, { seq: 3001 })
      expect((await putStatement(app, second.text, second.signature)).status).toBe(200)
      expect((await stored(app))?.key_id).toBe(b.keyId)
    })
  })

  it('takes the admin token only: no personal or service token, and no anonymous caller', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release)
      const body = JSON.stringify({ statement: statement.text, signature: statement.signature })
      const send = (headers: Record<string, string>) =>
        call(`/v1/admin/server-statements/${app}`, { method: 'PUT', body, headers })
      expect((await send({})).status).toBe(401)
      for (const [kind, role] of [
        ['pat', 'owner'],
        ['pat', 'releaser'],
        ['svc', 'releaser'],
        ['svc', 'viewer'],
      ] as const) {
        const token = await seedToken(kind, role)
        expect((await send(token.headers)).status).toBe(403)
      }
      expect(await stored(app)).toBeNull()
      expect((await putStatement(app, statement.text, statement.signature)).status).toBe(200)
    })
  })

  it('answers 405 to other methods, and 415 to a body that is not JSON', async () => {
    expect((await admin('/v1/admin/server-statements/x', { method: 'POST' })).status).toBe(405)
    expect((await admin('/v1/admin/server-statements', { method: 'POST' })).status).toBe(405)
    const text = await admin('/v1/admin/server-statements/x', {
      method: 'PUT',
      body: '{}',
      headers: { 'content-type': 'text/plain' },
    })
    expect(text.status).toBe(415)
  })
})

describe('GET /v1/admin/server-statements', () => {
  it('lists each app’s seq, server key id and release signer key id, and no statement text, to the read permission', async () => {
    const { app, a, release, keys } = await setup()
    await withKeys({ ...keys, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const statement = await certify(app, a, release, { seq: 4000 })
      await putStatement(app, statement.text, statement.signature)
    })
    const read = async (headers: Record<string, string> = {}) =>
      call('/v1/admin/server-statements', { headers: { authorization: 'Bearer test-token', ...headers } })
    const { statements } = (await (await read()).json()) as { statements: Record<string, unknown>[] }
    const mine = statements.find((s) => s.appId === app)
    expect(mine).toEqual({
      appId: app,
      seq: 4000,
      keyId: a.keyId,
      signerKeyId: (await stored(app))?.signature.split('.')[0],
      uploadedAt: expect.any(String),
    })
    expect(mine?.signerKeyId).toMatch(/^[0-9a-f]{8}$/)

    const viewer = await seedToken('svc', 'viewer')
    expect((await read(viewer.headers)).status).toBe(200)
    expect((await call('/v1/admin/server-statements')).status).toBe(401)
  })
})
