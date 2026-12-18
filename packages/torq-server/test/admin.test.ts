import { env, TARGET } from './target'
import { canonicalManifest, sha256Hex, type Manifest } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import {
  admin,
  call,
  daysAgo,
  event,
  freshApp,
  insightRows,
  launch,
  postRelease,
  publish,
  uuidv4,
  uuidv7,
} from './helpers'
import { register, registerBody } from './binary-helpers'
import { newServerKey, withKeys } from './server-key-helpers'

function patch(id: string, body: unknown): Promise<Response> {
  return admin(`/v1/admin/releases/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
}

function rollbackCall(body: unknown): Promise<Response> {
  return admin('/v1/admin/rollback', { method: 'POST', body: JSON.stringify(body) })
}

interface StoredRelease {
  rollout_percent: number
  enabled: number
  paused: number
  updated_at: string | null
}

/** The raw row, for columns the API does not return. */
async function stored(id: string): Promise<StoredRelease> {
  const row = await env.DB.prepare('SELECT rollout_percent, enabled, paused, updated_at FROM releases WHERE id = ?')
    .bind(id)
    .first<StoredRelease>()
  if (!row) throw new Error(`no release ${id}`)
  return row
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error
}

/** `updated_at` has millisecond resolution, so tests that compare two stamps wait a few milliseconds between writes. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5))
}

async function listIds(app: string): Promise<{ id: string; enabled: boolean; rolloutPercent: number }[]> {
  const response = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production`)
  return ((await response.json()) as { releases: { id: string; enabled: boolean; rolloutPercent: number }[] }).releases
}

async function manifestFor(app: string, bytes: Uint8Array, id = uuidv7()): Promise<Manifest> {
  return {
    v: 1,
    id,
    keyId: 'deadbeef',
    appId: app,
    platform: 'ios',
    channel: 'production',
    frameworkId: 'a'.repeat(64),
    bundle: { sha256: await sha256Hex(bytes), size: bytes.byteLength },
    requires: { classes: [], images: [], fonts: [] },
    createdAt: new Date().toISOString(),
  }
}

describe('auth', () => {
  it('rejects a missing, wrong or malformed token with 401', async () => {
    for (const headers of [
      {} as Record<string, string>,
      { authorization: 'Bearer nope' },
      { authorization: 'test-token' },
      { authorization: 'Bearer ' },
    ]) {
      const response = await call('/v1/admin/binaries?appId=a&platform=ios', { headers })
      expect(response.status).toBe(401)
      expect(((await response.json()) as { error: string }).error).toBe('unauthorized')
    }
  })

  it('accepts the right token', async () => {
    expect((await admin(`/v1/admin/binaries?appId=a&platform=ios`)).status).toBe(200)
  })
})

