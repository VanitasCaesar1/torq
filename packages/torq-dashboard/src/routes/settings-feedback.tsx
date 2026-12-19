import { useQueryClient } from '@tanstack/react-query'
import { TriangleAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import type { DashSettings, PatchSettingsRequest } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Link, inlineLink } from '@/components/link'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { api, keys, useSettings } from '@/lib/api'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { keepFieldFocus } from '@/lib/forms'

const words = copy.settings.feedback

/** The server counts a megabyte as 2^20 bytes: its default of 209,715,200 is the 200 the form shows. */
export const BYTES_PER_MB = 1_048_576

type FieldId = 'retention' | 'reports' | 'screenshots' | 'errors' | 'builds' | 'launchRows'
type Draft = Record<FieldId, string>

/** The text a field shows for a stored value. Whole megabytes show whole; anything else keeps its decimals. */
export const draftOf = (settings: DashSettings): Draft => ({
  retention: String(settings.retentionDays),
  reports: String(settings.feedbackDailyReports),
  screenshots: String(Number((settings.feedbackDailyBytes / BYTES_PER_MB).toFixed(2))),
  errors: String(settings.errorDaily),
  builds: String(settings.launchNewBinaries),
  launchRows: String(settings.launchNewEmbeddedRows),
})

/** The new error groups a day: 0 stops them, and the server refuses more than 50,000. */
export const MAX_ERROR_GROUPS = 50_000

/** The new builds and the new embedded count rows a day that launches may add. The server refuses 0 and more. */
export const MAX_LAUNCH_BUILDS = 100_000
export const MAX_LAUNCH_ROWS = 1_000_000

