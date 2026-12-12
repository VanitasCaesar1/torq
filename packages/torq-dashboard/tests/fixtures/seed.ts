/**
 * The fixture the console's browser tests read. It is SQL for the local database that `e2e/lib/server.ts` migrates
 * and starts: two members with a session each, and one story to look at.
 *
 *  - `my-app` ios/production has a new release at 10% (`NEW`, 508 first launches, 31 failures: 6.1%), the release
 *    before it (`PREVIOUS`, 22 failures in 5,512 launches: 0.4%), an older one, a stopped one, and the store build.
 *  - `my-app` android/production has one live release, and ios/staging only a stopped one.
 *  - The two iOS binaries were built with different frameworks, so 2.2.1/38 gets the store build.
 *  - The new release has an open alert, #12, with its audit row and chart mark. The inbox holds five more items: a
 *    reminder assigned to Sam, an acknowledged alert and a feedback report on ios/staging, an alert on `other-app`, and
 *    the deployment's own `server_outdated` alert.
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
  RN: '01JH4R5N6A7T8I9V0E1F2R3A4M',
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
  /** A live releaser invite from Sam, for the screenshots and the signed-in card. Never submitted. */
  invite: 'screens-invite-link-0000000000000000000000',
  /** A live releaser invite that the Chromium test spends. */
  inviteToSpend: 'screens-invite-spend-00000000000000000000',
  /** An invite that ran out, and one that was used: the card says the same for both. */
  inviteExpired: 'screens-invite-expired-000000000000000000',
  inviteUsed: 'screens-invite-used-00000000000000000000',
}

const framework = (name: string) => createHash('sha256').update(`screens-framework-${name}`).digest('hex')
/** The framework (React Native and Nitro) a binary was built with: 2.3.0 and 2.2.1 were built with different ones. */
export const FRAMEWORK = framework('current')
const OLD_FRAMEWORK = framework('previous')
/** The framework id of the React Native build, and the one release that runs on it (my-app android/staging). */
export const RN_FRAMEWORK = framework('react-native')
const KEY_ID = '7a1c4e90b2d3f4a5'

const q = (value: string | number | null): string =>
  value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
const day = (offset: number) => new Date(Date.parse(TODAY) + offset * 86_400_000).toISOString().slice(0, 10)
const at = (offset: number, time = '09:00:00') => `${day(offset)}T${time}.000Z`

/** Report #9's words, and the team's reply to it. */
export const REPORT_MESSAGE = 'The settings screen freezes for a few seconds after the update, then works.'
export const REPORT_REPLY = 'Thanks. We can see it on the staging build and are looking into it.'

