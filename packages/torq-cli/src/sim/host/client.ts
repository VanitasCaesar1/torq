// The CLI's side of the gate's API (docs/designs/sim-host.md, "The gate's API" and "The live connection"). The token
// goes in a header and no `Origin` is sent. Names the gate gives for files go onto this machine's disk, so only the
// names that evidence can have are taken.
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CliError, HttpError } from '../../errors'
import { SHOT_NAMES, type ReportInput, type SessionReportInput } from '../report/data'
import type { SimResult } from '../types'
import { SESSION_ID } from './hosts'
import {
  endedSession,
  LIMITS,
  parseAgentAccess,
  PROTOCOL,
  ProtocolError,
  simResult,
  tapeMark,
  type AgentAccess,
  type ErrorBody,
  type EvidenceFile,
  type Link,
  type LinkOrder,
  type HostInfo,
  type LiveMessage,
  type Mark,
  type OffReason,
  type Session,
  type Started,
  type StartOrder,
} from './protocol'

/** A request that is not a file. */
const REQUEST_MS = 30_000
/** How long a lost host is tried before the command gives up. The session goes on. */
export const LOST_MS = 5 * 60_000
/** How often the live connection is tried while nothing comes. */
const BEAT_MS = 30_000
const RETRY_MS = [1000, 2000, 4000, 5000]
/** A download that gets no byte for this long is given up. */
const IDLE_MS = 60_000
/** The most a file of the evidence may be, by its kind. The size the host lists is a stranger's too. */
const FILE_BYTES: [RegExp, number][] = [
  [/\.png$/, LIMITS.shotBytes],
  // The gate counts its letters, which have 3 bytes at most.
  [/crash\.txt$/, LIMITS.crashBytes * 3 + 1024],
  [/\.(log|jsonl)$/, LIMITS.logBytes + 1024],
  // A recording begins a new file at 100 MB.
  [/\.mp4$/, 200 * 1024 * 1024],
  [/./, 60 * 1024 * 1024],
]

/** The gate's refusal. */
export class HostError extends HttpError {
  constructor(
    status: number,
    code: string | null,
    message: string,
    /** For `busy`: when the other session ends at the latest. */
    readonly freeAt: string | null = null,
    /** For `no_sim`. */
    readonly reason: OffReason | null = null,
  ) {
    super(status, code, message, message)
    this.name = 'HostError'
  }
}

/** A session, or a list or an action of one. A file of it may be missing when the session is there. */
const OF_SESSION = /^\/v1\/sessions\/([0-9A-Za-z]{4,16})(\/(agent|links|files))?(\?.*)?$/

/** A file that is longer than evidence can be. */
class OversizeError extends CliError {}

/** False for a failure that asking the host again would not cure. */
export const mayPass = (error: unknown): boolean =>
  !(error instanceof OversizeError) &&
  !(error instanceof HostError && (error.status < 500 || error.code === 'no_sim' || error.code === 'disk_full'))

export interface Live {
  /** Settles when the connection is closed, by either side. */
  closed: Promise<void>
  close(): void
}

