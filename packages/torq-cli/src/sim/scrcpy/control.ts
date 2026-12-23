// The control messages of scrcpy's server 5.1 that a sim host sends (ControlMessageReader.java and app/src/control_msg.c
// at tag v5.1). Every number is big-endian, and the first byte is the message's type.

const KEYCODE = 0
const TEXT = 1
const TOUCH = 2
const SCROLL = 3
const CLIPBOARD = 9

/** Android's `KeyEvent` and `MotionEvent` actions. A key has no move. */
export const ACTION = { down: 0, up: 1, move: 2 } as const

/** A place on the screen, and the size of the pictures it was seen on. The server drops one with another size. */
export interface Position {
  x: number
  y: number
  width: number
  height: number
}

/** The most bytes of one text message. A longer text goes by the clipboard. */
export const TEXT_BYTES = 300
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

/** Sets the sim's clipboard and, with `paste`, pastes it. With sequence 0 the server sends no answer. */
export function clipboardMessage(clipboard: { sequence: bigint; paste: boolean; text: string }): Uint8Array {
  const data = new TextEncoder().encode(clipboard.text)
  const { bytes, view } = message(CLIPBOARD, 14 + data.length)
  view.setBigUint64(1, clipboard.sequence)
  view.setUint8(9, clipboard.paste ? 1 : 0)
  view.setUint32(10, data.length)
  bytes.set(data, 14)
  return bytes
}
