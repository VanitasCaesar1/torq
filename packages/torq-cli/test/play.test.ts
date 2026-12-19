import { describe, expect, test } from 'bun:test'
import { ACCESS_TOKEN, PACKAGE, fakePlay } from './play-fake'
import { DRAFT_APP_MESSAGE, PlayClient, PlayError, RETRY_WAITS_MS } from '../src/ship/stores/play'

const aab = new Uint8Array([1, 2, 3, 4])

function setup() {
  const play = fakePlay()
  const waits: number[] = []
  const client = new PlayClient({ fetch: play.fetch, sleep: async (ms) => void waits.push(ms) })
  return { play, waits, client }
}

describe('uploadToInternal', () => {
  test('inserts an edit, uploads the bundle, reads and sets the track, commits', async () => {
    const { play, client } = setup()
    expect(await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).toEqual({ versionCode: 45, outcome: 'released' })
    expect(play.calls.map((call) => call.key)).toEqual([
      'POST edits',
      'POST upload edits/:id/bundles',
      'GET edits/:id/tracks/internal',
      'PUT edits/:id/tracks/internal',
      'POST edits/:id:commit',
    ])
    const upload = play.calls[1]
    expect(upload?.url).toBe(
      `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}/edits/edit-1/bundles?uploadType=media`,
    )
    expect(upload?.body).toBe('<4 bytes>')
    expect(JSON.parse(play.calls[3]?.body ?? '')).toEqual({
      track: 'internal',
      releases: [{ versionCodes: ['45'], status: 'completed' }],
    })
    expect(play.calls.every((call) => call.authorization === `Bearer ${ACCESS_TOKEN}`)).toBe(true)
  })

  test('an app that is not published gets a draft release after the refusal', async () => {
    const { play, client } = setup()
    play.answer(
      'PUT edits/:id/tracks/internal',
      { status: 400, fixture: 'error-draft-app' },
      { fixture: 'track-internal' },
    )
    expect(await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).toEqual({ versionCode: 45, outcome: 'draft' })
    const puts = play.calls.filter((call) => call.method === 'PUT').map((call) => JSON.parse(call.body))
    expect(puts.map((put) => put.releases[0].status)).toEqual(['completed', 'draft'])
    expect(play.count('POST edits')).toBe(1)
    expect(play.count('POST edits/:id:commit')).toBe(1)
    expect(DRAFT_APP_MESSAGE).toBe('Only releases with status draft may be created on draft app.')
  })

  test('another 400 is not taken for the unpublished app: it fails and the edit is deleted', async () => {
    const { play, client } = setup()
    play.answer('PUT edits/:id/tracks/internal', { status: 400, fixture: 'error-bad-request' })
    const error = await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PlayError)
    expect((error as Error).message).toBe(
      'Google Play PUT /androidpublisher/v3/applications/dev.example.app/edits/edit-1/tracks/internal answered 400: Version code 45 has already been used.',
    )
    expect(play.calls.filter((call) => call.method === 'PUT')).toHaveLength(1)
    expect(play.count('POST edits/:id:commit')).toBe(0)
    expect(play.count('DELETE edits/:id')).toBe(1)
  })

  test('a track that holds a higher versionCode is left alone, and the bundle is still committed', async () => {
    const { play, client } = setup()
    play.answer('GET edits/:id/tracks/internal', { fixture: 'track-higher' })
    expect(await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).toEqual({
      versionCode: 45,
      outcome: 'not_released',
      trackVersionCode: 50,
    })
    expect(play.count('PUT edits/:id/tracks/internal')).toBe(0)
    expect(play.count('POST edits/:id:commit')).toBe(1)
  })

  test('a track nobody released to (404) takes the release', async () => {
    const { play, client } = setup()
    play.answer('GET edits/:id/tracks/internal', { status: 404, fixture: 'error-404' })
    expect((await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).outcome).toBe('released')
  })

  test('a 409 opens one new edit and starts again; a second 409 fails', async () => {
    const { play, client } = setup()
    play.answer('POST edits/:id:commit', { status: 409, fixture: 'error-409' }, { fixture: 'commit' })
    expect(await client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).toEqual({ versionCode: 45, outcome: 'released' })
    expect(play.count('POST edits')).toBe(2)
    expect(play.count('POST upload edits/:id/bundles')).toBe(2)
    expect(play.count('DELETE edits/:id')).toBe(1)

    const again = setup()
    again.play.answer('POST edits/:id:commit', { status: 409, fixture: 'error-409' })
    await expect(again.client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).rejects.toThrow('answered 409')
    expect(again.play.count('POST edits')).toBe(2)
  })

  test('an upload answer without a versionCode fails', async () => {
    const { play, client } = setup()
    play.answer('POST upload edits/:id/bundles', { body: {} })
    await expect(client.uploadToInternal(ACCESS_TOKEN, PACKAGE, aab)).rejects.toThrow('without a versionCode')
  })
})

