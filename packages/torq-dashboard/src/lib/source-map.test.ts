import { afterEach, describe, expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { ApiError } from '@/lib/api'
import { loadSourceMap, positionsOf, symbolicateStack, unpackMap } from '@/lib/source-map'

// PR 4's fixture: the composed map of a real NitroUI app, and the stack Hermes printed for its `throw`.
const fixtures = new URL('../../../torq-protocol/test/fixtures/symbolicate/', import.meta.url)
const mapText = await Bun.file(new URL('composed.map.json', fixtures)).text()
const stack = await Bun.file(new URL('stack-v96.txt', fixtures)).text()
const gzip = () => new Uint8Array(gzipSync(mapText))

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const answer = (status: number, body?: Uint8Array<ArrayBuffer>) => () =>
  Promise.resolve(new Response(body ?? null, { status }))

describe('unpackMap', () => {
  test('a gzip map unpacks to its parsed form', async () => {
    const map = await unpackMap(new Response(gzip()).body!)
    expect(map.version).toBe(3)
    expect(map.sources).toContain('src/cart.ts')
  })

  test('bytes that are not gzip, or not a map, throw', async () => {
    await expect(unpackMap(new Response('{"version":3}').body!)).rejects.toThrow()
    await expect(unpackMap(new Response(gzipSync('{"version":2}')).body!)).rejects.toThrow('not a version 3 source map')
  })

  test('stops a body that unpacks past the limit, however small the gzip is', async () => {
    // 64 MiB of zeros gzips to about 64 KiB.
    const bomb = new Uint8Array(gzipSync(new Uint8Array(64 * 1024 * 1024)))
    expect(bomb.byteLength).toBeLessThan(1024 * 1024)
    await expect(unpackMap(new Response(bomb).body!, 1024 * 1024)).rejects.toThrow('past the limit')
    // A map within the limit still reads.
    expect((await unpackMap(new Response(gzip()).body!, mapText.length)).version).toBe(3)
  })
})

describe('loadSourceMap', () => {
  test('offset 3930 resolves to src/cart.ts:7:37 (trace-mapping is 0-based, the printed column 1-based)', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const map = await loadSourceMap('release-ok')
    expect(positionsOf(map, [3930])).toEqual([{ source: 'src/cart.ts', line: 7, column: 37 }])
  })

  test('asks for the release’s map once and keeps it', async () => {
    let calls = 0
    globalThis.fetch = (() => {
      calls++
      return Promise.resolve(new Response(gzip()))
    }) as unknown as typeof fetch
    const first = loadSourceMap('release-once')
    expect(loadSourceMap('release-once')).toBe(first)
    await first
    expect(calls).toBe(1)
  })

  test('keeps the last two maps and lets the older ones go', async () => {
    let calls = 0
    globalThis.fetch = (() => {
      calls++
      return Promise.resolve(new Response(gzip()))
    }) as unknown as typeof fetch
    for (const id of ['lru-a', 'lru-b']) await loadSourceMap(id)
    await loadSourceMap('lru-a')
    expect(calls).toBe(2)
    await loadSourceMap('lru-c')
    expect(calls).toBe(3)
    // lru-b was the least recently used, so it is gone; lru-a stays.
    await loadSourceMap('lru-a')
    expect(calls).toBe(3)
    await loadSourceMap('lru-b')
    expect(calls).toBe(4)
  })

  test('a failed load is forgotten, so the next call asks again', async () => {
    globalThis.fetch = answer(503) as unknown as typeof fetch
    const failed = await loadSourceMap('release-retry').catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(ApiError)
    expect((failed as ApiError).status).toBe(503)
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    expect(positionsOf(await loadSourceMap('release-retry'), [3930])[0]?.source).toBe('src/cart.ts')
  })

  test('no map is a 404, a bad body is unreadable, and a dead network is offline', async () => {
    globalThis.fetch = answer(404) as unknown as typeof fetch
    expect(((await loadSourceMap('release-404').catch((e: unknown) => e)) as ApiError).code).toBe('not_found')
    globalThis.fetch = answer(200, new Uint8Array([1, 2, 3])) as unknown as typeof fetch
    expect(((await loadSourceMap('release-bad').catch((e: unknown) => e)) as ApiError).code).toBe('unreadable')
    globalThis.fetch = (() => Promise.reject(new TypeError('failed'))) as unknown as typeof fetch
    expect(((await loadSourceMap('release-down').catch((e: unknown) => e)) as ApiError).code).toBe('offline')
  })
})

describe('symbolicateStack', () => {
  test('replaces each frame as the CLI does, and leaves other lines alone', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const result = symbolicateStack(await loadSourceMap('release-stack'), stack)
    const lines = result.text.split('\n')
    expect(lines[0]).toBe('Uncaught Error: empty cart')
    expect(lines[1]).toBe('    at src/cart.ts:7:37')
    // The glue frame has no source position, not the line of the function before it.
    expect(lines).toContain('    at 4037 (no source position)')
    expect(result.frames).toBe(10)
    expect(result.resolved).toBeLessThan(result.frames)
  })

  test('a stack flattened onto one line gives each frame its own line', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const flat =
      'Uncaught Error: failed at start at subtotal (address at main.hbc:1:3930) at checkout (address at main.hbc:1:3978) ...'
    const result = symbolicateStack(await loadSourceMap('release-flat'), flat)
    expect(result.text).toBe('Uncaught Error: failed at start at src/cart.ts:7:37\n    at src/cart.ts:12:17\n    ...')
    expect(result.frames).toBe(2)
    expect(result.resolved).toBe(2)
  })

  test('a frame whose function is named at keeps its line', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const named =
      'Error: empty cart\n    at at (address at main.hbc:1:3930)\n    at Array.at (address at main.hbc:1:3978)'
    const result = symbolicateStack(await loadSourceMap('release-named-at'), named)
    expect(result.text).toBe('Error: empty cart\n    at src/cart.ts:7:37\n    at src/cart.ts:12:17')
  })

  test('a file name with parentheses still resolves', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const file = '/var/containers/Bundle/Application/U/My App (Beta).app/main.hbc'
    const stack = `Error: empty cart\n    at subtotal (address at ${file}:1:3930)\n    at checkout (address at ${file}:1:3978)`
    const result = symbolicateStack(await loadSourceMap('release-parens'), stack)
    expect(result.text).toBe('Error: empty cart\n    at src/cart.ts:7:37\n    at src/cart.ts:12:17')
    expect(result.resolved).toBe(2)
  })

  test('a text with no bytecode frames comes back as it was, with no frames', async () => {
    globalThis.fetch = answer(200, gzip()) as unknown as typeof fetch
    const result = symbolicateStack(await loadSourceMap('release-plain'), 'Error: nope\n    at f (App.tsx:3:9)\n')
    expect(result).toEqual({ text: 'Error: nope\n    at f (App.tsx:3:9)', frames: 0, resolved: 0 })
  })
})
