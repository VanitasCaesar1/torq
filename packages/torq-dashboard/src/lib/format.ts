/**
 * Number formats (docs/designs/dashboard.md, Numbers). Strings are English; numbers and dates follow the browser's
 * locale through `Intl`. Measured rates have one decimal, rollout percentages are whole numbers, and text uses the
 * minus sign (U+2212), the en dash (U+2013), the ellipsis (U+2026) and a non-breaking space between a number and its
 * unit.
 */
export const NBSP = ' '
export const MINUS = '−'
export const EN_DASH = '–'
export const ELLIPSIS = '…'
export const EMPTY = '—'

const fix = (text: string) => text.replace(/^-/, MINUS)

export function formatInt(value: number, locale?: string): string {
  return fix(new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value))
}

/** A measured rate: `82.0%`. The value is a percentage already (82), not a share (0.82). */
export function formatRate(percent: number, locale?: string): string {
  return `${fix(new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(percent))}%`
}

/** A stored rollout percentage: `10%`. */
export function formatRollout(percent: number): string {
  return `${Math.round(percent)}%`
}

/** `14 days`, with a non-breaking space between the number and its unit. */
export function withUnit(count: number, one: string, other = `${one}s`, locale?: string): string {
  return `${formatInt(count, locale)}${NBSP}${count === 1 ? one : other}`
}

/** An interval such as `4.3–8.5`: an en dash, no spaces, no repeated %. */
export function formatInterval(lower: number, upper: number, locale?: string): string {
  const one = (value: number) =>
    new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)
  return `${fix(one(lower))}${EN_DASH}${fix(one(upper))}`
}

/** An id as the console shows it: eight characters and an ellipsis. */
export function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}${ELLIPSIS}` : id
}

/** A release's label as people say it: `v13`. Null for a server that sends none, and for the embedded bundle. */
export function labelText(label: number | null | undefined): string | null {
  return typeof label === 'number' ? `v${label}` : null
}

/** What names a release in a sentence or a button: its label when it has one, else its short id. */
export function releaseName(release: { id: string; label?: number | null }): string {
  return labelText(release.label) ?? shortId(release.id)
}

/** The short id and its label for plain text, `01JG8Q2M… v13`; the short id alone when there is no label. */
export function idWithLabel(id: string, label: number | null | undefined): string {
  const text = labelText(label)
  return text === null ? shortId(id) : `${shortId(id)} ${text}`
}
