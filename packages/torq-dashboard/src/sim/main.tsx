// The live page of a sim host (docs/designs/sim-host.md, "The live page").
import { Camera, CircleCheck, Play, Share2, Square, TriangleAlert, Undo2 } from 'lucide-react'
import { StrictMode, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Icon } from '@/components/icon'
import { Logo } from '@/components/logo'
import { Button } from '@/components/ui/button'
import { useMedia } from '@/lib/platform'
import { applyTheme, readPref } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { Link, LiveMessage, PageMessage, PROTOCOL } from '../../../torq-cli/src/sim/host/protocol'
import { Alone } from './alone'
import { copy, SHORT, SHOTS } from './copy'
import { Controls, Driver } from './driver'
import { Facts, headlineOf, toneOf } from './facts'
import { useGuard } from './guard'
import { EVERY_MS, openMemory } from './memory'
import { endedForIdleness } from './model'
import { Sheet } from './sheet'
import { ATTEMPT_MS, openSocket, RETRY_MS, type LiveSocket, type Socketish } from './socket'
import { openView, Stage } from './stage'
import { drives, phaseOf, reduce, START, type State } from './state'
import { Tape } from './tape'
import './sim.css'

const VERSION = 1 satisfies typeof PROTOCOL
const TICK_MS = 1000
const NOTE_MS = 4000
/** How long a stop can be taken back. */
const STOP_MS = 5000
/** A clock that jumps by more than this slept, and the connection with it. */
const ASLEEP_MS = 10_000

const session = /^\/s\/([0-9a-z]{4})\/?$/.exec(location.pathname)?.[1] ?? null
/** Read once, and taken out of the address at once: whoever sees the address bar gets no link. */
const secret = location.hash.slice(1)
if (secret !== '') history.replaceState(null, '', location.pathname)
const api = `/v1/sessions/${session}`
const decodes = typeof VideoDecoder === 'function'

// A new link opened in this tab changes only the hash, which loads nothing by itself.
window.addEventListener('hashchange', () => location.reload())

type Entered = 'ok' | 'full' | 'again'

/**
 * Spends the link's secret for this browser's cookie. 200 and 401 are final (a link that was used may have left its
 * cookie here); anything else is asked again.
 */
let entering: Promise<Entered> | null = null
const enter = (): Promise<Entered> =>
  (entering ??= (async (): Promise<Entered> => {
    if (secret === '') return 'ok'
    const answer = await fetch('/v1/enter', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session, secret }),
      signal: AbortSignal.timeout(ATTEMPT_MS),
    })
    if (answer.status === 409) return 'full'
    return answer.status === 200 || answer.status === 401 ? 'ok' : 'again'
  })()
    .catch((): Entered => 'again')
    .then((entered) => {
      if (entered === 'again') entering = null
      return entered
    }))

