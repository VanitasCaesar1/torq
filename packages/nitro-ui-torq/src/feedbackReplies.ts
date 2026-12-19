import { REPLIES_EVERY_MS, REPLIES_TIMEOUT_MS, type FeedbackDeps } from './feedback'

// Replies from the team to this install's reports. Only the report's number, reply token, state, how many replies the
// user has seen and when the app last asked are stored on the device. The replies themselves are read from the server
// and held in memory until the app closes. Like the rest of feedback this is apart from the update logic and catches
// every error.

export interface FeedbackMessage {
  from: 'team' | 'you'
  body: string
  /** ISO 8601 time. */
  at: string
}

export interface FeedbackThread {
  /** The report's number in the console. */
  number: number
  state: 'open' | 'acknowledged' | 'resolved'
  /** The user's own message first, then the team's replies, oldest first. */
  messages: FeedbackMessage[]
  /** Team replies the user has not seen: see `markSeen`. */
  unread: number
}

export interface FeedbackReplies {
  /** Newest report first. Only reports whose replies the app has read in this run. */
  threads: FeedbackThread[]
  /** The sum of the threads' unread replies. */
  unread: number
}

export interface FeedbackRepliesStore {
  subscribe(listener: () => void): () => void
  /** The same object until something changes, as `useSyncExternalStore` needs. */
  getSnapshot(): FeedbackReplies
  /**
   * Reads the replies of every sent report the server still knows. Runs one at a time, and at most once in
   * `minIntervalMs` (default 0: always). Never rejects.
   */
  refresh(options?: { minIntervalMs?: number }): Promise<void>
  /** At launch: only the reports that are not resolved and whose replies were last read over an hour ago. */
  refreshDue(): Promise<void>
  /** The user has read this thread: its replies stop counting as unread, now and after a restart. */
  markSeen(number: number): void
}

interface Sent {
  number: number
  replyToken: string
  state: string
  seen: number
  checkedAt: number
}

function readSent(deps: FeedbackDeps): Sent[] {
  try {
    const list: unknown = JSON.parse(deps.native.getSentFeedback())
    if (!Array.isArray(list)) return []
    return list.filter(
      (item): item is Sent =>
        Number.isInteger(item?.number) &&
        typeof item.replyToken === 'string' &&
        typeof item.state === 'string' &&
        Number.isInteger(item.seen) &&
        typeof item.checkedAt === 'number',
    )
  } catch {
    return []
  }
}

const STATES = ['open', 'acknowledged', 'resolved']

function parseThread(answer: any, seen: number): FeedbackThread | null {
  if (!Number.isInteger(answer?.number) || !STATES.includes(answer.state) || !Array.isArray(answer.messages))
    return null
  const messages: FeedbackMessage[] = answer.messages.filter(
    (message: any): message is FeedbackMessage =>
      (message?.from === 'team' || message?.from === 'you') &&
      typeof message.body === 'string' &&
      typeof message.at === 'string',
  )
  const team = messages.filter((message) => message.from === 'team').length
  return { number: answer.number, state: answer.state, messages, unread: Math.max(team - seen, 0) }
}

const teamCount = (thread: FeedbackThread) => thread.messages.filter((message) => message.from === 'team').length

export function createFeedbackRepliesStore(deps: FeedbackDeps): FeedbackRepliesStore {
  const listeners = new Set<() => void>()
  const now = () => (deps.now ?? Date.now)()
  let threads: FeedbackThread[] = []
  let snapshot: FeedbackReplies = { threads, unread: 0 }
  let chain: Promise<unknown> = Promise.resolve()
  let lastRefresh: number | null = null

  function publish(next: FeedbackThread[]): void {
    threads = next
    snapshot = { threads, unread: threads.reduce((sum, thread) => sum + thread.unread, 0) }
    for (const listener of [...listeners]) listener()
  }

  function put(thread: FeedbackThread): void {
    // Newest report first: a higher number is a newer report.
    publish([...threads.filter((item) => item.number !== thread.number), thread].sort((a, b) => b.number - a.number))
  }

  async function read(server: string, entry: Sent): Promise<'ok' | 'gone' | 'stop'> {
    await deps.afterFirstRunWindow?.()
    const set: (callback: () => void, ms: number) => unknown = deps.setTimeout ?? globalThis.setTimeout
    const clear: (handle: any) => void = deps.clearTimeout ?? globalThis.clearTimeout
    const controller = new AbortController()
    const timer = set(() => controller.abort(), REPLIES_TIMEOUT_MS)
    try {
      const response = await deps.fetch(`${server}/v1/feedback/replies`, {
        method: 'GET',
        headers: { 'x-torq-reply': entry.replyToken },
        signal: controller.signal,
      })
      if (response.status === 404) return 'gone'
      if (!response.ok) return 'stop'
      const thread = parseThread(await response.json(), entry.seen)
      if (thread === null) return 'stop'
      deps.native.recordFeedbackReplies(entry.replyToken, thread.state, entry.seen, now())
      put(thread)
      return 'ok'
    } catch {
      return 'stop'
    } finally {
      clear(timer)
    }
  }

  async function run(due: boolean): Promise<void> {
    try {
      const config = JSON.parse(deps.native.getState())?.config
      if (typeof config?.server !== 'string' || config.server === '') return
      const server = config.server.replace(/\/+$/, '')
      const time = now()
      // Newest first, so a 429 or an outage costs the oldest reports their refresh, not the latest.
      for (const entry of readSent(deps).reverse()) {
        if (entry.state === 'gone') continue
        // A clock set back counts as due.
        if (
          due &&
          (entry.state === 'resolved' ||
            (entry.checkedAt > 0 && entry.checkedAt <= time && time - entry.checkedAt < REPLIES_EVERY_MS))
        ) {
          continue
        }
        const outcome = await read(server, entry)
        if (outcome === 'stop') break
        if (outcome === 'gone') {
          deps.native.recordFeedbackReplies(entry.replyToken, 'gone', entry.seen, time)
          publish(threads.filter((thread) => thread.number !== entry.number))
        }
      }
    } catch {
      // Replies are optional.
    }
  }

  function queue(due: boolean, minIntervalMs = 0): Promise<void> {
    const task = chain.then(
      () => {
        if (
          minIntervalMs > 0 &&
          lastRefresh !== null &&
          now() - lastRefresh >= 0 &&
          now() - lastRefresh < minIntervalMs
        )
          return
        // A launch's quiet check does not count: the feedback screen still reads when it opens.
        if (!due) lastRefresh = now()
        return run(due)
      },
      () => undefined,
    )
    chain = task
    return task
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    refresh: (options) => queue(false, options?.minIntervalMs),
    refreshDue: () => queue(true),
    markSeen(number) {
      try {
        const thread = threads.find((item) => item.number === number)
        const entry = readSent(deps).find((item) => item.number === number)
        if (thread === undefined || entry === undefined) return
        const seen = teamCount(thread)
        deps.native.recordFeedbackReplies(entry.replyToken, thread.state, seen, entry.checkedAt)
        if (thread.unread > 0) put({ ...thread, unread: 0 })
      } catch {
        // The thread stays unread.
      }
    },
  }
}
