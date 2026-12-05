import { env } from 'cloudflare:workers'
import { OPEN_ENDED } from 'torq-protocol'

/** An ISO time `minutes` from now (negative for the past), in the form the table stores. */
export function at(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString()
}

export interface SeedAnnouncement {
  appId: string
  id?: string
  platform?: 'ios' | 'android' | null
  channel?: string | null
  minBinary?: string | null
  title?: string
  body?: string
  url?: string | null
  /** Defaults to an hour ago. */
  startsAt?: string
  /** Defaults to no end. */
  endsAt?: string
  createdBy?: string
}

let counter = 0

/** Inserts an announcement row directly, the way `POST /v1/dash/announcements` leaves it. Returns its id. */
export async function announce(options: SeedAnnouncement): Promise<string> {
  counter += 1
  const id = options.id ?? crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO announcements (id, app_id, platform, channel, min_binary_version, title, body, url, starts_at, ends_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      options.appId,
      options.platform ?? null,
      options.channel ?? null,
      options.minBinary ?? null,
      options.title ?? `Announcement ${counter}`,
      options.body ?? 'Something to know.',
      options.url ?? null,
      options.startsAt ?? at(-60),
      options.endsAt ?? OPEN_ENDED,
      options.createdBy ?? 'admin-token',
      at(-120),
    )
    .run()
  return id
}