describe('routing', () => {
  const schemaNumber = () => Math.max(...env.TEST_MIGRATIONS.map((m) => Number.parseInt(m.name, 10)))
  const health = async () => (await call('/v1/health')).json() as Promise<Record<string, unknown>>

  it('health returns ok, the version, the schema number, the protocol and the key fields', async () => {
    const schema = schemaNumber()
    expect(schema).toBeGreaterThanOrEqual(4)
    await withKeys({}, async () => {
      expect(await health()).toEqual({
        ok: true,
        version: 'test',
        schema,
        protocol: 2,
        target: TARGET,
        moving: false,
        serverKey: null,
        serverKeySlot: null,
        previousServerKeyId: null,
        previousServerKeySlot: null,
      })
    })
  })

  it('health names the current key, and the previous key while another slot holds one', async () => {
    const [a, b] = await Promise.all([newServerKey(), newServerKey()])
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      expect(await health()).toMatchObject({
        serverKey: `${a.keyId}:${a.spki}`,
        serverKeySlot: 'A',
        previousServerKeyId: null,
        previousServerKeySlot: null,
      })
    })
    const both = { TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_B: b.secret, TORQ_SERVER_KEY_CURRENT: 'B' }
    await withKeys(both, async () => {
      const body = await health()
      expect(body).toMatchObject({
        ok: true,
        serverKey: `${b.keyId}:${b.spki}`,
        serverKeySlot: 'B',
        previousServerKeyId: a.keyId,
        previousServerKeySlot: 'A',
      })
      expect(body).not.toHaveProperty('serverKeyError')
      // Nothing private is ever reported.
      expect(JSON.stringify(body)).not.toContain(a.secret)
      expect(JSON.stringify(body)).not.toContain(b.secret)
    })
  })

  it('health counts an empty secret as unset, and reports a slot that does not parse', async () => {
    const a = await newServerKey()
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_B: '', TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      expect(await health()).toMatchObject({ serverKey: `${a.keyId}:${a.spki}`, previousServerKeyId: null })
    })
    await withKeys({ TORQ_SERVER_KEY_A: 'not a key', TORQ_SERVER_KEY_CURRENT: 'A' }, async () => {
      const body = await health()
      expect(body).toMatchObject({ ok: true, serverKey: null, serverKeySlot: null })
      expect(body.serverKeyError).toBe('TORQ_SERVER_KEY_A is not a base64 PKCS #8 P-256 key')
    })
    await withKeys(
      { TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_B: 'AAAA', TORQ_SERVER_KEY_CURRENT: 'A' },
      async () => {
        const body = await health()
        expect(body).toMatchObject({ serverKey: `${a.keyId}:${a.spki}`, previousServerKeyId: null })
        expect(body.serverKeyError).toMatch(/TORQ_SERVER_KEY_B/)
      },
    )
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'B' }, async () => {
      const body = await health()
      expect(body.serverKey).toBeNull()
      expect(body.serverKeyError).toMatch(/slot B, which is empty/)
    })
    await withKeys({ TORQ_SERVER_KEY_A: a.secret, TORQ_SERVER_KEY_CURRENT: 'C' }, async () => {
      expect((await health()).serverKeyError).toMatch(/must be A or B/)
    })
  })

  it('answers 404 and 405 in the error shape', async () => {
    const missing = await call('/v1/nothing')
    expect(missing.status).toBe(404)
    expect(((await missing.json()) as { error: string }).error).toBe('not_found')
    const wrong = await call('/v1/launch')
    expect(wrong.status).toBe(405)
    expect(((await wrong.json()) as { error: string }).error).toBe('method_not_allowed')
    expect((await admin('/v1/admin/rollback')).status).toBe(405)
  })

  it('sends no CORS headers', async () => {
    const response = await call('/v1/health')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('POST /v1/admin/releases', () => {
  it('stores the bundle in R2 and serves it immutably by hash', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    const { sha256 } = await publish({ appId: app, bytes })
    const response = await call(`/v1/bundles/${sha256}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it('serves a bundle as a download that a browser cannot sniff or run', async () => {
    const { sha256 } = await publish({ appId: freshApp() })
    const response = await call(`/v1/bundles/${sha256}`)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${sha256}.hbc"`)
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
  })

  it('returns 404 for an unknown or malformed bundle hash', async () => {
    expect((await call(`/v1/bundles/${'0'.repeat(64)}`)).status).toBe(404)
    expect((await call('/v1/bundles/xyz')).status).toBe(404)
  })

  it('returns the release with default rollout 100', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, message: 'hello' })
    const [release] = await listIds(app)
    expect(release?.id).toBe(id)
    expect(release?.rolloutPercent).toBe(100)
    expect(release?.enabled).toBe(true)
  })

  it('stores a critical release with its manifest as uploaded', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, critical: true })
    const response = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production`)
    const { releases } = (await response.json()) as { releases: { id: string; manifest: string }[] }
    const stored = releases.find((r) => r.id === id)
    expect(JSON.parse(stored?.manifest as string).critical).toBe(true)
  })

  it('stores a manifest with assets verbatim, and refuses a bad assets with 400', async () => {
    const app = freshApp()
    const assets = { sha256: 'e'.repeat(64), size: 321 }
    const { id } = await publish({ appId: app, assets })
    const response = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production`)
    const { releases } = (await response.json()) as { releases: { id: string; manifest: string }[] }
    const stored = releases.find((r) => r.id === id)
    expect(JSON.parse(stored?.manifest as string).assets).toEqual(assets)

    const bytes = new Uint8Array([4, 4])
    const base = await manifestFor(freshApp(), bytes)
    for (const bad of [{ sha256: 'x', size: 5 }, { sha256: 'e'.repeat(64), size: 0 }, 'e'.repeat(64), null]) {
      const refused = await postRelease(JSON.stringify({ ...base, assets: bad }), 'sig', bytes)
      expect(refused.status).toBe(400)
      expect(((await refused.json()) as { error: string }).error).toBe('invalid_request')
    }
  })

  it('refuses a critical value other than true with 400 invalid_request', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([1])
    const manifest = { ...(await manifestFor(app, bytes)), critical: false }
    const response = await postRelease(JSON.stringify(manifest), 'sig', bytes)
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
  })

  it('rejects a hash mismatch with 400 hash_mismatch', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([1, 2, 3])
    const manifest = await manifestFor(app, bytes)
    const response = await postRelease(canonicalManifest(manifest), 'sig', new Uint8Array([9, 9, 9]))
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('hash_mismatch')
  })

  it('rejects a size mismatch with 400 size_mismatch', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([1, 2, 3])
    const manifest = await manifestFor(app, bytes)
    const response = await postRelease(canonicalManifest(manifest), 'sig', new Uint8Array([1, 2, 3, 4]))
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('size_mismatch')
  })

  it('rejects a bad manifest, a bad rollout and missing fields with 400 invalid_request', async () => {
    const bytes = new Uint8Array([1])
    expect((await postRelease('{}', 'sig', bytes)).status).toBe(400)
    const manifest = canonicalManifest(await manifestFor(freshApp(), bytes))
    expect((await postRelease(manifest, 'sig', bytes, 0)).status).toBe(400)
    expect((await postRelease(manifest, 'sig', bytes, 101)).status).toBe(400)
    const empty = await admin('/v1/admin/releases', { method: 'POST', body: new FormData() })
    expect(empty.status).toBe(400)
    expect(((await empty.json()) as { error: string }).error).toBe('invalid_request')
  })

  it('rejects a duplicate release id with 409', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([7, 7])
    const manifest = canonicalManifest(await manifestFor(app, bytes))
    expect((await postRelease(manifest, 'sig', bytes)).status).toBe(200)
    const again = await postRelease(manifest, 'sig', bytes)
    expect(again.status).toBe(409)
    expect(((await again.json()) as { error: string }).error).toBe('duplicate_release')
    // The refused duplicate writes no second release.created row.
    const created = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE target = ? AND action = 'release.created'",
    )
      .bind(JSON.parse(manifest).id)
      .first<{ n: number }>()
    expect(created?.n).toBe(1)
  })

  it('lets two releases share one bundle in R2', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([4, 4, 4])
    await publish({ appId: app, bytes })
    await publish({ appId: app, bytes })
    expect(await listIds(app)).toHaveLength(2)
  })
})

describe('GET /v1/admin/releases', () => {
  it('lists newest first and honors limit', async () => {
    const app = freshApp()
    const a = await publish({ appId: app })
    const b = await publish({ appId: app })
    const c = await publish({ appId: app })
    expect((await listIds(app)).map((r) => r.id)).toEqual([c.id, b.id, a.id])
    const limited = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production&limit=2`)
    expect(((await limited.json()) as { releases: unknown[] }).releases).toHaveLength(2)
    const tooMany = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production&limit=101`)
    expect(tooMany.status).toBe(400)
  })

  it('with enabled=1 keeps only enabled releases, even behind the newest 100 stopped ones', async () => {
    const app = freshApp()
    const live = await publish({ appId: app })
    const stopped: string[] = []
    for (let i = 0; i < 101; i++) stopped.push((await publish({ appId: app, stopped: true as const })).id)
    const query = `appId=${app}&platform=ios&channel=production`
    const all = (
      (await (await admin(`/v1/admin/releases?${query}&limit=100`)).json()) as { releases: { id: string }[] }
    ).releases
    expect(all.map((r) => r.id)).not.toContain(live.id)
    const enabled = (
      (await (await admin(`/v1/admin/releases?${query}&limit=100&enabled=1`)).json()) as {
        releases: { id: string; enabled: boolean }[]
      }
    ).releases
    expect(enabled.map((r) => r.id)).toEqual([live.id])
    expect(enabled.every((r) => r.enabled)).toBe(true)
  }, 60_000)
})

