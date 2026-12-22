// Links to a session's page, and the views they make (docs/designs/sim-host.md, "Links and views"). A link's secret and
// a view's cookie are 32 random bytes each, and only their hashes are stored. Links and views remember the token they
// come from, and end with it.
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import type { Enter, LinkOrder } from '../protocol'
import { Refusal, stillGood, tokenById, type View } from './auth'

export interface Links {
  /** Makes a link and returns what stands after its `#`. */
  make: (session: string, order: LinkOrder, token: number) => { secret: string; expiresAt: number }
  /** Makes a view of a link, and returns its cookie's value. Spends a person's link. */
  enter: (enter: Enter) => { view: View; cookie: string }
  /** The view of a cookie, when it is one of this session and has not ended. */
  find: (session: string, cookie: string | null) => View | null
  /** Whether the session of this cookie's view was deleted. */
  gone: (session: string, cookie: string | null) => boolean
  good: (view: View) => boolean
  /** Ends the links that watch and the views made from them. A person's stay. */
  revoke: (session: string) => void
  /** Forgets what has ended. */
  sweep: () => void
}

const DAY_MS = 24 * 3600_000
/** A person's link works this long. */
const PERSON_LINK_MS = 600_000
/** A link that watches has many uses, and each makes a view. This is how many one link makes. */
const VIEWS = 500

const hashOf = (secret: string): Buffer => createHash('sha256').update(secret).digest()

interface LinkRow {
  session: string
  opens: number
  created_by: number
  expires_at: number
  used_at: number | null
}

interface ViewRow {
  id: string
  session: string
  opens: number
  token: number
  expires_at: number
}

export function openLinks(options: {
  db: Database
  now: () => number
  random: (bytes: number) => Uint8Array
  /** How long a session lasts at most. */
  maxMs: number
}): Links {
  const { db, now } = options
  const secretOf = (): string => Buffer.from(options.random(32)).toString('base64url')

  /** A watcher's view ends with the session. A person's can open the report for a day more. */
  function good(view: View): boolean {
    const at = now()
    if (view.expiresAt <= at || !stillGood(tokenById(db, view.token), at)) return false
    const row = db.query('SELECT ended_at FROM sessions WHERE id = ? AND bytes >= 0').get(view.session) as {
      ended_at: number | null
    } | null
    if (row === null) return false
    if (row.ended_at !== null) return view.opens && at < row.ended_at + DAY_MS
    // `revoke` deletes the row of a view whose page is still connected.
    return db.query('SELECT 1 FROM views WHERE id = ?').get(view.id) !== null
  }

  return {
    good,
    make(session, order, token) {
      const secret = secretOf()
      const longest = order.kind === 'p' ? PERSON_LINK_MS : options.maxMs
      const expiresAt = now() + (order.for === null ? longest : Math.min(longest, order.for * 60_000))
      db.query('INSERT INTO links (hash, session, opens, created_by, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        hashOf(secret),
        session,
        order.kind === 'p' ? 1 : 0,
        token,
        expiresAt,
      )
      return { secret: `${order.kind}.${secret}`, expiresAt }
    },
    enter({ session, secret }) {
      // One answer for a link that is unknown, used, revoked or too old, so nobody learns which.
      const refusal = new Refusal(401, 'bad_link', 'This link has ended or was used')
      const at = now()
      const hash = hashOf(secret.slice(2))
      return db
        .transaction(() => {
          const link = db
            .query('SELECT * FROM links WHERE hash = ? AND session = ?')
            .get(hash, session) as LinkRow | null
          if (link === null || link.expires_at <= at || (link.opens === 1) !== secret.startsWith('p.')) throw refusal
          if (!stillGood(tokenById(db, link.created_by), at)) throw refusal
          const over = db.query('SELECT 1 FROM sessions WHERE id = ? AND ended_at IS NULL').get(session) === null
          if (over) throw refusal
          const spent = db.query('UPDATE links SET used_at = ? WHERE hash = ? AND (opens = 0 OR used_at IS NULL)')
          if (spent.run(at, hash).changes === 0) throw refusal
          // Of this link alone, so who used one up does not keep others out of a new one.
          const { count } = db.query('SELECT count(*) AS count FROM views WHERE link = ?').get(hash) as {
            count: number
          }
          // Never a person's: those who watch must not be able to shut them out.
          if (link.opens === 0 && count >= VIEWS) throw new Refusal(409, 'busy', 'Too many browsers opened this page')
          const cookie = secretOf()
          const view: View = {
            id: Buffer.from(options.random(9)).toString('base64url'),
            session,
            opens: link.opens === 1,
            token: link.created_by,
            expiresAt: link.opens === 1 ? at + options.maxMs + DAY_MS : link.expires_at,
          }
          db.query(
            'INSERT INTO views (id, hash, session, link, token, opens, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).run(view.id, hashOf(cookie), session, hash, view.token, link.opens, view.expiresAt)
          return { view, cookie }
        })
        .immediate()
    },
    find(session, cookie) {
      if (cookie === null) return null
      const row = db
        .query('SELECT id, session, opens, token, expires_at FROM views WHERE hash = ? AND session = ?')
        .get(hashOf(cookie), session) as ViewRow | null
      if (row === null) return null
      const { id, token, expires_at: expiresAt } = row
      const view: View = { id, session, opens: row.opens === 1, token, expiresAt }
      return good(view) ? view : null
    },
    gone(session, cookie) {
      if (cookie === null) return false
      const query = 'SELECT 1 FROM views JOIN sessions ON sessions.id = views.session WHERE hash = ? AND session = ?'
      return db.query(`${query} AND bytes < 0`).get(hashOf(cookie), session) !== null
    },
    revoke(session) {
      db.transaction(() => {
        db.query('DELETE FROM links WHERE session = ? AND opens = 0').run(session)
        db.query('DELETE FROM views WHERE session = ? AND opens = 0').run(session)
      }).immediate()
    },
    sweep() {
      db.query('DELETE FROM links WHERE expires_at <= ?').run(now())
      db.query('DELETE FROM views WHERE expires_at <= ?').run(now())
    },
  }
}
