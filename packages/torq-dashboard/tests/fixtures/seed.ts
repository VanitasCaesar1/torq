/**
 * The fixture the console's browser tests read. It is SQL for the local database that `e2e/lib/server.ts` migrates
 * and starts: two members with a session each, and one story to look at.
 *
 *  - `my-app` ios/production has a new release at 10% (`NEW`, 508 first launches, 31 failures: 6.1%), the release
 *    before it (`PREVIOUS`, 22 failures in 5,512 launches: 0.4%), an older one, a stopped one, and the store build.
 *  - `my-app` android/production has one live release, and ios/staging only a stopped one.
 *  - The two iOS binaries were built with different frameworks, so 2.2.1/38 gets the store build.
 *  - The new release has an open alert, #12. The server has no items yet, so `withOpenAlert` (tests/screens.ts) puts it
 *    on the answers of the screens that show it; the audit row and the chart mark are here.
 *  - `other-app` is named "Other App". Its newest release was published today, so it has no count yet.
 *
 * Time is fixed: tests send `x-torq-now`, so "today" is 5 Dec 2026 and the latest complete day is 4 Dec.
 */
import { createHash } from 'node:crypto'

export const NOW = '2026-12-05T12:00:00.000Z'
export const TODAY = '2026-12-05'

export const IDS = {
  NEW: '01JG8Q2M3K5N7P9R2T4V6X8Z0B',
  PREVIOUS: '01JF8K3P2A4C6E8G0J2M4Q6S8V',
  OLDER: '01JD4H7T1B3D5F7H9K1N3R5T7W',
  STOPPED: '01JC2G5S0A2C4E6G8J0M2P4R6T',
  ANDROID: '01JG1A2B3C4D5E6F7G8H9J0K1M',
  STAGING: '01JB9F4R8A1C3E5G7J9M1P3R5T',
  OTHER_OLD: '01JE5J8V2D4F6H8K0N2Q4S6U8X',
  OTHER_NEW: '01JH2M3N4P5Q6R7S8T9V0W1X2Y',
} as const

/** The session cookies' values. They only open sessions in the throwaway local database. */
export const SESSIONS = {
  owner: 'screens-owner-session-0000000000000000000000000',
  viewer: 'screens-viewer-session-000000000000000000000000',
}

/** Claim and recover links. Only their hashes are stored; a test opens `/claim/<token>`. */
export const LINKS = {
  /** A live owner claim for the screenshots. */
  claim: 'screens-claim-link-00000000000000000000000',
  /** A live owner claim that the Chromium test spends. */
  claimToSpend: 'screens-claim-spend-0000000000000000000000',
  /** A recovery link for the screenshots. Never submitted: recovering removes owners without a passkey. */
  recover: 'screens-recover-link-000000000000000000000',
}

const framework = (name: string) => createHash('sha256').update(`screens-framework-${name}`).digest('hex')
/** The framework (React Native and Nitro) a binary was built with: 2.3.0 and 2.2.1 were built with different ones. */
const FRAMEWORK = framework('current')
const OLD_FRAMEWORK = framework('previous')
const KEY_ID = '7a1c4e90b2d3f4a5'

const q = (value: string | number | null): string =>
  value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
const day = (offset: number) => new Date(Date.parse(TODAY) + offset * 86_400_000).toISOString().slice(0, 10)
const at = (offset: number, time = '09:00:00') => `${day(offset)}T${time}.000Z`

interface Rel {
  id: string
  app: string
  platform: string
  channel: string
  created: string
  percent: number
  enabled: boolean
  message: string | null
}

const releases: Rel[] = [
  {
    id: IDS.STOPPED,
    app: 'my-app',
    platform: 'ios',
    channel: 'production',
    created: at(-65),
    percent: 100,
    enabled: false,
    message: 'Old checkout',
  },
  {
    id: IDS.OLDER,
    app: 'my-app',
    platform: 'ios',
    channel: 'production',
    created: at(-46),
    percent: 100,
    enabled: true,
    message: 'Dark mode',
  },
  {
    id: IDS.PREVIOUS,
    app: 'my-app',
    platform: 'ios',
    channel: 'production',
    created: at(-21),
    percent: 100,
    enabled: true,
    message: 'Faster search',
  },
  {
    id: IDS.NEW,
    app: 'my-app',
    platform: 'ios',
    channel: 'production',
    created: at(-6),
    percent: 10,
    enabled: true,
    message: 'Fix checkout',
  },
  {
    id: IDS.ANDROID,
    app: 'my-app',
    platform: 'android',
    channel: 'production',
    created: at(-12),
    percent: 100,
    enabled: true,
    message: 'Android launch',
  },
  {
    id: IDS.STAGING,
    app: 'my-app',
    platform: 'ios',
    channel: 'staging',
    created: at(-30),
    percent: 100,
    enabled: false,
    message: null,
  },
  {
    id: IDS.OTHER_OLD,
    app: 'other-app',
    platform: 'ios',
    channel: 'production',
    created: at(-40),
    percent: 100,
    enabled: true,
    message: 'Stable',
  },
  {
    id: IDS.OTHER_NEW,
    app: 'other-app',
    platform: 'ios',
    channel: 'production',
    created: at(-0, '06:00:00'),
    percent: 100,
    enabled: true,
    message: 'Today',
  },
]