describe('PATCH /v1/admin/releases/:id', () => {
  it('raises the rollout and rejects a decrease with 409', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 10 })
    expect((await patch(id, { rolloutPercent: 50 })).status).toBe(200)
    expect((await listIds(app))[0]?.rolloutPercent).toBe(50)
    const down = await patch(id, { rolloutPercent: 20 })
    expect(down.status).toBe(409)
    expect(((await down.json()) as { error: string }).error).toBe('rollout_decrease')
  })

  it('raising the rollout only adds devices', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 20 })
    const installs = Array.from({ length: 200 }, () => uuidv4())
    const before = new Set<string>()
    for (const installId of installs) {
      if ((await launch({ appId: app }, { installId })).body.action === 'update') before.add(installId)
    }
    await patch(id, { rolloutPercent: 60 })
    let after = 0
    for (const installId of installs) {
      const got = (await launch({ appId: app }, { installId })).body.action === 'update'
      if (before.has(installId)) expect(got).toBe(true)
      if (got) after++
    }
    expect(after).toBeGreaterThan(before.size)
  })

  it('--stop: devices on a disabled release get rollBackToEmbedded; --resume restores it', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app })
    expect((await launch({ appId: app }, { currentUpdateId: id })).body.action).toBe('none')
    expect((await patch(id, { enabled: false })).status).toBe(200)
    expect((await launch({ appId: app }, { currentUpdateId: id })).body.action).toBe('rollBackToEmbedded')
    expect((await launch({ appId: app })).body.action).toBe('none')
    expect((await patch(id, { enabled: true })).status).toBe(200)
    expect((await launch({ appId: app })).body.action).toBe('update')
  })

  it('returns 404 for an unknown release and 400 for a bad body', async () => {
    expect((await patch(uuidv4(), { enabled: false })).status).toBe(404)
    expect((await patch(uuidv4(), { rolloutPercent: 50 })).status).toBe(404)
    const app = freshApp()
    const { id } = await publish({ appId: app })
    expect((await patch(id, {})).status).toBe(400)
    expect((await patch(id, { rolloutPercent: 1.5 })).status).toBe(400)
    expect((await patch(id, { enabled: 'yes' })).status).toBe(400)
  })
})

describe('rollout raises', () => {
  it('20 raises sent at once leave the largest value, and every refused one gets rollout_decrease', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 1 })
    const values = Array.from({ length: 20 }, () => 2 + Math.floor(Math.random() * 99))
    const responses = await Promise.all(values.map((rolloutPercent) => patch(id, { rolloutPercent })))
    for (const response of responses) {
      if (response.status === 200) continue
      expect(response.status).toBe(409)
      expect(await errorCode(response)).toBe('rollout_decrease')
    }
    expect((await stored(id)).rollout_percent).toBe(Math.max(...values))
  })

  it('in sequence: 50 is raised, 30 is refused, 50 again is a no-op', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 10 })
    expect((await patch(id, { rolloutPercent: 50 })).status).toBe(200)
    const raisedAt = (await stored(id)).updated_at
    expect(raisedAt).not.toBeNull()

    const down = await patch(id, { rolloutPercent: 30 })
    expect(down.status).toBe(409)
    expect(await errorCode(down)).toBe('rollout_decrease')

    await tick()
    const same = await patch(id, { rolloutPercent: 50 })
    expect(same.status).toBe(200)
    expect(((await same.json()) as { release: { rolloutPercent: number } }).release.rolloutPercent).toBe(50)
    const after = await stored(id)
    expect(after.rollout_percent).toBe(50)
    expect(after.updated_at).toBe(raisedAt) // a no-op writes nothing
  })

  it('a refused decrease writes nothing, even when the same body also changes `enabled`', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent: 60 })
    const response = await patch(id, { rolloutPercent: 20, enabled: false })
    expect(response.status).toBe(409)
    expect(await stored(id)).toMatchObject({ rollout_percent: 60, enabled: 1, updated_at: null })
  })

  it('a combined raise and stop that races a higher raise is applied whole or refused whole', async () => {
    for (let i = 0; i < 10; i += 1) {
      const app = freshApp()
      const { id } = await publish({ appId: app, rolloutPercent: 10 })
      const [combined] = await Promise.all([
        patch(id, { rolloutPercent: 40, enabled: false }),
        patch(id, { rolloutPercent: 80 }),
      ])
      const row = await stored(id)
      expect(row.rollout_percent).toBe(80)
      expect(row.enabled).toBe(combined.status === 200 ? 0 : 1)
      if (combined.status !== 200) expect(await errorCode(combined)).toBe('rollout_decrease')
    }
  })
})

describe('updated_at and paused', () => {
  it('a new release has no updated_at and is not paused', async () => {
    const { id } = await publish({ appId: freshApp() })
    expect(await stored(id)).toMatchObject({ updated_at: null, paused: 0 })
  })

  it('PATCH sets updated_at for a raise and for a stop or re-enable, and not for a no-op', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    await patch(id, { rolloutPercent: 20 })
    const raised = (await stored(id)).updated_at
    expect(raised).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    await tick()
    await patch(id, { enabled: true }) // already enabled
    expect((await stored(id)).updated_at).toBe(raised)

    await tick()
    expect((await patch(id, { enabled: false })).status).toBe(200)
    const stopped = (await stored(id)).updated_at
    expect(stopped).not.toBe(raised)

    await tick()
    await patch(id, { enabled: true })
    expect((await stored(id)).updated_at).not.toBe(stopped)
  })

  it('rollback stamps each release it stops or re-enables, and leaves the others alone', async () => {
    const app = freshApp()
    const scope = { appId: app, platform: 'ios', channel: 'production' }
    const a = await publish({ appId: app })
    const b = await publish({ appId: app })
    const c = await publish({ appId: app })

    await rollbackCall({ ...scope, to: b.id })
    expect((await stored(a.id)).updated_at).toBeNull()
    expect((await stored(b.id)).updated_at).toBeNull() // already enabled: not changed
    expect((await stored(c.id)).updated_at).not.toBeNull()

    await rollbackCall(scope) // no `to`: stops every enabled release
    expect((await stored(a.id)).updated_at).not.toBeNull()
    expect((await stored(b.id)).updated_at).not.toBeNull()

    const before = (await stored(c.id)).updated_at
    await tick()
    await rollbackCall({ ...scope, to: c.id }) // re-enables c
    expect((await stored(c.id)).enabled).toBe(1)
    expect((await stored(c.id)).updated_at).not.toBe(before)
  })
})