export class HostClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let response: Response
    try {
      response = await this.doFetch(`${this.url}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${this.token}`, ...(init.headers as Record<string, string>) },
        // A redirect would take the token somewhere else.
        redirect: 'error',
      })
    } catch (error) {
      throw new CliError(
        `could not reach the host at ${this.url}: ${error instanceof Error ? error.message : error}\nCheck the address, and that \`docker compose up -d\` ran on the server`,
      )
    }
    if (response.ok) return response
    const body = (await response.json().catch(() => null)) as Partial<ErrorBody> | null
    const error = body?.error
    const said = typeof error?.message === 'string' ? error.message.slice(0, 500) : `the host said ${response.status}`
    const missing = response.status === 404 && error?.code === 'not_found' ? OF_SESSION.exec(path)?.[1] : undefined
    const message =
      response.status === 401
        ? 'the host does not take this token: it ended or was revoked. `torq sim-host add` saves a new one'
        : missing !== undefined
          ? `the host has no session "${missing}", or it is another token's. \`torq sim list\` shows the open ones`
          : said
    throw new HostError(response.status, error?.code ?? null, message, error?.freeAt ?? null, error?.reason ?? null)
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(path, { signal: AbortSignal.timeout(REQUEST_MS), ...init })
    return (await response.json().catch(() => {
      throw new CliError(`the host at ${this.url} gave no answer Torq can read. Is it a sim host?`)
    })) as T
  }

  /** Refuses a host that speaks another protocol, and says which side to update. */
  async health(): Promise<{ protocol: number; version: string }> {
    const health = await this.json<{ protocol: number; version: string }>('/v1/health')
    if (health.protocol === PROTOCOL) return health
    throw new CliError(
      health.protocol > PROTOCOL
        ? `the host speaks protocol ${health.protocol} and this torq ${PROTOCOL}. Update torq-cli on this machine`
        : health.protocol < PROTOCOL
          ? `the host speaks protocol ${health.protocol} and this torq ${PROTOCOL}. Update the host: fetch its .env first (\`mkdir -p .torq/sim-host && scp user@server:torq-sim/.env .torq/sim-host/.env\`), run \`torq sim-host init\` again, copy the folder, then \`docker compose up -d\``
          : `${this.url} is not a sim host`,
    )
  }

  host(): Promise<HostInfo> {
    return this.json('/v1/host')
  }

  /** True when this token stored the file before. */
  async hasFile(sha256: string): Promise<boolean> {
    try {
      await this.request(`/v1/files/${sha256}`, { method: 'HEAD', signal: AbortSignal.timeout(REQUEST_MS) })
      return true
    } catch (error) {
      if (error instanceof HostError && error.status === 404) return false
      throw error
    }
  }

  /** A file on disk is read as it is sent. */
  async putFile(sha256: string, body: Blob | Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<void> {
    await this.request(`/v1/files/${sha256}`, { method: 'PUT', body, signal })
  }

  async start(order: StartOrder): Promise<Started> {
    const started = await this.json<Started>('/v1/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(order),
    })
    // The id goes into addresses and onto this machine's disk.
    if (!SESSION_ID.test(started.session?.id)) throw new CliError('the host gave a session without a usable name')
    return started
  }

  sessions(): Promise<Session[]> {
    return this.json('/v1/sessions')
  }

  session(id: string): Promise<Session> {
    return this.json(`/v1/sessions/${id}`)
  }

  /** A token for the session's agent-device routes. */
  async agent(id: string): Promise<AgentAccess> {
    const answer = await this.json<unknown>(`/v1/sessions/${id}/agent`, { method: 'POST' })
    try {
      const access = parseAgentAccess(answer)
      if (access.session === `torq-${id}`) return access
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
    }
    throw new CliError(`the host at ${this.url} gave no answer Torq can read. Is it a sim host?`)
  }

  /**
   * Ends a session. With a `person` token only, `evidence` also deletes what it left, and `force` ends one that a person
   * drives.
   */
  async end(id: string, options: { evidence?: boolean; force?: boolean } = {}): Promise<void> {
    const query = (['evidence', 'force'] as const).filter((key) => options[key] === true).map((key) => `${key}=1`)
    await this.request(`/v1/sessions/${id}${query.length === 0 ? '' : `?${query.join('&')}`}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(REQUEST_MS),
    })
  }

  /** Makes a link to the live page. It leads to this host and this session, whatever the host says. */
  async link(id: string, order: LinkOrder): Promise<string> {
    const { url } = await this.json<Link>(`/v1/sessions/${id}/links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(order),
    })
    const secret = typeof url === 'string' ? /#([wp]\.[A-Za-z0-9_-]{43})$/.exec(url)?.[1] : undefined
    if (secret === undefined || !secret.startsWith(order.kind))
      throw new CliError(`the host at ${this.url} gave no link Torq can read`)
    return `${this.url}/s/${id}#${secret}`
  }

  /** Ends the session's links that watch, and the pages that were opened with them. */
  async unlink(id: string): Promise<void> {
    await this.request(`/v1/sessions/${id}/links`, { method: 'DELETE', signal: AbortSignal.timeout(REQUEST_MS) })
  }

  files(id: string): Promise<EvidenceFile[]> {
    return this.json(`/v1/sessions/${id}/files`)
  }

  /**
   * Writes one file of the evidence to `path`, whole or not at all, readable by its owner only. A log grows while its
   * session is open, so it stops at the listed size; any other file that is longer than listed is refused.
   */
  async download(id: string, { name, size }: EvidenceFile, path: string, idleMs = IDLE_MS): Promise<void> {
    const cap = (FILE_BYTES.find(([kind]) => kind.test(name)) as [RegExp, number])[1]
    const limit = size >= 0 && size < cap ? size : cap
    const grows = limit < cap && /\.(log|jsonl)$/.test(name)
    const stop = new AbortController()
    const idle = setTimeout(() => stop.abort(new CliError(`the host stopped sending ${name}`)), idleMs)
    const part = `${path}.part`
    try {
      const response = await this.request(`/v1/sessions/${id}/files/${name}`, { signal: stop.signal })
      await mkdir(dirname(path), { recursive: true })
      await rm(part, { force: true })
      const file = await open(part, 'wx', 0o600)
      try {
        let room = limit
        for await (const chunk of response.body ?? []) {
          idle.refresh()
          if (chunk.length > room && !grows) throw new OversizeError(`the host sends more of ${name} than it may`)
          await file.writeFile(chunk.subarray(0, room))
          room -= Math.min(chunk.length, room)
          if (room === 0 && grows) break
        }
      } finally {
        await file.close()
      }
      await rename(part, path)
    } finally {
      clearTimeout(idle)
      stop.abort()
      await rm(part, { force: true })
    }
  }

  /** The live connection without pictures. */
  live(id: string, on: (message: LiveMessage) => void): Live {
    const address = `${this.url.replace(/^http/, 'ws')}/v1/sessions/${id}/live?pictures=0`
    // Bun takes headers here; the standard type does not know them.
    const socket = new WebSocket(address, { headers: { authorization: `Bearer ${this.token}` } } as never)
    const closed = new Promise<void>((done) => {
      socket.addEventListener('close', () => done())
      // A refused upgrade may give an error and no close.
      socket.addEventListener('error', () => done())
    })
    // A network that goes away closes nothing. The gate answers a ping, so two without an answer end the connection.
    let answered = true
    socket.addEventListener('pong' as never, () => (answered = true))
    const beat = setInterval(() => {
      if (!answered) return socket.terminate()
      if (socket.readyState !== WebSocket.OPEN) return
      answered = false
      socket.ping()
    }, BEAT_MS)
    void closed.then(() => clearInterval(beat))
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return
      try {
        on(JSON.parse(data) as LiveMessage)
      } catch {
        // Not a message of the gate's.
      }
    })
    return { closed, close: () => socket.close() }
  }
}

