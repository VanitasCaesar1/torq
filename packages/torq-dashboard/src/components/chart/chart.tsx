import { useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import uPlot from 'uplot'
import type { AuditEntry } from 'torq-protocol'
import { copy } from '@/copy'
import { cluster, labelIndexes, spreadLabels } from '@/lib/chart-math'
import { eventKind } from '@/lib/audit'
import { formatInt } from '@/lib/format'
import './chart.css'
import { AlertCount, TipEvents, dateLine, dayLabel, hasAlert, markLabel, EventGlyph, type Mark } from './events'

/** Geometry (docs/designs/dashboard.md, Charts): the y gutter, the event lane's height, the x-label row. */
const GUTTER = 40
const LANE = 18
const FOOT = 28
/** Room around the canvas so the last point's dot and ring aren't cut at the plot's edge. */
const PAD = 8
const STILL_DAYS = 2

export interface ChartLine {
  id: string
  label: string
  /** The colour token's name, such as `--tq-series-1`. A canvas can't read CSS variables, so the chart resolves it. */
  token: string
  /** One value per day, null on a day with nothing to draw. */
  values: (number | null)[]
  /** A dashed 4-3 line for its whole length (the store build). */
  dash?: boolean
  /** Not a row in the tooltip (the band's edges). */
  hidden?: boolean
}

export interface ChartReference {
  kind: 'threshold' | 'previous'
  value: number
}

export interface ChartCursor {
  idx: number
  /** The chart that owns the pointer or the mark: only its tooltip shows. */
  owner: string
  /** The day index of the lane mark the cursor came from. */
  mark?: number
  pinned?: boolean
}

/** The crosshair shared by a page's charts. */
export function useChartGroup() {
  const [cursor, set] = useState<ChartCursor | null>(null)
  return useMemo(() => ({ cursor, set }), [cursor])
}
export type ChartGroup = ReturnType<typeof useChartGroup>

export interface ChartProps {
  id: string
  title: string
  days: string[]
  lines: ChartLine[]
  /** The failure-rate chart's Wilson band. */
  band?: { lower: (number | null)[]; upper: (number | null)[] }
  yMax: number
  ticks: number[]
  format: (value: number) => string
  /** The first line carries an 8% area fill when it is the only line. */
  plotHeight?: number
  references?: ChartReference[]
  events: AuditEntry[]
  /** First launches per day, shown as "n = 1,204" where the value is a rate. */
  sampleSizes?: number[]
  group: ChartGroup
  /** Only the first chart of a page has a tab stop in its lane. */
  laneTabbable?: boolean
  /** Labels at the right end of each line, in a 120 px gutter (the adoption chart). */
  endLabels?: { line: string; text: string; value: number }[]
  /** Rows start with the release's id in the tooltip (the adoption chart). */
  eventPrefix?: boolean
  summary: string
  /** Where an alert mark (an item opened or resolved) goes. Without it, the mark does nothing on Enter. */
  alertHref?: (entry: AuditEntry) => string | null
  /** A narrow band's "Still arriving" line under the plot. False when the page's own legend carries that row. */
  stillRow?: boolean
}

const PATTERNS: (number[] | undefined)[] = [undefined, [4, 3], [1, 3], [8, 3, 2, 3]]

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const on = () => setMatches(list.matches)
    list.addEventListener('change', on)
    on()
    return () => list.removeEventListener('change', on)
  }, [query])
  return matches
}

/** The theme as the page has it, so a change redraws the canvas: the `data-theme` attribute, and the system setting. */
function useThemeKey(): string {
  const dark = useMedia('(prefers-color-scheme: dark)')
  const [attr, setAttr] = useState(() => document.documentElement.dataset.theme ?? '')
  useEffect(() => {
    const observer = new MutationObserver(() => setAttr(document.documentElement.dataset.theme ?? ''))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return `${attr}|${dark}`
}

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry?.contentRect.width ?? 0)))
    observer.observe(node)
    setWidth(Math.round(node.getBoundingClientRect().width))
    return () => observer.disconnect()
  }, [ref])
  return width
}

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

