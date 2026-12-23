// The sim's screen, with no drawn phone round it. The canvas, the decoder and the rings are plain DOM that lives as
// long as the page, so that no picture passes through React and a change of layout loses none.
import { Lock, Play, WifiOff } from 'lucide-react'
import {
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
} from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'
import type { PageMessage } from '../../../torq-cli/src/sim/host/protocol'
import { copy } from './copy'
import { openScreen, type Screen } from './decoder'
import { KEPT, keyInput, openFingers, spotOf, typed, wheelSteps } from './input'

const RING_MS = 400
const PICTURE_MS = 1000

export interface View {
  canvas: HTMLCanvasElement
  rings: HTMLDivElement
  /** A binary message of the live connection. */
  feed: (data: ArrayBuffer) => void
  ring: (x: number, y: number, by: 'agent' | 'person') => void
  /** When the last picture was drawn, or 0. */
  drawnAt: () => number
  /** Asks for one picture a second, or stops asking. */
  poll: (url: string | null) => void
  close: () => void
}

export function openView(options: {
  /** The size of the pictures changed. */
  sized: (width: number, height: number) => void
  /** This browser can't show the stream. */
  cannot: () => void
  /** The decoder failed once: connect again. */
  again: () => void
}): View {
  const canvas = document.createElement('canvas')
  canvas.className = 'sim-canvas'
  const rings = document.createElement('div')
  rings.className = 'sim-rings'
  rings.setAttribute('aria-hidden', 'true')
  let drawn = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let polling: string | null = null

  function size(width: number, height: number): void {
    if (canvas.width === width && canvas.height === height) return
    canvas.width = width
    canvas.height = height
    delete canvas.dataset.drawn
    options.sized(width, height)
  }

  function paint(image: CanvasImageSource): void {
    canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)
    drawn = performance.now()
    canvas.dataset.drawn = 'true'
  }

  let screen: Screen | null = null
  if (typeof VideoDecoder === 'function')
    screen = openScreen({
      Decoder: VideoDecoder,
      Chunk: EncodedVideoChunk,
      size,
      draw: paint,
      cannot: options.cannot,
      again: options.again,
    })

  async function ask(url: string): Promise<void> {
    const answer = await fetch(url, { cache: 'no-store' })
    if (!answer.ok) return
    const image = await createImageBitmap(await answer.blob())
    if (polling === url) {
      size(image.width, image.height)
      paint(image)
    }
    image.close()
  }

  function poll(url: string | null): void {
    if (url === polling) return
    polling = url
    if (timer !== null) clearInterval(timer)
    timer = null
    if (url === null) return
    let busy = false
    const once = (): void => {
      if (busy) return
      busy = true
      // A picture that did not come is asked for again in a second.
      void ask(url)
        .catch(() => undefined)
        .finally(() => (busy = false))
    }
    once()
    timer = setInterval(once, PICTURE_MS)
  }

  return {
    canvas,
    rings,
    feed: (data) => screen?.feed(data),
    ring(x, y, by) {
      const ring = document.createElement('div')
      ring.className = `sim-ring ${by}`
      ring.style.left = `${x * 100}%`
      ring.style.top = `${y * 100}%`
      rings.append(ring)
      setTimeout(() => ring.remove(), RING_MS)
    },
    drawnAt: () => drawn,
    poll,
    close() {
      poll(null)
      screen?.close()
    },
  }
}