function useSim() {
  const [state, dispatch] = useReducer(reduce, START)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [undecodable, setUndecodable] = useState(!decodes)
  const [attempt, setAttempt] = useState(0)
  const socket = useRef<LiveSocket | null>(null)
  const latest = useRef(state)
  latest.current = state
  const memory = useMemo(openMemory, [])
  const failed = useRef(false)
  /** When a connection that slept was last known to be good. */
  const since = useRef<number | null>(null)
  const view = useMemo(
    () =>
      openView({
        sized: (width, height) => setSize({ width, height }),
        cannot: () => {
          failed.current = true
          setUndecodable(true)
        },
        again: () => socket.current?.drop(),
      }),
    [],
  )

  const elapsed = useCallback((): number => {
    const { session: known, skew } = latest.current
    return known === null ? 0 : Math.max(0, Date.now() + skew - Date.parse(known.createdAt))
  }, [])

  useEffect(() => {
    if (session === null) return dispatch({ type: 'link-ended' })
    let stopped = false
    const start = async (): Promise<void> => {
      for (let tries = 0; ; tries++) {
        const entered = await enter()
        if (stopped) return
        if (entered === 'full') return dispatch({ type: 'full' })
        if (entered === 'ok') break
        dispatch({ type: 'closed', code: 1006, reason: '', at: Date.now() })
        await new Promise((run) => setTimeout(run, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]))
        if (stopped) return
      }
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
      socket.current = openSocket({
        make() {
          const pictures = decodes && !failed.current ? '' : '&pictures=0'
          const url = `${scheme}://${location.host}${api}/live?v=${VERSION}${pictures}`
          return new WebSocket(url) as unknown as Socketish
        },
        text(data) {
          const message = JSON.parse(data) as LiveMessage
          if (message.t === 'touch') return view.ring(message.x, message.y, message.by)
          dispatch({ type: 'message', message, at: Date.now() })
          if (message.t === 'control') socket.current?.drives(message.you)
          if (message.t === 'hello') socket.current?.drives(message.control.you)
          // The gate closes after the last message of a session, and there is nothing to connect to again.
          if ((message.t === 'hello' || message.t === 'session') && message.session.state === 'ended')
            socket.current?.stop()
          if (message.t === 'mark') requestAnimationFrame(() => memory.keep(message.mark.at, view.canvas))
        },
        binary: view.feed,
        closed(code, reason) {
          dispatch({ type: 'closed', code, reason, at: since.current ?? Date.now() })
          since.current = null
        },
      })
    }
    void start()
    const offline = (): void => socket.current?.drop()
    const online = (): void => socket.current?.retry()
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    // A computer that slept still has a connection that says it is open. Only the clock shows it, once the page is seen.
    let seen = Date.now()
    const awake = (): void => {
      if (document.visibilityState !== 'visible') return
      const at = Date.now()
      if (at - seen > ASLEEP_MS) {
        since.current = seen
        socket.current?.drop()
        since.current = null
      }
      seen = at
    }
    const clock = setInterval(awake, TICK_MS)
    document.addEventListener('visibilitychange', awake)
    return () => {
      stopped = true
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
      clearInterval(clock)
      document.removeEventListener('visibilitychange', awake)
      socket.current?.stop()
      socket.current = null
    }
  }, [view, memory, attempt])

  const live = state.link === 'live' && state.session !== null && state.session.state !== 'ended'
  useEffect(() => {
    view.poll(live && undecodable && state.session?.state !== 'starting' ? `${api}/picture` : null)
  }, [view, live, undecodable, state.session?.state])

  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => memory.keep(elapsed(), view.canvas), EVERY_MS)
    return () => clearInterval(timer)
  }, [live, memory, view, elapsed])

  // The check's screenshots stand for the time before this page connected.
  const { marks, shots } = state
  useEffect(() => {
    for (const [name, title] of Object.entries(SHOTS)) {
      const mark = marks.find((one) => one.kind === 'shot' && one.text === title)
      if (mark !== undefined || shots.includes(name))
        memory.load(mark?.at ?? 0, `${api}/shots/${name}`, () => undefined)
    }
  }, [memory, marks, shots])

  const send = useCallback((message: PageMessage) => socket.current?.send(message), [])
  const retry = useCallback(() => {
    dispatch({ type: 'retry' })
    if (socket.current === null) setAttempt((count) => count + 1)
    else socket.current.retry()
  }, [])
  /** A full host is asked again with a new connection. */
  const again = useCallback(() => {
    entering = null
    dispatch({ type: 'retry' })
    setAttempt((count) => count + 1)
  }, [])

  return { state, dispatch, size, undecodable, view, memory, send, retry, again, elapsed }
}

/** Renders once a second, for the clock. */
function useTick(): void {
  const [, set] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => set((count) => count + 1), TICK_MS)
    return () => clearInterval(timer)
  }, [])
}

