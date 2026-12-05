// The `ratelimits` bindings on Docker: the same `limit({ key })` call, kept in memory (dashboard.md, "Rate limits").
// A window is fixed, counted per key, and the counts are lost on a restart. That is as approximate as Cloudflare's,
// which counts per location.

/** At most this many keys are kept. Past it, expired windows are dropped, and then the oldest keys. */
const MAX_KEYS = 50_000

export function createRateLimit(limit: number, periodSeconds: number, now: () => number = Date.now): RateLimit {
  const windowMs = periodSeconds * 1000
  const windows = new Map<string, { start: number; count: number }>()

  function sweep(at: number): void {
    for (const [key, window] of windows) if (at - window.start >= windowMs) windows.delete(key)
    // A flood of distinct keys inside one window: forget the oldest, which is the first inserted.
    for (const key of windows.keys()) {
      if (windows.size <= MAX_KEYS) break
      windows.delete(key)
    }
  }

  return {
    async limit({ key }: { key: string }): Promise<{ success: boolean }> {
      const at = now()
      const window = windows.get(key)
      if (!window || at - window.start >= windowMs) {
        windows.delete(key)
        if (windows.size >= MAX_KEYS) sweep(at)
        windows.set(key, { start: at, count: 1 })
        return { success: limit >= 1 }
      }
      window.count += 1
      return { success: window.count <= limit }
    },
  } as RateLimit
}