/** A session that has its result, or was asked for none, and stays open. Or one that has ended. */
const over = (session: Session): boolean =>
  session.state === 'ended' || (session.state === 'open' && (session.result !== null || session.kind === 'open'))

export interface AwayOptions {
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** Opens the way to the host again, for an SSH host whose tunnel ended. */
  ensure: () => Promise<void>
  signal?: AbortSignal
}

export interface FollowOptions extends AwayOptions {
  onMark: (mark: Mark) => void
  signal: AbortSignal
}

/** Settles when the signal fires. */
export const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((done) => {
    if (signal.aborted) done()
    else signal.addEventListener('abort', () => done(), { once: true })
  })

/** Waits before a host that is away is asked again, longer each time, and opens the way to it again. */
async function pause(retry: number, { sleep, ensure, signal }: AwayOptions): Promise<void> {
  await ensure().catch(() => undefined)
  const slept = sleep(RETRY_MS[Math.min(retry, RETRY_MS.length - 1)] as number)
  await (signal === undefined ? slept : Promise.race([slept, aborted(signal)]))
  signal?.throwIfAborted()
}

/** Runs `run`, and again while the host is away, for as long as `follow` waits for it. */
export async function whileAway<T>(run: () => Promise<T>, options: AwayOptions): Promise<T> {
  const since = options.now()
  for (let retry = 0; ; retry++) {
    try {
      return await run()
    } catch (error) {
      if (!mayPass(error) || options.now() - since >= LOST_MS) throw error
    }
    await pause(retry, options)
  }
}