let probe: CanvasRenderingContext2D | null = null
/** A colour with an alpha, for the fills: the canvas turns whatever the token holds into numbers. */
function withAlpha(color: string, alpha: number): string {
  probe ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!probe) return color
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = color
  probe.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0] = probe.getImageData(0, 0, 1, 1).data
  // The canvas takes eight-digit hex, so the alpha rides along without a colour function.
  return `#${[r, g, b, Math.round(alpha * 255)].map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

/** A 1 px (device) line sits on the pixel grid. */
const crisp = (value: number, ratio: number) => Math.round(value) + (Math.round(ratio) % 2 === 1 ? 0.5 : 0)

/**
 * One chart. uPlot draws the lines, the band, the hatch and the references on a canvas; the labels, the lane's marks,
 * the crosshair and the tooltip are DOM over it, so the marks are real buttons and the labels follow the page's fonts.
 */
export function Chart(props: ChartProps) {
  const { id, days, lines, band, yMax, ticks, format, events, group, endLabels, references = [] } = props
  const plotHeight = props.plotHeight ?? 180
  const frame = useRef<HTMLDivElement | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const width = useWidth(frame)
  const theme = useThemeKey()
  const forced = useMedia('(forced-colors: active)')
  const narrow = useMedia('(max-width: 639px)')
  const touch = useMedia('(pointer: coarse)')
  const navigate = useNavigate()
  const n = days.length

  const right = endLabels && !narrow ? 168 : 0
  const pw = Math.max(0, width - GUTTER - right)
  const ph = plotHeight
  const px = useCallback((i: number) => (n <= 1 ? 0 : (i / (n - 1)) * pw), [n, pw])
  const py = useCallback((v: number) => ph - (Math.min(v, yMax) / yMax) * ph, [ph, yMax])
  const stillStart = Math.max(0, n - 1 - STILL_DAYS)
  const empty = lines.every((line) => line.values.every((v) => v === null))

  // The canvas is drawn again when the data, the size, the theme or the density changes, never on a pointer move.
  const signature = JSON.stringify([
    days,
    lines,
    band,
    yMax,
    ticks,
    references,
    pw,
    ph,
    theme,
    forced,
    window.devicePixelRatio,
  ])
  const latest = useRef(props)
  latest.current = props
  useEffect(() => {
    const target = host.current
    if (!target || pw < 1 || empty) return
    const ratio = window.devicePixelRatio || 1
    const colors = {
      grid: token('--tq-chart-grid'),
      base: token('--tq-rule-strong'),
      hatch: token('--tq-chart-hatch'),
      card: token('--card'),
      threshold: token('--tq-threshold'),
      older: token('--tq-series-older'),
    }
    const text = forced ? 'CanvasText' : null
    // uPlot scales line widths by the pixel ratio but not dashes: a 4-3 dash is 4 CSS px on and 3 off at any density.
    const scaled = (pattern: number[] | undefined) => pattern?.map((v) => v * ratio)
    const xs = Array.from({ length: n }, (_, i) => i)
    const data: (number | null)[][] = [xs]
    const series: uPlot.Series[] = [{}]
    const single = lines.filter((l) => !l.hidden).length === 1
    lines.forEach((line, index) => {
      const color = text ?? token(line.token)
      const dash = scaled(forced ? PATTERNS[index % PATTERNS.length] : line.dash ? [4, 3] : undefined)
      const fill = single && !forced ? withAlpha(token(line.token), 0.08) : undefined
      const common = {
        stroke: color,
        width: 1.5,
        fill,
        points: { show: false },
        spanGaps: false,
        cap: 'round',
        join: 'round',
      } as const
      if (line.dash || forced) {
        // A round cap would fill the gaps of a 4-3 dash, so dashes are butt-capped.
        series.push({ ...common, dash, cap: 'butt' })
        data.push(line.values)
        return
      }
      series.push(common)
      data.push(line.values.map((v, i) => (i <= stillStart ? v : null)))
      series.push({ ...common, dash: scaled([4, 3]), cap: 'butt' })
      data.push(line.values.map((v, i) => (i >= stillStart ? v : null)))
    })
    const bands: uPlot.Band[] = []
    if (band) {
      const first = lines[0]
      const color = withAlpha(text ?? token(first?.token ?? '--tq-series-1'), 0.1)
      const upper = series.length
      series.push({ stroke: 'transparent', width: 0, points: { show: false }, spanGaps: false })
      data.push(band.upper)
      series.push({ stroke: 'transparent', width: 0, points: { show: false }, spanGaps: false })
      data.push(band.lower)
      bands.push({ series: [upper, upper + 1], fill: color })
    }

    const grid = (u: uPlot) => {
      const ctx = u.ctx
      const { left, top, width: w, height: h } = u.bbox
      ctx.save()
      ctx.lineWidth = ratio
      ctx.strokeStyle = colors.grid
      for (const tick of ticks) {
        if (tick === 0) continue
        const y = crisp(top + h - (tick / yMax) * h, ratio)
        ctx.beginPath()
        ctx.moveTo(left, y)
        ctx.lineTo(left + w, y)
        ctx.stroke()
      }
      // The hatch: a 1 px line every 6 px at the token's angle (102deg), over the "Still arriving" days.
      if (n > 1) {
        const x0 = left + (stillStart / (n - 1)) * w
        ctx.save()
        ctx.beginPath()
        ctx.rect(x0, top, left + w - x0, h)
        ctx.clip()
        ctx.strokeStyle = forced ? 'CanvasText' : colors.hatch
        ctx.lineWidth = ratio
        const slant = Math.tan((12 * Math.PI) / 180) * h
        const gap = (6 * ratio) / Math.cos((12 * Math.PI) / 180)
        for (let x = x0 - slant; x < left + w + slant; x += gap) {
          ctx.beginPath()
          ctx.moveTo(x + slant, top)
          ctx.lineTo(x, top + h)
          ctx.stroke()
        }
        ctx.restore()
        // The band's left edge: one crisp vertical line, so the slanted lines don't end in a sawtooth.
        const edge = crisp(x0, ratio)
        ctx.strokeStyle = forced ? 'CanvasText' : colors.hatch
        ctx.lineWidth = ratio
        ctx.beginPath()
        ctx.moveTo(edge, top)
        ctx.lineTo(edge, top + h)
        ctx.stroke()
      }
      // The baseline, then the previous release's level across its 14 days, under the series.
      ctx.strokeStyle = colors.base
      const base = crisp(top + h, ratio)
      ctx.beginPath()
      ctx.moveTo(left, base)
      ctx.lineTo(left + w, base)
      ctx.stroke()
      for (const ref of references) {
        if (ref.kind !== 'previous' || ref.value > yMax) continue
        const y = crisp(top + h - (ref.value / yMax) * h, ratio)
        const from = n > 1 ? left + (Math.max(0, n - 14) / (n - 1)) * w : left
        ctx.strokeStyle = forced ? 'CanvasText' : colors.older
        ctx.beginPath()
        ctx.moveTo(from, y)
        ctx.lineTo(left + w, y)
        ctx.stroke()
      }
      ctx.restore()
    }

    const over = (u: uPlot) => {
      const ctx = u.ctx
      const { left, top, width: w, height: h } = u.bbox
      ctx.save()
      for (const ref of references) {
        if (ref.kind !== 'threshold' || ref.value > yMax) continue
        const y = crisp(top + h - (ref.value / yMax) * h, ratio)
        ctx.strokeStyle = colors.threshold
        ctx.lineWidth = ratio
        ctx.setLineDash([2 * ratio, 3 * ratio])
        ctx.beginPath()
        ctx.moveTo(left, y)
        ctx.lineTo(left + w, y)
        ctx.stroke()
      }
      ctx.setLineDash([])
      ctx.restore()
    }

    const plot = new uPlot(
      {
        width: pw + 2 * PAD,
        height: ph + 2 * PAD,
        padding: [PAD, PAD, PAD, PAD],
        pxAlign: false,
        legend: { show: false },
        cursor: { show: false },
        select: { show: false, left: 0, top: 0, width: 0, height: 0 },
        axes: [{ show: false }, { show: false }],
        scales: {
          x: { time: false, range: () => [0, Math.max(1, n - 1)] },
          y: { range: () => [0, yMax] },
        },
        series,
        bands,
        hooks: { drawClear: [grid], draw: [over] },
      },
      data as uPlot.AlignedData,
      target,
    )
    return () => plot.destroy()
    // `signature` stands for everything the canvas reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, empty])

  // --- the lane's marks: one per event, merged when closer than 16 px (24 px on touch) ---
  const marks = useMemo<Mark[]>(() => {
    const placed = events
      .map((entry) => {
        if (eventKind(entry) === null) return null
        const idx = days.indexOf(entry.at.slice(0, 10))
        return idx < 0 ? null : { item: { entry, idx }, x: px(idx) }
      })
      .filter((m): m is { item: { entry: AuditEntry; idx: number }; x: number } => m !== null)
    return cluster(placed, touch ? 24 : 16).map((c) => {
      const entries = c.items.map((m) => m.item.entry)
      const idxs = c.items.map((m) => m.item.idx)
      return {
        idx: Math.max(...idxs),
        from: Math.min(...idxs),
        to: Math.max(...idxs),
        entries,
        alert: hasAlert(entries),
      }
    })
  }, [events, days, px, touch])

  const cursor = group.cursor
  const lane = useRef<(HTMLElement | null)[]>([])
  const [roving, setRoving] = useState(0)
  const laneKeys = (event: KeyboardEvent) => {
    const at = (i: number) => lane.current[Math.max(0, Math.min(marks.length - 1, i))]
    const current = lane.current.findIndex((el) => el === document.activeElement)
    const next =
      event.key === 'ArrowRight'
        ? current + 1
        : event.key === 'ArrowLeft'
          ? current - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? marks.length - 1
              : null
    if (next !== null) {
      event.preventDefault()
      const target = at(next)
      setRoving(Math.max(0, Math.min(marks.length - 1, next)))
      target?.focus()
    } else if (event.key === 'Escape') group.set(null)
  }

  // Escape hides the tooltip, and a tap outside unpins it.
  useEffect(() => {
    if (!cursor || cursor.owner !== id) return
    const key = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && group.set(null)
    const outside = (e: PointerEvent) => {
      if (cursor.pinned && !frame.current?.contains(e.target as Node)) group.set(null)
    }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('pointerdown', outside)
    }
  }, [cursor, id, group])

  const nearest = (clientX: number, within: number | null) => {
    const rect = (frame.current as HTMLElement).getBoundingClientRect()
    const x = clientX - rect.left - GUTTER
    const idx = Math.max(0, Math.min(n - 1, n <= 1 ? 0 : Math.round((x / pw) * (n - 1))))
    return within === null || Math.abs(px(idx) - x) <= within ? idx : null
  }
  const onMove = (event: React.PointerEvent) => {
    if (cursor?.pinned && cursor.owner === id) return
    if (event.pointerType === 'touch') return
    const idx = nearest(event.clientX, 24)
    group.set(idx === null ? null : { idx, owner: id })
  }
  const onDown = (event: React.PointerEvent) => {
    if (event.pointerType !== 'touch') return
    const idx = nearest(event.clientX, null)
    if (idx === null) return
    group.set(cursor?.pinned && cursor.idx === idx && cursor.owner === id ? null : { idx, owner: id, pinned: true })
  }

  const point = cursor?.idx ?? null
  const cursorMark = cursor?.mark === undefined ? undefined : marks.find((m) => m.idx === cursor.mark)
  const chipOnly = cursorMark !== undefined && cursorMark.from !== cursorMark.to
  const dayEvents = useMemo(() => {
    if (point === null) return []
    if (chipOnly) return cursorMark!.entries
    return events.filter((e) => eventKind(e) !== null && e.at.slice(0, 10) === days[point])
  }, [events, days, point, chipOnly, cursorMark])

  // About 76 px a label ("30 Nov", and "5 Dec UTC" at the end), so a narrow plot shows fewer.
  const shownX = labelIndexes(n, Math.max(2, Math.min(6, Math.floor(pw / 76))))
  const labelled = endLabels && !narrow ? endLabels : []
  const ys = spreadLabels(
    labelled.map((l) => py(l.value)),
    16,
    0,
    ph,
  )
  const height = LANE + ph + FOOT
  const bandWide = pw > 0 && n > 1 && ((n - 1 - stillStart) / (n - 1)) * pw >= 88
  const flip = point !== null && n > 1 && point / (n - 1) > 0.55

  return (
    <>
      <div ref={frame} className="chart-frame" style={{ height }} data-chart={id}>
        {/* Y labels, right-aligned in the 40 px gutter. */}
        {pw > 0
          ? (ticks.includes(0) ? ticks : [0, ...ticks]).map((tick) => (
              <span key={tick} className="chart-axis chart-ylabel num" style={{ top: LANE + py(tick) }}>
                {format(tick)}
              </span>
            ))
          : null}
        <div
          ref={host}
          className="chart-canvas"
          style={{ left: GUTTER - PAD, top: LANE - PAD, width: pw + 2 * PAD, height: ph + 2 * PAD }}
          aria-hidden="true"
        />
        {/* X labels: at most six, the first and last always; "UTC" once, at the right end. */}
        {pw > 0
          ? shownX.map((i, k) => {
              const end = k === shownX.length - 1 && n > 1
              return (
                <span
                  key={i}
                  className="chart-axis chart-xlabel num"
                  data-end={end || undefined}
                  style={{ left: GUTTER + px(i), top: LANE + ph + 8 }}
                >
                  {dayLabel(days[i]!)}
                  {end ? ` ${copy.chart.utc}` : ''}
                </span>
              )
            })
          : null}
        {!empty && bandWide ? (
          <span className="chart-still" style={{ left: GUTTER + px(stillStart) + 4, top: LANE + 4 }}>
            {copy.chart.stillArriving}
          </span>
        ) : null}
        {empty ? (
          <div className="chart-empty" style={{ left: GUTTER, top: LANE, width: pw, height: ph }}>
            {copy.chart.empty}
          </div>
        ) : null}
        {labelled.map((label, index) => {
          const line = lines.find((l) => l.id === label.line)
          const moved = Math.abs(ys[index]! - py(label.value)) > 1
          return (
            <span key={label.line}>
              {moved ? (
                <span className="chart-leader" style={{ left: GUTTER + pw, width: 8, top: LANE + py(label.value) }} />
              ) : null}
              <span
                className="chart-end"
                style={{
                  left: GUTTER + pw + 16,
                  top: LANE + ys[index]!,
                  color: 'var(--foreground)',
                }}
              >
                <svg
                  width="12"
                  height="4"
                  aria-hidden="true"
                  style={{ color: forced ? 'CanvasText' : `var(${line?.token ?? '--foreground'})` }}
                >
                  <line
                    x1="0"
                    y1="2"
                    x2="12"
                    y2="2"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeDasharray={line?.dash ? '4 3' : undefined}
                  />
                </svg>
                {label.text}
              </span>
            </span>
          )
        })}

        {/* Guides, one per mark, from just under its glyph to the baseline. */}
        {pw > 0
          ? marks.map((mark) => (
              <span
                key={mark.idx}
                className="chart-guide"
                data-on={cursor?.owner === id && cursor.mark === mark.idx ? '' : undefined}
                style={{ left: GUTTER + px(mark.idx), top: 16, height: ph + 2 }}
              />
            ))
          : null}

        {/* The plot: pointer and crosshair. It is the chart as one image for screen readers. */}
        <div
          className="chart-plot"
          role="img"
          aria-label={props.summary}
          style={{ left: GUTTER, top: LANE, width: pw, height: ph }}
          onPointerMove={onMove}
          onPointerDown={onDown}
          onPointerLeave={() => {
            if (!(cursor?.pinned && cursor.owner === id) && cursor?.owner === id) group.set(null)
          }}
        >
          {/* The last point of each line: a 3 px dot with a 2 px ring. DOM, so the canvas edge can't cut it. */}
          {pw > 0 && !empty
            ? lines
                .filter((line) => !line.hidden)
                .map((line) => {
                  let last = line.values.length - 1
                  while (last >= 0 && line.values[last] === null) last--
                  if (last < 0) return null
                  return (
                    <span
                      key={line.id}
                      className="chart-dot"
                      data-last=""
                      style={{
                        left: px(last),
                        top: py(line.values[last]!),
                        background: forced ? 'CanvasText' : `var(${line.token})`,
                      }}
                    />
                  )
                })
            : null}
          {point !== null && pw > 0 ? (
            <>
              <span className="chart-cross" style={{ left: px(point) }} />
              {lines.map((line) => {
                const value = line.values[point]
                if (value === null || value === undefined) return null
                return (
                  <span
                    key={line.id}
                    className="chart-dot"
                    style={{
                      left: px(point),
                      top: py(value),
                      background: forced ? 'CanvasText' : `var(${line.token})`,
                    }}
                  />
                )
              })}
            </>
          ) : null}
        </div>

        {/* The lane: real buttons over the canvas. One tab stop; arrows, Home and End move between marks. */}
        <div
          className="chart-lane"
          style={{ left: GUTTER, width: pw }}
          role="group"
          aria-label={copy.chart.events}
          aria-hidden={props.laneTabbable ? undefined : true}
          onKeyDown={laneKeys}
        >
          {marks.map((mark, index) => {
            const x = Math.max(6, Math.min(pw + 6, px(mark.idx)))
            const label = markLabel(mark, days)
            const entry = mark.entries[mark.entries.length - 1]!
            const href =
              mark.entries.length === 1 && (entry.action === 'item.opened' || entry.action === 'item.resolved')
                ? (props.alertHref?.(entry) ?? null)
                : null
            const events = {
              tabIndex: props.laneTabbable && index === Math.min(roving, marks.length - 1) ? 0 : -1,
              'aria-label': label,
              onPointerEnter: () => group.set({ idx: mark.idx, owner: id, mark: mark.idx }),
              onPointerLeave: () => group.set(null),
              onFocus: () => group.set({ idx: mark.idx, owner: id, mark: mark.idx }),
              onBlur: () => group.set(null),
              onClick: () => {
                if (href) void navigate({ to: href as never })
                else group.set({ idx: mark.idx, owner: id, mark: mark.idx, pinned: true })
              },
              ref: (el: HTMLButtonElement | null) => {
                lane.current[index] = el
              },
            }
            return mark.entries.length === 1 ? (
              <button key={mark.idx} type="button" className="chart-mark" style={{ left: x }} {...events}>
                <EventGlyph entry={entry} />
              </button>
            ) : (
              <button key={mark.idx} type="button" className="chart-chip" style={{ left: x }} {...events}>
                {mark.alert ? (
                  <AlertCount count={mark.entries.length} />
                ) : (
                  <span className="num">{mark.entries.length}</span>
                )}
              </button>
            )
          })}
        </div>

        {/* One tooltip, on the chart that owns the cursor. It carries the day's events when it has them. */}
        {cursor && cursor.owner === id && point !== null && pw > 0 ? (
          <div
            role="status"
            className="chart-tip"
            data-events={dayEvents.length > 0 ? '' : undefined}
            style={{
              top: LANE + 8,
              left: GUTTER + px(point) + (flip ? -12 : 12),
              transform: flip ? 'translateX(-100%)' : undefined,
            }}
          >
            <div className="d">
              {dateLine(
                days,
                cursorMark && chipOnly ? cursorMark.from : point,
                cursorMark && chipOnly ? cursorMark.to : point,
              )}
            </div>
            {chipOnly
              ? null
              : lines
                  .filter((l) => !l.hidden && l.values[point] !== null && l.values[point] !== undefined)
                  .map((line) => (
                    <div className="row" key={line.id}>
                      <span className="sw" style={{ background: forced ? 'CanvasText' : `var(${line.token})` }} />
                      <span>{line.label}</span>
                      <span className="v num">{format(line.values[point]!)}</span>
                    </div>
                  ))}
            {!chipOnly && props.sampleSizes && props.sampleSizes[point] !== undefined ? (
              <div className="n num">{copy.chart.sampleSize(formatInt(props.sampleSizes[point]!))}</div>
            ) : null}
            {dayEvents.length > 0 ? (
              <TipEvents entries={dayEvents} withDay={chipOnly} prefix={props.eventPrefix} />
            ) : null}
          </div>
        ) : null}
      </div>
      {/* A band too narrow for its label moves the label to a line under the plot, with the days it covers. */}
      {!empty && !bandWide && n > 1 && props.stillRow !== false ? (
        <p className="chart-still-row">
          <span className="swatch-hatch" aria-hidden="true" />
          {copy.chart.stillArriving}
          <span className="num text-subtle">
            {dayLabel(days[Math.max(0, n - STILL_DAYS)]!)}–{dayLabel(days[n - 1]!)}
          </span>
        </p>
      ) : null}
    </>
  )
}

/** Loading: the lane left empty, then the plot rectangle with the hatch at 50%. No axis text and no fake line. */
export function ChartSkeleton({ plotHeight = 180, right = 0 }: { plotHeight?: number; right?: number }) {
  return (
    <div className="chart-frame" style={{ height: LANE + plotHeight + FOOT }} aria-hidden="true">
      <div className="absolute rounded-4 bg-muted" style={{ left: GUTTER, right, top: LANE, height: plotHeight }}>
        <div
          className="size-full rounded-4 opacity-50"
          style={{
            backgroundImage:
              'repeating-linear-gradient(var(--tq-hatch-angle), transparent 0 5px, var(--tq-hatch) 5px 6px)',
          }}
        />
      </div>
    </div>
  )
}
