// The `ratelimits` bindings on Docker: the same `limit({ key })` call, kept in memory (dashboard.md, "Rate limits").
// A window is fixed, counted per key, and the counts are lost on a restart. That is as approximate as Cloudflare's,
// which counts per location.

/** At most this many keys are kept. At the cap, expired windows are dropped, and a new key is refused if none were. */
const MAX_KEYS = 50_000

/** At the cap, the map is swept for expired windows at most this often, so a flood never costs a scan per request. */
const SWEEP_EVERY_MS = 1000

export function createRateLimit(limit: number, periodSeconds: number, now: () => number = Date.now): RateLimit {
  const windowMs = periodSeconds * 1000
  const windows = new Map<string, { start: number; count: number }>()
  let sweptAt = -Infinity

  function sweep(at: number): void {
    sweptAt = at
    for (const [key, window] of windows) if (at - window.start >= windowMs) windows.delete(key)
  }

  return {
    async limit({ key }: { key: string }): Promise<{ success: boolean }> {
      const at = now()
      const window = windows.get(key)
      if (!window || at - window.start >= windowMs) {
        windows.delete(key)
        if (windows.size >= MAX_KEYS && at - sweptAt >= Math.min(windowMs, SWEEP_EVERY_MS)) sweep(at)
        // Still full of live windows: a flood of distinct keys. Forgetting one would reset a real client's count, so
        // the new key is refused instead.
        if (windows.size >= MAX_KEYS) return { success: false }
        windows.set(key, { start: at, count: 1 })
        return { success: limit >= 1 }
      }
      window.count += 1
      return { success: window.count <= limit }
    },
  } as RateLimit
}