interface Rel {
  id: string
  app: string
  platform: string
  channel: string
  created: string
  percent: number
  enabled: boolean
  message: string | null
  /** The manifest's `framework`; the NitroUI releases leave it out, as old manifests do. */
  framework?: 'react-native'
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
  {
    id: IDS.RN,
    app: 'my-app',
    platform: 'android',
    channel: 'staging',
    created: at(-2),
    percent: 100,
    enabled: true,
    message: 'React Native build',
    framework: 'react-native',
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

interface SeedItem {
  app: string
  number: number
  kind: string
  severity: 'alert' | 'reminder' | 'report'
  platform: string | null
  channel: string | null
  release: string | null
  state: 'open' | 'acknowledged' | 'resolved'
  title: string
  detail: Record<string, unknown>
  first: string
  assignee: string | null
  actedBy?: string
  /** Tags the inbox row shows, so the list's own answer is what the screens read them from. */
  tags?: string[]
}

/** The inbox, oldest first, so a row's id counts up as a real one's does. `#12` is the story's alert. */
export const ITEMS: SeedItem[] = [
  {
    app: '*',
    number: 1,
    kind: 'server_outdated',
    severity: 'alert',
    platform: null,
    channel: null,
    release: null,
    state: 'open',
    title: 'The device Worker is out of date',
    detail: { deviceSchema: 7, consoleSchema: 8 },
    first: at(-5, '06:00:00'),
    assignee: null,
  },
  {
    app: 'my-app',
    number: 10,
    kind: 'no_healthy_launches',
    severity: 'alert',
    platform: 'ios',
    channel: 'staging',
    release: IDS.STAGING,
    state: 'acknowledged',
    title: 'No healthy launches after 6 hours live',
    detail: { downloaded: 40, applied: 0, hoursLive: 19, thresholdHours: 6 },
    first: at(-2, '13:00:00'),
    assignee: null,
    actedBy: 'user:u-sam',
    tags: ['staging', 'cdn'],
  },
  {
    app: 'my-app',
    number: 11,
    kind: 'rollout_waiting',
    severity: 'reminder',
    platform: 'android',
    channel: 'production',
    release: IDS.ANDROID,
    state: 'open',
    title: 'Rollout at 50% for over 24 hours',
    detail: { rolloutPercent: 50, hoursWaiting: 31, thresholdHours: 24, failed: 4, n: 1650 },
    first: at(-1, '08:00:00'),
    assignee: 'u-sam',
    tags: ['android'],
  },
  {
    app: 'my-app',
    number: 9,
    kind: 'feedback',
    severity: 'report',
    platform: 'ios',
    channel: 'staging',
    release: null,
    state: 'open',
    title: 'The settings screen freezes after the update',
    detail: {},
    first: at(-1, '16:20:00'),
    assignee: null,
  },
  {
    app: 'other-app',
    number: 2,
    kind: 'no_healthy_launches',
    severity: 'alert',
    platform: 'ios',
    channel: 'production',
    release: IDS.OTHER_NEW,
    state: 'open',
    title: 'No healthy launches after 6 hours live',
    detail: { downloaded: 25, applied: 0, hoursLive: 6.5, thresholdHours: 6 },
    first: at(0, '05:30:00'),
    assignee: null,
  },
  {
    app: 'my-app',
    number: 12,
    kind: 'failure_rate',
    severity: 'alert',
    platform: 'ios',
    channel: 'production',
    release: IDS.NEW,
    state: 'open',
    title: 'Failure rate is above 5%',
    detail: { failed: 31, n: 508, rate: 0.061, lower: 0.043, upper: 0.085, threshold: 0.05, minSample: 50 },
    first: at(0, '11:46:00'),
    assignee: null,
  },
  {
    app: 'my-app',
    number: 13,
    kind: 'new_error_group',
    severity: 'report',
    platform: 'ios',
    channel: 'staging',
    release: IDS.STAGING,
    state: 'open',
    title: 'New error group with 38 reports',
    detail: {
      groups: [{ key: [3217, 3301, 40], top: 3217, reports: 38, failed: 12 }],
      applied: 410,
      threshold: 20,
      minSample: 50,
    },
    first: at(-1, '09:30:00'),
    assignee: null,
    tags: [],
  },
]

const itemRow = (i: SeedItem): Record<string, string | number | null> => ({
  app_id: i.app,
  number: i.number,
  kind: i.kind,
  severity: i.severity,
  fingerprint: i.kind === 'feedback' ? null : `${i.kind}:${i.release ?? '*'}`,
  platform: i.platform,
  channel: i.channel,
  release_id: i.release,
  state: i.state,
  title: i.title,
  detail: JSON.stringify(i.detail),
  first_at: i.first,
  last_at: i.first,
  assignee: i.assignee,
  acted_by: i.actedBy ?? null,
  acted_at: i.actedBy ? i.first : null,
})

/** The seeded items' tags. */
const tagSql = (): string[] =>
  ITEMS.flatMap((i) =>
    (i.tags ?? []).map(
      (tag) =>
        `INSERT INTO item_tags (item_id, tag) SELECT id, ${q(tag)} FROM items WHERE app_id = ${q(i.app)} AND number = ${q(i.number)};`,
    ),
  )

/** Report #9's rows besides its item: what the app user sent, the thread, and the key its screenshot would have. */
function reportSql(): string[] {
  // The report's own row: what the app user sent, the thread (the server writes the app user's message with the report)
  // and the key its screenshot would have. The image itself is in R2, which a SQL seed can't fill: the screens that
  // show
  // it answer the screenshot route themselves.
  return [
    `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, update_id, message, ` +
      `email, screen, locale, os, model, screenshot_key, screenshot_bytes, created_at) ` +
      `SELECT id, 'install-screens-1', ${q(hash('screens-reply-token'))}, 'ios', 'staging', '2.3.0/41', '${IDS.STAGING}', ` +
      `${q(REPORT_MESSAGE)}, 'jo@example.com', 'Settings', 'en-GB', 'iOS 19.2', 'iPhone 17', 'feedback/screens-shot', 48213, first_at ` +
      `FROM items WHERE app_id = 'my-app' AND number = 9;`,
    `INSERT INTO feedback_messages (item_id, author, body, created_at) ` +
      `SELECT id, 'app-user', ${q(REPORT_MESSAGE)}, first_at FROM items WHERE app_id = 'my-app' AND number = 9;`,
    `INSERT INTO feedback_messages (item_id, author, body, created_at) ` +
      `SELECT id, 'user:u-sam', ${q(REPORT_REPLY)}, ${q(at(-1, '17:05:00'))} FROM items WHERE app_id = 'my-app' AND number = 9;`,
  ]
}

/** The SQL that puts the releases and the audit log back as the fixture made them, after a test changed them. */
export function resetSql(): string {
  const out = releases.map(
    (r) =>
      `UPDATE releases SET rollout_percent = ${r.percent}, enabled = ${r.enabled ? 1 : 0}, paused = 0, updated_at = NULL ` +
      `WHERE id = ${q(r.id)};`,
  )
  out.push(`DELETE FROM audit WHERE id > ${audit.length};`)
  // The report as it was seeded: an erase takes the item, its rows and its thread, and a reply adds to the thread.
  const report = ITEMS.find((i) => i.kind === 'feedback')!
  const where = `app_id = ${q(report.app)} AND number = ${q(report.number)}`
  out.push(
    `DELETE FROM feedback_messages WHERE item_id IN (SELECT id FROM items WHERE ${where});`,
    `DELETE FROM feedback WHERE item_id IN (SELECT id FROM items WHERE ${where});`,
    `DELETE FROM items WHERE ${where};`,
    `INSERT INTO items (${Object.keys(itemRow(report)).join(', ')}) VALUES (${Object.values(itemRow(report)).map(q).join(', ')});`,
    ...reportSql(),
  )
  // The inbox as it was seeded: states, assignees and tags; and the run of the checks a test may have changed.
  out.push('DELETE FROM item_tags;', ...tagSql())
  for (const i of ITEMS) {
    out.push(
      `UPDATE items SET state = ${q(i.state)}, assignee = ${q(i.assignee)}, quiet_until = NULL, clean_runs = 0, ` +
        `acted_by = ${q(i.actedBy ?? null)}, acted_at = ${q(i.actedBy ? i.first : null)} ` +
        `WHERE app_id = ${q(i.app)} AND number = ${q(i.number)};`,
    )
  }
  // A ramp a test set up or seeded: the fixture has none.
  out.push('DELETE FROM check_settings;', 'DELETE FROM ramps;')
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
  for (const [id, token, expires, used] of [
    ['inv-screens-live', LINKS.invite, at(20), false],
    ['inv-screens-spend', LINKS.inviteToSpend, at(20), false],
    ['inv-screens-expired', LINKS.inviteExpired, at(-2), false],
    ['inv-screens-used', LINKS.inviteUsed, at(20), true],
  ] as const) {
    insert('invites', {
      id,
      token_hash: hash(token),
      role: 'releaser',
      created_by: 'u-sam',
      expires_at: expires,
      used_at: used ? at(-1) : null,
      used_by: used ? 'u-priya' : null,
    })
  }
  insert('settings', { key: 'name', value: 'Acme releases' })
  insert('project_settings', { app_id: 'other-app', name: 'Other App', feedback_enabled: 0 })

  for (const r of releases) {
    insert('releases', {
      id: r.id,
      app_id: r.app,
      platform: r.platform,
      channel: r.channel,
      framework_id: r.framework ? RN_FRAMEWORK : FRAMEWORK,
      framework: r.framework ?? 'nitro-ui',
      manifest: JSON.stringify({
        v: 1,
        id: r.id,
        keyId: KEY_ID,
        appId: r.app,
        ...(r.framework && { framework: r.framework }),
      }),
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
  // A React Native store build: the release above runs on it.
  insert('binaries', {
    app_id: 'my-app',
    platform: 'android',
    framework_id: RN_FRAMEWORK,
    framework: 'react-native',
    binary_version: '3.0.0/50',
    first_seen: at(-10),
    min_seq: 1,
  })
  // A store build in review: registered, no device has launched it, so `first_seen` holds the registration time.
  insert('binaries', {
    app_id: 'my-app',
    platform: 'ios',
    framework_id: FRAMEWORK,
    binary_version: '2.4.0/45',
    first_seen: at(-1),
    min_seq: 1,
    launched: 0,
    registered_at: at(-1),
    engine: 'nitro-ui@0.3.0',
    bytecode_version: 96,
    bundle_sha256: 'c'.repeat(64),
    registered_channel: 'production',
  })
  for (const [release, d, event, reason, count] of stats) {
    insert('stats', { release_id: release, day: d, event, reason, count })
  }
  for (const i of ITEMS) insert('items', itemRow(i))
  out.push(...tagSql())
  // The last run finished 15 minutes before the fixed clock, so the checks banner stays away from every screen.
  insert('check_runs', {
    started_at: at(0, '11:45:00'),
    finished_at: at(0, '11:45:02'),
    ok: 1,
    error: null,
    opened: 0,
    resolved: 0,
    skipped: 0,
  })
  out.push(...reportSql())
  // Rows get their ids in the order they are written, as real ones do: oldest first.
  for (const a of [...audit].sort((x, y) => x.at.localeCompare(y.at))) {
    insert('audit', { at: a.at, actor: a.actor, action: a.action, target: a.target, detail: JSON.stringify(a.detail) })
  }
  return `${out.join('\n')}\n`
}
