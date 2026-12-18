// The senders (notifications.md, section 5, "Senders"): which provider session a delivery goes through, the breaker
// that holds a credential's deliveries when the provider refuses it, the pause for a quota, and what a provider's
// answer does to the delivery's row. The engine hands deliveries over after the `sending` commit; answers come back
// through `onAnswer` and are written by the engine's next slice with `writeAnswer`.
import type { Database } from 'bun:sqlite'
import type { NotifyEnvironment, NotifyProvider } from 'torq-protocol'
import { createApnsSender, type ApnsSender } from './apns'
import { openBreakerItem } from './credentials'
import { createFcmSender, type FcmAccount, type FcmSender } from './fcm'
import { buildApns, buildFcm, type PushContent } from './payload'
import { MINUTE, type Outcome } from './provider'
import { STATUS_EVENTS, recordEvent } from './events'
import { credentialAad, type Secrets } from './secrets'

/** Deliveries an open breaker or a paused sender holds are looked at again this often. */
export const HOLD_RECHECK_MS = MINUTE

/** Where the senders connect. `apnsSandboxOrigin` falls back to `apnsOrigin`, which a test points at its fake. */
export interface SenderOrigins {
  apnsOrigin: string
  apnsSandboxOrigin?: string
  fcmOrigin: string
  oauthUrl: string
  ca?: string
  fetch: typeof fetch
}

/** A delivery as the senders need it: the install's token and the message to push. */
export interface DeliveryJob {
  appId: string
  messageId: string
  installId: string
  provider: NotifyProvider
  token: string
  tokenKind: 'token' | 'fid'
  apnsEnvironment: 'production' | 'sandbox' | null
  content: PushContent
  /** The tries made before this one. */
  tries: number
}

export interface Answer {
  job: DeliveryJob
  outcome: Outcome
  /** The body was cut to fit. */
  truncated: boolean
}

export type Gate =
  { state: 'ready' } | { state: 'none' } | { state: 'broken'; reason: string } | { state: 'paused'; untilMs: number }

export interface BreakerView {
  provider: NotifyProvider
  environment: NotifyEnvironment
  reason: string
}

export interface Senders {
  /** Whether a delivery can go out now, from memory and one credential lookup. */
  gate(job: DeliveryJob): Gate
  /** Starts a send. The answer arrives through `onAnswer`. */
  dispatch(job: DeliveryJob): void
  /** Sends not answered yet. */
  readonly pending: number
  /** Resolves when no send is pending. */
  idle(): Promise<void>
  /** A credential was stored or removed: its sessions close and its breakers reset. */
  credentialChanged(appId: string, provider: NotifyProvider): void
  /** The reason of the open breaker of a stored credential, or null. */
  breakerOf(appId: string, provider: NotifyProvider, environment: NotifyEnvironment): string | null
  close(): Promise<void>
}

export interface SendersDeps {
  db: Database
  secrets: Secrets
  origins: SenderOrigins
  /** Unix milliseconds. Tests move it. */
  now: () => number
  log: (line: string) => void
  onAnswer: (answer: Answer) => void
}

interface Resolved {
  key: string
  credentialEnvironment: NotifyEnvironment
  hostEnvironment: 'production' | 'sandbox' | 'all'
}

type Entry =
  { provider: 'apns'; sender: ApnsSender } | { provider: 'fcm'; sender: FcmSender } | { provider: 'unreadable' }

interface CredentialRow {
  meta: string
  ciphertext: string
  iv: string
}

