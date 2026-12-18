// Erasure (notifications.md, section 10): `DELETE …/users/:userId` and `DELETE …/installs/:installId`. Each runs as one
// synchronous transaction on the raw database, as the engine's slices do, so no run writes for the recipient afterwards.
// It deletes every row that names the user or the install, and writes one audit row with a hash of the id, never the id.
//
// What it reaches, besides the recipient's own rows:
//  - a user as the `actor` of other recipients' digests: their activities leave the open batches, the digests an owner
//    already holds in its run, and the `activity_actor` of the triggers that named them;
//  - the schedules that list the recipient (a schedule left with none is deleted);
//  - for an install, the deliveries to it, and its id in other runs' install lists.
// A trigger's `data` and a message's text are the team's own payload and are not searched; the docs say so.
import type { Database } from 'bun:sqlite'
import type { NotifyRecipient } from 'torq-protocol'
import { removeActor, type BatchRow, type Handed, type BatchScope } from './batch'
import { refreshMessage } from './senders'

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex')

/** What an erasure did, for the route: the installs whose sockets must be looked at again. */
export interface Erased {
  installs: string[]
}

/** Deletes the rows that belong to one recipient (`u:<id>` or `i:<id>`) in one app. */
function deleteRecipient(db: Database, appId: string, recipient: string): void {
  db.query(
    `DELETE FROM notify_deliveries WHERE message_id IN (SELECT id FROM notify_messages WHERE app_id = ?1 AND recipient = ?2)`,
  ).run(appId, recipient)
  for (const table of ['notify_messages', 'notify_runs', 'notify_batches', 'notify_throttles', 'notify_preferences']) {
    db.query(`DELETE FROM ${table} WHERE app_id = ? AND recipient = ?`).run(appId, recipient)
  }
  db.query(
    `DELETE FROM notify_events WHERE recipient = ?1 AND webhook_id IN (SELECT id FROM notify_webhooks WHERE app_id = ?2)`,
  ).run(recipient, appId)
}

/** Takes the entries `drop` names out of every schedule that lists them, and deletes a schedule left with none. */
function dropFromSchedules(
  db: Database,
  appId: string,
  needle: string,
  drop: (entry: NotifyRecipient) => boolean,
): void {
  const schedules = db
    .query('SELECT id, recipients FROM notify_schedules WHERE app_id = ? AND instr(recipients, ?) > 0')
    .all(appId, JSON.stringify(needle)) as { id: string; recipients: string }[]
  for (const schedule of schedules) {
    const kept = (JSON.parse(schedule.recipients) as NotifyRecipient[]).filter((entry) => !drop(entry))
    if (kept.length === 0) db.query('DELETE FROM notify_schedules WHERE id = ?').run(schedule.id)
    else db.query('UPDATE notify_schedules SET recipients = ? WHERE id = ?').run(JSON.stringify(kept), schedule.id)
  }
}

interface OwnerExtra {
  batch?: { handed?: Handed; scope?: BatchScope }
}

/** Takes an actor out of the digest an owner run holds. True when something changed. */
function scrubExtra(extra: OwnerExtra, actor: string): boolean {
  let changed = false
  const handed = extra.batch?.handed
  if (handed) {
    const entry = handed.actors.find(([name]) => name === actor)
    if (entry) {
      handed.total = Math.max(0, handed.total - entry[1])
      handed.actors = handed.actors.filter(([name]) => name !== actor)
      changed = true
    }
    const kept = handed.activities.filter((activity) => activity.actor !== actor)
    if (kept.length !== handed.activities.length) {
      handed.activities = kept
      changed = true
    }
  }
  const scope = extra.batch?.scope
  if (scope) {
    // The scope shows at most 10 activities and has no counts per actor, so the totals fall by what it shows.
    const kept = scope.activities.filter((activity) => activity.actor !== actor)
    if (kept.length !== scope.activities.length) {
      scope.total_activities = Math.max(0, scope.total_activities - (scope.activities.length - kept.length))
      scope.activities = kept
      changed = true
    }
    if (scope.actors.includes(actor)) {
      scope.actors = scope.actors.filter((name) => name !== actor)
      scope.total_actors = Math.max(0, scope.total_actors - 1)
      changed = true
    }
  }
  return changed
}