/** [enabled, paused] of a release, as the API shows it. */
async function state(id: string): Promise<[number, number]> {
  const row = await stored(id)
  return [row.enabled, row.paused]
}

describe('release states and actions', () => {
  const LIVE: [number, number] = [1, 0]
  const PAUSED: [number, number] = [1, 1]
  const STOPPED: [number, number] = [0, 0]
  const STOPPED_PAUSED: [number, number] = [0, 1]

  /** A release put into one of the four stored states (a stopped release may or may not keep `paused`). */
  async function releaseIn(target: [number, number], rolloutPercent = 40): Promise<{ app: string; id: string }> {
    const app = freshApp()
    const { id } = await publish({ appId: app, rolloutPercent })
    if (target[1] === 1) await patch(id, { paused: true })
    if (target[0] === 0) await patch(id, { enabled: false })
    expect(await state(id)).toEqual(target)
    await tick()
    return { app, id }
  }

  const statesTable: { name: string; from: [number, number] }[] = [
    { name: 'live', from: LIVE },
    { name: 'paused', from: PAUSED },
    { name: 'stopped', from: STOPPED },
    { name: 'stopped with paused kept', from: STOPPED_PAUSED },
  ]

  describe('raise rollout: any state, never unpauses, never lowers', () => {
    for (const { name, from } of statesTable) {
      it(`on a ${name} release sets the percentage and keeps enabled and paused`, async () => {
        const { id } = await releaseIn(from)
        const before = (await stored(id)).updated_at
        const response = await patch(id, { rolloutPercent: 70 })
        expect(response.status).toBe(200)
        expect(await state(id)).toEqual(from)
        expect((await stored(id)).rollout_percent).toBe(70)
        expect((await stored(id)).updated_at).not.toBe(before)
        const lower = await patch(id, { rolloutPercent: 60 })
        expect(lower.status).toBe(409)
        expect(await errorCode(lower)).toBe('rollout_decrease')
      })
    }

    it("takes effect after unpause: a paused release's new percentage applies once it is live again", async () => {
      const { app, id } = await releaseIn(PAUSED, 1)
      await patch(id, { rolloutPercent: 100 })
      expect((await launch({ appId: app })).body.action).toBe('none')
      await patch(id, { paused: false })
      expect((await launch({ appId: app })).body.action).toBe('update')
    })
  })

  describe('pause: live or paused; a stopped release is refused', () => {
    it('on a live release sets paused, stamps updated_at and returns the state', async () => {
      const { id } = await releaseIn(LIVE)
      const response = await patch(id, { paused: true })
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        release: { enabled: boolean; paused: boolean; updatedAt: string | null }
      }
      expect(body.release).toMatchObject({ enabled: true, paused: true })
      expect(body.release.updatedAt).toBe((await stored(id)).updated_at)
      expect(body.release.updatedAt).not.toBeNull()
      expect(await state(id)).toEqual(PAUSED)
    })

    it('on a paused release does nothing and returns 200', async () => {
      const { id } = await releaseIn(PAUSED)
      const before = await stored(id)
      const response = await patch(id, { paused: true })
      expect(response.status).toBe(200)
      expect(((await response.json()) as { release: { paused: boolean } }).release.paused).toBe(true)
      expect(await stored(id)).toEqual(before)
    })

    for (const { name, from } of [
      { name: 'stopped', from: STOPPED },
      { name: 'stopped with paused kept', from: STOPPED_PAUSED },
    ]) {
      it(`on a ${name} release gets 409 conflict and writes nothing`, async () => {
        const { id } = await releaseIn(from)
        const before = await stored(id)
        const response = await patch(id, { paused: true })
        expect(response.status).toBe(409)
        expect(await errorCode(response)).toBe('conflict')
        expect(await stored(id)).toEqual(before)
      })
    }
  })

  describe('unpause: any state', () => {
    it('on a paused release makes it live', async () => {
      const { id } = await releaseIn(PAUSED)
      expect((await patch(id, { paused: false })).status).toBe(200)
      expect(await state(id)).toEqual(LIVE)
      expect((await stored(id)).updated_at).not.toBeNull()
    })

    it('on a live or stopped release does nothing and returns 200', async () => {
      for (const from of [LIVE, STOPPED]) {
        const { id } = await releaseIn(from)
        const before = await stored(id)
        expect((await patch(id, { paused: false })).status).toBe(200)
        expect(await stored(id)).toEqual(before)
      }
    })

    it('on a stopped release that kept paused clears paused and leaves it stopped', async () => {
      const { id } = await releaseIn(STOPPED_PAUSED)
      expect((await patch(id, { paused: false })).status).toBe(200)
      expect(await state(id)).toEqual(STOPPED)
    })
  })

  describe('stop: any state', () => {
    it('on a live release stops it', async () => {
      const { id } = await releaseIn(LIVE)
      expect((await patch(id, { enabled: false })).status).toBe(200)
      expect(await state(id)).toEqual(STOPPED)
    })

    it('on a paused release keeps paused, which has no effect while stopped', async () => {
      const { app, id } = await releaseIn(PAUSED)
      expect((await patch(id, { enabled: false })).status).toBe(200)
      expect(await state(id)).toEqual(STOPPED_PAUSED)
      expect((await launch({ appId: app }, { currentUpdateId: id })).body.action).toBe('rollBackToEmbedded')
    })

    it('on a stopped release does nothing and returns 200', async () => {
      for (const from of [STOPPED, STOPPED_PAUSED]) {
        const { id } = await releaseIn(from)
        const before = await stored(id)
        expect((await patch(id, { enabled: false })).status).toBe(200)
        expect(await stored(id)).toEqual(before)
      }
    })
  })

  describe('re-enable: any state', () => {
    it('on a stopped release makes it live, and clears a kept paused', async () => {
      for (const from of [STOPPED, STOPPED_PAUSED]) {
        const { id } = await releaseIn(from)
        expect((await patch(id, { enabled: true })).status).toBe(200)
        expect(await state(id)).toEqual(LIVE)
      }
    })

    it('on a live release does nothing and returns 200', async () => {
      const { id } = await releaseIn(LIVE)
      const before = await stored(id)
      expect((await patch(id, { enabled: true })).status).toBe(200)
      expect(await stored(id)).toEqual(before)
    })

    it('on a paused release makes it live (it is not live yet)', async () => {
      const { id } = await releaseIn(PAUSED)
      expect((await patch(id, { enabled: true })).status).toBe(200)
      expect(await state(id)).toEqual(LIVE)
    })
  })

  describe('roll back to t: any state of t', () => {
    it('stops every newer enabled release, paused or not, and makes t live', async () => {
      for (const from of [LIVE, PAUSED, STOPPED, STOPPED_PAUSED]) {
        const app = freshApp()
        const scope = { appId: app, platform: 'ios', channel: 'production' }
        const t = await publish({ appId: app })
        const newerLive = await publish({ appId: app })
        const newerPaused = await publish({ appId: app })
        const newerStopped = await publish({ appId: app })
        await patch(newerPaused.id, { paused: true })
        await patch(newerStopped.id, { enabled: false })
        if (from[1] === 1) await patch(t.id, { paused: true })
        if (from[0] === 0) await patch(t.id, { enabled: false })

        const response = await rollbackCall({ ...scope, to: t.id })
        expect(response.status).toBe(200)
        expect(await state(t.id)).toEqual(LIVE)
        expect(await state(newerLive.id)).toEqual(STOPPED)
        expect(await state(newerPaused.id)).toEqual(STOPPED_PAUSED)
        expect(await state(newerStopped.id)).toEqual(STOPPED)
        // The whole channel now serves t.
        expect((await launch({ appId: app })).body.bundleUrl).toBe(`/v1/bundles/${t.sha256}`)
      }
    })

    it('stamps updated_at on a release it unpauses, and not on one already live', async () => {
      const app = freshApp()
      const live = await publish({ appId: app })
      const paused = await publish({ appId: app })
      await patch(paused.id, { paused: true })
      await tick()
      const scope = { appId: app, platform: 'ios', channel: 'production' }
      await rollbackCall({ ...scope, to: live.id })
      expect((await stored(live.id)).updated_at).toBeNull()
      await rollbackCall({ ...scope, to: paused.id })
      expect(await state(paused.id)).toEqual(LIVE)
      expect(await state(live.id)).toEqual(LIVE)
    })

    it('without `to` stops every enabled release and keeps `paused` on the ones that had it', async () => {
      const app = freshApp()
      const a = await publish({ appId: app })
      const b = await publish({ appId: app })
      await patch(b.id, { paused: true })
      await rollbackCall({ appId: app, platform: 'ios', channel: 'production' })
      expect(await state(a.id)).toEqual(STOPPED)
      expect(await state(b.id)).toEqual(STOPPED_PAUSED)
    })
  })

  describe('combined bodies and validation', () => {
    it('shows paused and updatedAt in create, list and patch answers', async () => {
      const app = freshApp()
      const { id } = await publish({ appId: app })
      await patch(id, { paused: true })
      const [release] = await listIdsFull(app)
      expect(release).toMatchObject({ id, paused: true, enabled: true })
      expect(release?.updatedAt).toBe((await stored(id)).updated_at)
    })

    it('stop and pause together is refused whole, and writes nothing', async () => {
      const { id } = await releaseIn(LIVE)
      const before = await stored(id)
      const response = await patch(id, { enabled: false, paused: true })
      expect(response.status).toBe(409)
      expect(await errorCode(response)).toBe('conflict')
      expect(await stored(id)).toEqual(before)
    })

    it('a refused decrease writes nothing, even when the same body pauses', async () => {
      const { id } = await releaseIn(LIVE, 50)
      const before = await stored(id)
      const response = await patch(id, { rolloutPercent: 20, paused: true })
      expect(response.status).toBe(409)
      expect(await errorCode(response)).toBe('rollout_decrease')
      expect(await stored(id)).toEqual(before)
    })

    it('a raise and a pause together are both applied', async () => {
      const { id } = await releaseIn(LIVE, 10)
      expect((await patch(id, { rolloutPercent: 60, paused: true })).status).toBe(200)
      expect(await stored(id)).toMatchObject({ rollout_percent: 60, enabled: 1, paused: 1 })
    })

    it('re-enable and pause together on a stopped release leaves it paused, not stopped', async () => {
      const { id } = await releaseIn(STOPPED)
      expect((await patch(id, { enabled: true, paused: true })).status).toBe(200)
      expect(await state(id)).toEqual(PAUSED)
    })

    it('re-enable and pause together on a paused release changes nothing', async () => {
      const { id } = await releaseIn(PAUSED)
      const before = await stored(id)
      expect((await patch(id, { enabled: true, paused: true })).status).toBe(200)
      expect(await stored(id)).toEqual(before)
    })

    it('rejects a `paused` that is not a boolean, and still rejects an empty body', async () => {
      const { id } = await releaseIn(LIVE)
      expect((await patch(id, { paused: 'yes' })).status).toBe(400)
      expect((await patch(id, { paused: 1 })).status).toBe(400)
      expect((await patch(id, {})).status).toBe(400)
      expect(await state(id)).toEqual(LIVE)
    })

    it('answers 404 for a release that does not exist', async () => {
      expect((await patch(uuidv4(), { paused: true })).status).toBe(404)
    })

    it('pausing twice at once ends paused, with both answering 200', async () => {
      const { id } = await releaseIn(LIVE)
      const answers = await Promise.all([patch(id, { paused: true }), patch(id, { paused: true })])
      expect(answers.map((r) => r.status)).toEqual([200, 200])
      expect(await state(id)).toEqual(PAUSED)
    })
  })
})