describe('retries', () => {
  test('429 and 5xx are retried three times, after 1, 4 and 16 seconds, then succeed', async () => {
    const { play, waits, client } = setup()
    play.answer(
      'GET edits/:id/bundles',
      { status: 429, fixture: 'error-429' },
      { status: 500, fixture: 'error-500' },
      { status: 503, body: {} },
      { fixture: 'bundles' },
    )
    expect(await client.highestVersionCode(ACCESS_TOKEN, PACKAGE)).toBe(44)
    expect(waits).toEqual([1000, 4000, 16000])
    expect(RETRY_WAITS_MS).toEqual([1000, 4000, 16000])
    expect(play.count('GET edits/:id/bundles')).toBe(4)
  })

  test("a fourth failure is reported with the endpoint, the status and Play's message, and no token", async () => {
    const { play, waits, client } = setup()
    play.answer('GET edits/:id/bundles', { status: 500, fixture: 'error-500' })
    const error = (await client.highestVersionCode(ACCESS_TOKEN, PACKAGE).catch((e: unknown) => e)) as Error
    expect(error.message).toBe(
      'Google Play GET /androidpublisher/v3/applications/dev.example.app/edits/edit-1/bundles answered 500: Internal error encountered.',
    )
    expect(error.message).not.toContain(ACCESS_TOKEN)
    expect(waits).toEqual([1000, 4000, 16000])
    // The throwaway edit is still deleted.
    expect(play.count('DELETE edits/:id')).toBe(1)
  })

  test('other 4xx answers are not retried', async () => {
    const { play, waits, client } = setup()
    play.answer('POST edits', { status: 400, fixture: 'error-bad-request' })
    await expect(client.highestVersionCode(ACCESS_TOKEN, PACKAGE)).rejects.toThrow('answered 400')
    expect(waits).toEqual([])
    expect(play.count('POST edits')).toBe(1)
  })

  test('a request that cannot be sent names the endpoint and not the reason', async () => {
    const client = new PlayClient({
      fetch: (async () => {
        throw new Error(`socket closed, Authorization: Bearer ${ACCESS_TOKEN}`)
      }) as unknown as typeof fetch,
      sleep: async () => {},
    })
    const error = (await client.highestVersionCode(ACCESS_TOKEN, PACKAGE).catch((e: unknown) => e)) as Error
    expect(error.message).toBe(
      'Google Play POST /androidpublisher/v3/applications/dev.example.app/edits could not be reached',
    )
  })
})

describe('highestVersionCode and canRelease', () => {
  test('the highest of the bundles, 0 for none; the edit is deleted each time', async () => {
    const { play, client } = setup()
    expect(await client.highestVersionCode(ACCESS_TOKEN, PACKAGE)).toBe(44)
    play.answer('GET edits/:id/bundles', { fixture: 'bundles-empty' })
    expect(await client.highestVersionCode(ACCESS_TOKEN, PACKAGE)).toBe(0)
    expect(play.count('DELETE edits/:id')).toBe(2)
  })

  test('canRelease opens and deletes an edit', async () => {
    const { play, client } = setup()
    await client.canRelease(ACCESS_TOKEN, PACKAGE)
    expect(play.calls.map((call) => call.key)).toEqual(['POST edits', 'DELETE edits/:id'])
  })

  test('a 403 names the Play Console permission to grant', async () => {
    const { play, client } = setup()
    play.answer('POST edits', { status: 403, fixture: 'error-403' })
    const error = (await client.canRelease(ACCESS_TOKEN, PACKAGE).catch((e: unknown) => e)) as PlayError
    expect(error.status).toBe(403)
    expect(error.message).toContain('answered 403: The caller does not have permission')
    expect(error.message).toContain('Users and permissions')
    expect(error.message).toContain('Release to testing tracks')
    expect(error.message).toContain(PACKAGE)
  })

  test('a 404 says the app must exist', async () => {
    const { play, client } = setup()
    play.answer('POST edits', { status: 404, fixture: 'error-404' })
    await expect(client.canRelease(ACCESS_TOKEN, PACKAGE)).rejects.toThrow('create the app in the Play Console')
  })
})
