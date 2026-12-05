/**
 * Times (docs/designs/dashboard.md, Numbers → Times). Under 7 days old a time is relative, from
 * `Intl.RelativeTimeFormat('en', { style: 'short' })`: "2 hr. ago". Older times show a date ("3 Dec"), with the year
 * when it isn't this year. A tooltip and `<time datetime>` give the full time, local and UTC.
 */
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function formatRelative(then: Date, now: Date, locale?: string): string {
  const age = now.getTime() - then.getTime()
  if (age < 7 * DAY) {
    const rtf = new Intl.RelativeTimeFormat('en', { style: 'short', numeric: 'auto' })
    if (age < MINUTE) return rtf.format(0, 'second')
    if (age < HOUR) return rtf.format(-Math.floor(age / MINUTE), 'minute')
    if (age < DAY) return rtf.format(-Math.floor(age / HOUR), 'hour')
    return rtf.format(-Math.floor(age / DAY), 'day')
  }
  const sameYear = then.getFullYear() === now.getFullYear()
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(then)
}

/** "3 Dec 2026, 14:05 (UTC 14:05)": the local time and the UTC time, for a tooltip. */
export function formatFull(then: Date, locale?: string): string {
  const local = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(then)
  const utc = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(then)
  return local === utc ? `${local} UTC` : `${local} (${utc} UTC)`
}

/** `10:42`, for "Checks haven't run since 10:42" and "Showing data from 10:42". */
export function formatClock(then: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(then)
}