export function createSenders(deps: SendersDeps): Senders {
  const { db, secrets, origins } = deps
  const breakers = new Map<
    string,
    { reason: string; appId: string; provider: NotifyProvider; environment: NotifyEnvironment }
  >()
  const pausedUntil = new Map<string, number>()
  const entries = new Map<string, Promise<Entry>>()
  // The environments a credential is stored under, per app and provider, until it changes.
  const environments = new Map<string, NotifyEnvironment[]>()
  let pending = 0
  let waiters: (() => void)[] = []

  function storedEnvironments(appId: string, provider: NotifyProvider): NotifyEnvironment[] {
    const cacheKey = `${appId}|${provider}`
    let found = environments.get(cacheKey)
    if (!found) {
      found = (
        db
          .query('SELECT environment FROM notify_credentials WHERE app_id = ? AND provider = ?')
          .all(appId, provider) as {
          environment: NotifyEnvironment
        }[]
      ).map((row) => row.environment)
      environments.set(cacheKey, found)
    }
    return found
  }

  /** Picks the credential for a delivery: the install's own environment first, then `all`. Null when none is stored. */
  function resolve(job: DeliveryJob): Resolved | null {
    const stored = storedEnvironments(job.appId, job.provider)
    const host = job.provider === 'apns' ? (job.apnsEnvironment ?? 'production') : 'all'
    const credentialEnvironment: NotifyEnvironment | null =
      job.provider === 'fcm'
        ? stored.includes('all')
          ? 'all'
          : null
        : stored.includes(host as NotifyEnvironment)
          ? (host as NotifyEnvironment)
          : stored.includes('all')
            ? 'all'
            : null
    if (credentialEnvironment === null) return null
    return {
      key: `${job.appId}|${job.provider}|${credentialEnvironment}|${host}`,
      credentialEnvironment,
      hostEnvironment: host,
    }
  }

  function openBreaker(resolved: Resolved, job: DeliveryJob, reason: string) {
    if (breakers.has(resolved.key)) return
    breakers.set(resolved.key, {
      reason,
      appId: job.appId,
      provider: job.provider,
      environment: resolved.credentialEnvironment,
    })
    deps.log(`notifications: the ${job.provider} credential of ${job.appId} is refused (${reason}); its pushes wait`)
  }

  async function load(job: DeliveryJob, resolved: Resolved): Promise<Entry> {
    const row = db
      .query(
        'SELECT meta, ciphertext, iv FROM notify_credentials WHERE app_id = ? AND provider = ? AND environment = ?',
      )
      .get(job.appId, job.provider, resolved.credentialEnvironment) as CredentialRow | null
    if (!row) return { provider: 'unreadable' }
    const plain = await secrets.open(credentialAad(job.appId, job.provider), row)
    if (plain === null) return { provider: 'unreadable' }
    const log = deps.log
    if (job.provider === 'apns') {
      const meta = JSON.parse(row.meta) as { keyId: string; teamId: string; topic: string }
      const origin =
        resolved.hostEnvironment === 'sandbox' ? (origins.apnsSandboxOrigin ?? origins.apnsOrigin) : origins.apnsOrigin
      return {
        provider: 'apns',
        sender: await createApnsSender(
          { keyP8: plain, keyId: meta.keyId, teamId: meta.teamId, topic: meta.topic },
          { origin, ca: origins.ca, now: deps.now, log },
        ),
      }
    }
    return {
      provider: 'fcm',
      sender: await createFcmSender(JSON.parse(plain) as FcmAccount, {
        origin: origins.fcmOrigin,
        oauthUrl: origins.oauthUrl,
        ca: origins.ca,
        fetch: origins.fetch,
        now: deps.now,
        log,
      }),
    }
  }

  async function send(job: DeliveryJob): Promise<Answer> {
    const resolved = resolve(job)
    if (!resolved) return { job, outcome: { kind: 'undelivered', reason: 'no_credential' }, truncated: false }
    let entry = entries.get(resolved.key)
    if (!entry) {
      entry = load(job, resolved)
      entries.set(resolved.key, entry)
    }
    const found = await entry
    if (found.provider === 'unreadable') {
      openBreaker(resolved, job, 'credential_unreadable')
      return { job, outcome: { kind: 'breaker', reason: 'credential_unreadable' }, truncated: false }
    }
    if (found.provider === 'apns') {
      const built = buildApns(job.content, found.sender.topic, deps.now())
      if (!built) return { job, outcome: { kind: 'undelivered', reason: 'payload_too_large' }, truncated: false }
      const outcome = await found.sender.send({
        token: job.token,
        headers: built.headers,
        body: built.body,
        tries: job.tries,
      })
      return { job, outcome, truncated: built.truncated }
    }
    const built = buildFcm(job.content, { field: job.tokenKind === 'fid' ? 'fid' : 'token', value: job.token })
    if (!built) return { job, outcome: { kind: 'undelivered', reason: 'payload_too_large' }, truncated: false }
    const outcome = await found.sender.send({ body: built.body, tries: job.tries })
    return { job, outcome, truncated: built.truncated }
  }

  async function run(job: DeliveryJob): Promise<void> {
    let answer: Answer
    try {
      answer = await send(job)
    } catch (error) {
      // Only the error's name is logged: a message can carry a key or a token.
      deps.log(`notifications: a send failed (${error instanceof Error ? error.name : 'error'})`)
      answer = { job, outcome: { kind: 'retry', reason: 'internal', delayMs: HOLD_RECHECK_MS }, truncated: false }
    }
    const resolved = resolve(job)
    if (resolved) {
      const { outcome } = answer
      if (outcome.kind === 'breaker') openBreaker(resolved, job, outcome.reason)
      if (outcome.kind === 'retry' && outcome.pauseMs !== undefined) {
        pausedUntil.set(resolved.key, deps.now() + outcome.pauseMs)
      }
    }
    pending--
    deps.onAnswer(answer)
    if (pending === 0) {
      const done = waiters
      waiters = []
      for (const resolveWaiter of done) resolveWaiter()
    }
  }

  return {
    gate(job) {
      const resolved = resolve(job)
      if (!resolved) return { state: 'none' }
      const broken = breakers.get(resolved.key)
      if (broken) return { state: 'broken', reason: broken.reason }
      const until = pausedUntil.get(resolved.key)
      if (until !== undefined && deps.now() < until) return { state: 'paused', untilMs: until }
      return { state: 'ready' }
    },
    dispatch(job) {
      pending++
      void run(job)
    },
    get pending() {
      return pending
    },
    idle: () => (pending === 0 ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve))),
    credentialChanged(appId, provider) {
      environments.delete(`${appId}|${provider}`)
      const prefix = `${appId}|${provider}|`
      for (const key of [...breakers.keys()]) if (key.startsWith(prefix)) breakers.delete(key)
      for (const key of [...pausedUntil.keys()]) if (key.startsWith(prefix)) pausedUntil.delete(key)
      for (const [key, entry] of [...entries]) {
        if (!key.startsWith(prefix)) continue
        entries.delete(key)
        // A closed session is not reused; the next delivery opens one with the new credential.
        void entry.then((found) => (found.provider === 'unreadable' ? undefined : found.sender.close())).catch(() => {})
      }
      // What waited behind the breaker is sent at the next slice, not up to a minute later.
      db.query(
        `UPDATE notify_deliveries SET next_at = NULL
         WHERE status = 'queued' AND provider = ?2 AND message_id IN
           (SELECT id FROM notify_messages WHERE app_id = ?1)`,
      ).run(appId, provider)
    },
    breakerOf(appId, provider, environment) {
      for (const breaker of breakers.values()) {
        if (breaker.appId === appId && breaker.provider === provider && breaker.environment === environment) {
          return breaker.reason
        }
      }
      return null
    },
    async close() {
      const open = [...entries.values()]
      entries.clear()
      for (const entry of open) {
        const found = await entry.catch(() => null)
        if (found && found.provider !== 'unreadable') await found.sender.close()
      }
    },
  }
}

