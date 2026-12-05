// What the console reads of a feedback report: the `feedback` row and the thread. `getItem` and the export both use it.
import type { FeedbackDetail, FeedbackMessage, Platform } from 'torq-protocol'

interface FeedbackDbRow {
  install_id: string
  platform: Platform
  channel: string
  binary_version: string
  update_id: string | null
  message: string
  email: string | null
  screen: string | null
  locale: string | null
  os: string | null
  model: string | null
  screenshot_key: string | null
  screenshot_bytes: number
  created_at: string
}

interface MessageDbRow {
  id: number
  author: string
  author_name: string | null
  body: string
  created_at: string
}

/** The report's details and its thread (oldest first), or null when the item has no `feedback` row. */
export async function readFeedback(
  db: D1Database,
  itemId: number,
): Promise<{ feedback: FeedbackDetail; messages: FeedbackMessage[] } | null> {
  const [rows, thread] = await db.batch<FeedbackDbRow | MessageDbRow>([
    db
      .prepare(
        `SELECT install_id, platform, channel, binary_version, update_id, message, email, screen, locale, os, model,
           screenshot_key, screenshot_bytes, created_at FROM feedback WHERE item_id = ?`,
      )
      .bind(itemId),
    // A member's name, while the member exists. A token's reply (`admin-token`, `svc:<id>`) has none.
    db
      .prepare(
        `SELECT m.id, m.author, u.name AS author_name, m.body, m.created_at FROM feedback_messages m
         LEFT JOIN users u ON m.author = 'user:' || u.id WHERE m.item_id = ? ORDER BY m.id`,
      )
      .bind(itemId),
  ])
  const row = rows?.results[0] as FeedbackDbRow | undefined
  if (!row) return null
  return {
    feedback: {
      installId: row.install_id,
      platform: row.platform,
      channel: row.channel,
      binaryVersion: row.binary_version,
      updateId: row.update_id,
      message: row.message,
      email: row.email,
      screen: row.screen,
      locale: row.locale,
      os: row.os,
      model: row.model,
      hasScreenshot: row.screenshot_key !== null,
      screenshotBytes: row.screenshot_bytes,
      createdAt: row.created_at,
    },
    messages: ((thread?.results ?? []) as MessageDbRow[]).map(toMessage),
  }
}

export function toMessage(row: MessageDbRow): FeedbackMessage {
  return { id: row.id, author: row.author, authorName: row.author_name, body: row.body, at: row.created_at }
}
