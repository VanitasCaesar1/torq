import { formatDwell, rampSentence, type DashRelease, type Ramp } from 'torq-protocol'

/** `ios v14`, or `ios` and the release id when the server sent no label. */
export const releaseName = (release: Pick<DashRelease, 'platform' | 'label' | 'id'>): string =>
  typeof release.label === 'number' ? `${release.platform} v${release.label}` : `${release.platform} ${release.id}`

const clock = (iso: string): string => `${new Date(iso).toISOString().slice(11, 16)} UTC`

/** `1h 20m`, `45m`, `2h`. */
function span(minutes: number): string {
  const whole = Math.max(0, Math.floor(minutes))
  const hours = Math.floor(whole / 60)
  const rest = whole % 60
  if (hours === 0) return `${rest}m`
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

const percent = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`

const row = (label: string, text: string): string => `  ${label.padEnd(11)}${text}`

function comparedText(ramp: Ramp): string {
  const c = ramp.detail?.comparison
  if (!c) return 'no earlier release on this framework id to compare with'
  const name = c.label === null ? c.releaseId : `v${c.label}`
  const rates =
    ramp.detail !== null && ramp.detail.rate !== null && c.n > 0
      ? ` (${percent(ramp.detail.rate)} against ${percent(c.failed / c.n)})`
      : ''
  switch (c.verdict) {
    case 'too_few_a':
      return `${name}: too few launches on this step to compare`
    case 'too_few_b':
      return `${name}: too few launches on ${name} to compare`
    case 'higher':
      return `${name}: this step fails more often${rates}`
    case 'lower':
      return `${name}: this step fails less often${rates}`
    case 'same':
      return `${name}: no clear difference${rates}`
  }
}

/** The text of `torq rollout --status`. */
export function formatRampStatus(release: DashRelease, ramp: Ramp | null, state: string): string[] {
  const shown = release.id.length > 8 ? `${release.id.slice(0, 8)}…` : release.id
  const head = `${releaseName(release)} (${shown}): rollout ${release.rolloutPercent}%, ${state}`
  if (ramp === null) return [`${head}, no ramp`]

  const current = ramp.state === 'active' || ramp.state === 'held'
  const step = `step ${ramp.step + 1} of ${ramp.steps.length}`
  const suffix =
    ramp.state === 'active'
      ? `ramp ${step}`
      : ramp.state === 'held'
        ? `ramp held, ${step}`
        : ramp.state === 'done'
          ? 'ramp finished'
          : 'ramp ended'
  const lines = [`${head}, ${suffix}`]
  lines.push(row('steps', ramp.steps.map((s, i) => (current && i === ramp.step ? `[${s}%]` : `${s}%`)).join(' → ')))
  const d = ramp.detail
  if (current) {
    const earliest = clock(new Date(Date.parse(ramp.stepStartedAt) + ramp.dwellMinutes * 60_000).toISOString())
    const dwell = formatDwell(ramp.dwellMinutes)
    if (d === null) {
      lines.push(row('dwell', `${dwell} (${earliest} at the earliest)`))
    } else if (d.elapsedMinutes >= ramp.dwellMinutes) {
      lines.push(row('dwell', `${dwell}, over at ${earliest}`))
    } else {
      lines.push(row('dwell', `${dwell}, ${span(d.elapsedMinutes)} so far (${earliest} at the earliest)`))
    }
  } else {
    lines.push(row('dwell', formatDwell(ramp.dwellMinutes)))
  }
  if (d !== null) {
    const rate =
      d.rate === null || d.lower === null || d.upper === null
        ? 'no rate yet'
        : `rate ${percent(d.rate)} (${(d.lower * 100).toFixed(1)} to ${percent(d.upper)})`
    lines.push(
      row(
        'this step',
        `${d.n} ${d.n === 1 ? 'launch' : 'launches'}, ${d.failed} failed: ${rate}, threshold ${Number((ramp.threshold * 100).toFixed(1))}%`,
      ),
      row('failures', `${d.failed}, cap now ${d.capNow} (${d.capAtDwell} at the dwell's end)`),
      row('compared', comparedText(ramp)),
    )
  }
  // The sentence says why the ramp has not moved, what held it, or how it ended.
  const sentence = rampSentence(ramp, { release: typeof release.label === 'number' ? release.label : null })
  if (ramp.state === 'held') lines.push(row('held', sentence))
  else if (!current) lines.push(row('ended', sentence))
  else if (sentence.startsWith('Waiting '))
    lines.push(row('waiting', sentence.slice('Waiting '.length).replace(/\.$/, '')))
  else lines.push(row('waiting', sentence))
  lines.push(row('checked', ramp.checkedAt === null ? 'not yet' : clock(ramp.checkedAt)))
  return lines
}

/** The JSON of `--status --json`: the release's identity, and the API's ramp or null. */
export function rampStatusJson(release: DashRelease, ramp: Ramp | null, state: string): string {
  const { id, label, platform, channel, rolloutPercent } = release
  return JSON.stringify({ release: { id, label, platform, channel, rolloutPercent, state }, ramp }, null, 2)
}
