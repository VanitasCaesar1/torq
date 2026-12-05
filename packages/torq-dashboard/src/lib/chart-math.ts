/** The 'nice' steps a chart's gridlines use: 1, 2, 2.5, 5 times a power of ten. */
const STEPS = [1, 2, 2.5, 5, 10]

/** The smallest nice step that fits `max` in at most `lines` intervals. */
export function niceStep(max: number, lines = 4): number {
  if (!(max > 0)) return 1
  const power = 10 ** Math.floor(Math.log10(max / lines))
  for (const step of STEPS) if (Math.ceil(max / (step * power) - 1e-9) <= lines) return step * power
  return 10 * power * 10
}

/** The top of the axis (a multiple of the step) and the gridline values, 0 first. At most four lines above 0. */
export function niceAxis(max: number, lines = 4): { top: number; ticks: number[] } {
  const step = niceStep(Math.max(max, Number.EPSILON), lines)
  const count = Math.max(1, Math.ceil(max / step - 1e-9))
  return { top: count * step, ticks: Array.from({ length: count + 1 }, (_, i) => Number((i * step).toFixed(6))) }
}

/** Gridline values up to a fixed top (for a capped axis): multiples of a nice step, 0 first, at most four above 0. */
export function ticksBelow(top: number, lines = 4): number[] {
  const step = niceStep(top, lines)
  const out: number[] = []
  for (let v = 0; v <= top + 1e-9; v += step) out.push(Number(v.toFixed(6)))
  return out
}

export const DEFAULT_THRESHOLD = 5

/**
 * The failure-rate chart's y maximum, in percent: the largest of twice the threshold, 1.2 times the highest rate, the
 * highest upper bound and 1.2 times the previous release's rate, capped at four times the threshold. The threshold is
 * the `failure_rate` one from `/v1/dash/me`, or 5% while there is none.
 */
export function failureYMax(input: {
  threshold: number | null
  rates: number[]
  uppers: number[]
  previous: number | null
}): { max: number; capped: boolean } {
  const threshold = input.threshold ?? DEFAULT_THRESHOLD
  const wanted = Math.max(
    2 * threshold,
    1.2 * Math.max(0, ...input.rates),
    Math.max(0, ...input.uppers),
    input.previous === null ? 0 : 1.2 * input.previous,
  )
  const cap = 4 * threshold
  return { max: Math.min(wanted, cap), capped: wanted > cap }
}

/**
 * The failure-rate axis: the maximum from `failureYMax`, rounded up to the next gridline (unless that passes the cap),
 * and at most four gridlines at nice values.
 */
export function failureAxis(input: Parameters<typeof failureYMax>[0]): {
  max: number
  capped: boolean
  ticks: number[]
} {
  const { max, capped } = failureYMax(input)
  const cap = 4 * (input.threshold ?? DEFAULT_THRESHOLD)
  const step = niceStep(max)
  const top = Math.min(Math.ceil(max / step - 1e-9) * step, cap)
  return { max: top, capped, ticks: ticksBelow(top).slice(1) }
}

/**
 * The x labels: at most `most` (six), always the first and last. When some count of four or more divides the days into
 * equal steps (7 days: 0, 2, 4, 6) those are the labels, so the gaps match; otherwise they are spread and rounded.
 */
export function labelIndexes(length: number, most = 6): number[] {
  if (length <= 1) return length === 1 ? [0] : []
  const limit = Math.min(most, length)
  for (let count = limit; count >= Math.min(4, limit); count--) {
    if ((length - 1) % (count - 1) === 0) {
      return Array.from({ length: count }, (_, i) => (i * (length - 1)) / (count - 1))
    }
  }
  const picked = new Set<number>()
  for (let i = 0; i < limit; i++) picked.add(Math.round((i * (length - 1)) / (limit - 1)))
  return [...picked]
}

export interface Placed<T> {
  item: T
  x: number
}
export interface Cluster<T> {
  /** The marks in the cluster, oldest first. */
  items: Placed<T>[]
  /** Where the cluster's chip or glyph is centred. */
  x: number
}

/**
 * Marks closer than `gap` px merge into one cluster, left to right: each mark joins the cluster whose last mark it
 * is within `gap` of. A cluster is centred on its newest mark, so its guide is on the day of its newest event.
 */
export function cluster<T>(marks: Placed<T>[], gap: number): Cluster<T>[] {
  const sorted = [...marks].sort((a, b) => a.x - b.x)
  const out: Cluster<T>[] = []
  for (const mark of sorted) {
    const last = out[out.length - 1]
    if (last && mark.x - last.items[last.items.length - 1]!.x < gap) {
      last.items.push(mark)
      last.x = mark.x
    } else out.push({ items: [mark], x: mark.x })
  }
  return out
}

/** Moves labels apart so each is at least `gap` px from the next, keeping their order and staying inside the span. */
export function spreadLabels(ys: number[], gap: number, min: number, max: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  const placed = order.map((o) => o.y)
  for (let i = 0; i < placed.length; i++) placed[i] = Math.max(i === 0 ? min : placed[i - 1]! + gap, placed[i]!)
  for (let i = placed.length - 1; i >= 0; i--) {
    const limit = i === placed.length - 1 ? max : placed[i + 1]! - gap
    placed[i] = Math.min(placed[i]!, limit)
  }
  const result = new Array<number>(ys.length)
  order.forEach((o, index) => (result[o.i] = placed[index]!))
  return result
}
