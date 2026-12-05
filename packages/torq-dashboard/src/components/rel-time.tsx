import { useEffect, useState } from 'react'
import { motion } from '@/motion.generated'
import { formatFull, formatRelative } from '@/lib/time'

/** Re-rendered every minute. A tooltip (the `title`) and `<time datetime>` give the full time, local and UTC. */
export function RelTime({ at, now }: { at: string | Date; now?: Date }) {
  const date = typeof at === 'string' ? new Date(at) : at
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (now) return
    const timer = window.setInterval(() => setTick((n) => n + 1), motion.relativeRefresh)
    return () => window.clearInterval(timer)
  }, [now])
  void tick
  return (
    <time dateTime={date.toISOString()} title={formatFull(date)} className="num">
      {formatRelative(date, now ?? new Date())}
    </time>
  )
}
