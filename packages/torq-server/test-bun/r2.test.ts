import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createR2 } from '../src/adapters/r2-disk'
import { HashMismatchError } from '../src/upload'
import { tempDir } from './helpers'

const text = async (object: R2ObjectBody | null) => (object ? new Response(object.body).text() : null)

describe('r2-disk', () => {
  test('put, head and get round-trip an object with its content type', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('abc', 'hello', { httpMetadata: { contentType: 'text/plain' } })
    expect(await bucket.head('abc')).toMatchObject({ key: 'abc', size: 5, httpMetadata: { contentType: 'text/plain' } })
    expect(await text(await bucket.get('abc'))).toBe('hello')
    expect(await bucket.head('missing')).toBeNull()
    expect(await bucket.get('missing')).toBeNull()
  })

  test('keys with a slash are nested folders', async () => {
    const root = tempDir()
    const bucket = createR2(root)
    await bucket.put('feedback/one', new Uint8Array([1, 2, 3]))
    expect(existsSync(join(root, 'feedback', 'one'))).toBe(true)
    expect((await bucket.head('feedback/one'))?.size).toBe(3)
  })

  test('put takes a stream, and a second put replaces the first and its content type', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('k', 'one', { httpMetadata: { contentType: 'text/plain' } })
    await bucket.put('k', new Response('second').body as ReadableStream<Uint8Array>)
    expect(await text(await bucket.get('k'))).toBe('second')
    expect((await bucket.head('k'))?.httpMetadata).toBeUndefined()
  })

  test('an open read keeps the old bytes while a put replaces the object', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('k', 'old')
    const reading = await bucket.get('k')
    await bucket.put('k', 'new')
    expect(await text(reading)).toBe('old')
    expect(await text(await bucket.get('k'))).toBe('new')
  })

  test('streams an object larger than one chunk intact', async () => {
    const bucket = createR2(tempDir())
    const bytes = new Uint8Array(300_000).map((_, i) => i % 251)
    await bucket.put('big', bytes)
    const read = new Uint8Array(await new Response((await bucket.get('big'))?.body).arrayBuffer())
    expect(read.byteLength).toBe(bytes.byteLength)
    expect(read.every((byte, i) => byte === bytes[i])).toBe(true)
  })

  test('cancelling a read closes the file, so the object can be deleted and read again', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('big', new Uint8Array(300_000))
    const object = await bucket.get('big')
    await object?.body.cancel()
    await bucket.delete('big')
    expect(await bucket.get('big')).toBeNull()
  })

  test('a failed stream leaves no object and no temporary file', async () => {
    const root = tempDir()
    const bucket = createR2(root)
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
        controller.error(new Error('connection lost'))
      },
    })
    await expect(bucket.put('k', broken)).rejects.toThrow('connection lost')
    expect(await bucket.head('k')).toBeNull()
    expect(readdirSync(root)).toEqual([])
  })

  test('put with the right sha256 stores the object, for a string, bytes and a stream', async () => {
    const root = tempDir()
    const bucket = createR2(root)
    const bytes = new Uint8Array(300_000).map((_, i) => i % 251)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    await bucket.put('maps/a', bytes, { sha256 })
    // Upper case is the same hash, and a stream of several chunks is hashed as a whole.
    await bucket.put('maps/b', new Response(bytes).body as ReadableStream<Uint8Array>, { sha256: sha256.toUpperCase() })
    await bucket.put('maps/c', 'hello', { sha256: createHash('sha256').update('hello').digest('hex') })
    expect((await bucket.head('maps/a'))?.size).toBe(300_000)
    expect((await bucket.head('maps/b'))?.size).toBe(300_000)
    expect(await text(await bucket.get('maps/c'))).toBe('hello')
  })

  test('put with a wrong sha256 throws HashMismatchError and leaves no object and no temporary file', async () => {
    const root = tempDir()
    const bucket = createR2(root)
    const wrong = 'a'.repeat(64)
    await expect(bucket.put('maps/k', new Uint8Array([1, 2, 3]), { sha256: wrong })).rejects.toBeInstanceOf(
      HashMismatchError,
    )
    await expect(
      bucket.put('maps/k', new Response(new Uint8Array(200_000)).body as ReadableStream<Uint8Array>, { sha256: wrong }),
    ).rejects.toBeInstanceOf(HashMismatchError)
    expect(await bucket.head('maps/k')).toBeNull()
    expect(readdirSync(join(root, 'maps'))).toEqual([])
  })

  test('a wrong sha256 on a second put keeps the first object', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('k', 'one')
    await expect(bucket.put('k', 'two', { sha256: 'b'.repeat(64) })).rejects.toBeInstanceOf(HashMismatchError)
    expect(await text(await bucket.get('k'))).toBe('one')
  })

  test('delete removes the object and its metadata, and a missing key is fine', async () => {
    const root = tempDir()
    const bucket = createR2(root)
    await bucket.put('k', 'x', { httpMetadata: { contentType: 'text/plain' } })
    await bucket.delete('k')
    await bucket.delete(['k', 'never-existed'])
    expect(readdirSync(root)).toEqual([])
  })

  test('refuses keys that leave the folder or touch the adapter’s own files', async () => {
    const bucket = createR2(tempDir())
    for (const key of [
      '',
      '../x',
      'a/../b',
      '/abs',
      'a//b',
      '.hidden',
      'a/.tmp-1',
      'k.meta.json',
      'a\\b',
      'a\0b',
      'x'.repeat(1025),
    ]) {
      await expect(bucket.put(key, 'x')).rejects.toThrow('R2_ERROR')
      await expect(bucket.head(key)).rejects.toThrow('R2_ERROR')
    }
  })

  test('delete checks every key before it removes any', async () => {
    const bucket = createR2(tempDir())
    await bucket.put('keep', 'x')
    await expect(bucket.delete(['keep', '../x'])).rejects.toThrow('R2_ERROR')
    expect(await bucket.head('keep')).not.toBeNull()
  })
})