export function Stage({
  view,
  size,
  driving,
  controls,
  dimmed,
  locked,
  chip,
  send,
  leave,
}: {
  view: View
  size: { width: number; height: number } | null
  driving: boolean
  /** This person may drive, so the sim can have the focus even while they do not. */
  controls: boolean
  dimmed: boolean
  locked: boolean
  chip: { icon: 'starting' | 'lost'; text: string } | null
  send: (message: PageMessage) => void
  /** Escape was pressed on the sim. */
  leave: () => void
}) {
  const screen = useRef<HTMLDivElement>(null)
  const sender = useRef(send)
  sender.current = send
  const fingers = useRef<ReturnType<typeof openFingers>>(null)
  fingers.current ??= openFingers(
    (message) => sender.current(message),
    (run) => requestAnimationFrame(run),
  )

  useEffect(() => {
    screen.current?.prepend(view.canvas, view.rings)
  }, [view])

  useEffect(() => {
    if (!driving) fingers.current?.forget()
  }, [driving])

  // React listens to the wheel passively, and the page must not scroll under it.
  useEffect(() => {
    const element = screen.current
    if (element === null || !driving) return
    const wheel = (event: WheelEvent): void => {
      // A pinch on a trackpad arrives as the wheel with Ctrl. It is the browser's.
      if (event.ctrlKey) return
      event.preventDefault()
      const spot = spotOf(element.getBoundingClientRect(), event.clientX, event.clientY)
      fingers.current?.scroll(spot, wheelSteps(event.deltaX, event.deltaY, event.deltaMode))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [driving])

  const spot = (event: PointerEvent<HTMLDivElement>) =>
    spotOf(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)

  function pressed(event: ReactKeyboardEvent<HTMLElement>): void {
    delete screen.current?.dataset.pointer
    if (!driving) return
    if (event.key === 'Escape') {
      event.preventDefault()
      return leave()
    }
    // 229 is a key the input method took. Safari sends the Enter that ends a composition when it has ended already.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const input = keyInput(event)
    // Text comes from the field, which also takes a phone's keyboard, composed text and a paste.
    if (input === null || input.t === 'text') return
    event.preventDefault()
    send(input)
  }

  const landscape = size !== null && size.width > size.height
  // The room the sim may take, and in it the box that has exactly the picture's shape: input is measured on it.
  return (
    <div
      className="sim-fit"
      style={size === null ? undefined : ({ '--ratio': size.width / size.height } as CSSProperties)}
    >
      <div className={cn('sim-stage', driving && 'mine', landscape && 'landscape')}>
        <div
          ref={screen}
          className={cn('sim-screen', dimmed && 'off', driving && 'driving')}
          role={driving ? 'application' : controls ? 'group' : 'img'}
          aria-label={driving ? copy.screenDriving : copy.screen}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => {
            if (!driving || event.button !== 0) return
            event.preventDefault()
            // A finger does not focus the field, or every tap would raise the keyboard. The Keyboard button does.
            if (event.pointerType === 'mouse') {
              event.currentTarget.dataset.pointer = ''
              event.currentTarget.querySelector('textarea')?.focus({ preventScroll: true })
            }
            event.currentTarget.setPointerCapture(event.pointerId)
            fingers.current?.down(event.pointerId, spot(event))
          }}
          onPointerMove={(event) => fingers.current?.move(event.pointerId, spot(event))}
          onPointerUp={(event) => fingers.current?.up(event.pointerId, spot(event))}
          onPointerCancel={(event) => fingers.current?.up(event.pointerId)}
          onLostPointerCapture={(event) => fingers.current?.up(event.pointerId)}
          onBlur={(event) => delete event.currentTarget.dataset.pointer}
        >
          {controls ? <Typing driving={driving} send={send} pressed={pressed} /> : null}
        </div>
        {driving ? (
          <p className="sim-hint sim-chip" aria-hidden="true">
            {copy.escape}
          </p>
        ) : null}
        {chip ? (
          <div className="sim-chip num">
            <Icon icon={chip.icon === 'lost' ? WifiOff : Play} size={14} />
            {chip.text}
          </div>
        ) : null}
        {locked ? (
          <div className="sim-chip">
            <Icon icon={Lock} size={14} />
            {copy.lockedCheck}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** The field that takes the focus for the sim. It is not seen: what it gets is sent on. */
function Typing({
  driving,
  send,
  pressed,
}: {
  driving: boolean
  send: (message: PageMessage) => void
  pressed: (event: ReactKeyboardEvent<HTMLElement>) => void
}) {
  const reset = (field: HTMLTextAreaElement): void => {
    field.value = KEPT
    field.setSelectionRange(KEPT.length, KEPT.length)
  }
  function take(field: HTMLTextAreaElement, kind: string): void {
    const { value } = field
    reset(field)
    // An undo would give back what was sent already.
    if (!driving || kind.startsWith('history')) return
    const pasted = kind === 'insertFromPaste' || kind === 'insertFromDrop'
    for (const message of typed(value, pasted)) send(message)
  }
  return (
    <textarea
      className="sim-typing"
      aria-label={driving ? copy.screenDriving : copy.screen}
      defaultValue={KEPT}
      readOnly={!driving}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      onKeyDown={pressed}
      onFocus={(event) => reset(event.currentTarget)}
      // The caret stays behind the kept character, or a delete would have nothing to delete.
      onSelect={(event) =>
        event.currentTarget.selectionEnd === 0 && event.currentTarget.setSelectionRange(KEPT.length, KEPT.length)
      }
      onInput={(event) => {
        const { isComposing, inputType } = event.nativeEvent as InputEvent
        if (!isComposing) take(event.currentTarget, inputType ?? '')
      }}
      onCompositionEnd={(event) => take(event.currentTarget, '')}
    />
  )
}
