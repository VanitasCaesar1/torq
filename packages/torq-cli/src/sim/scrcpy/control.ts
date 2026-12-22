// The control messages of scrcpy's server 5.1 that a sim host sends (ControlMessageReader.java and app/src/control_msg.c
// at tag v5.1). Every number is big-endian, and the first byte is the message's type.

const KEYCODE = 0
const TEXT = 1
const TOUCH = 2
const SCROLL = 3
const GET_CLIPBOARD = 8
const CLIPBOARD = 9
/** Android's copy key, for `GET_CLIPBOARD`. */
const COPY_KEY = 1
/** The types of the server's own messages. */
const DEVICE_CLIPBOARD = 0
const DEVICE_ACK = 1

/** Android's `KeyEvent` and `MotionEvent` actions. A key has no move. */
export const ACTION = { down: 0, up: 1, move: 2 } as const

/** A place on the screen, and the size of the pictures it was seen on. The server drops one with another size. */
export interface Position {
  x: number
  y: number
  width: number
  height: number
}

/** A wheel scrolls this many steps at most in one message. */
const SCROLL_STEPS = 16

function message(type: number, length: number): { bytes: Uint8Array; view: DataView } {
  const bytes = new Uint8Array(length)
  bytes[0] = type
  return { bytes, view: new DataView(bytes.buffer) }
}

function position(view: DataView, at: number, { x, y, width, height }: Position): void {
  view.setInt32(at, x)
  view.setInt32(at + 4, y)
  view.setUint16(at + 8, width)
  view.setUint16(at + 10, height)
}

export function keyMessage(key: { action: number; keycode: number; repeat: number; metaState: number }): Uint8Array {
  const { bytes, view } = message(KEYCODE, 14)
  view.setUint8(1, key.action)
  view.setUint32(2, key.keycode)
  view.setUint32(6, key.repeat)
  view.setUint32(10, key.metaState)
  return bytes
}

/** Android types it key by key, so only characters that a keyboard has arrive. */
export function textMessage(text: string): Uint8Array {
  const data = new TextEncoder().encode(text)
  const { bytes, view } = message(TEXT, 5 + data.length)
  view.setUint32(1, data.length)
  bytes.set(data, 5)
  return bytes
}

export function touchMessage(
  touch: Position & {
    action: number
    pointerId: bigint
    /** From 0 to 1. */
    pressure: number
    actionButton: number
    buttons: number
  },
): Uint8Array {
  const { bytes, view } = message(TOUCH, 32)
  view.setUint8(1, touch.action)
  view.setBigUint64(2, touch.pointerId)
  position(view, 10, touch)
  // Fixed point: 1.0 is the largest u16.
  view.setUint16(22, Math.min(0xffff, Math.trunc(touch.pressure * 0x10000)))
  view.setUint32(24, touch.actionButton)
  view.setUint32(28, touch.buttons)
  return bytes
}

/** `hscroll` and `vscroll` are steps of a wheel, as Android counts them: positive is right and up. */
export function scrollMessage(scroll: Position & { hscroll: number; vscroll: number; buttons: number }): Uint8Array {
  const { bytes, view } = message(SCROLL, 21)
  position(view, 1, scroll)
  // Fixed point of the steps over 16: from -1 to 1 as an i16.
  const fixed = (steps: number): number => {
    const part = Math.max(-1, Math.min(1, steps / SCROLL_STEPS))
    return Math.min(0x7fff, Math.trunc(part * 0x8000))
  }
  view.setInt16(13, fixed(scroll.hscroll))
  view.setInt16(15, fixed(scroll.vscroll))
  view.setUint32(17, scroll.buttons)
  return bytes
}

/**
 * Sets the sim's clipboard and, with `paste`, pastes it. With another sequence than 0 the server answers once the
 * clipboard is set and the paste key is queued (`DeviceMessage.TYPE_ACK_CLIPBOARD`).
 */
export function clipboardMessage(clipboard: { sequence: bigint; paste: boolean; text: string }): Uint8Array {
  const data = new TextEncoder().encode(clipboard.text)
  const { bytes, view } = message(CLIPBOARD, 14 + data.length)
  view.setBigUint64(1, clipboard.sequence)
  view.setUint8(9, clipboard.paste ? 1 : 0)
  view.setUint32(10, data.length)
  bytes.set(data, 14)
  return bytes
}

/**
 * Asks for the sim's clipboard, only to learn when the app is done with the input before this. The server presses the
 * copy key first and waits until the app has handled it, and an app handles its keys in order. A text field without a
 * selection copies nothing.
 */
export const askClipboardMessage = (): Uint8Array => new Uint8Array([GET_CLIPBOARD, COPY_KEY])

/** What the server says about input: the clipboard of this sequence is set, or here is the clipboard that was asked. */
export type Answer = { t: 'set'; sequence: bigint } | { t: 'clipboard' }

/**
 * Reads what the server sends back about input (DeviceMessageWriter.java). A clipboard's text is passed over and not
 * kept: only that the answer came matters. After a message it does not know, it reads nothing more: no length says
 * where the next one begins.
 */
export class AnswerReader {
  private rest = new Uint8Array(0)
  /** Bytes of a message that are passed over as they come. */
  private skip = 0
  private lost = false

  feed(chunk: Uint8Array): Answer[] {
    const answers: Answer[] = []
    if (this.lost) return answers
    const bytes = new Uint8Array(this.rest.length + chunk.length)
    bytes.set(this.rest)
    bytes.set(chunk, this.rest.length)
    const view = new DataView(bytes.buffer)
    let at = 0
    for (;;) {
      const passed = Math.min(this.skip, bytes.length - at)
      at += passed
      this.skip -= passed
      const left = bytes.length - at
      if (left === 0) break
      const type = bytes[at]
      if (type === DEVICE_CLIPBOARD) {
        if (left < 5) break
        this.skip = view.getUint32(at + 1)
        answers.push({ t: 'clipboard' })
        at += 5
      } else if (type === DEVICE_ACK) {
        if (left < 9) break
        answers.push({ t: 'set', sequence: view.getBigUint64(at + 1) })
        at += 9
      } else {
        this.lost = true
        at = bytes.length
        break
      }
    }
    this.rest = bytes.slice(at)
    return answers
  }
}