/** A phone's keyboard covers the page without making it smaller (iOS), so the page takes the room that is left. */
function useKeyboardRoom(): void {
  useEffect(() => {
    const seen = window.visualViewport
    if (seen === null) return
    const root = document.documentElement
    const fit = (): void => {
      const typing = document.activeElement?.classList.contains('sim-typing') === true
      const up = typing && seen.scale < 1.05 && window.innerHeight - seen.height > 120
      root.toggleAttribute('data-keyboard', up)
      if (up) {
        root.style.setProperty('--seen-height', `${seen.height}px`)
        root.style.setProperty('--seen-top', `${seen.offsetTop}px`)
      } else {
        root.style.removeProperty('--seen-height')
        root.style.removeProperty('--seen-top')
      }
    }
    seen.addEventListener('resize', fit)
    seen.addEventListener('scroll', fit)
    document.addEventListener('focusout', fit)
    return () => {
      seen.removeEventListener('resize', fit)
      seen.removeEventListener('scroll', fit)
      document.removeEventListener('focusout', fit)
    }
  }, [])
}

async function ask(path: string, method: string, body?: unknown, keepalive = false): Promise<Response> {
  const answer = await fetch(`${api}${path}`, {
    method,
    keepalive,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!answer.ok) throw new Error(((await answer.json()) as { error: { message: string } }).error.message)
  return answer
}

function sayOf(
  { may, session: known, control, drove, marks }: State,
  phase: ReturnType<typeof phaseOf>,
): string | null {
  const { say } = copy
  if (phase === 'connecting') return null
  if (phase === 'lost') return say.lost
  if (phase === 'starting') return known?.kind === 'open' ? say.startingOpen : say.startingCheck
  if (phase === 'checking') return say.checking
  if (may === 'watch') return say.watcher
  if (phase === 'you') return say.you
  if (phase === 'stopping') return say.stopping
  if (control.by === 'person') return say.other
  if (phase === 'nobody' && drove && endedForIdleness(marks)) return say.idle
  if (known?.result?.result === 'rolled_back') return say.back
  return phase === 'nobody' ? say.nobody : null
}

function App() {
  const { state, dispatch, size, undecodable, view, memory, send, retry, again, elapsed } = useSim()
  const [sheet, setSheet] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const narrow = useMedia('(max-width: 860px)')
  const [stopping, setStopping] = useState(false)
  const freshStop = useGuard(stopping)
  useKeyboardRoom()
  useTick()
  // An ended page shows the pictures as they load.
  const [, setPictures] = useState(0)
  useEffect(() => memory.subscribe(() => setPictures((count) => count + 1)), [memory])

  const known = state.session
  const phase = phaseOf(state)
  const driving = drives(state)
  const now = elapsed()

  const over = known?.state === 'ended'
  // A page that will not connect again says so in the browser's tab too.
  const gone = {
    'link-ended': copy.linkEnded.title,
    full: copy.full.title,
    tabs: copy.full.tabs,
    old: copy.old.title,
  }[state.link as 'link-ended']
  const title = gone ?? (known === null ? copy.liveSim : `${copy.title[phase]} · ${known.app.name}`)
  useEffect(() => {
    document.title = over ? `${copy.ended.title} · ${known.app.name}` : title
  }, [title, over, known?.app.name])

  // A stop is sent when its time to be taken back has passed, or as the page is left.
  useEffect(() => {
    if (!stopping) return
    const end = (): void => {
      clearTimeout(timer)
      setStopping(false)
      void ask('', 'DELETE', undefined, true).catch((error: Error) => setDone(error.message))
    }
    const timer = setTimeout(end, STOP_MS)
    window.addEventListener('pagehide', end)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pagehide', end)
    }
  }, [stopping])
  // A session that ended by itself is not stopped again.
  useEffect(() => {
    if (over || state.link === 'link-ended') setStopping(false)
  }, [over, state.link])

  // What was refused or done is said for a few seconds.
  const { refused } = state
  useEffect(() => {
    if (refused === null && done === null) return
    const timer = setTimeout(() => {
      dispatch({ type: 'refused', why: null, at: 0 })
      setDone(null)
    }, NOTE_MS)
    return () => clearTimeout(timer)
  }, [refused, done, dispatch])

  const failed = (error: unknown): void =>
    setDone(error instanceof Error && !(error instanceof TypeError) ? error.message : copy.failed)

  async function share(): Promise<void> {
    setLink(null)
    const url = ask('/links', 'POST', { kind: 'w' }).then(async (answer) => ((await answer.json()) as Link).url)
    try {
      // Safari lets a page write to the clipboard only at once after a press, so it is given the promise.
      const text = url.then((value) => new Blob([value], { type: 'text/plain' }))
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })])
      setDone(copy.sharedSay)
    } catch {
      url.then(setLink, failed)
    }
  }
  const stop = (): void => {
    if (freshStop()) setStopping((pending) => !pending)
  }
  const report = (): void =>
    void ask('/report', 'POST')
      .then(async (answer) => location.assign(((await answer.json()) as Link).url))
      .catch(failed)
  const save = (): void =>
    view.canvas.toBlob((blob) => {
      if (blob === null) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${known?.app.name ?? 'sim'}-${session}.png`
      a.click()
      // Safari reads the address after the click, so it is not taken away at once.
      setTimeout(() => URL.revokeObjectURL(a.href), NOTE_MS)
    })

  const controlling = state.may === 'control'
  const note = state.refused === null ? done : copy.refused[state.refused.why]
  const tone = known === null ? null : toneOf(known)
  // While a stop waits, its Undo stays, with or without a connection.
  const actions =
    known !== null && !over && controlling && (state.link === 'live' || stopping)
      ? { share: () => void share(), stop }
      : null
  const stopKey = {
    onClick: stop,
    onKeyDown: (event: React.KeyboardEvent) => event.repeat && event.preventDefault(),
  }
  const linkBox =
    link === null ? null : (
      <div className="sim-link" data-raised="">
        <label>
          {copy.copyByHand}
          <input readOnly value={link} autoFocus onFocus={(event) => event.target.select()} />
        </label>
        <Button onClick={() => setLink(null)}>{copy.done}</Button>
      </div>
    )

  const header = (
    <header className="sim-header">
      <Logo />
      {known ? (
        <div className="where">
          <strong>{known.app.name}</strong>
          <span className="t-secondary wide-only">{copy.where(known)}</span>
        </div>
      ) : null}
      {known && !over && state.link !== 'link-ended' ? (
        <div className="right">
          {known.watchers > 0 ? (
            <span className="t-secondary num wide-only watchers">{copy.watching(known.watchers)}</span>
          ) : null}
          {actions ? (
            <>
              <Button className="wide-only" onClick={actions.share}>
                <Icon icon={Share2} />
                {done === copy.sharedSay ? copy.shared : copy.share}
              </Button>
              <span className="sim-stopping num wide-only" role="status">
                {stopping ? copy.stoppingSim : ''}
              </span>
              <Button variant="ghost" className="wide-only" {...stopKey}>
                <Icon icon={stopping ? Undo2 : Square} />
                {stopping ? copy.undo : copy.stopSim}
              </Button>
            </>
          ) : null}
          {narrow && stopping && !sheet ? (
            <Button {...stopKey}>
              <Icon icon={Undo2} />
              {copy.undoStop}
            </Button>
          ) : narrow ? (
            <Button
              aria-haspopup="dialog"
              aria-label={`${headlineOf(known)}. ${copy.details}`}
              onClick={() => setSheet(true)}
            >
              {tone ? (
                <span className={cn('sim-tone', tone)}>
                  <Icon icon={tone === 'good' ? CircleCheck : TriangleAlert} />
                </span>
              ) : null}
              {tone ? ((known.result && SHORT[known.result.result]) ?? headlineOf(known)) : copy.update}
            </Button>
          ) : null}
        </div>
      ) : null}
    </header>
  )

  const alone =
    state.link === 'link-ended' && !over ? (
      <Alone pictures={[]} title={copy.linkEnded.title} text={copy.linkEnded.text} />
    ) : over && known !== null ? (
      <Alone
        pictures={memory.all}
        title={copy.ended.title}
        text={`${copy.ended.ran(known)}${copy.ended.then(known, controlling)}`}
        action={
          controlling && known.report !== false ? (
            <>
              <Button variant="primary" onClick={report}>
                <Icon icon={Play} />
                {copy.ended.report}
              </Button>
              <p className="t-secondary" role="status">
                {note}
              </p>
            </>
          ) : null
        }
      />
    ) : state.link === 'full' || state.link === 'tabs' ? (
      <Alone
        pictures={[]}
        title={state.link === 'full' ? copy.full.title : copy.full.tabs}
        text={state.link === 'full' ? copy.full.text : copy.full.tabsText}
        action={<Button onClick={again}>{copy.full.action}</Button>}
      />
    ) : state.link === 'old' ? (
      <Alone
        pictures={[]}
        title={copy.old.title}
        text={copy.old.text}
        action={<Button onClick={() => location.reload()}>{copy.old.action}</Button>}
      />
    ) : null

  if (alone !== null)
    return (
      <div className="sim-page alone">
        {header}
        {alone}
      </div>
    )

  const lastAgent = state.marks.filter((mark) => mark.kind === 'agent').at(-1)
  const chip =
    phase === 'starting'
      ? { icon: 'starting' as const, text: copy.startingAndroid }
      : phase === 'lost'
        ? {
            icon: 'lost' as const,
            text:
              view.drawnAt() === 0 || state.lostAt === null
                ? copy.noPicture
                : copy.lastPicture(Math.max(0, Math.round((Date.now() - state.lostAt) / 1000))),
          }
        : null
  const facts = known ? <Facts session={known} marks={state.marks} log={state.log} now={now} /> : null
  const controls = driving ? <Controls settings={state.settings} send={send} /> : null
  const say = sayOf(state, phase)
  // A narrow window shows no line under the title, and this one must be seen there too.
  const idle = narrow && say === copy.say.idle ? say : null

  return (
    <div className="sim-page">
      {header}
      <main className="sim-room">
        <Driver
          phase={phase}
          may={state.may}
          say={say}
          now={
            phase === 'agent' && lastAgent
              ? { dot: 'agent', text: lastAgent.text }
              : phase === 'starting'
                ? { dot: null, text: `${Math.floor(now / 1000)} s` }
                : null
          }
          note={note ?? idle ?? (undecodable && state.link === 'live' ? copy.onePicture : null)}
          send={send}
          retry={retry}
          save={save}
          controls={narrow ? null : controls}
        />
        <Stage
          view={view}
          size={size}
          driving={driving}
          controls={controlling}
          dimmed={phase === 'lost' || phase === 'starting' || phase === 'connecting'}
          locked={phase === 'checking'}
          chip={chip}
          send={send}
          leave={() => document.querySelector<HTMLElement>('[data-control]')?.focus()}
        />
        {narrow ? null : (
          <aside className="sim-facts" aria-label={copy.update}>
            {facts}
          </aside>
        )}
      </main>
      {known ? <Tape memory={memory} marks={state.marks} session={known} now={now} lost={phase === 'lost'} /> : null}
      {narrow && sheet ? null : linkBox}
      {/* The sheet is shut on a phone most of the time, and what is in it is not told then. */}
      {narrow && !sheet ? (
        <p className="sr-only" role="status">
          {stopping ? copy.stoppingSim : known?.result ? headlineOf(known) : ''}
        </p>
      ) : null}
      {narrow ? (
        <Sheet open={sheet} label={copy.details} onClose={() => setSheet(false)}>
          {controls}
          {facts}
          {actions ? (
            <div className="actions">
              <Button onClick={actions.share}>
                <Icon icon={Share2} />
                {done === copy.sharedSay ? copy.shared : copy.shareShort}
              </Button>
              <Button size="icon" aria-label={copy.shot} onClick={save}>
                <Icon icon={Camera} />
              </Button>
              <Button {...stopKey}>
                <Icon icon={stopping ? Undo2 : Square} />
                {stopping ? copy.undo : copy.stop}
              </Button>
              {/* The sheet was scrolled to reach Stop, and this line comes under it. */}
              <p
                className="t-secondary num"
                role="status"
                ref={stopping ? (line) => line?.scrollIntoView({ block: 'nearest' }) : undefined}
              >
                {stopping ? copy.stoppingSim : note}
              </p>
            </div>
          ) : null}
          {sheet ? linkBox : null}
        </Sheet>
      ) : null}
    </div>
  )
}

applyTheme(readPref())
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(readPref()))

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