/**
 * Watches a session until it has its result or has ended, connecting again when the connection drops. Each mark of the
 * tape is told once.
 */
export async function follow(client: HostClient, id: string, options: FollowOptions): Promise<Session> {
  const { onMark, now, signal } = options
  let seen = 0
  let heard = now()
  let retry = 0
  const mark = (item: Mark) => {
    if (item.n <= seen) return
    seen = item.n
    onMark(item)
  }
  for (;;) {
    let last: Session | null = null
    let done: () => void = () => {}
    const finished = new Promise<void>((resolve) => (done = resolve))
    const live = client.live(id, (message) => {
      heard = now()
      retry = 0
      if (message.t === 'hello') message.marks.forEach(mark)
      if (message.t === 'mark') mark(message.mark)
      if (message.t === 'hello' || message.t === 'session') {
        last = message.session
        if (over(message.session)) done()
      }
    })
    await Promise.race([live.closed, finished, aborted(signal)])
    live.close()
    signal.throwIfAborted()
    // TypeScript does not see that the handler set it.
    const told = last as Session | null
    // A sim that boots says nothing for minutes. The host was there until the connection ended.
    if (told !== null) heard = now()
    // The name is the one that was asked for: it goes into addresses, onto the disk and into what is printed.
    if (told !== null && over(told)) return { ...told, id }

    try {
      const session = await client.session(id)
      heard = now()
      if (over(session)) return { ...session, id }
    } catch (error) {
      // The gate answered and refused: asking again would not help.
      if (!mayPass(error)) throw error
      if (now() - heard >= LOST_MS)
        throw new CliError(
          `lost the host. The session ${id} goes on; \`torq sim files\` downloads its evidence, \`torq sim stop\` ends it`,
        )
    }
    await pause(retry++, options)
  }
}

// ---- Evidence -----------------------------------------------------------------------------------------------------

const CHECK_FILE =
  /^(result\.json|report\.html|summary\.md|crash\.txt|app\.log|video(-\d+)?\.mp4|shots\/([a-z-]+)\.png)$/
const SESSION_FILE = /^(session\.json|tape\.jsonl|app\.log|crash\.txt)$/

const takes = (name: string): boolean => {
  const match = CHECK_FILE.exec(name)
  return match !== null && (match[3] === undefined || SHOT_NAMES.includes(match[3]))
}

