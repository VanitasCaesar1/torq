import type { CreateStoreUploadResponse, StoreUpload, StoreUploadState, StoreUploadsResponse } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { freshApp } from './helpers'
import { dash } from './ramps-helpers'
import { env } from './target'
import { auditFor, seedToken } from './token-helpers'

function body(appId: string, overrides: Record<string, unknown> = {}) {
  return {
    appId,
    platform: 'ios',
    binaryVersion: '2.0.0/7',
    buildNumber: 7,
    channel: 'production',
    store: 'app_store',
    artifactSha256: 'a'.repeat(64),
    artifactSize: 4096,
    commit: 'c'.repeat(40),
    forced: false,
    ...overrides,
  }
}

const PLAY = { platform: 'android', store: 'play', binaryVersion: '2.0.0/8', buildNumber: 8 }

async function create(
  appId: string,
  overrides: Record<string, unknown> = {},
  init: { at?: Date; headers?: Record<string, string> } = {},
): Promise<string> {
  const response = await dash('POST', '/v1/dash/store-uploads', body(appId, overrides), init)
  expect(response.status, await response.clone().text()).toBe(201)
  return ((await response.json()) as CreateStoreUploadResponse).id
}

const patch = (
  id: string,
  change: Record<string, unknown>,
  init: { at?: Date; headers?: Record<string, string> } = {},
) => dash('PATCH', `/v1/dash/store-uploads/${id}`, change, init)

async function listed(query: string, init: { at?: Date; headers?: Record<string, string> } = {}) {
  const response = await dash('GET', `/v1/dash/store-uploads?${query}`, undefined, init)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as StoreUploadsResponse
}

async function errorOf(response: Response): Promise<{ status: number; error: string }> {
  return { status: response.status, error: ((await response.json()) as { error: string }).error }
}

/** Puts a row in `state` by writing it, as the earlier transitions would have. */
async function inState(appId: string, state: StoreUploadState, overrides: Record<string, unknown> = {}) {
  const id = await create(appId, overrides)
  if (state !== 'uploading') {
    await env.DB.prepare('UPDATE store_uploads SET state = ? WHERE id = ?').bind(state, id).run()
  }
  return id
}

describe('POST /v1/dash/store-uploads', () => {
  it('records an upload in uploading with the actor and the request’s time, and writes store_upload.started', async () => {
    const app = freshApp()
    const at = new Date('2026-12-01T10:00:00.000Z')
    const id = await create(app, {}, { at })
    expect(id).toMatch(/^[\w-]{12,}$/)
    const { uploads } = await listed(`appId=${app}`, { at })
    expect(uploads).toEqual([
      {
        seq: expect.any(Number),
        id,
        appId: app,
        platform: 'ios',
        binaryVersion: '2.0.0/7',
        buildNumber: 7,
        channel: 'production',
        store: 'app_store',
        state: 'uploading',
        storeRef: null,
        artifactSha256: 'a'.repeat(64),
        artifactSize: 4096,
        commit: 'c'.repeat(40),
        forced: false,
        actor: 'admin-token',
        startedAt: at.toISOString(),
        updatedAt: at.toISOString(),
        detail: null,
        stale: false,
      },
    ])
    expect(await auditFor('store_upload.started', `${app}/ios`)).toEqual([
      {
        actor: 'admin-token',
        action: 'store_upload.started',
        target: `${app}/ios`,
        detail: {
          id,
          binaryVersion: '2.0.0/7',
          buildNumber: 7,
          channel: 'production',
          store: 'app_store',
          forced: false,
        },
      },
    ])
  })

  it('records a forced upload, and one outside git', async () => {
    const app = freshApp()
    await create(app, { ...PLAY, forced: true, commit: null })
    const [row] = (await listed(`appId=${app}`)).uploads
    expect(row).toMatchObject({ forced: true, commit: null, store: 'play', platform: 'android' })
  })

  it('names the personal token that started it', async () => {
    const app = freshApp()
    const token = await seedToken('pat', 'releaser')
    await create(app, {}, { headers: token.headers })
    expect((await listed(`appId=${app}`)).uploads[0]?.actor).toBe(`pat:${token.id}`)
  })

  it('refuses a bad body and a store that does not take the platform: 400', async () => {
    const app = freshApp()
    for (const overrides of [
      { buildNumber: 0 },
      { artifactSha256: 'x' },
      { store: 'galaxy' },
      { forced: 'no' },
      { store: 'play' },
      { platform: 'android' },
    ]) {
      const response = await dash('POST', '/v1/dash/store-uploads', body(app, overrides))
      expect(response.status, JSON.stringify(overrides)).toBe(400)
    }
    expect((await listed(`appId=${app}`)).uploads).toEqual([])
  })
})

