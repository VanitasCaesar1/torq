// Who drives the sim of one session (docs/designs/sim-host.md, "Who is in control"). The gate decides, and a person
// drives only once the slot has said that nothing of the agent's still touches the sim.
import type { ControlState, GateMessage, RefusedInput } from '../protocol'

export type Holder =
  | { by: 'nobody' }
  | { by: 'agent' }
  /** `stopping`: the agent is still being ended. */
  | { by: 'person'; view: string; turn: number; stopping: boolean }

export interface Control {
  holder: () => Holder
  /** What one viewer sees of it. */
  seen: (view: string | null) => ControlState
  /** The three below say why not, or null. */
  take: (view: string) => RefusedInput | null
  give: (view: string) => RefusedInput | null
  /** Whether input of this view reaches the sim now. */
  allows: (view: string) => RefusedInput | null
  /** Something came from this view's page, if only the answer to a ping. */
  heard: (view: string) => void
  /** The slot answered `stop-agent`. */
  stopped: (turn: number) => void
  /** Hands back what nobody uses. False when the slot never said `stopped`: nobody knows what still moves. */
  tick: () => boolean
}

const STOP_MS = 20_000
const IDLE_MS = 120_000
/** Their page is pinged every 5 seconds, so control comes back 10 to 15 seconds after the connection was lost. */
const GONE_MS = 15_000

export function openControl(options: {
  now: () => number
  /** Whether the session is open. */
  open: () => boolean
  send: (message: GateMessage) => void
  /** Told after every change, with what happened. */
  changed: (event: 'took' | 'drives' | 'gave' | 'left' | 'idle') => void
}): Control {
  const { now, send, changed } = options
  let holder: Holder = { by: 'nobody' }
  let turns = 0
  let tookAt = 0
  let inputAt = 0
  let heardAt = 0
  /** They handed back while the agent was being ended. That is finished first. */
  let leaving: 'gave' | 'left' | 'idle' | null = null

  function release(why: 'gave' | 'left' | 'idle'): void {
    if (holder.by !== 'person') return
    if (holder.stopping) {
      leaving ??= why
      return
    }
    holder = { by: 'nobody' }
    leaving = null
    send({ t: 'free-agent' })
    changed(why)
  }

  const drives = (view: string): boolean => holder.by === 'person' && holder.view === view

  return {
    holder: () => holder,
    seen: (view) => ({
      by: holder.by,
      you: view !== null && drives(view),
      stopping: holder.by === 'person' && holder.stopping,
    }),
    take(view) {
      if (!options.open()) return 'not_open'
      if (holder.by === 'person') {
        if (holder.view !== view) return 'someone_drives'
        // They changed their mind while the agent was being ended.
        leaving = null
        return null
      }
      holder = { by: 'person', view, turn: ++turns, stopping: true }
      tookAt = inputAt = heardAt = now()
      leaving = null
      send({ t: 'stop-agent', turn: turns })
      changed('took')
      return null
    },
    give(view) {
      if (!drives(view)) return 'not_driving'
      release('gave')
      return null
    },
    allows(view) {
      if (!options.open()) return 'not_open'
      if (holder.by !== 'person' || holder.view !== view) return 'not_driving'
      if (holder.stopping) return 'stopping'
      inputAt = now()
      return null
    },
    heard(view) {
      if (drives(view)) heardAt = now()
    },
    stopped(turn) {
      if (holder.by !== 'person' || !holder.stopping || holder.turn !== turn) return
      holder = { ...holder, stopping: false }
      if (leaving !== null) return release(leaving)
      inputAt = now()
      changed('drives')
    },
    tick() {
      if (holder.by !== 'person') return true
      if (holder.stopping && Math.abs(now() - tookAt) >= STOP_MS) return false
      // The clock of a server can be set back. Then nobody waits until it has caught up.
      if (Math.abs(now() - heardAt) >= GONE_MS) release('left')
      else if (Math.abs(now() - inputAt) >= IDLE_MS) release('idle')
      return true
    },
  }
}
