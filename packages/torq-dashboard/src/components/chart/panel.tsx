import { useId, useState, type ReactNode } from 'react'
import { Panel } from '@/components/panel'
import { Button } from '@/components/ui/button'
import { copy } from '@/copy'
import { dayLabel } from './events'

export interface TableColumn {
  label: string
  values: string[]
}

/** The chart's data as a table: a date, a column per series, and the events of each day joined by "; ". */
export function ChartTable({
  days,
  columns,
  events,
  caption,
  truncated,
}: {
  days: string[]
  columns: TableColumn[]
  /** The sentences of each day's events. */
  events: string[][]
  caption?: ReactNode
  truncated?: boolean
}) {
  const hasEvents = events.some((e) => e.length > 0)
  return (
    <table className="chart-table">
      <thead>
        <tr>
          <th scope="col">{copy.chart.date}</th>
          {columns.map((c) => (
            <th scope="col" key={c.label} className="num">
              {c.label}
            </th>
          ))}
          {hasEvents || truncated ? <th scope="col">{copy.chart.events}</th> : null}
        </tr>
      </thead>
      <tbody>
        {days
          .map((day, i) => ({ day, i }))
          .reverse()
          .map(({ day, i }) => (
            <tr key={day}>
              <th scope="row" className="num">
                {dayLabel(day)}
              </th>
              {columns.map((c) => (
                <td key={c.label} className="num">
                  {c.values[i]}
                </td>
              ))}
              {hasEvents || truncated ? <td>{events[i]?.join('; ')}</td> : null}
            </tr>
          ))}
      </tbody>
      {caption || truncated ? (
        <caption>
          {caption}
          {caption && truncated ? ' ' : null}
          {truncated ? copy.chart.olderEvents : null}
        </caption>
      ) : null}
    </table>
  )
}

/**
 * A chart's card: the title and its keys on one row, "Show as table" under the plot's edge, and the chart or its table.
 * No screen styles a chart itself.
 */
export function ChartPanel({
  title,
  keys,
  actions,
  chart,
  table,
  footer,
}: {
  title: string
  keys?: ReactNode
  /** Beside "Show as table", at the header's right: the range toggle. */
  actions?: ReactNode
  chart: ReactNode
  table: ReactNode
  footer?: ReactNode
}) {
  const [asTable, setAsTable] = useState(false)
  const id = useId()
  return (
    <Panel className="p-4">
      <div className="chart-head">
        <h3 className="t-button text-foreground">{title}</h3>
        {keys ? <div className="chart-keys">{keys}</div> : null}
        <div className="chart-actions">
          {actions ? <div className="chart-range">{actions}</div> : null}
          <Button
            className="chart-table-btn"
            variant="ghost"
            size="sm"
            aria-controls={id}
            aria-pressed={asTable}
            onClick={() => setAsTable((v) => !v)}
          >
            {asTable ? copy.chart.showChart : copy.chart.showTable}
          </Button>
        </div>
      </div>
      <div id={id}>{asTable ? table : chart}</div>
      {asTable ? null : footer}
    </Panel>
  )
}