describe('PATCH /v1/dash/store-uploads/<id>', () => {
  const ALLOWED: [StoreUploadState, StoreUploadState, boolean][] = [
    ['uploading', 'processing', false],
    ['uploading', 'ready', true],
    ['processing', 'ready', false],
    ['uploading', 'failed', true],
    ['processing', 'failed', false],
  ]
  for (const [from, to, play] of ALLOWED) {
    it(`allows ${from} to ${to} (${play ? 'Play or App Store' : 'App Store'})`, async () => {
      const app = freshApp()
      const id = await inState(app, from)
      const response = await patch(id, { state: to, storeRef: 'ref-1', detail: 'a note' })
      expect(response.status, await response.clone().text()).toBe(200)
      expect(((await response.json()) as StoreUpload).state).toBe(to)
      const [row] = (await listed(`appId=${app}`)).uploads
      expect(row).toMatchObject({ state: to, storeRef: 'ref-1', detail: 'a note' })
    })
  }

  const REFUSED: [StoreUploadState, StoreUploadState][] = [
    ['uploading', 'uploading'],
    ['processing', 'uploading'],
    ['processing', 'processing'],
    ['ready', 'uploading'],
    ['ready', 'processing'],
    ['ready', 'ready'],
    ['ready', 'failed'],
    ['failed', 'uploading'],
    ['failed', 'processing'],
    ['failed', 'ready'],
    ['failed', 'failed'],
  ]
  for (const [from, to] of REFUSED) {
    it(`refuses ${from} to ${to} with 409 and changes nothing`, async () => {
      const app = freshApp()
      const id = await inState(app, from)
      expect(await errorOf(await patch(id, { state: to, detail: 'no' }))).toEqual({ status: 409, error: 'conflict' })
      expect((await listed(`appId=${app}`)).uploads[0]).toMatchObject({ state: from, detail: null })
      expect(await auditFor('store_upload.changed', `${app}/ios`)).toEqual([])
    })
  }

  it('refuses processing for a Play upload: 409', async () => {
    const app = freshApp()
    const id = await create(app, PLAY)
    expect(await errorOf(await patch(id, { state: 'processing' }))).toEqual({ status: 409, error: 'conflict' })
    expect((await patch(id, { state: 'ready' })).status).toBe(200)
  })

  it('answers 404 for an unknown id, and 400 for a bad state', async () => {
    expect(await errorOf(await patch('nope', { state: 'ready' }))).toEqual({ status: 404, error: 'not_found' })
    const id = await create(freshApp())
    expect((await patch(id, { state: 'done' })).status).toBe(400)
    expect((await patch(id, {})).status).toBe(400)
  })

  it('keeps the first 1,000 characters of detail, and keeps the reference and detail it already had', async () => {
    const app = freshApp()
    const id = await create(app)
    await patch(id, { state: 'processing', storeRef: 'build-9', detail: 'x'.repeat(1500) })
    let [row] = (await listed(`appId=${app}`)).uploads
    expect(row?.detail).toBe('x'.repeat(1000))
    await patch(id, { state: 'ready' })
    ;[row] = (await listed(`appId=${app}`)).uploads
    expect(row).toMatchObject({ state: 'ready', storeRef: 'build-9', detail: 'x'.repeat(1000) })
  })

  it('moves updatedAt to the request’s time, and writes store_upload.changed with the old and new state', async () => {
    const app = freshApp()
    const start = new Date('2026-12-01T10:00:00.000Z')
    const later = new Date('2026-12-01T10:05:00.000Z')
    const id = await create(app, {}, { at: start })
    await patch(id, { state: 'processing' }, { at: later })
    expect((await listed(`appId=${app}`)).uploads[0]).toMatchObject({
      startedAt: start.toISOString(),
      updatedAt: later.toISOString(),
    })
    expect(await auditFor('store_upload.changed', `${app}/ios`)).toEqual([
      {
        actor: 'admin-token',
        action: 'store_upload.changed',
        target: `${app}/ios`,
        detail: { id, buildNumber: 7, from: 'uploading', to: 'processing' },
      },
    ])
  })
})