/** The whole number a field holds, or null when it isn't one: `min` or more, and one the server can keep exactly. */
export function wholeOf(text: string, min = 1, max = Number.MAX_SAFE_INTEGER): number | null {
  const value = text.trim()
  if (!/^\d+$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null
}

/** A field's own value, by the range its message names. */
const valueOf = (id: FieldId, text: string): number | null =>
  id === 'errors'
    ? wholeOf(text, 0, MAX_ERROR_GROUPS)
    : id === 'builds'
      ? wholeOf(text, 1, MAX_LAUNCH_BUILDS)
      : id === 'launchRows'
        ? wholeOf(text, 1, MAX_LAUNCH_ROWS)
        : wholeOf(text)

/** The keys that differ from what the server holds, in the server's units. Null when a field isn't a whole number. */
export function changesOf(settings: DashSettings, draft: Draft): PatchSettingsRequest | null {
  const retention = wholeOf(draft.retention)
  const reports = wholeOf(draft.reports)
  const megabytes = wholeOf(draft.screenshots)
  const errors = valueOf('errors', draft.errors)
  const builds = valueOf('builds', draft.builds)
  const launchRows = valueOf('launchRows', draft.launchRows)
  if (
    retention === null ||
    reports === null ||
    megabytes === null ||
    errors === null ||
    builds === null ||
    launchRows === null
  ) {
    return null
  }
  const bytes = megabytes * BYTES_PER_MB
  if (!Number.isSafeInteger(bytes)) return null
  // A megabyte count that shows what the server holds (to two places) is left alone: it would round the stored bytes.
  const same = draftOf(settings)
  return {
    ...(draft.retention !== same.retention ? { retentionDays: retention } : {}),
    ...(draft.reports !== same.reports ? { feedbackDailyReports: reports } : {}),
    ...(draft.screenshots !== same.screenshots ? { feedbackDailyBytes: bytes } : {}),
    ...(draft.errors !== same.errors ? { errorDaily: errors } : {}),
    ...(draft.builds !== same.builds ? { launchNewBinaries: builds } : {}),
    ...(draft.launchRows !== same.launchRows ? { launchNewEmbeddedRows: launchRows } : {}),
  }
}

/** An input with its unit inside on the right, in muted. 160 px wide: numbers are short. */
function NumberInput({
  id,
  value,
  unit,
  error,
  disabled,
  onChange,
  onBlur,
}: {
  id: string
  value: string
  unit?: string
  error: string | null
  disabled: boolean
  onChange: (value: string) => void
  onBlur: () => void
}) {
  return (
    <div className="relative w-40 max-sm:w-full">
      <Input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        readOnly={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={[error ? `${id}-error` : null, `${id}-help`].filter(Boolean).join(' ')}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        className={cn('num text-right', unit && 'pr-12')}
      />
      {unit ? (
        <span className="t-secondary pointer-events-none absolute inset-y-0 right-2.5 flex items-center">{unit}</span>
      ) : null}
    </div>
  )
}

/**
 * Settings → Feedback (owner). A 480 px form: how long reports are kept, the two daily caps for the whole
 * deployment, and the day's budgets of new error groups, new builds and new embedded count rows. `Save changes` stays off until something changes, and sends only what changed, in one
 * `PATCH /v1/dash/settings`. A field is checked when focus leaves it.
 */
export function FeedbackSettings() {
  const query = useSettings()
  const client = useQueryClient()
  const online = useOnline()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [errors, setErrors] = useState<Partial<Record<FieldId, string | null>>>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const form = useRef<HTMLDivElement | null>(null)

  const settings = query.data
  const current = draft ?? (settings ? draftOf(settings) : null)
  const dirty =
    settings !== undefined && current !== null && JSON.stringify(current) !== JSON.stringify(draftOf(settings))

  const fields: { id: FieldId; unit?: string; label: string; help: string }[] = [
    { id: 'retention', ...words.fields.retention },
    { id: 'reports', ...words.fields.reports },
    { id: 'screenshots', ...words.fields.screenshots },
    { id: 'errors', ...words.fields.errors },
    { id: 'builds', ...words.fields.builds },
    { id: 'launchRows', ...words.fields.launchRows },
  ]

  const messageOf = (id: FieldId) =>
    id === 'errors'
      ? words.errorsError
      : id === 'builds'
        ? words.buildsError
        : id === 'launchRows'
          ? words.launchRowsError
          : words.error
  const check = (id: FieldId, text: string) =>
    setErrors((e) => ({ ...e, [id]: valueOf(id, text) === null ? messageOf(id) : null }))
  const update = (id: FieldId, value: string) => {
    if (!current) return
    setDraft({ ...current, [id]: value })
    setFailure(null)
    // A field that was wrong is checked again as it is typed, so the message goes when it holds.
    if (errors[id]) check(id, value)
  }

  const save = async () => {
    if (!settings || !current || busy || !dirty) return
    const next: Partial<Record<FieldId, string | null>> = {}
    for (const f of fields) next[f.id] = valueOf(f.id, current[f.id]) === null ? messageOf(f.id) : null
    setErrors(next)
    const changes = changesOf(settings, current)
    if (changes === null) {
      // Focus goes to the first field that is wrong.
      window.setTimeout(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0)
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      const saved = await api<DashSettings>('/v1/dash/settings', { method: 'PATCH', body: changes })
      client.setQueryData(keys.settings, saved)
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      setDraft(null)
      setErrors({})
      toast.show(words.saved)
    } catch (error) {
      setFailure(words.failed(reason(error)))
    } finally {
      setBusy(false)
    }
  }

  const skeleton = (
    <div className="flex max-w-[480px] flex-col gap-5" aria-hidden="true">
      <Bar width="60%" />
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex flex-col gap-1.5">
          <Bar width={96} />
          <Panel className="h-8 w-40" />
          <Bar width="80%" />
        </div>
      ))}
    </div>
  )

  return (
    <Region ready={settings !== undefined || query.isError} skeleton={skeleton} data-stable="feedback-settings">
      {query.isError && !settings ? (
        <Panel>
          <PanelError
            what={copy.errors.what.settings}
            error={query.error}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        </Panel>
      ) : settings && current ? (
        <div ref={form} className="max-w-[480px]">
          <p className="t-cell mb-5 text-muted-foreground">
            {words.lead}{' '}
            <Link href="/settings/projects" className={inlineLink}>
              {words.leadLink}
            </Link>
            .
          </p>
          <FieldGroup>
            {fields.map((f) => (
              <Field key={f.id} label={f.label} htmlFor={`feedback-${f.id}`} help={f.help} error={errors[f.id] ?? null}>
                <NumberInput
                  id={`feedback-${f.id}`}
                  value={current[f.id]}
                  unit={f.unit}
                  error={errors[f.id] ?? null}
                  disabled={busy}
                  onChange={(value) => update(f.id, value)}
                  onBlur={() => check(f.id, current[f.id])}
                />
              </Field>
            ))}
          </FieldGroup>

          {failure ? (
            <p
              role="alert"
              className="t-cell mt-5 flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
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
                data-action="save-feedback"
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
