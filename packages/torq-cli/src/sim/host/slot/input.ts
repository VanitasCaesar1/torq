// What a person does with the sim, as scrcpy's control messages (docs/designs/sim-host.md, "The live connection"). It
// remembers which fingers are down, so that none stays down when its owner is gone or the video starts again.
import {
  ACTION,
  clipboardMessage,
  keyMessage,
  scrollMessage,
  TEXT_BYTES,
  textMessage,
  touchMessage,
} from '../../scrcpy/control'
import type { Input, Key, SettingInput } from '../protocol'

/** The stream that takes input now, and the size of its pictures. */
export interface Target {
  width: number
  height: number
  write(message: Uint8Array): void
}

/** Android's key codes. */
const KEYCODES: Record<Key, number> = {
  back: 4,
  home: 3,
  recents: 187,
  enter: 66,
  backspace: 67,
  delete: 112,
  tab: 61,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
}

/** A place as the page sends it, from 0 to 1. */
interface Spot {
  x: number
  y: number
}

/** The last picture point is one before the size. */
const place = ({ x, y }: Spot, { width, height }: Target) => ({
  x: Math.min(width - 1, Math.round(x * width)),
  y: Math.min(height - 1, Math.round(y * height)),
  width,
  height,
})

const finger = (target: Target, action: number, id: number, spot: Spot): void =>
  target.write(
    touchMessage({
      ...place(spot, target),
      action,
      pointerId: BigInt(id),
      pressure: action === ACTION.up ? 0 : 1,
      actionButton: 0,
      buttons: 0,
    }),
  )

export class SlotInput {
  private readonly down = new Map<number, Spot>()

  /** `target` is null while no stream takes input. What comes then is dropped. */
  constructor(private readonly target: () => Target | null) {}

  apply(input: Exclude<Input, SettingInput>): void {
    const target = this.target()
    if (target === null) return
    switch (input.t) {
      case 'touch': {
        const { phase, id, x, y } = input
        if (phase !== 'down' && !this.down.has(id)) return
        if (phase === 'up') this.down.delete(id)
        else this.down.set(id, { x, y })
        return finger(target, ACTION[phase], id, { x, y })
      }
      case 'scroll':
        // A browser's positive deltaY shows what is further down, which is a negative step on Android.
        return target.write(
          scrollMessage({ ...place(input, target), hscroll: input.dx, vscroll: -input.dy, buttons: 0 }),
        )
      case 'key':
        for (const action of [ACTION.down, ACTION.up])
          target.write(keyMessage({ action, keycode: KEYCODES[input.key], repeat: 0, metaState: 0 }))
        return
      case 'text':
        // scrcpy leaves out what a keyboard can't type, so anything else is pasted.
        if (/^[\x20-\x7e]*$/.test(input.text) && input.text.length <= TEXT_BYTES)
          return target.write(textMessage(input.text))
        return target.write(clipboardMessage({ sequence: 0n, paste: true, text: input.text }))
    }
  }

  /** Lifts every finger where it last was. Without a stream they stay, for the next one. */
  lift(): void {
    const target = this.target()
    if (target === null) return
    for (const [id, spot] of this.down) finger(target, ACTION.up, id, spot)
    this.down.clear()
  }
}
