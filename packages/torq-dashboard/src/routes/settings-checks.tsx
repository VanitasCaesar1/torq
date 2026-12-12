import { useQueryClient } from '@tanstack/react-query'
import { TriangleAlert } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { CHECK_KINDS, MAX_GROUP_THRESHOLD, MIN_SAMPLE_FLOOR, type CheckKind, type CheckSetting } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { ApiError, api, keys, useCheckSettings, useMe } from '@/lib/api'
import { useOnline } from '@/lib/online'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { keepFieldFocus } from '@/lib/forms'

/** One input of a check: which setting it edits, its label, its unit and its rule. */
type FieldId = 'threshold' | 'minSample'
interface Input_ {
  id: FieldId
  label: string
  unit?: string
  /** `percent` is 0.1 to 99.9 (the server takes a fraction below 1); `hours`, `count` and `reports` are whole numbers. */
  rule: 'percent' | 'hours' | 'count' | 'reports'
}

const words = copy.checks

/** The inputs each check shows (docs/designs/dashboard.md, Settings → Checks). A field a check doesn't show keeps its value. */
const INPUTS: Record<CheckKind, Input_[]> = {
  failure_rate: [
    { id: 'threshold', label: words.labels.threshold, unit: words.units.percent, rule: 'percent' },
    { id: 'minSample', label: words.labels.minLaunches, rule: 'count' },
  ],
  regression: [{ id: 'minSample', label: words.labels.minLaunches, rule: 'count' }],
  no_healthy_launches: [
    { id: 'threshold', label: words.labels.after, unit: words.units.hours, rule: 'hours' },
    { id: 'minSample', label: words.labels.minDownloads, rule: 'count' },
  ],
  server_outdated: [],
  server_keys: [],
  rollout_waiting: [{ id: 'threshold', label: words.labels.after, unit: words.units.hours, rule: 'hours' }],
  new_error_group: [
    { id: 'threshold', label: words.labels.reports, rule: 'reports' },
    { id: 'minSample', label: words.labels.minLaunches, rule: 'count' },
  ],
}

/** The text a field shows for a stored value: a fraction becomes a percentage. */
const shown = (kind: CheckKind, field: FieldId, setting: CheckSetting): string => {
  const value = setting[field]
  if (value === null) return ''
  return String(kind === 'failure_rate' && field === 'threshold' ? Number((value * 100).toFixed(2)) : value)
}

/** The rule's message for a typed value, or null when it holds. The server's own floor is 20 for every sample. */
export function problemOf(rule: Input_['rule'], text: string): string | null {
  const value = text.trim()
  if (value === '' || !/^\d+(\.\d+)?$/.test(value))
    return rule === 'percent' ? words.errors.percent : words.errors.whole
  const n = Number(value)
  if (rule === 'percent') return n >= 0.1 && n <= 99.9 ? null : words.errors.percent
  if (!Number.isInteger(n)) return words.errors.whole
  if (rule === 'hours') return n >= 1 ? null : words.errors.whole
  if (rule === 'reports') return n >= 1 && n <= MAX_GROUP_THRESHOLD ? null : words.errors.reports
  return n >= MIN_SAMPLE_FLOOR ? null : words.errors.sample
}

type Draft = { enabled: boolean; threshold: string; minSample: string }
type Drafts = Record<CheckKind, Draft>

const draftsOf = (settings: CheckSetting[]): Drafts =>
  Object.fromEntries(
    settings.map((s) => [
      s.kind,
      { enabled: s.enabled, threshold: shown(s.kind, 'threshold', s), minSample: shown(s.kind, 'minSample', s) },
    ]),
  ) as Drafts

/** The body of the `PUT`: every kind, with the typed values (a percentage back to a fraction). */
export function bodyOf(settings: CheckSetting[], drafts: Drafts, autoPause: boolean): CheckSetting[] {
  return settings.map((s) => {
    const d = drafts[s.kind]
    const threshold = s.threshold === null ? null : Number(d.threshold)
    return {
      kind: s.kind,
      enabled: d.enabled,
      threshold:
        threshold === null ? null : s.kind === 'failure_rate' ? Number((threshold / 100).toFixed(6)) : threshold,
      minSample: s.minSample === null ? null : Number(d.minSample),
      autoPause: s.kind === 'failure_rate' ? autoPause : false,
    }
  })
}

