import { describe, expect, test } from 'bun:test'
import { createRateLimit } from '../src/adapters/rate-limit-memory'

describe('createRateLimit', () => {
  test('allows the limit and then refuses until the window ends', async () => {
    let now = 1_000
    const limiter = createRateLimit(2, 60, () => now)
    expect((await limiter.limit({ key: 'a' })).success).toBe(true)
    expect((await limiter.limit({ key: 'a' })).success).toBe(true)
    expect((await limiter.limit({ key: 'a' })).success).toBe(false)
    now += 59_999
    expect((await limiter.limit({ key: 'a' })).success).toBe(false)
    now += 1
    expect((await limiter.limit({ key: 'a' })).success).toBe(true)
  })

  test('counts each key on its own', async () => {
    const limiter = createRateLimit(1, 60, () => 0)
    expect((await limiter.limit({ key: 'a' })).success).toBe(true)
    expect((await limiter.limit({ key: 'b' })).success).toBe(true)
    expect((await limiter.limit({ key: 'a' })).success).toBe(false)
  })

  test('keeps a bounded number of keys under a flood of distinct ones', async () => {
    const limiter = createRateLimit(1, 60, () => 0)
    for (let i = 0; i < 50_010; i++) await limiter.limit({ key: `k${i}` })
    // The newest key is still counted; the oldest was forgotten and starts a fresh window.
    expect((await limiter.limit({ key: 'k50009' })).success).toBe(false)
    expect((await limiter.limit({ key: 'k0' })).success).toBe(true)
  })
})
