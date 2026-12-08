import { describe, expect, test } from 'bun:test'
import type { Release } from 'torq-protocol'
import { CliError } from '../src/errors'
import { RELEASE_LIST_LIMIT, parseReleaseRef, resolveRelease } from '../src/releaseRef'

const UUID = '01a256e7-eafe-7742-9f54-9accb9e98d76'
const target = { appId: 'myapp', platform: 'ios' as const, channel: 'production' }

/** Releases newest first, labelled `top` down to `top - count + 1`, as the list endpoint sends them. */
function list(top: number, count: number, labelled = true): Release[] {
  return Array.from({ length: count }, (_, i) => {
    const label = top - i
    return { id: `id-${label}`, ...(labelled ? { label } : {}) } as unknown as Release
  })
}

/** Runs `resolveRelease` against a fixed list and records the query it made. */
async function resolve(ref: string, releases: Release[]): Promise<{ id?: string; error?: string; query: unknown[] }> {
  const query: unknown[] = []
  const api = {
    listReleases: async (q: unknown) => {
      query.push(q)
      return releases
    },
  }
  try {
    return { id: await resolveRelease(api, { ...target, ref }), query }
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    return { error: error.message, query }
  }
}

describe('parseReleaseRef', () => {
  test('v and a number from 1 is a label; anything else is an id', () => {
    expect(parseReleaseRef('v13')).toEqual({ kind: 'label', label: 13 })
    expect(parseReleaseRef('v1')).toEqual({ kind: 'label', label: 1 })
    expect(parseReleaseRef(UUID)).toEqual({ kind: 'id', id: UUID })
    for (const text of ['v0', 'v01', 'v', 'V13', 'v13a', 'v-1', 'v1.5', ' v13', '13', 'r1'])
      expect(parseReleaseRef(text)).toEqual({ kind: 'id', id: text })
  })
})

describe('resolveRelease', () => {
  test('an id passes through and nothing is asked of the server', async () => {
    expect(await resolve(UUID, [])).toEqual({ id: UUID, query: [] })
  })

  test('a label is read from the newest 100 releases of the platform and channel', async () => {
    const result = await resolve('v13', list(20, 20))
    expect(result.id).toBe('id-13')
    expect(result.query).toEqual([{ ...target, limit: 100 }])
  })

  test("a 0.3 server's rows have no label, so a label never resolves, whatever the list holds", async () => {
    const result = await resolve('v2', list(3, 3, false))
    expect(result.error).toBe('this server is too old for labels; run `torq deploy`')
    expect(result.id).toBeUndefined()
  })

  test('a label below the lowest of 100 rows is older than the list reaches', async () => {
    const result = await resolve('v13', list(150, RELEASE_LIST_LIMIT))
    expect(result.error).toBe('v13 is not among the newest 100 releases; pass the release id')
  })

  test('a label above the newest, or in a gap, is no release', async () => {
    expect((await resolve('v21', list(20, 20))).error).toBe('no release v21 on ios/production')
    const gap = list(20, 20).filter((r) => r.label !== 13)
    expect((await resolve('v13', gap)).error).toBe('no release v13 on ios/production')
  })

  test('a short list that lacks the label is no release, not "older than 100"', async () => {
    // Fewer than 100 rows means the list reached the first release, so a lower number never existed.
    expect((await resolve('v1', list(20, 19))).error).toBe('no release v1 on ios/production')
  })

  test('a full list that holds the label resolves even at its lowest edge', async () => {
    expect((await resolve('v51', list(150, RELEASE_LIST_LIMIT))).id).toBe('id-51')
  })

  test('a channel with no releases at all has no release v1', async () => {
    expect((await resolve('v1', [])).error).toBe('no release v1 on ios/production')
  })
})