describe('GET /v1/dash/store-uploads', () => {
  it('needs appId, filters by platform, and shows only that app', async () => {
    const app = freshApp()
    await create(app)
    await create(app, PLAY)
    await create(freshApp())
    expect((await dash('GET', '/v1/dash/store-uploads')).status).toBe(400)
    expect((await listed(`appId=${app}`)).uploads).toHaveLength(2)
    expect((await listed(`appId=${app}&platform=android`)).uploads.map((u) => u.store)).toEqual(['play'])
    expect((await dash('GET', `/v1/dash/store-uploads?appId=${app}&platform=web`)).status).toBe(400)
  })

  it('marks a row stale after 2 hours in uploading or processing, by the request’s clock', async () => {
    const app = freshApp()
    const start = new Date('2026-12-01T10:00:00.000Z')
    const uploading = await create(app, {}, { at: start })
    const processing = await create(app, { buildNumber: 8 }, { at: start })
    await patch(processing, { state: 'processing' }, { at: start })
    const done = await create(app, { buildNumber: 9 }, { at: start })
    await patch(done, { state: 'ready' }, { at: start })
    const staleOf = async (at: Date) =>
      Object.fromEntries((await listed(`appId=${app}`, { at })).uploads.map((u) => [u.id, u.stale]))
    const twoHours = new Date(start.getTime() + 2 * 3_600_000)
    expect(await staleOf(twoHours)).toEqual({ [uploading]: false, [processing]: false, [done]: false })
    const after = new Date(twoHours.getTime() + 1000)
    expect(await staleOf(after)).toEqual({ [uploading]: true, [processing]: true, [done]: false })
    // A report clears it.
    await patch(uploading, { state: 'ready' }, { at: after })
    expect((await staleOf(after))[uploading]).toBe(false)
  })

  it('pages newest first with before, and nextBefore is null on the last page', async () => {
    const app = freshApp()
    const ids: string[] = []
    for (let n = 1; n <= 5; n++) ids.push(await create(app, { buildNumber: n }))
    const first = await listed(`appId=${app}&limit=2`)
    expect(first.uploads.map((u) => u.id)).toEqual([ids[4], ids[3]])
    expect(first.nextBefore).toBe(first.uploads[1]?.seq)
    const second = await listed(`appId=${app}&limit=2&before=${first.nextBefore}`)
    expect(second.uploads.map((u) => u.id)).toEqual([ids[2], ids[1]])
    const last = await listed(`appId=${app}&limit=2&before=${second.nextBefore}`)
    expect(last.uploads.map((u) => u.id)).toEqual([ids[0]])
    expect(last.nextBefore).toBeNull()
    // A page that ends exactly at the end has no next one.
    expect((await listed(`appId=${app}&limit=5`)).nextBefore).toBeNull()
    expect((await dash('GET', `/v1/dash/store-uploads?appId=${app}&before=0`)).status).toBe(400)
  })
})

describe('who can use the store upload routes', () => {
  it('lets a viewer token list and refuses its writes', async () => {
    const app = freshApp()
    const id = await create(app)
    for (const viewer of [await seedToken('pat', 'viewer'), await seedToken('svc', 'viewer')]) {
      expect((await listed(`appId=${app}`, { headers: viewer.headers })).uploads).toHaveLength(1)
      expect((await dash('POST', '/v1/dash/store-uploads', body(app), { headers: viewer.headers })).status).toBe(403)
      expect((await patch(id, { state: 'ready' }, { headers: viewer.headers })).status).toBe(403)
    }
    expect((await listed(`appId=${app}`)).uploads[0]?.state).toBe('uploading')
  })

  it('lets a releaser token write', async () => {
    const app = freshApp()
    const releaser = await seedToken('svc', 'releaser')
    const id = await create(app, {}, { headers: releaser.headers })
    expect((await patch(id, { state: 'ready' }, { headers: releaser.headers })).status).toBe(200)
  })

  it('answers 401 with no credential', async () => {
    expect((await dash('GET', '/v1/dash/store-uploads?appId=x', undefined, { headers: {} })).status).toBe(401)
  })
})
