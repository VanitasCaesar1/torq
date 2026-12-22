// `torq publish --require-check` (docs/designs/simulators.md, "Publishing what passed"): reads a check's `result.json`
// and says how it differs from what is about to be published. A guard against mistakes, not a security boundary:
// whoever can publish can also edit the file.
import { readFile } from 'node:fs/promises'
import { CliError } from '../errors'
import { exitCodeOf, type SimResult, type SimResultName } from './types'

/** The parts of a `SimResult` that a publish reads. */
export type CheckedResult = Pick<SimResult, 'appId' | 'result' | 'exitCode' | 'reason' | 'extras' | 'then'> & {
  update: Pick<SimResult['update'], 'codeSha256' | 'assetsSha256' | 'frameworkId'>
}

/** What the Android build about to be published is compared by. */
export type CheckedUpdate = CheckedResult['update']

const RESULTS: readonly SimResultName[] = [
  'healthy',
  'rolled_back',
  'refused',
  'broken_before_update',
  'needs_store_build',
  'inconclusive',
]

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

/** Text from the file, kept to one short line for a message. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 200)

/** Reads a result file. Every way it can be unusable is one line. `file` is absolute; `name` is what was typed. */
export async function readResultFile(file: string, name: string): Promise<CheckedResult> {
  const fail = (why: string) => new CliError(`--require-check: ${oneLine(name)} ${why}`)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw fail(code === 'ENOENT' ? 'does not exist' : `cannot be read (${code ?? 'unknown error'})`)
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw fail('is not JSON')
  }
  if (!isObject(data) || data.v === undefined) throw fail('is not a check result: it has no "v"')
  if (data.v !== 1)
    throw fail(`has "v": ${oneLine(JSON.stringify(data.v))}, and this torq reads 1. Check again with this torq`)
  if (isObject(data.error) && typeof data.error.message === 'string')
    throw fail(`holds an error, not a result. The check failed: ${oneLine(data.error.message)}`)

  const update = isObject(data.update) ? data.update : {}
  const extras = data.extras
  const then = data.then
  const fields: [string, boolean][] = [
    ['appId', typeof data.appId === 'string'],
    ['result', RESULTS.includes(data.result as SimResultName)],
    ['exitCode', typeof data.exitCode === 'number'],
    ['reason', data.reason === null || typeof data.reason === 'string'],
    ['extras', Array.isArray(extras) && extras.every((e) => isObject(e) && typeof e.passed === 'boolean')],
    ['then', then === null || (isObject(then) && typeof then.exitCode === 'number')],
    ['update.codeSha256', isSha256(update.codeSha256)],
    ['update.assetsSha256', update.assetsSha256 === null || isSha256(update.assetsSha256)],
    ['update.frameworkId', isSha256(update.frameworkId)],
  ]
  const bad = fields.filter(([, ok]) => !ok).map(([field]) => field)
  if (bad.length > 0) throw fail(`is not a whole check result: ${bad.join(', ')} missing or not valid`)
  return data as unknown as CheckedResult
}

/** What is wrong before anything is built: the check did not pass, or it was of another app. */
export function resultProblems(checked: CheckedResult, appId: string): string[] {
  const problems: string[] = []
  // The exit code is worked out again, and the file's own must agree: only 0 means go on.
  const worked = exitCodeOf(checked.result, checked.extras, checked.then)
  if (worked !== 0 || checked.exitCode !== 0) {
    const reason = checked.reason === null ? '' : ` (${oneLine(checked.reason)})`
    const failed = worked === 5 ? ', with a failed extra or --then' : ''
    problems.push(
      `the check did not pass: ${checked.result}${reason}${failed}, exit code ${worked !== 0 ? worked : checked.exitCode}`,
    )
  }
  if (checked.appId !== appId)
    problems.push(`app id: the check was of ${oneLine(JSON.stringify(checked.appId))}, and torq.json says "${appId}"`)
  return problems
}

/** What differs between the update that was checked and the Android build about to be published. */
export function updateProblems(checked: CheckedResult, built: CheckedUpdate): string[] {
  const fields: [keyof CheckedUpdate, string][] = [
    ['codeSha256', 'code hash'],
    ['assetsSha256', 'assets hash'],
    ['frameworkId', 'framework id'],
  ]
  return fields
    .filter(([field]) => checked.update[field] !== built[field])
    .map(
      ([field, label]) => `${label}: checked ${checked.update[field] ?? 'none'}, this build ${built[field] ?? 'none'}`,
    )
}

/** The refusal, naming each difference. */
export function checkRefusal(name: string, problems: string[], force: boolean): CliError {
  const way = force
    ? '--force does not pass this check. Leave --require-check out to publish unchecked.'
    : 'Check this checkout again, or leave --require-check out to publish unchecked.'
  return new CliError(
    `--require-check: ${oneLine(name)} does not allow this publish, so nothing was published:\n${problems.map((p) => `  ${p}`).join('\n')}\n${way}`,
  )
}
