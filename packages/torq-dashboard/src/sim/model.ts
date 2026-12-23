// What the tape and the facts show, worked out from the marks and the session. No drawing here.
import type { Mark, Session } from '../../../torq-cli/src/sim/host/protocol'
import { HEADLINES } from './copy'

export const HEALTH_MS = 5000
/** The tape's shortest span, so that it fills as a check goes. */
export const SPAN_MS = 120_000
const AGENT_MS = 60_000

export const clockTime = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const healthy = (mark: Mark): boolean => mark.kind === 'step' && mark.text === HEADLINES.healthy && mark.tone === 'good'

/** When the app was last opened on the update: the first opening after it was downloaded. */
export function openedAt(marks: Mark[]): number | null {
  let downloaded = false
  let opened: number | null = null
  for (const mark of marks) {
    if (mark.kind !== 'step') continue
    if (mark.text === 'The app downloaded the update') downloaded = true
    else if (downloaded && mark.text.startsWith('Opened the app')) opened = mark.at
  }
  return opened
}

/** The 5 seconds that end at the mark "healthy", or that are running now. */
export function healthWindow(marks: Mark[], checking: boolean, now: number): { from: number; to: number } | null {
  const mark = marks.find(healthy)
  if (mark !== undefined) return { from: Math.max(0, mark.at - HEALTH_MS), to: mark.at }
  const opened = checking ? openedAt(marks) : null
  return opened === null ? null : { from: opened, to: Math.min(now, opened + HEALTH_MS) }
}

/** What runs on the sim: the update, the code of the build after the update failed or before it ran, or not known. */
export function runsOf(
  session: Pick<Session, 'state' | 'result'>,
  marks: Mark[],
): 'update' | 'back' | 'build' | 'unknown' {
  const result = session.result?.result
  if (result === 'healthy') return 'update'
  if (result === 'rolled_back' || result === 'refused') return 'back'
  if (result === 'broken_before_update' || result === 'needs_store_build') return 'build'
  return result === undefined && session.state !== 'starting' && openedAt(marks) !== null ? 'update' : 'unknown'
}

/** The gate's mark when it took control back from somebody who did nothing. */
export const IDLE_MARK = 'The person did nothing for 2 minutes'

export const endedForIdleness = (marks: Mark[]): boolean =>
  marks.filter((mark) => mark.kind === 'control').at(-1)?.text === IDLE_MARK

export type Driver = 'lock' | 'agent' | 'you' | 'none'
export interface Stretch {
  who: Driver
  from: number
  to: number
}

const RESULTS = new Set(Object.values(HEADLINES))

/** Who had the sim, along the tape: locked during the check, then by the marks of control and of the agent. */
export function stretches(marks: Mark[], session: Pick<Session, 'kind' | 'state'>, now: number): Stretch[] {
  const result = marks.find((mark) => mark.kind === 'step' && RESULTS.has(mark.text))
  const locked = session.kind === 'open' && session.state !== 'starting' ? 0 : (result?.at ?? now)
  const found: Stretch[] = []
  const add = (who: Driver, from: number, to: number): void => {
    if (to <= from) return
    const last = found.at(-1)
    if (last?.who === who && last.to === from) last.to = to
    else found.push({ who, from, to })
  }
  add('lock', 0, locked)
  let at = locked
  let person = false
  let agentUntil = 0
  const until = (next: number): void => {
    if (person) add('you', at, next)
    else {
      add('agent', at, Math.min(next, agentUntil))
      add('none', Math.max(at, agentUntil), next)
    }
    at = Math.max(at, next)
  }
  for (const mark of marks) {
    if (mark.kind === 'control') {
      until(mark.at)
      person = mark.text === 'A person took over'
      agentUntil = 0
    } else if (mark.kind === 'agent' && !person) {
      until(mark.at)
      agentUntil = mark.at + AGENT_MS
    }
  }
  until(now)
  return found
}

/** The label of a step's mark: what happened, without its details. */
export const labelOf = (mark: Mark): string => {
  if (mark.text.startsWith('Installed')) return 'Installed'
  if (mark.text === 'The app downloaded the update') return 'Update downloaded'
  return mark.text.split(/[:,]/)[0] as string
}

/** Which marks have room for a label: the important ones first, then in their order. */
export function labelled(marks: Mark[], span: number, width: number): Set<number> {
  const chosen: { from: number; to: number; n: number }[] = []
  const rank = (mark: Mark): number => (mark.tone !== null ? 0 : mark.kind === 'control' ? 1 : 2)
  for (const mark of [...marks].sort((a, b) => rank(a) - rank(b) || a.n - b.n)) {
    if (mark.kind !== 'step' && mark.kind !== 'control') continue
    const x = (mark.at / span) * width
    // About 7 px a letter at 12 px medium.
    const length = labelOf(mark).length * 7 + 12
    const from = x + length > width ? x - length : x
    if (chosen.some((other) => from < other.to && from + length > other.from)) continue
    chosen.push({ from, to: from + length, n: mark.n })
  }
  return new Set(chosen.map((one) => one.n))
}

export interface LogLine {
  time: string
  text: string
  bad: boolean
}

/** A line as `logs.ts` writes it: date, time, process, thread, level, then the message. */
export function logLine(line: string): LogLine {
  const match = /^\d\d-\d\d (\d\d:\d\d:\d\d)\.\d+ \d+ \d+ ([VDIWEFS]) (.*)$/.exec(line)
  if (match === null) return { time: '', text: line, bad: false }
  return { time: match[1] as string, text: match[3] as string, bad: match[2] === 'E' || match[2] === 'F' }
}
