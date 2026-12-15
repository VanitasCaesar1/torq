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

  test('at the key cap, refuses a new key and keeps every live window', async () => {
    let now = 0
    const limiter = createRateLimit(1, 60, () => now)
    for (let i = 0; i < 50_000; i++) await limiter.limit({ key: `k${i}` })
    // A new key is refused, and the oldest key still has its count: nothing live was forgotten.
    expect((await limiter.limit({ key: 'new' })).success).toBe(false)
    expect((await limiter.limit({ key: 'k0' })).success).toBe(false)
    now = 60_000
    // The windows ended: the sweep drops them and the new key is admitted.
    expect((await limiter.limit({ key: 'new' })).success).toBe(true)
    expect((await limiter.limit({ key: 'k0' })).success).toBe(true)
  })

  test('at the key cap, does not scan the keys again within a second', async () => {
    let now = 0
    const limiter = createRateLimit(1, 60, () => now)
    await limiter.limit({ key: 'k0' })
    now = 500
    for (let i = 1; i < 50_000; i++) await limiter.limit({ key: `k${i}` })
    // Only k0's window has ended: the sweep drops it and the new key is admitted, which fills the map again.
    now = 60_000
    expect((await limiter.limit({ key: 'a' })).success).toBe(true)
    // Every other window has ended now, but the last sweep was 600 ms ago, so a new key is still refused.
    now = 60_600
    expect((await limiter.limit({ key: 'b' })).success).toBe(false)
    // A second after the last sweep, the next one runs and the new key is admitted.
    now = 61_000
    expect((await limiter.limit({ key: 'b' })).success).toBe(true)
  })
})