type Stat = [release: string, day: string, event: string, reason: string, count: number]
const stats: Stat[] = []
const add = (release: string, offset: number, event: string, count: number, reason = '') => {
  if (count > 0) stats.push([release, day(offset), event, reason, count])
}
const embedded = (app: string, platform: string, channel: string) => `embedded:${app}:${platform}:${channel}`

// The new release: days -6 to 0. 477 healthy launches and 31 failures (22 js_error, 9 not_marked) make 508 and 6.1%.
const NEW_DAYS = {
  downloaded: [330, 240, 160, 120, 100, 60, 35],
  applied: [40, 70, 80, 85, 80, 70, 52],
  js: [1, 3, 3, 5, 4, 3, 3],
  notMarked: [1, 1, 2, 1, 1, 2, 1],
  active: [96, 170, 240, 300, 360, 412, 380],
}
NEW_DAYS.downloaded.forEach((n, i) => {
  const offset = i - 6
  add(IDS.NEW, offset, 'downloaded', n)
  add(IDS.NEW, offset, 'applied', NEW_DAYS.applied[i]!)
  add(IDS.NEW, offset, 'failed', NEW_DAYS.js[i]!, 'js_error')
  add(IDS.NEW, offset, 'failed', NEW_DAYS.notMarked[i]!, 'not_marked')
  add(IDS.NEW, offset, 'active', NEW_DAYS.active[i]!)
})

// The release before it: 5,490 healthy launches and 22 failures in the last 14 days (0.4%), over 21 days of life.
const PREVIOUS_FAILS = [2, 1, 2, 1, 2, 1, 2, 1, 2, 2, 1, 2, 1, 2]
for (let offset = -20; offset <= 0; offset++) {
  const age = offset + 20
  add(IDS.PREVIOUS, offset, 'downloaded', offset >= -13 ? 396 : 300 + age * 8)
  add(IDS.PREVIOUS, offset, 'applied', offset >= -13 ? 392 : 280 + age * 8)
  if (offset >= -13) add(IDS.PREVIOUS, offset, 'failed', PREVIOUS_FAILS[offset + 13]!, 'js_error')
  add(
    IDS.PREVIOUS,
    offset,
    'active',
    Math.round(Math.min(4800, 900 + age * 215) - (offset > -6 ? (offset + 6) * 12 : 0)),
  )
}
// An older release fading out, and the store build.
for (let offset = -60; offset <= 0; offset++) {
  const age = offset + 60
  if (offset >= -45) {
    add(IDS.OLDER, offset, 'downloaded', Math.max(8, 120 - age))
    add(IDS.OLDER, offset, 'applied', Math.max(8, 118 - age))
    add(IDS.OLDER, offset, 'active', Math.round(Math.max(380, 2400 - age * 38)))
  }
  add(embedded('my-app', 'ios', 'production'), offset, 'active', Math.round(Math.max(190, 1400 - age * 20)))
  add(IDS.STOPPED, offset, 'active', offset < -50 ? 300 : 0)
}
// Android and the other app.
for (let offset = -11; offset <= 0; offset++) {
  add(IDS.ANDROID, offset, 'downloaded', 140)
  add(IDS.ANDROID, offset, 'applied', 138)
  add(IDS.ANDROID, offset, 'failed', offset % 4 === 0 ? 1 : 0, 'js_error')
  add(IDS.ANDROID, offset, 'active', 900 + (offset + 11) * 14)
  add(embedded('my-app', 'android', 'production'), offset, 'active', 120)
}
for (let offset = -39; offset <= 0; offset++) {
  add(IDS.OTHER_OLD, offset, 'applied', 60)
  add(IDS.OTHER_OLD, offset, 'active', 520)
  add(embedded('other-app', 'ios', 'production'), offset, 'active', 60)
}

