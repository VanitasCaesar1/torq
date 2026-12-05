// Rows for measuring the checks: 100 enabled releases with 14 days of stats each. `scripts/seed-checks.ts` writes them as
// SQL for `wrangler d1 execute`, and the measuring test inserts them straight into the test database. The numbers come
// from a fixed generator, so every run sees the same deployment.

export interface SeedRelease {
  id: string
  appId: string
  platform: 'ios' | 'android'
  channel: string
  frameworkId: string
  rolloutPercent: number
  createdAt: string
  updatedAt: string | null
}

export interface SeedStat {
  releaseId: string
  day: string
  event: string
  reason: string
  count: number
}

export interface SeedOptions {
  /** The day the data ends on (the last of the 14 days). Default: today. */
  today?: Date
  releases?: number
  days?: number
  /** Prefix of every app id, so a seed can be told from real data and removed. */
  prefix?: string
}

/** A small deterministic generator (mulberry32), so a seed is the same every time. */
function generator(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DAY_MS = 86_400_000

/**
 * 100 releases by default: 5 apps × 2 platforms × 10 releases on one channel, newest last. Most are healthy. One in
 * seven fails about 12% of its launches, one in nine downloads without ever applying, and the newest of each channel is
 * a rollout that has waited for days, so every check has something to find.
 */
export function seedChecks(options: SeedOptions = {}): { releases: SeedRelease[]; stats: SeedStat[] } {
  const today = options.today ?? new Date()
  const count = options.releases ?? 100
  const days = options.days ?? 14
  const prefix = options.prefix ?? 'seed'
  const random = generator(2026)
  const channels = 10
  const perChannel = Math.ceil(count / channels)
  const releases: SeedRelease[] = []
  const stats: SeedStat[] = []

  for (let channelIndex = 0; channelIndex < channels && releases.length < count; channelIndex += 1) {
    const appId = `${prefix}-app-${Math.floor(channelIndex / 2)}`
    const platform = channelIndex % 2 === 0 ? 'ios' : 'android'
    const frameworkId = String(channelIndex).repeat(64).slice(0, 64)
    for (let n = 0; n < perChannel && releases.length < count; n += 1) {
      const index = releases.length
      const newest = n === perChannel - 1
      const bad = index % 7 === 3
      const silent = index % 9 === 5
      const age = Math.max(1, (perChannel - n) * 2)
      const id = `${prefix}-${String(index).padStart(3, '0')}`
      releases.push({
        id,
        appId,
        platform,
        channel: 'production',
        frameworkId,
        rolloutPercent: newest ? 25 : 100,
        createdAt: new Date(today.getTime() - age * DAY_MS).toISOString(),
        updatedAt: null,
      })
      const volume = 60 + Math.floor(random() * 140)
      for (let d = 0; d < days; d += 1) {
        const day = new Date(today.getTime() - d * DAY_MS).toISOString().slice(0, 10)
        const downloaded = Math.max(1, Math.round(volume * (0.6 + random() * 0.8)))
        const failed = bad ? Math.round(downloaded * 0.12) : random() < 0.2 ? 1 : 0
        const applied = silent ? 0 : downloaded - failed
        const row = (event: string, reason: string, n: number) => {
          if (n > 0) stats.push({ releaseId: id, day, event, reason, count: n })
        }
        row('downloaded', '', downloaded)
        row('applied', '', applied)
        row('active', '', Math.round(volume * (1.5 + random())))
        if (bad) {
          row('failed', 'js_error', Math.ceil(failed / 2))
          row('failed', 'not_marked', Math.floor(failed / 2))
        } else {
          row('failed', 'hook_miss', failed)
        }
      }
    }
  }
  return { releases, stats }
}

function literal(value: string | number | null): string {
  return value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`
}

/** The seed as SQL: one insert per release, and the stats in multi-row inserts of 100. */
export function seedSql(data: ReturnType<typeof seedChecks>): string {
  const lines: string[] = []
  for (const r of data.releases) {
    const values = [
      r.id,
      r.appId,
      r.platform,
      r.channel,
      r.frameworkId,
      '{}',
      'seed',
      'a'.repeat(64),
      1,
      r.rolloutPercent,
      1,
      0,
      null,
      r.createdAt,
      r.updatedAt,
    ]
    lines.push(
      `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size, rollout_percent, enabled, paused, message, created_at, updated_at) VALUES (${values.map(literal).join(', ')});`,
    )
  }
  for (let i = 0; i < data.stats.length; i += 100) {
    const rows = data.stats
      .slice(i, i + 100)
      .map((s) => `(${[s.releaseId, s.day, s.event, s.reason, s.count].map(literal).join(', ')})`)
    lines.push(`INSERT INTO stats (release_id, day, event, reason, count) VALUES ${rows.join(', ')};`)
  }
  return `${lines.join('\n')}\n`
}
