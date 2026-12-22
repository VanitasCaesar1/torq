// What is known about the update: its result, what runs, and the log.
import { CircleCheck, TriangleAlert } from 'lucide-react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'
import type { Mark, Session } from '../../../torq-cli/src/sim/host/protocol'
import { copy, HEADLINES } from './copy'
import { Log } from './log'
import { openedAt, runsOf } from './model'

export type Tone = 'good' | 'crit' | null

export const toneOf = (session: Session): Tone => {
  const result = session.result?.result
  if (result === undefined || result === 'inconclusive') return null
  return result === 'healthy' ? 'good' : 'crit'
}

export const headlineOf = (session: Session): string => {
  if (session.result !== null) return HEADLINES[session.result.result]
  return session.kind === 'open' ? copy.noCheck : copy.noResult
}

function textOf(session: Session, marks: Mark[], now: number): string {
  if (session.result !== null) return session.result.result === 'healthy' ? copy.healthySay : session.result.explanation
  if (session.kind === 'open') return copy.noCheckSay
  if (session.state === 'starting') return copy.waiting
  const opened = openedAt(marks)
  return opened === null ? copy.installing : copy.opened(Math.max(0, Math.round((now - opened) / 1000)))
}

function factsOf(session: Session, marks: Mark[]): [string, React.ReactNode][] {
  const { update, result } = session
  const { facts } = copy
  const short = update === null ? '' : update.releaseId.slice(0, 8)
  const rows: [string, React.ReactNode][] = []
  if (update !== null) {
    const id = <span className="mono-12">{short}</span>
    const runs = runsOf(session, marks)
    if (runs === 'back') rows.push([facts.running, facts.builtIn], [facts.failed, id])
    else if (runs === 'build') rows.push([facts.running, facts.builtIn], [facts.update, id])
    else rows.push([runs === 'update' ? facts.running : facts.update, id])
    if (update.commit !== null || update.subject !== null)
      rows.push([
        facts.commit,
        <>
          {update.commit === null ? null : <span className="mono-12">{update.commit.slice(0, 7)}</span>}{' '}
          {update.subject}
          {update.dirty ? `, ${facts.dirty}` : ''}
        </>,
      ])
  }
  const android = session.android === null ? '' : `, ${facts.android(session.android)}`
  rows.push([facts.build, `${session.app.framework}${android}`])
  if (result !== null) {
    const { healthyMs } = result.timings
    if (healthyMs !== null)
      rows.push([facts.healthy, <span className="num">{facts.afterOpening((healthyMs / 1000).toFixed(1))}</span>])
    const took = Date.parse(result.finishedAt) - Date.parse(result.startedAt)
    if (took > 0) rows.push([facts.check, <span className="num">{facts.took(Math.round(took / 1000))}</span>])
  }
  return rows
}

export function Facts({
  session,
  marks,
  log,
  now,
}: {
  session: Session
  marks: Mark[]
  log: string[] | null
  /** Milliseconds since the session got its slot. */
  now: number
}) {
  const tone = toneOf(session)
  return (
    <>
      <div className="sim-result">
        {/* A region of its own round the heading, which stays a heading, so that a new result is told. */}
        <div role="status">
          <h2 className={cn(tone)}>
            {tone ? <Icon icon={tone === 'good' ? CircleCheck : TriangleAlert} size={20} /> : null}
            {headlineOf(session)}
          </h2>
        </div>
        <p>{textOf(session, marks, now)}</p>
      </div>
      <dl>
        {factsOf(session, marks).map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {log === null ? null : <Log lines={log} />}
    </>
  )
}