interface Audit {
  at: string
  actor: string
  action: string
  target: string
  detail: Record<string, unknown>
}
const audit: Audit[] = [
  { at: at(-6), actor: 'svc:github-actions', action: 'release.created', target: IDS.NEW, detail: {} },
  {
    at: at(-3, '14:10:00'),
    actor: 'user:u-sam',
    action: 'release.rollout',
    target: IDS.NEW,
    detail: { from: 1, to: 5 },
  },
  {
    at: at(-1, '11:30:00'),
    actor: 'user:u-sam',
    action: 'release.rollout',
    target: IDS.NEW,
    detail: { from: 5, to: 10 },
  },
  {
    at: at(0, '11:46:00'),
    actor: 'check:failure_rate',
    action: 'item.opened',
    target: IDS.NEW,
    detail: { number: 12 },
  },
  { at: at(-21), actor: 'svc:github-actions', action: 'release.created', target: IDS.PREVIOUS, detail: {} },
  {
    at: at(-15, '10:00:00'),
    actor: 'user:u-sam',
    action: 'release.rollout',
    target: IDS.PREVIOUS,
    detail: { from: 10, to: 100 },
  },
]

/** The SQL that puts the releases and the audit log back as the fixture made them, after a test changed them. */
export function resetSql(): string {
  const out = releases.map(
    (r) =>
      `UPDATE releases SET rollout_percent = ${r.percent}, enabled = ${r.enabled ? 1 : 0}, paused = 0, updated_at = NULL ` +
      `WHERE id = ${q(r.id)};`,
  )
  out.push(`DELETE FROM audit WHERE id > ${audit.length};`)
  return out.join('\n')
}

/** The SQL for the whole fixture. */
export function seedSql(): string {
  const out: string[] = []
  const insert = (table: string, row: Record<string, string | number | null>) =>
    out.push(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(q).join(', ')});`)

  insert('users', { id: 'u-sam', name: 'Sam Rivera', created_at: at(-80) })
  insert('users', { id: 'u-priya', name: 'Priya Nair', created_at: at(-70) })
  insert('members', { user_id: 'u-sam', role: 'owner', created_at: at(-80) })
  insert('members', { user_id: 'u-priya', role: 'viewer', created_at: at(-70) })
  for (const [user, token] of [
    ['u-sam', SESSIONS.owner],
    ['u-priya', SESSIONS.viewer],
  ] as const) {
    insert('sessions', {
      id_hash: hash(token),
      user_id: user,
      expires_at: at(20),
      refreshed_at: at(0, '08:00:00'),
      reauth_at: at(0, '08:00:00'),
    })
  }
  for (const [token, purpose] of [
    [LINKS.claim, 'owner'],
    [LINKS.claimToSpend, 'owner'],
    [LINKS.recover, 'recover'],
  ] as const) {
    insert('claims', { token_hash: hash(token), purpose, expires_at: at(20), used_at: null })
  }
  insert('settings', { key: 'name', value: 'Acme releases' })
  insert('project_settings', { app_id: 'other-app', name: 'Other App', feedback_enabled: 0 })

  for (const r of releases) {
    insert('releases', {
      id: r.id,
      app_id: r.app,
      platform: r.platform,
      channel: r.channel,
      framework_id: FRAMEWORK,
      manifest: JSON.stringify({ v: 1, id: r.id, keyId: KEY_ID, appId: r.app }),
      signature: 'c2lnbmF0dXJl',
      bundle_sha256: 'b'.repeat(64),
      bundle_size: 1_258_291,
      rollout_percent: r.percent,
      enabled: r.enabled ? 1 : 0,
      message: r.message,
      created_at: r.created,
    })
  }
  for (const [app, platform, version, seen, frameworkId] of [
    ['my-app', 'ios', '2.3.0/41', at(-50), FRAMEWORK],
    ['my-app', 'ios', '2.2.1/38', at(-90), OLD_FRAMEWORK],
    ['my-app', 'android', '2.3.0/12', at(-30), FRAMEWORK],
  ] as const) {
    insert('binaries', {
      app_id: app,
      platform,
      framework_id: frameworkId,
      binary_version: version,
      first_seen: seen,
      min_seq: 1,
    })
  }
  for (const [release, d, event, reason, count] of stats) {
    insert('stats', { release_id: release, day: d, event, reason, count })
  }
  // Rows get their ids in the order they are written, as real ones do: oldest first.
  for (const a of [...audit].sort((x, y) => x.at.localeCompare(y.at))) {
    insert('audit', { at: a.at, actor: a.actor, action: a.action, target: a.target, detail: JSON.stringify(a.detail) })
  }
  return `${out.join('\n')}\n`
}