// ---- Writing answers --------------------------------------------------------------------------------------------

/** The statuses of a message's deliveries in the order that picks the message's own status. */
const STATUS_ORDER = `CASE status WHEN 'sent' THEN 0 WHEN 'sending' THEN 1 WHEN 'delivery_attempted' THEN 2
  WHEN 'queued' THEN 3 WHEN 'bounced' THEN 4 ELSE 5 END`

/**
 * Sets a message's status from its deliveries: the first of `sent`, `sending`, `delivery_attempted`, `queued`, `bounced`,
 * `undelivered`. When the message newly reaches `sent`, `undelivered` or `bounced`, the webhooks that want that event get
 * one, in the same transaction.
 */
export function refreshMessage(db: Database, messageId: string, at: string): void {
  const before = db.query('SELECT status FROM notify_messages WHERE id = ?').get(messageId) as { status: string } | null
  if (!before) return
  const after = db
    .query(
      `UPDATE notify_messages SET updated_at = ?2,
         status = COALESCE((SELECT status FROM notify_deliveries WHERE message_id = ?1 ORDER BY ${STATUS_ORDER} LIMIT 1), 'skipped')
       WHERE id = ?1 RETURNING app_id, run_id, workflow_key, channel, recipient, status`,
    )
    .get(messageId, at) as {
    app_id: string
    run_id: string | null
    workflow_key: string | null
    channel: string
    recipient: string
    status: string
  } | null
  const type = after && after.status !== before.status ? STATUS_EVENTS[after.status] : undefined
  if (!after || type === undefined) return
  recordEvent(
    db,
    type,
    after.app_id,
    () => ({
      kind: 'message',
      id: messageId,
      runId: after.run_id,
      workflow: after.workflow_key,
      channel: after.channel,
      recipient: after.recipient,
      status: after.status,
      reason:
        (
          db
            .query('SELECT reason FROM notify_deliveries WHERE message_id = ? AND status = ? LIMIT 1')
            .get(messageId, after.status) as { reason: string | null } | null
        )?.reason ?? null,
    }),
    at,
  )
}

