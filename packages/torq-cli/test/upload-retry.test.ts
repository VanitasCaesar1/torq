import { afterEach, beforeEach, expect, test } from 'bun:test'
import { CliError, HttpError } from '../src/errors'
import { retryUpload, UPLOAD_WAIT } from '../src/upload-retry'

const before = [...UPLOAD_WAIT.delaysMs]
beforeEach(() => {
  UPLOAD_WAIT.delaysMs = [0, 0]
})
afterEach(() => {
  UPLOAD_WAIT.delaysMs = before
})

const http = (status: number, code: string | null = null) => new HttpError(status, code, `answered ${status}`, null)

test('returns the first answer, and retries a network error or a 5xx up to twice', async () => {
  let calls = 0
  expect(await retryUpload(async () => ++calls)).toBe(1)
  calls = 0
  const flaky = async () => {
    if (++calls < 3) throw calls === 1 ? new CliError('network') : http(503)
    return 'stored'
  }
  expect(await retryUpload(flaky)).toBe('stored')
  expect(calls).toBe(3)
  calls = 0
  await expect(
    retryUpload(async () => {
      calls++
      throw http(500)
    }),
  ).rejects.toThrow('answered 500')
  expect(calls).toBe(3)
})

test('a 4xx ends it, unless retryOn accepts it', async () => {
  let calls = 0
  const bad = async () => {
    calls++
    throw http(400, 'hash_mismatch')
  }
  await expect(retryUpload(bad)).rejects.toThrow('answered 400')
  expect(calls).toBe(1)
  calls = 0
  await expect(
    retryUpload(bad, { retryOn: (e) => e instanceof HttpError && e.code === 'hash_mismatch' }),
  ).rejects.toThrow()
  expect(calls).toBe(3)
})

test('a server in moving mode is tried once: its 503 lasts until cut-over', async () => {
  let calls = 0
  const moving = async () => {
    calls++
    throw new HttpError(
      503,
      'moving',
      'server answered 503 (moving: This server is moving to Docker; try again after cut-over)',
      'This server is moving to Docker; try again after cut-over',
    )
  }
  await expect(retryUpload(moving)).rejects.toThrow('moving to Docker')
  expect(calls).toBe(1)
  calls = 0
  await expect(retryUpload(moving, { retryOn: () => true })).rejects.toThrow('moving to Docker')
  expect(calls).toBe(1)
})
