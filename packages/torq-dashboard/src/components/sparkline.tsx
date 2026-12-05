/** A small line of values in the first series colour: no axes, no frame. It states its figures in its label. */
export function Sparkline({
  values,
  label,
  width = 96,
  height = 28,
}: {
  values: number[]
  label: string
  width?: number
  height?: number
}) {
  if (values.length < 2) return <svg width={width} height={height} role="img" aria-label={label} />
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pad = 2
  const points = values
    .map((value, index) => {
      const x = pad + (index / (values.length - 1)) * (width - pad * 2)
      const y = height - pad - ((value - min) / span) * (height - pad * 2)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
      data-slot="sparkline"
      fill="none"
    >
      <polyline
        points={points}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        className="stroke-series-1"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}
