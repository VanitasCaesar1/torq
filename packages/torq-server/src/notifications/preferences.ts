// Preferences (notifications.md, N19 and section 5). Knock's model, reduced: a switch per channel, per category and per
// workflow, and each category or workflow can also switch one channel. Unset means on; any `false` blocks; a `required`
// workflow ignores them all. No conditions in v1.
//
//   { "channels": { "push": false },
//     "categories": { "marketing": false, "social": { "channels": { "push": false } } },
//     "workflows": { "comment-added": { "channels": { "inbox": false } } } }
import type { Database } from 'bun:sqlite'
import { isRecord } from 'torq-protocol'
import { NotifyHttpError } from './errors'

export type Channel = 'push' | 'inbox'
const CHANNELS: readonly Channel[] = ['push', 'inbox']
/** The stored preferences of one recipient may not be larger than this. */
const MAX_BYTES = 4096
const NAME = /^[a-z0-9-]{1,64}$/

export interface Switches {
  channels?: Partial<Record<Channel, boolean>>
}
export interface Preferences {
  channels?: Partial<Record<Channel, boolean>>
  categories?: Record<string, boolean | Switches>
  workflows?: Record<string, boolean | Switches>
}

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

function channelSwitches(value: unknown, where: string, allowNull: boolean): Record<string, boolean | null> {
  if (!isRecord(value)) throw bad(`${where} must be an object`)
  const made: Record<string, boolean | null> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (!(CHANNELS as readonly string[]).includes(name)) throw bad(`${where}.${name} is not a channel (push or inbox)`)
    if (typeof entry !== 'boolean' && !(allowNull && entry === null)) {
      throw bad(`${where}.${name} must be true or false${allowNull ? ' (null removes it)' : ''}`)
    }
    made[name] = entry
  }
  return made
}

/** One entry of `categories` or `workflows`: true or false, or `{ channels }`; null removes it. */
function entryOf(value: unknown, where: string): boolean | Switches | null {
  if (value === null || typeof value === 'boolean') return value
  if (!isRecord(value)) throw bad(`${where} must be true, false or { channels }`)
  for (const name of Object.keys(value))
    if (name !== 'channels') throw bad(`${where}.${name} is not a field of an entry`)
  return value.channels === undefined
    ? {}
    : { channels: channelSwitches(value.channels, `${where}.channels`, false) as Switches['channels'] }
}

/** Checks a body's `preferences`: only the known sections, channels and names. `null` removes an entry when merged. */
export function parsePreferences(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw bad('preferences must be an object')
  const made: Record<string, unknown> = {}
  for (const [section, body] of Object.entries(value)) {
    if (section === 'channels') {
      made.channels = channelSwitches(body, 'preferences.channels', true)
    } else if (section === 'categories' || section === 'workflows') {
      if (!isRecord(body)) throw bad(`preferences.${section} must be an object`)
      const entries: Record<string, unknown> = {}
      for (const [name, entry] of Object.entries(body)) {
        if (!NAME.test(name)) throw bad(`preferences.${section}.${name} is not a valid name`)
        entries[name] = entryOf(entry, `preferences.${section}.${name}`)
      }
      made[section] = entries
    } else throw bad(`preferences.${section} is not a section (channels, categories or workflows)`)
  }
  return made
}

/** The stored preferences of a recipient. */
export function readPreferences(db: Database, appId: string, recipient: string): Preferences {
  const row = db
    .query('SELECT preferences FROM notify_preferences WHERE app_id = ? AND recipient = ?')
    .get(appId, recipient) as { preferences: string } | null
  return row ? (JSON.parse(row.preferences) as Preferences) : {}
}

/** Merges a parsed change into the stored preferences: each name is replaced, and `null` removes it. */
export function mergePreferences(stored: Preferences, change: Record<string, unknown>): Preferences {
  const merged: Record<string, Record<string, unknown>> = {
    channels: { ...stored.channels },
    categories: { ...stored.categories },
    workflows: { ...stored.workflows },
  }
  for (const [section, entries] of Object.entries(change)) {
    for (const [name, entry] of Object.entries(entries as Record<string, unknown>)) {
      if (entry === null) delete (merged[section] as Record<string, unknown>)[name]
      else (merged[section] as Record<string, unknown>)[name] = entry
    }
  }
  const result: Record<string, unknown> = {}
  for (const [section, entries] of Object.entries(merged))
    if (Object.keys(entries).length > 0) result[section] = entries
  return result as Preferences
}

/** `PUT /v1/notify/preferences`: merges the change into the recipient's preferences and returns the result. */
export function putPreferences(
  db: Database,
  appId: string,
  recipient: string,
  change: Record<string, unknown>,
  now: Date,
): Preferences {
  return db.transaction((): Preferences => {
    const merged = mergePreferences(readPreferences(db, appId, recipient), change)
    const text = JSON.stringify(merged)
    if (new TextEncoder().encode(text).length > MAX_BYTES) throw bad(`preferences may be at most ${MAX_BYTES} bytes`)
    db.query(
      `INSERT INTO notify_preferences (app_id, recipient, preferences, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (app_id, recipient) DO UPDATE SET preferences = excluded.preferences, updated_at = excluded.updated_at`,
    ).run(appId, recipient, text, now.toISOString())
    return merged
  })()
}

const off = (entry: boolean | Switches | undefined, channel: Channel): boolean =>
  entry === false || (typeof entry === 'object' && entry.channels?.[channel] === false)

/**
 * True when the recipient's preferences turn this message off: the channel, the category, the workflow, or the channel
 * inside the category or the workflow. A `required` workflow is never turned off.
 */
export function blocked(
  preferences: Preferences,
  message: { workflow: string; category: string | null; required: boolean; channel: Channel },
): boolean {
  if (message.required) return false
  if (preferences.channels?.[message.channel] === false) return true
  if (message.category !== null && off(preferences.categories?.[message.category], message.channel)) return true
  return off(preferences.workflows?.[message.workflow], message.channel)
}
