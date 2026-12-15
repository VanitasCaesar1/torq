// Generated from packages/torq-native-core/js/errorFrames.ts. Edit it there.
// Where an update threw, as numbers (error-reports.md, E11, E19). No imports: the React Native adapter reuses this file
// unchanged. Hermes prints a bytecode frame as `at f (address at main.hbc:1:3217)`; the number is the bytecode offset.
// The server reads the reason this file writes with the pattern in `packages/torq-server/src/error-groups.ts`.

/** At most this many frames are kept. With ten-digit offsets the reason is `js_error@` plus 80 + 7 characters: 96. */
export const MAX_FRAMES = 8

/** The server drops a whole report that has an offset of 2^31 or more, so such a frame is not sent. */
const MAX_OFFSET = 2 ** 31

/** A line that ends in `(address at <file>:1:<offset>)`. The offset has at most ten digits, as the server reads it. */
const FRAME = /\(address at (.+?):1:(\d{1,10})\)\s*$/

/**
 * The file of the first bytecode frame in `stack`, or null. Called with this module's own stack when the update
 * starts, it names the file the update runs from, whatever the loader called it. `InternalBytecode.js` is not an
 * update's file. It never throws.
 */
export function bundleFileOf(stack: unknown): string | null {
  try {
    if (typeof stack !== 'string') return null
    for (const line of stack.split('\n')) {
      const found = FRAME.exec(line)
      if (found && !(found[1] as string).endsWith('InternalBytecode.js')) return found[1] as string
    }
    return null
  } catch {
    return null
  }
}

/**
 * The bytecode offsets of `error`'s frames in `bundleFile`, in order, at most 8. Frames of other files, native frames
 * and frames with real positions are skipped. It returns [] for a value with no string `stack` and on any failure,
 * including a `stack` getter that throws, so it never gets in the way of the health gate.
 */
export function framesOf(error: unknown, bundleFile: string): number[] {
  try {
    if (typeof error !== 'object' || error === null) return []
    const stack = (error as { stack?: unknown }).stack
    if (typeof stack !== 'string') return []
    const frames: number[] = []
    for (const line of stack.split('\n')) {
      const found = FRAME.exec(line)
      if (found && found[1] === bundleFile && Number(found[2]) < MAX_OFFSET) {
        frames.push(Number(found[2]))
        if (frames.length === MAX_FRAMES) break
      }
    }
    return frames
  } catch {
    return []
  }
}

/** `[3217, 3301]` as the reason `js_error@3217.3301`. */
export function encodeFrames(frames: number[]): string {
  return 'js_error@' + frames.slice(0, MAX_FRAMES).join('.')
}
