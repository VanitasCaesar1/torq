// The checks' settings: a row in `check_settings` overrides a kind's defaults, and a missing row means the defaults.
import {
  CHECK_DEFAULTS,
  CHECK_KINDS,
  MAX_GROUP_THRESHOLD,
  MIN_SAMPLE_FLOOR,
  type CheckKind,
  type CheckSetting,
} from 'torq-protocol'
import { HttpError } from '../http'

export interface SettingsRow {
  kind: string
  enabled: number
  threshold: number | null
  min_sample: number | null
  auto_pause: number
}

export const SETTINGS_SQL = 'SELECT kind, enabled, threshold, min_sample, auto_pause FROM check_settings'

/**
 * Every kind's settings in force, in the order Settings → Checks lists them. A field the kind has no use for stays
 * null, and a null column in a row (a threshold nobody set) means the default.
 */
export function effectiveSettings(rows: readonly SettingsRow[]): CheckSetting[] {
  const byKind = new Map(rows.map((row) => [row.kind, row]))
  return CHECK_KINDS.map((kind) => {
    const defaults = CHECK_DEFAULTS[kind]
    const row = byKind.get(kind)
    if (!row) return { ...defaults }
    return {
      kind,
      enabled: row.enabled === 1,
      threshold: defaults.threshold === null ? null : (row.threshold ?? defaults.threshold),
      minSample: defaults.minSample === null ? null : (row.min_sample ?? defaults.minSample),
      autoPause: kind === 'failure_rate' && row.auto_pause === 1,
    }
  })
}

export function settingsByKind(settings: readonly CheckSetting[]): Map<CheckKind, CheckSetting> {
  return new Map(settings.map((setting) => [setting.kind, setting]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_HOURS = 24 * 30
const MAX_SAMPLE = 1_000_000

/**
 * Checks the body of `PUT /v1/dash/check-settings`: a list with each kind at most once and every field present. A field
 * the kind has no use for must be null, and `autoPause` belongs to `failure_rate` alone. The sample a check needs is a
 * whole number of 20 or more.
 */
export function parseSettings(body: unknown): CheckSetting[] {
  if (!Array.isArray(body) || body.length === 0) {
    throw new HttpError('invalid_request', 'body must be a list of check settings')
  }
  const seen = new Set<string>()
  return body.map((entry: unknown) => {
    if (!isRecord(entry)) throw new HttpError('invalid_request', 'each check setting must be an object')
    const { kind, enabled, threshold, minSample, autoPause } = entry
    if (typeof kind !== 'string' || !(CHECK_KINDS as readonly string[]).includes(kind)) {
      throw new HttpError('invalid_request', `kind must be one of ${CHECK_KINDS.join(', ')}`)
    }
    const known = kind as CheckKind
    if (seen.has(known)) throw new HttpError('invalid_request', `${known} is listed twice`)
    seen.add(known)
    const defaults = CHECK_DEFAULTS[known]
    if (typeof enabled !== 'boolean') throw new HttpError('invalid_request', `${known}: enabled must be a boolean`)
    if (typeof autoPause !== 'boolean') throw new HttpError('invalid_request', `${known}: autoPause must be a boolean`)
    if (autoPause && known !== 'failure_rate') {
      throw new HttpError('invalid_request', `${known}: only failure_rate can pause a release`)
    }
    if (defaults.threshold === null) {
      if (threshold !== null) throw new HttpError('invalid_request', `${known}: threshold must be null`)
    } else if (known === 'failure_rate') {
      if (typeof threshold !== 'number' || !(threshold > 0 && threshold < 1)) {
        throw new HttpError('invalid_request', 'failure_rate: threshold must be a fraction above 0 and below 1')
      }
    } else if (known === 'new_error_group') {
      if (
        typeof threshold !== 'number' ||
        !Number.isInteger(threshold) ||
        threshold < 1 ||
        threshold > MAX_GROUP_THRESHOLD
      ) {
        throw new HttpError(
          'invalid_request',
          `new_error_group: threshold must be a whole number of reports from 1 to ${MAX_GROUP_THRESHOLD}`,
        )
      }
    } else if (typeof threshold !== 'number' || !(threshold > 0 && threshold <= MAX_HOURS)) {
      throw new HttpError(
        'invalid_request',
        `${known}: threshold must be a number of hours above 0, up to ${MAX_HOURS}`,
      )
    }
    if (defaults.minSample === null) {
      if (minSample !== null) throw new HttpError('invalid_request', `${known}: minSample must be null`)
    } else if (
      typeof minSample !== 'number' ||
      !Number.isInteger(minSample) ||
      minSample < MIN_SAMPLE_FLOOR ||
      minSample > MAX_SAMPLE
    ) {
      throw new HttpError(
        'invalid_request',
        `${known}: minSample must be a whole number from ${MIN_SAMPLE_FLOOR} to ${MAX_SAMPLE}`,
      )
    }
    return {
      kind: known,
      enabled,
      threshold: threshold as number | null,
      minSample: minSample as number | null,
      autoPause,
    }
  })
}
