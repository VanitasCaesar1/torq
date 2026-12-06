// The announcements a launch carries (dashboard.md, "Announcements in the launch response (PR 22)"). This file is on the
// device Worker's launch path, which every app launch runs: it stays small and imports nothing from the console.
import { OPEN_ENDED, type Announcement, type LaunchRequest } from 'torq-protocol'
import type { Env } from './env'

/** A launch carries at most this many, the newest that match. */
const SHOWN = 3

/**
 * The read: an app's announcements that have not ended and have started, newest start first. `announcements_live` serves
 * `app_id = ? AND ends_at > ?`, so ended announcements are never read, however many there are. It returns ten and the
 * matching rules pick up to three of them, but it reads every current announcement of the app (about two rows each).
 * Binds, in order: app id, now, now. Exported for the cost test.
 */
export const ANNOUNCEMENTS_SQL = `SELECT id, platform, channel, min_binary_version, title, body, url, starts_at, ends_at FROM announcements WHERE app_id = ? AND ends_at > ? AND starts_at <= ? ORDER BY starts_at DESC, id LIMIT 10`

export interface AnnouncementRow {
  id: string
  platform: string | null
  channel: string | null
  min_binary_version: string | null
  title: string
  body: string
  url: string | null
  starts_at: string
  ends_at: string
}

/** `<version>[/<build>]`, such as `2.3.0/41`: digits and dots, then optionally a slash and digits. */
export const BINARY = /^(\d+(?:\.\d+)*)(?:\/(\d+))?$/

/**
 * True when `binary` is not older than `min`. The version parts are compared number by number, a missing part counting
 * as 0. When they are equal and both have a build, the builds are compared as integers, so a `min` without a build
 * compares the version only. Anything that is not digits and dots (in either) never matches.
 */
export function binaryAtLeast(binary: string, min: string): boolean {
  const have = BINARY.exec(binary)
  const want = BINARY.exec(min)
  if (!have || !want) return false
  const [a, b] = [have[1]!.split('.'), want[1]!.split('.')]
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = BigInt(a[i] ?? 0) - BigInt(b[i] ?? 0)
    if (difference) return difference > 0
  }
  return !have[2] || !want[2] || BigInt(have[2]) >= BigInt(want[2])
}

/** The rows that match the device (its platform, channel and binary), newest first, as the launch response carries them. */
export function matching(rows: AnnouncementRow[], req: LaunchRequest): Announcement[] {
  return rows
    .filter(
      (row) =>
        (row.platform ?? req.platform) === req.platform &&
        (row.channel ?? req.channel) === req.channel &&
        (row.min_binary_version === null || binaryAtLeast(req.binaryVersion, row.min_binary_version)),
    )
    .slice(0, SHOWN)
    .map((row) => ({
      id: row.id,
      title: row.title,
      body: row.body,
      ...(row.url ? { url: row.url } : {}),
      ...(row.ends_at === OPEN_ENDED ? {} : { endsAt: row.ends_at }),
    }))
}

/** The announcements read, as `D1Result`: exported so the cost test can read `meta.rows_read`. */
export function queryAnnouncements(env: Env, appId: string, now: Date) {
  const at = now.toISOString()
  return env.DB.prepare(ANNOUNCEMENTS_SQL).bind(appId, at, at).all<AnnouncementRow>()
}

/**
 * The announcements for a launch. An error anywhere in the read is caught and the answer is none, so announcements can
 * never turn a launch into a failure.
 */
export async function announcementsFor(env: Env, req: LaunchRequest): Promise<Announcement[]> {
  try {
    return matching((await queryAnnouncements(env, req.appId, new Date())).results, req)
  } catch {
    return []
  }
}