/**
 * Writes what a provider answered: the delivery's status, the device token when it is dead, and the breaker's alert.
 * It runs inside the engine's transaction.
 */
export function writeAnswer(db: Database, answer: Answer, now: Date): void {
  const { job, outcome } = answer
  const at = now.toISOString()
  const set = (
    status: string,
    reason: string | null,
    extra: { providerId?: string | null; nextAt?: string | null; sentAt?: string } = {},
  ) =>
    db
      .query(
        `UPDATE notify_deliveries SET status = ?3, reason = ?4, provider_id = COALESCE(?5, provider_id), next_at = ?6,
           sent_at = COALESCE(?7, sent_at)
         WHERE message_id = ?1 AND install_id = ?2`,
      )
      .run(
        job.messageId,
        job.installId,
        status,
        reason,
        extra.providerId ?? null,
        extra.nextAt ?? null,
        extra.sentAt ?? null,
      )
  switch (outcome.kind) {
    case 'sent':
      set('sent', answer.truncated ? 'truncated' : null, { providerId: outcome.providerId, sentAt: at })
      break
    case 'bounced': {
      set('bounced', outcome.reason)
      // The token goes only if the install still has the one that was sent and, for a 410, did not register it after
      // Apple's `timestamp`.
      const since = outcome.answeredAtMs === undefined ? null : new Date(outcome.answeredAtMs).toISOString()
      db.query(
        `UPDATE notify_installs SET device_token = NULL, token_error = ?3
         WHERE install_id = ?1 AND device_token = ?2 AND (?4 IS NULL OR token_at IS NULL OR token_at <= ?4)`,
      ).run(job.installId, job.token, outcome.reason, since)
      break
    }
    case 'retry':
      set('delivery_attempted', outcome.reason, { nextAt: new Date(now.getTime() + outcome.delayMs).toISOString() })
      break
    case 'undelivered':
      set('undelivered', outcome.reason)
      break
    case 'breaker':
      // The delivery stays queued; the engine looks at it again when the breaker may have closed.
      set('queued', outcome.reason, { nextAt: new Date(now.getTime() + HOLD_RECHECK_MS).toISOString() })
      openBreakerItem(db, job.appId, job.provider, outcome.reason, now)
      break
  }
  refreshMessage(db, job.messageId, at)
}