/** Removes a user id from every place another recipient's digest keeps it as an `actor`. */
function scrubActor(db: Database, appId: string, actor: string): void {
  const needle = JSON.stringify(actor)
  const batches = db
    .query('SELECT * FROM notify_batches WHERE app_id = ? AND instr(actors, ?) > 0')
    .all(appId, needle) as BatchRow[]
  for (const row of batches) removeActor(db, row, actor)
  const runs = db
    .query('SELECT id, extra FROM notify_runs WHERE app_id = ? AND instr(extra, ?) > 0')
    .all(appId, needle) as { id: string; extra: string }[]
  for (const run of runs) {
    const extra = JSON.parse(run.extra) as OwnerExtra
    if (scrubExtra(extra, actor))
      db.query('UPDATE notify_runs SET extra = ? WHERE id = ?').run(JSON.stringify(extra), run.id)
  }
  // A trigger's `actor` is the request's own, or the caller's when it named none; the digest's actor is only the first.
  db.query('UPDATE notify_triggers SET activity_actor = NULL WHERE app_id = ? AND activity_actor = ?').run(appId, actor)
  db.query("UPDATE notify_triggers SET actor = 'erased' WHERE app_id = ? AND actor = ?").run(appId, actor)
}

function audit(db: Database, appId: string, kind: 'user' | 'install', id: string, actor: string, at: string): void {
  db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
    at,
    actor,
    `notify.erase.${kind}`,
    appId,
    JSON.stringify({ hash: sha256(`${appId}:${id}`) }),
  )
}

/**
 * Erases a user. Their waiting runs go with their other rows, so nothing is sent to them afterwards. Their installs
 * stay, signed out.
 */
export function eraseUser(db: Database, appId: string, userId: string, actor: string, now: Date): Erased {
  const at = now.toISOString()
  return db
    .transaction((): Erased => {
      const installs = (
        db.query('SELECT install_id FROM notify_installs WHERE app_id = ? AND user_id = ?').all(appId, userId) as {
          install_id: string
        }[]
      ).map((row) => row.install_id)
      deleteRecipient(db, appId, `u:${userId}`)
      db.query('DELETE FROM notify_users WHERE app_id = ? AND user_id = ?').run(appId, userId)
      dropFromSchedules(db, appId, userId, (entry) =>
        typeof entry === 'string' ? entry === userId : 'user' in entry && entry.user === userId,
      )
      db.query('UPDATE notify_installs SET user_id = NULL, updated_at = ? WHERE app_id = ? AND user_id = ?').run(
        at,
        appId,
        userId,
      )
      scrubActor(db, appId, userId)
      audit(db, appId, 'user', userId, actor, at)
      return { installs }
    })
    .immediate()
}

/** Erases an install: its row and failures, its own recipient's rows, and the deliveries and mentions of it elsewhere. */
export function eraseInstall(db: Database, appId: string, installId: string, actor: string, now: Date): Erased {
  const at = now.toISOString()
  return db
    .transaction((): Erased => {
      const own = db
        .query('SELECT 1 AS found FROM notify_installs WHERE install_id = ? AND app_id = ?')
        .get(installId, appId)
      if (own) {
        // A message that was still waiting for this install is settled from the deliveries it has left.
        const messages = db
          .query(
            `SELECT DISTINCT d.message_id FROM notify_deliveries d JOIN notify_messages m ON m.id = d.message_id
             WHERE d.install_id = ?1 AND m.app_id = ?2 AND m.status IN ('queued', 'sending', 'delivery_attempted')`,
          )
          .all(installId, appId) as { message_id: string }[]
        db.query(
          `DELETE FROM notify_deliveries WHERE install_id = ?1
             AND EXISTS (SELECT 1 FROM notify_messages m WHERE m.id = notify_deliveries.message_id AND m.app_id = ?2)`,
        ).run(installId, appId)
        for (const { message_id } of messages) refreshMessage(db, message_id, at)
        db.query('DELETE FROM notify_install_failures WHERE install_id = ?').run(installId)
        db.query('DELETE FROM notify_installs WHERE install_id = ? AND app_id = ?').run(installId, appId)
      }
      deleteRecipient(db, appId, `i:${installId}`)
      // Other recipients' runs that name this install among the ones they may push to.
      const runs = db
        .query('SELECT id, installs FROM notify_runs WHERE app_id = ? AND instr(installs, ?) > 0')
        .all(appId, JSON.stringify(installId)) as { id: string; installs: string }[]
      for (const run of runs) {
        const kept = (JSON.parse(run.installs) as string[]).filter((id) => id !== installId)
        db.query('UPDATE notify_runs SET installs = ? WHERE id = ?').run(JSON.stringify(kept), run.id)
      }
      dropFromSchedules(
        db,
        appId,
        installId,
        (entry) => typeof entry === 'object' && 'install' in entry && entry.install === installId,
      )
      // A trigger still choosing recipients reads its cursor as "the installs after this id". Moving it to the
      // install before this one keeps the same installs ahead.
      db.query(
        `UPDATE notify_triggers SET resolve_cursor =
           (SELECT MAX(install_id) FROM notify_installs WHERE app_id = ?1 AND install_id < ?2)
         WHERE app_id = ?1 AND status = 'resolving' AND resolve_cursor = ?2`,
      ).run(appId, installId)
      audit(db, appId, 'install', installId, actor, at)
      return { installs: own ? [installId] : [] }
    })
    .immediate()
}