/** A 128 px input with its label above (no wrap) and its unit inside on the right, in muted. Numbers align right. */
function NumberField({
  label,
  unit,
  value,
  error,
  disabled,
  onChange,
  onBlur,
}: {
  label: string
  unit?: string
  value: string
  error: string | null
  disabled: boolean
  onChange: (value: string) => void
  onBlur: () => void
}) {
  const id = useId()
  return (
    <div className="flex w-32 flex-col gap-1.5 max-sm:w-auto max-sm:min-w-0 max-sm:flex-1">
      <label htmlFor={id} className="t-label whitespace-nowrap">
        {label}
      </label>
      <div className="relative">
        <Input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
          className={cn('num text-right', unit && 'pr-8')}
        />
        {unit ? (
          <span className="t-secondary pointer-events-none absolute inset-y-0 right-2.5 flex items-center">{unit}</span>
        ) : null}
      </div>
      {error ? (
        <p id={`${id}-error`} className="flex items-start gap-1.5 text-[12px] leading-4 text-crit-text">
          <span className="mt-px flex-none text-crit-icon">
            <Icon icon={TriangleAlert} size={12} />
          </span>
          {error}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Settings → Checks (owner). One Panel with a row per check: a switch, the name and one line, and the inputs on the
 * right. A switched-off row keeps its inputs, disabled. A second Panel holds Auto-pause. `Save changes` sends every kind
 * in one `PUT`. A field is checked when focus leaves it.
 */
export function Checks() {
  const query = useCheckSettings()
  const client = useQueryClient()
  const online = useOnline()
  // On Docker one process serves both, so the device Worker check has nothing to compare. A missing `target` is Cloudflare.
  const docker = useMe().data?.deployment.target === 'docker'
  const [drafts, setDrafts] = useState<Drafts | null>(null)
  const [pause, setPause] = useState<boolean | null>(null)
  const [errors, setErrors] = useState<Record<string, string | null>>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const form = useRef<HTMLDivElement | null>(null)

  const settings = query.data
  const current = drafts ?? (settings ? draftsOf(settings) : null)
  const savedPause = settings?.find((s) => s.kind === 'failure_rate')?.autoPause ?? false
  const autoPause = pause ?? savedPause
  // Save stays off until a field or a switch differs from what the server holds, and goes off again when the edit is
  // put back or after a save (the answer replaces `settings`).
  const dirty =
    settings !== undefined &&
    current !== null &&
    (autoPause !== savedPause || JSON.stringify(current) !== JSON.stringify(draftsOf(settings)))

  const update = (kind: CheckKind, patch: Partial<Draft>) => {
    if (!current) return
    setDrafts({ ...current, [kind]: { ...current[kind], ...patch } })
    setFailure(null)
  }
  const check = (kind: CheckKind, input: Input_, text: string) =>
    setErrors((e) => ({ ...e, [`${kind}.${input.id}`]: problemOf(input.rule, text) }))

  const save = async () => {
    if (!settings || !current || busy || !dirty) return
    const next: Record<string, string | null> = {}
    for (const kind of CHECK_KINDS) {
      for (const input of INPUTS[kind]) next[`${kind}.${input.id}`] = problemOf(input.rule, current[kind][input.id])
    }
    setErrors(next)
    if (Object.values(next).some(Boolean)) {
      // Focus goes to the first field that is wrong.
      window.setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0)
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      const saved = await api<CheckSetting[]>('/v1/dash/check-settings', {
        method: 'PUT',
        body: bodyOf(settings, current, autoPause),
      })
      client.setQueryData(keys.checkSettings, saved)
      void client.invalidateQueries({ queryKey: keys.me })
      setDrafts(null)
      setPause(null)
      toast.show(words.saved)
    } catch (error) {
      setFailure(
        words.failed(
          error instanceof ApiError && error.code !== 'offline'
            ? copy.errors.serverSentence(error.message)
            : copy.errors.networkLine,
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  const skeleton = (
    <div className="flex flex-col gap-4" aria-hidden="true">
      <Panel>
        {CHECK_KINDS.map((kind) => (
          <div key={kind} className="flex min-h-[72px] items-center gap-3 border-b border-border p-4 last:border-0">
            <Bar width={32} className="h-[18px]" />
            <Bar width="40%" />
          </div>
        ))}
      </Panel>
    </div>
  )

  return (
    <Region ready={settings !== undefined || query.isError} skeleton={skeleton} data-stable="checks">
      {query.isError && !settings ? (
        <Panel>
          <PanelError
            what={copy.errors.what.checks}
            error={query.error}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        </Panel>
      ) : settings && current ? (
        <div ref={form} className="flex flex-col">
          <Panel className="overflow-clip">
            {CHECK_KINDS.map((kind) => {
              const draft = current[kind]
              const inputs = INPUTS[kind]
              return (
                <div
                  key={kind}
                  data-kind={kind}
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-x-3 gap-y-3 border-b border-border p-4 last:border-0 max-sm:grid-cols-[auto_minmax(0,1fr)]"
                >
                  <Switch
                    checked={draft.enabled}
                    onCheckedChange={(on) => update(kind, { enabled: on })}
                    aria-label={words.switchLabel(words.names[kind])}
                    className="self-start max-sm:self-center"
                  />
                  <div className="min-w-0 max-sm:contents">
                    <div className="t-cell font-medium max-sm:col-start-2 max-sm:row-start-1">{words.names[kind]}</div>
                    <p className="t-secondary mt-0.5 max-sm:col-span-2 max-sm:row-start-2 max-sm:mt-0">
                      {kind === 'server_outdated' && docker ? words.dockerLine : words.lines[kind]}
                    </p>
                    {words.notes[kind] ? (
                      <p
                        className="t-secondary mt-0.5 max-sm:col-span-2 max-sm:row-start-3 max-sm:mt-0"
                        data-slot="check-note"
                      >
                        {words.notes[kind]}
                      </p>
                    ) : null}
                  </div>
                  {inputs.length > 0 ? (
                    <div
                      className={`flex items-end gap-3 max-sm:col-span-2 ${words.notes[kind] ? 'max-sm:row-start-4' : 'max-sm:row-start-3'}`}
                    >
                      {inputs.map((input) => (
                        <NumberField
                          key={input.id}
                          label={input.label}
                          unit={input.unit}
                          value={draft[input.id]}
                          error={errors[`${kind}.${input.id}`] ?? null}
                          disabled={!draft.enabled}
                          onChange={(value) => {
                            update(kind, { [input.id]: value })
                            // A field that was wrong is checked again as it is typed, so the message goes when it holds.
                            if (errors[`${kind}.${input.id}`]) check(kind, input, value)
                          }}
                          onBlur={() => check(kind, input, draft[input.id])}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </Panel>

          <Panel className="mt-4 p-4">
            <div className="flex items-start gap-3">
              <Switch
                checked={autoPause}
                onCheckedChange={(on) => {
                  setPause(on)
                  setFailure(null)
                }}
                aria-label={words.switchLabel(words.autoPause.name)}
                className="mt-0.5"
              />
              <div className="min-w-0">
                <div className="t-cell font-medium">{words.autoPause.name}</div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {words.autoPause.lines.map((line) => (
                    <p key={line} className="t-secondary">
                      {line}
                    </p>
                  ))}
                </div>
              </div>
            </div>
          </Panel>

          {failure ? (
            <p
              role="alert"
              className="t-cell mt-4 flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
            >
              <span className="mt-0.5 flex-none text-crit-icon">
                <Icon icon={TriangleAlert} />
              </span>
              <span className="min-w-0">{failure}</span>
            </p>
          ) : null}

          <div className="mt-6">
            <Tooltip content={online ? undefined : copy.errors.offlineTooltip}>
              <Button
                variant="primary"
                disabled={!online || !dirty}
                busy={busy}
                busyLabel={words.saving}
                data-action="save-checks"
                onMouseDown={keepFieldFocus}
                onClick={() => void save()}
              >
                {words.save}
              </Button>
            </Tooltip>
          </div>
        </div>
      ) : null}
    </Region>
  )
}
