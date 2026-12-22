// The tape: the recording and the log in one. The small pictures are drawn on one canvas, so none passes through React.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { cn } from '@/lib/utils'
import type { Mark, Session } from '../../../torq-cli/src/sim/host/protocol'
import { copy } from './copy'
import { picked, type Memory } from './memory'
import { clockTime, healthWindow, labelled, labelOf, SPAN_MS, stretches } from './model'

/** The width of one small picture. */
const FRAME = 28
const ENDING_MS = 300_000

function draw(canvas: HTMLCanvasElement, memory: Memory, span: number, now: number): void {
  const { clientWidth, clientHeight } = canvas
  const scale = window.devicePixelRatio || 1
  canvas.width = Math.round(clientWidth * scale)
  canvas.height = Math.round(clientHeight * scale)
  const context = canvas.getContext('2d')
  if (context === null || clientWidth === 0) return
  context.scale(scale, scale)
  const count = Math.floor(clientWidth / FRAME)
  const width = clientWidth / count
  const moments = Array.from({ length: count }, (_, index) => ((index + 0.5) / count) * span)
  picked(memory.all, moments).forEach((picture, index) => {
    if (picture === null || (moments[index] as number) > now) return
    // Cut to the frame's shape, from the middle of the picture's top.
    const cut = Math.min(picture.height, (picture.width * clientHeight) / width)
    context.drawImage(picture.image, 0, 0, picture.width, cut, index * width, 0, width - 1, clientHeight)
  })
}

export function Tape({
  memory,
  marks,
  session,
  now,
  lost,
}: {
  memory: Memory
  marks: Mark[]
  session: Session
  /** Milliseconds since the session got its slot. */
  now: number
  lost: boolean
}) {
  const film = useRef<HTMLDivElement>(null)
  const frames = useRef<HTMLCanvasElement>(null)
  const reel = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [pictures, setPictures] = useState(0)
  const started = session.state !== 'starting'
  const elapsed = started ? now : 0
  const span = Math.max(SPAN_MS, elapsed)

  useEffect(() => memory.subscribe(() => setPictures((count) => count + 1)), [memory])
  useEffect(() => {
    const element = film.current
    if (element === null) return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (frames.current !== null) draw(frames.current, memory, span, elapsed)
  }, [memory, pictures, width, span, elapsed])
  // The strip starts at the present, which on a phone is a scroll away from its beginning.
  const present = (elapsed / span) * width
  useLayoutEffect(() => {
    const element = reel.current
    if (element !== null) element.scrollLeft = present - element.clientWidth + 20
  }, [width])

  // The marks are one tab stop, the newest or the one last looked at, with the arrow keys between them.
  const [looked, setLooked] = useState<number | null>(null)
  const buttons = marks.filter((mark) => mark.kind !== 'shot')
  const stop = buttons.some((mark) => mark.n === looked) ? looked : buttons.at(-1)?.n
  function step(event: KeyboardEvent<HTMLOListElement>): void {
    const all = [...event.currentTarget.querySelectorAll('button')]
    const here = all.indexOf(event.target as HTMLButtonElement)
    const next = { ArrowLeft: here - 1, ArrowRight: here + 1, Home: 0, End: all.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    all[next]?.focus()
  }

  const at = (ms: number): string => `${Math.min(100, (ms / span) * 100).toFixed(2)}%`
  const windowed = healthWindow(marks, session.state === 'checking', now)
  const labels = labelled(marks, span, width)
  const left = session.endsAt === null ? null : Date.parse(session.endsAt) - (Date.parse(session.createdAt) + now)

  return (
    <section className="sim-tape" aria-label={copy.tape}>
      <div className="rec">
        {started ? (
          <b>
            <i aria-hidden="true" />
            {copy.recording}
          </b>
        ) : (
          <b className="dim">{copy.noVideo}</b>
        )}
        <span className="t-secondary num">{started ? clockTime(elapsed) : ''}</span>
      </div>
      {/* With no mark to tab to, the strip itself takes the focus, so the keyboard can scroll it. */}
      <div className="reel" ref={reel} tabIndex={buttons.length === 0 ? 0 : undefined}>
        <div className="film" ref={film}>
          <canvas className="frames" ref={frames} aria-hidden="true" />
          <div className="lanes" role="img" aria-label={copy.lanes}>
            {stretches(marks, session, elapsed).map((stretch) => (
              <span
                key={stretch.from}
                className={stretch.who}
                style={{ left: at(stretch.from), width: at(stretch.to - stretch.from) }}
              />
            ))}
          </div>
          {windowed ? (
            <div
              className="window"
              style={{ left: at(windowed.from), width: at(windowed.to - windowed.from) }}
              title={copy.healthWindow}
            />
          ) : null}
          <ol onKeyDown={step}>
            {marks.map((mark) => {
              const time = clockTime(mark.at)
              if (mark.kind === 'agent' || mark.kind === 'person') {
                const name = (mark.kind === 'agent' ? copy.tapAgent : copy.tapPerson)(mark.text, time)
                return (
                  <li
                    key={mark.n}
                    className={cn('tap', mark.kind, mark.at > span * 0.7 && 'left')}
                    style={{ left: at(mark.at) }}
                  >
                    <button
                      type="button"
                      tabIndex={mark.n === stop ? 0 : -1}
                      onFocus={() => setLooked(mark.n)}
                      aria-label={name}
                      data-full={name}
                    />
                  </li>
                )
              }
              if (mark.kind === 'shot') return null
              // The name begins with the words that show.
              const full = `${labelOf(mark)}, ${time}: ${mark.text}`
              return (
                <li
                  key={mark.n}
                  className={cn('mark-on', mark.tone, mark.at > span * 0.7 && 'left')}
                  style={{ left: at(mark.at) }}
                >
                  <button
                    type="button"
                    className={cn(!labels.has(mark.n) && 'bare')}
                    tabIndex={mark.n === stop ? 0 : -1}
                    onFocus={() => setLooked(mark.n)}
                    aria-label={full}
                    data-full={full}
                  >
                    {labels.has(mark.n) ? labelOf(mark) : ''}
                  </button>
                </li>
              )
            })}
          </ol>
          {started ? <div className="head" style={{ left: at(elapsed) }} /> : null}
        </div>
      </div>
      <div className="live">
        <b>{started && !lost ? copy.live : ''}</b>
        <span className="t-secondary num">
          {left !== null && left <= ENDING_MS ? copy.endsIn(Math.max(1, Math.ceil(left / 60_000))) : ''}
        </span>
      </div>
    </section>
  )
}