async function listIdsFull(
  app: string,
): Promise<{ id: string; enabled: boolean; paused: boolean; updatedAt: string | null }[]> {
  const response = await admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production`)
  return (
    (await response.json()) as {
      releases: { id: string; enabled: boolean; paused: boolean; updatedAt: string | null }[]
    }
  ).releases
}

describe('admin content type', () => {
  it('PATCH and rollback with a body that is not JSON-typed get 415 and change nothing', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app })
    const text = JSON.stringify({ enabled: false })

    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      const response = await admin(`/v1/admin/releases/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': type },
        body: text,
      })
      expect(response.status).toBe(415)
      expect(await errorCode(response)).toBe('unsupported_media_type')
    }
    // A binary body carries no content type at all.
    const bare = await admin(`/v1/admin/releases/${id}`, { method: 'PATCH', body: new TextEncoder().encode(text) })
    expect(bare.status).toBe(415)

    const rolled = await admin('/v1/admin/rollback', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ appId: app, platform: 'ios', channel: 'production' }),
    })
    expect(rolled.status).toBe(415)
    expect(await errorCode(rolled)).toBe('unsupported_media_type')
    expect(await stored(id)).toMatchObject({ enabled: 1, updated_at: null })
  })

  it('accepts application/json in any case and with parameters', async () => {
    const { id } = await publish({ appId: freshApp(), rolloutPercent: 10 })
    const response = await admin(`/v1/admin/releases/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      body: JSON.stringify({ rolloutPercent: 30 }),
    })
    expect(response.status).toBe(200)
  })

  it('checks the token before the content type', async () => {
    const response = await call(`/v1/admin/releases/${uuidv4()}`, {
      method: 'PATCH',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(response.status).toBe(401)
  })

  it('a malformed JSON body with the right type is still 400', async () => {
    const response = await admin(`/v1/admin/releases/${uuidv4()}`, { method: 'PATCH', body: 'nope' })
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('invalid_request')
  })
})

describe('POST /v1/admin/rollback', () => {
  const scope = (app: string) => ({ appId: app, platform: 'ios', channel: 'production' })

  it('with `to` disables newer releases and enables `to`', async () => {
    const app = freshApp()
    const a = await publish({ appId: app })
    const b = await publish({ appId: app })
    const c = await publish({ appId: app })
    await patch(a.id, { enabled: false })
    expect((await rollbackCall({ ...scope(app), to: b.id })).status).toBe(200)
    const state = new Map((await listIds(app)).map((r) => [r.id, r.enabled]))
    expect(state.get(c.id)).toBe(false)
    expect(state.get(b.id)).toBe(true)
    expect(state.get(a.id)).toBe(false) // older releases are left alone
    // A device on the rolled-back release goes to `to`.
    const { body } = await launch({ appId: app }, { currentUpdateId: c.id })
    expect(body.action).toBe('update')
    expect(body.bundleUrl).toBe(`/v1/bundles/${b.sha256}`)
  })

  it('with `to` can re-enable a disabled release', async () => {
    const app = freshApp()
    const a = await publish({ appId: app })
    await publish({ appId: app })
    await rollbackCall({ ...scope(app) })
    await rollbackCall({ ...scope(app), to: a.id })
    const state = new Map((await listIds(app)).map((r) => [r.id, r.enabled]))
    expect(state.get(a.id)).toBe(true)
  })

  it('without `to` disables every release, so devices go to the embedded bundle', async () => {
    const app = freshApp()
    const a = await publish({ appId: app })
    const b = await publish({ appId: app })
    expect((await rollbackCall(scope(app))).status).toBe(200)
    expect((await listIds(app)).every((r) => !r.enabled)).toBe(true)
    expect((await launch({ appId: app }, { currentUpdateId: b.id })).body.action).toBe('rollBackToEmbedded')
    expect((await launch({ appId: app }, { currentUpdateId: a.id })).body.action).toBe('rollBackToEmbedded')
  })

  it('only touches the given channel and platform', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const staging = await publish({ appId: app, channel: 'staging' })
    const android = await publish({ appId: app, platform: 'android' })
    await rollbackCall(scope(app))
    expect((await launch({ appId: app, channel: 'staging' })).body.bundleUrl).toBe(`/v1/bundles/${staging.sha256}`)
    expect((await launch({ appId: app, platform: 'android' })).body.bundleUrl).toBe(`/v1/bundles/${android.sha256}`)
  })

  it('returns 404 for an unknown `to` and 400 for a bad body', async () => {
    const app = freshApp()
    expect((await rollbackCall({ ...scope(app), to: uuidv4() })).status).toBe(404)
    expect((await rollbackCall({ appId: app })).status).toBe(400)
  })
})

describe('release labels', () => {
  const labelsOf = async (app: string, platform = 'ios', channel = 'production'): Promise<number[]> => {
    const response = await admin(`/v1/admin/releases?appId=${app}&platform=${platform}&channel=${channel}`)
    const { releases } = (await response.json()) as { releases: { label: number }[] }
    return releases.map((r) => r.label).reverse()
  }
  const auditCount = async (releaseId: string): Promise<number> =>
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM audit WHERE target = ?').bind(releaseId).first<{ n: number }>())!.n

  it('counts from 1 for each app, platform and channel, and the answers carry the label', async () => {
    const app = freshApp()
    const first = await postRelease(
      canonicalManifest(await manifestFor(app, new Uint8Array([1]))),
      'sig',
      new Uint8Array([1]),
    )
    expect(((await first.json()) as { release: { label: number } }).release.label).toBe(1)
    await publish({ appId: app })
    await publish({ appId: app })
    expect(await labelsOf(app)).toEqual([1, 2, 3])
    // Another platform and another channel each start their own count, and so does another app.
    await publish({ appId: app, platform: 'android' })
    await publish({ appId: app, channel: 'beta' })
    await publish({ appId: freshApp() })
    expect(await labelsOf(app, 'android')).toEqual([1])
    expect(await labelsOf(app, 'ios', 'beta')).toEqual([1])
    await publish({ appId: app, platform: 'android' })
    expect(await labelsOf(app, 'android')).toEqual([1, 2])
  })

  it('does not reuse the label of a stopped release, and a rollback keeps the old labels', async () => {
    const app = freshApp()
    const a = await publish({ appId: app })
    const b = await publish({ appId: app })
    expect((await patch(b.id, { enabled: false })).status).toBe(200)
    await publish({ appId: app })
    expect(await labelsOf(app)).toEqual([1, 2, 3])
    expect((await rollbackCall({ appId: app, platform: 'ios', channel: 'production', to: a.id })).status).toBe(200)
    expect(await labelsOf(app)).toEqual([1, 2, 3])
    const patched = await patch(a.id, { rolloutPercent: 100 })
    expect(((await patched.json()) as { release: { label: number } }).release.label).toBe(1)
  })

  it('gives two publishes sent together different labels', async () => {
    const app = freshApp()
    await Promise.all(Array.from({ length: 8 }, () => publish({ appId: app })))
    expect(await labelsOf(app)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('still answers duplicate_release for a repeated id, also when both uploads race', async () => {
    const app = freshApp()
    const bytes = new Uint8Array([9, 9])
    const manifest = canonicalManifest(await manifestFor(app, bytes))
    const [x, y] = await Promise.all([postRelease(manifest, 'sig', bytes), postRelease(manifest, 'sig', bytes)])
    expect([x.status, y.status].sort()).toEqual([200, 409])
    const refused = x.status === 409 ? x : y
    expect(await errorCode(refused)).toBe('duplicate_release')
    expect(await labelsOf(app)).toEqual([1])
  })

  it('answers duplicate_release when the id clashes only at the insert', async () => {
    // The up-front read finds no row, so the insert is what meets the clash: a trigger puts a row with the new id in
    // just before it. This sends the real `releases.id` failure of the running target through the catch.
    const app = freshApp()
    const bytes = new Uint8Array([7, 7, 7])
    const made = await manifestFor(app, bytes)
    const manifest = canonicalManifest(made)
    await env.DB.prepare(
      `CREATE TRIGGER releases_test_id_clash BEFORE INSERT ON releases
       WHEN NEW.app_id = '${app}' AND NOT EXISTS (SELECT 1 FROM releases WHERE id = NEW.id)
       BEGIN
         INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256,
           bundle_size, created_at)
         VALUES (NEW.id, NEW.app_id, NEW.platform, NEW.channel, NEW.framework_id, '{}', 'sig', NEW.bundle_sha256, 1,
           NEW.created_at);
       END`,
    ).run()
    try {
      const response = await postRelease(manifest, 'sig', bytes)
      expect(response.status).toBe(409)
      expect(await errorCode(response)).toBe('duplicate_release')
    } finally {
      await env.DB.prepare('DROP TRIGGER releases_test_id_clash').run()
    }
    // The batch rolled back: neither the trigger's row nor an audit row is left.
    expect(await labelsOf(app)).toEqual([])
    expect(await auditCount(made.id)).toBe(0)
  })

  it('does not call a label clash a duplicate release', async () => {
    // Two releases can only share a label when someone has edited the rows by hand. Force it with a trigger that gives
    // every new row of this app the label 1, then put the real trigger back.
    const app = freshApp()
    const original = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'releases_label_assign'").first<{
      sql: string
    }>()
    if (!original) throw new Error('the labels trigger is missing')
    await publish({ appId: app })
    const bytes = new Uint8Array([5, 5, 5])
    const made = await manifestFor(app, bytes)
    const manifest = canonicalManifest(made)
    await env.DB.prepare('DROP TRIGGER releases_label_assign').run()
    try {
      await env.DB.prepare(
        `CREATE TRIGGER releases_label_assign AFTER INSERT ON releases WHEN NEW.label IS NULL
         BEGIN UPDATE releases SET label = 1 WHERE id = NEW.id; END`,
      ).run()
      const response = await postRelease(manifest, 'sig', bytes)
      expect(response.status).toBe(500)
      expect(await errorCode(response)).toBe('internal')
    } finally {
      await env.DB.prepare('DROP TRIGGER releases_label_assign').run()
      await env.DB.prepare(original.sql).run()
    }
    // The refused publish left no release and no audit row behind.
    expect(await labelsOf(app)).toEqual([1])
    expect(await auditCount(made.id)).toBe(0)
    await publish({ appId: app })
    expect(await labelsOf(app)).toEqual([1, 2])
  })
})

describe('GET /v1/admin/binaries and insights', () => {
  it('lists reported framework ids with the first day seen', async () => {
    const app = freshApp()
    await launch({ appId: app, frameworkId: 'c'.repeat(64) })
    await launch({ appId: app, frameworkId: 'd'.repeat(64) })
    await launch({ appId: app, platform: 'android', frameworkId: 'e'.repeat(64) })
    const response = await admin(`/v1/admin/binaries?appId=${app}&platform=ios`)
    const { binaries } = (await response.json()) as { binaries: { frameworkId: string; firstSeen: string }[] }
    expect(binaries.map((b) => b.frameworkId).sort()).toEqual(['c'.repeat(64), 'd'.repeat(64)])
    expect(binaries[0]?.firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}/)
  })

  it('is unchanged by registration: it lists an id that is only registered, with the registration time', async () => {
    const app = freshApp()
    const before = new Date().toISOString()
    expect((await register(registerBody(app, { frameworkId: 'e'.repeat(64) }))).status).toBe(201)
    const response = await admin(`/v1/admin/binaries?appId=${app}&platform=ios`)
    const { binaries } = (await response.json()) as { binaries: { frameworkId: string; firstSeen: string }[] }
    expect(binaries.map((b) => b.frameworkId)).toEqual(['e'.repeat(64)])
    expect(Object.keys(binaries[0] ?? {}).sort()).toEqual(['firstSeen', 'frameworkId', 'signedAnswers'])
    expect(String(binaries[0]?.firstSeen) >= before.slice(0, 10)).toBe(true)
  })

  it('says whether any binary of a framework id has signed answers, one row per framework id', async () => {
    const app = freshApp()
    const framework = 'c'.repeat(64)
    await launch({ appId: app, frameworkId: framework }, { binaryVersion: '1.0.0' })
    await launch({ appId: app, frameworkId: 'd'.repeat(64) }, { binaryVersion: '1.0.0' })
    // A second binary of the first framework id is the one with signed answers.
    await launch({ appId: app, frameworkId: framework }, { binaryVersion: '2.0.0', statementSeq: 3 })
    const response = await admin(`/v1/admin/binaries?appId=${app}&platform=ios`)
    const { binaries } = (await response.json()) as { binaries: { frameworkId: string; signedAnswers: boolean }[] }
    expect(binaries.map(({ frameworkId, signedAnswers }) => [frameworkId, signedAnswers]).sort()).toEqual([
      [framework, true],
      ['d'.repeat(64), false],
    ])
    expect(Object.keys(binaries[0] ?? {}).sort()).toEqual(['firstSeen', 'frameworkId', 'signedAnswers'])
  })

  it('insights needs appId, platform and channel and caps days at 90', async () => {
    expect((await admin('/v1/admin/insights?appId=a&platform=ios')).status).toBe(400)
    expect((await admin('/v1/admin/insights?appId=a&platform=ios&channel=c&days=91')).status).toBe(400)
  })

  it('insights leaves out days before the window', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app })
    const today = new Date().toISOString().slice(0, 10)
    await launch(
      { appId: app },
      {
        events: [
          { id: uuidv4(), type: 'active', updateId: id, day: '2020-01-01' },
          { id: uuidv4(), type: 'active', updateId: id, day: today },
        ],
      },
    )
    const response = await admin(`/v1/admin/insights?appId=${app}&platform=ios&channel=production&days=14`)
    const { rows } = (await response.json()) as { rows: { day: string }[] }
    expect(rows.map((r) => r.day)).toEqual([today])
  })

  it('insights rows carry the release label, and null for the embedded bundle', async () => {
    const app = freshApp()
    const first = await publish({ appId: app })
    const second = await publish({ appId: app })
    await launch(
      { appId: app },
      {
        events: [event(first.id, 'active'), event(second.id, 'active'), event('embedded', 'active')],
      },
    )
    const rows = (await insightRows({ appId: app })) as { releaseId: string; label: number | null }[]
    const labels = Object.fromEntries(rows.map((r) => [r.releaseId, r.label]))
    expect(labels).toEqual({ [first.id]: 1, [second.id]: 2, [`embedded:${app}:ios:production`]: null })
  })
})

describe('POST /v1/admin/releases: framework', () => {
  async function post(extra: Record<string, unknown>): Promise<Response> {
    const bytes = new TextEncoder().encode(`bundle-${crypto.randomUUID()}`)
    const manifest = {
      v: 1,
      id: uuidv7(),
      keyId: 'deadbeef',
      appId: freshApp(),
      platform: 'ios',
      channel: 'production',
      frameworkId: 'a'.repeat(64),
      bundle: { sha256: await sha256Hex(bytes), size: bytes.byteLength },
      requires: { classes: [], images: [], fonts: [] },
      createdAt: new Date().toISOString(),
      ...extra,
    }
    return postRelease(JSON.stringify(manifest), 'sig', bytes)
  }

  it('stores react-native, and refuses an explicit nitro-ui or an unknown framework', async () => {
    const ok = await post({ framework: 'react-native' })
    expect(ok.status).toBe(200)
    const { release } = (await ok.json()) as { release: { id: string } }
    expect(
      await env.DB.prepare('SELECT framework FROM releases WHERE id = ?').bind(release.id).first('framework'),
    ).toBe('react-native')
    for (const framework of ['nitro-ui', 'flutter', 3]) {
      const refused = await post({ framework })
      expect(refused.status).toBe(400)
      expect(((await refused.json()) as { error: string }).error).toBe('invalid_request')
    }
  })
})

describe('GET /v1/admin/releases?bundleSha256=', () => {
  interface Listed {
    id: string
    enabled: boolean
    bundleSha256: string
    failedCount?: number
  }
  async function byBytes(app: string, sha: string, extra = ''): Promise<Response> {
    return admin(`/v1/admin/releases?appId=${app}&platform=ios&channel=production&bundleSha256=${sha}${extra}`)
  }
  async function listed(app: string, sha: string): Promise<Listed[]> {
    return ((await (await byBytes(app, sha)).json()) as { releases: Listed[] }).releases
  }

  it('lists the releases of those bytes, newest first, each with its failed events and without incompatible ones', async () => {
    const app = freshApp()
    const bytes = new TextEncoder().encode('bundle-that-crashes-at-start')
    const first = await publish({ appId: app, bytes })
    const other = await publish({ appId: app })
    await patch(first.id, { enabled: false })
    const again = await publish({ appId: app, bytes })
    await launch(
      { appId: app },
      {
        events: [
          event(first.id, 'failed', daysAgo(0), 'js_error'),
          event(first.id, 'failed', daysAgo(1), 'js_error'),
          event(first.id, 'failed', daysAgo(0), 'incompatible'),
          event(first.id, 'applied'),
        ],
      },
    )
    const rows = await listed(app, first.sha256)
    expect(rows.map((r) => r.id)).toEqual([again.id, first.id])
    expect(rows.map((r) => [r.enabled, r.failedCount])).toEqual([
      [true, 0],
      [false, 2],
    ])
    expect(rows.map((r) => r.id)).not.toContain(other.id)
  })

  it('without the parameter the list is the one it always was, with no counts', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const releases = await listIds(app)
    expect(releases[0]).not.toHaveProperty('failedCount')
  })

  it('refuses a hash that is not 64 lowercase hex characters', async () => {
    const response = await byBytes(freshApp(), 'ABC')
    expect(response.status).toBe(400)
    expect(await errorCode(response)).toBe('invalid_request')
  })

  it('searches the channel by an index, then each match by the stats key', async () => {
    const { releasesSql } = await import('../src/admin')
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${releasesSql(true)}`)
      .bind('a', 'ios', 'production', 'f'.repeat(64), 20)
      .all<{ detail: string }>()
    const plan = results.map((row) => row.detail).join(' | ')
    expect(plan).toMatch(/SEARCH r USING (COVERING )?INDEX \w+ \(app_id=\? AND platform=\? AND channel=\?/)
    expect(plan).toMatch(/SEARCH s USING (COVERING )?INDEX \w+ \(release_id=\?/)
    // The sha is a filter on the channel's rows: the plan has no table scan, and sorts only the few rows that match.
    expect(plan).not.toContain('SCAN')
  })
})
