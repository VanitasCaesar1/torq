/** A run of the checks is late when none has finished `ok` for this long (docs/designs/dashboard.md, Health of the job). */
export const CHECKS_LATE_MS = 60 * 60_000

/** When the newest run finished `ok`, or null when none has. */
export const checksLastOk = (checks: { lastOk: string | null }): Date | null =>
  checks.lastOk ? new Date(checks.lastOk) : null

/** True when the last good run is more than 60 minutes old. A deployment with no run yet is not "late": it has none. */
export const checksLate = (lastOk: Date | null, now: number = Date.now()): boolean =>
  lastOk !== null && now - lastOk.getTime() > CHECKS_LATE_MS

/** The banner's state: nothing to show, no run yet, or the last good run's time. */
export type ChecksBanner = { kind: 'never' } | { kind: 'late'; since: Date }

export function checksBanner(checks: { lastOk: string | null }, now: number = Date.now()): ChecksBanner | null {
  const lastOk = checksLastOk(checks)
  if (lastOk === null) return { kind: 'never' }
  return checksLate(lastOk, now) ? { kind: 'late', since: lastOk } : null
}