/** Where a file of the gate's goes in the folder of a check, or null when it is not one of the check's. */
export function checkFileName(name: string): string | null {
  const local = name.replace(/^check\//, '')
  return takes(local) ? local : null
}

/** Where `torq sim files` puts a file: under the same name. Null for a name that no evidence has. */
export function evidenceFileName(name: string): string | null {
  const local = name.replace(/^(check|session)\//, '')
  return SESSION_FILE.test(name) || takes(local) ? name : null
}

/**
 * Downloads the files that `place` gives a name for into `out`. Returns them as the host listed them, under those
 * names. `written` gets each as it arrives, for a caller that goes on after a download failed.
 */
export async function downloadEvidence(
  client: HostClient,
  id: string,
  out: string,
  place: (name: string) => string | null,
  log: (line: string) => void,
  attempt: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
  written: EvidenceFile[] = [],
): Promise<EvidenceFile[]> {
  for (const file of await attempt(() => client.files(id))) {
    const local = place(file.name)
    if (local === null) continue
    await attempt(() => client.download(id, file, join(out, local)))
    written.push({ ...file, name: local })
  }
  if (written.length === 0) log('The host has no evidence of this session')
  return written
}

/** A report that a host made is a page of a stranger's, so it is never saved: this machine makes its own. */
export const isReport = (name: string): boolean => /(^|\/)(report\.html|summary\.md)$/.test(name)

/** The session's result, read as a stranger's. */
export function sessionResult(session: Session): SimResult {
  try {
    const result = simResult({ ...session.result, session: null }, 'result')
    return { ...result, session: { host: session.host, id: session.id, watchUrl: null } }
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error
    throw new CliError(`the host gave a result Torq can not read: ${error.message}`)
  }
}

/**
 * What this machine's own report of a whole session shows, from the files `torq sim files` wrote into `out`. Null for a
 * session that goes on, or one whose words Torq can't read.
 */
export async function sessionEvidence(
  session: Session,
  result: SimResult | null,
  out: string,
  downloaded: EvidenceFile[],
): Promise<SessionReportInput | null> {
  if (session.state !== 'ended') return null
  let ended: Omit<Session, 'result'>
  try {
    const words: Partial<Session> = { ...session }
    delete words.result
    ended = endedSession(words, '')
  } catch (error) {
    if (error instanceof ProtocolError) return null
    throw error
  }
  const text = (name: string) => readFile(join(out, name), 'utf8').catch(() => null)
  const [tape, crash, log] = await Promise.all([text('tape.jsonl'), text('crash.txt'), text('app.log')])
  return {
    session: { ...ended, result },
    marks: (tape ?? '').split('\n').flatMap((line) => {
      try {
        return [tapeMark(JSON.parse(line), '')]
      } catch {
        return []
      }
    }),
    videos: downloaded.flatMap(({ name, startedAt, seconds }) => {
      const at = Date.parse(String(startedAt))
      const since = at - Date.parse(ended.createdAt)
      const sound = name.endsWith('.mp4') && inRange(since, LONGEST_MS) && inRange(seconds, LONGEST_MS / 1000)
      return sound ? [{ name, startedAt: at, seconds }] : []
    }),
    crash: crash?.replace(/\n$/, '') ?? null,
    log: log?.trimEnd().split('\n').slice(-400) ?? [],
  }
}

/** A number a host says about a video. It is a stranger's. */
const inRange = (value: unknown, max: number): value is number =>
  typeof value === 'number' && value >= 0 && value <= max

/** Ten hours, which no session reaches. */
const LONGEST_MS = 36_000_000

/**
 * What a report of a host's check shows beside its result, from the files here: the screenshots and videos in `check`,
 * and the log and the crash record in `beside`. `downloaded` is what was written this time. `result.files` is made
 * anew, and names only what is on the disk.
 */
export async function hostEvidence(
  result: SimResult,
  check: string,
  beside: string,
  downloaded: EvidenceFile[],
): Promise<Omit<ReportInput, 'result'>> {
  const shots = SHOT_NAMES.map((name) => `shots/${name}.png`).filter((file) => existsSync(join(check, file)))
  const clips = downloaded.flatMap((file) => {
    const name = file.name.replace(/^check\//, '')
    return /^video(-\d{1,3})?\.mp4$/.test(name) ? [{ ...file, name }] : []
  })
  const log = existsSync(join(check, 'app.log')) ? ['app.log'] : []
  result.files = [...shots, ...clips.map((clip) => clip.name), ...log, 'result.json']
  // A video whose moment is unknown would stand at a wrong one on the timeline.
  const videos = clips.flatMap(({ name, offsetMs, seconds }) =>
    inRange(offsetMs, LONGEST_MS) && inRange(seconds, LONGEST_MS / 1000) ? [{ name, offsetMs, seconds }] : [],
  )
  const text = (name: string) => readFile(join(beside, name), 'utf8').catch(() => null)
  const [crash, lines] = await Promise.all([text('crash.txt'), text('app.log')])
  return {
    videos: videos.sort((a, b) => a.offsetMs - b.offsetMs),
    crash: crash?.replace(/\n$/, '') ?? null,
    // The last lines, as many as the gate's own report shows.
    log: lines?.trimEnd().split('\n').slice(-400) ?? [],
  }
}
