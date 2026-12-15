// The error groups of one release in `torq insights` (error-reports.md, "torq insights"): read from the console's
// route and turned into source positions with the release's stored map, by the code `torq symbolicate` uses.
import type { ErrorGroup } from 'torq-protocol'
import { symbolicate, type Position } from 'torq-protocol/symbolicate'
import { ConsoleApi } from '../api'
import { readCredential, type TorqConfig } from '../config'
import type { Context } from '../context'
import { ERRORS_SCHEMA, errorsReadTooOld, readHealth, schemaOf } from '../health'
import { HttpError } from '../errors'
import { printable } from '../printable'
import { formatTable } from '../table'
import { isMissingRoute, parseMapBytes, positionText, type LoadedMap } from './symbolicate'

/** The one line for a release whose stored map could not be read. It gives no upload advice: the release has a map. */
export const mapUnreadableLine = (ref: string, reason: string): string =>
  `${ref} has a source map, but it could not be read (${reason}), so frames are bytecode offsets.`

/** What the console answers when the map's row is there but its file is not: the one case `--replace` fixes. */
const MAP_FILE_GONE = 'its stored file is missing'

/** The line for a stored map whose file is gone: it says how to store the map again. */
export const mapFileGoneLine = (ref: string): string =>
  `${ref} has a source map, but ${MAP_FILE_GONE}, so frames are bytecode offsets. Store it again with \`torq source-map upload --release ${ref} --replace <file>\`.`

/** Either unreadable-map line for `mapError`, which is the reason, or the file-gone marker. */
export const mapErrorLine = (ref: string, mapError: string): string =>
  mapError === MAP_FILE_GONE ? mapFileGoneLine(ref) : mapUnreadableLine(ref, mapError)

/** How many groups the plain block shows. `--errors` shows them all. */
const TOP = 3

/** A group with the positions of its sample's frames: one per frame, null where the map has none or there is no map. */
export interface PositionedGroup extends ErrorGroup {
  positions: (Position | null)[]
}

/**
 * The release's groups and whether a map was read, or the one line that says why they are missing. `mapError` is why a
 * stored map could not be read; it is null when a map was read or none is stored.
 */
export type ReleaseErrors =
  | { kind: 'ok'; groups: PositionedGroup[]; mapped: boolean; mapError: string | null }
  | { kind: 'missing'; line: string }

/** Reads a release's groups and positions them. A console that cannot give errors is a `missing` line, not a failure. */
export async function loadErrors(
  ctx: Context,
  root: string,
  config: TorqConfig,
  releaseId: string,
): Promise<ReleaseErrors> {
  if (!config.console) {
    return { kind: 'missing', line: 'Errors not shown: torq.json has no console. Run `torq deploy` first.' }
  }
  if (config.server) {
    // A server that cannot be asked falls through to the route itself, which answers for itself.
    const schema = await readHealth(ctx, config.server).then(schemaOf, () => null)
    if (schema !== null && schema < ERRORS_SCHEMA) return { kind: 'missing', line: errorsReadTooOld(schema) }
  }
  const api = new ConsoleApi(config.console, await readCredential(root, ctx), ctx.fetch)
  let response
  try {
    response = await api.getErrors(releaseId)
  } catch (error) {
    if (isMissingRoute(error)) return { kind: 'missing', line: errorsReadTooOld(null) }
    throw error
  }
  let loaded: LoadedMap | null = null
  let mapError: string | null = null
  if (response.sourceMap !== null) {
    // A map that cannot be read leaves offsets, but the release does have one: keep why, so the output does not
    // tell the person to store a map the console already holds.
    try {
      loaded = parseMapBytes(await api.getSourceMap(releaseId), 'the stored source map')
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        mapError = MAP_FILE_GONE
      } else {
        // The reason can carry a response body, so it is one line of printable text, cut short.
        mapError = printable(
          (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim(),
        ).slice(0, 200)
      }
    }
  }
  const groups = response.groups.map((group) => ({
    ...group,
    positions: loaded === null ? group.sample.map(() => null) : symbolicate(loaded.map, group.sample),
  }))
  return { kind: 'ok', groups, mapped: loaded !== null, mapError }
}

/** `214`, or `200-214` for a group that took over a full release's slot and so has a count between two numbers. */
const reportsCell = (group: ErrorGroup): string =>
  group.err > 0 ? `${group.reports - group.err}-${group.reports}` : String(group.reports)

const daysText = (group: ErrorGroup): string =>
  group.firstDay === group.lastDay ? group.firstDay : `${group.firstDay} to ${group.lastDay}`

/** `src/cart.ts:7:37`, or the offset when the map has no position for it. */
function frameCell(offset: number, position: Position | null, mapped: boolean): string {
  if (position !== null) return `${position.source}:${position.line}:${position.column}`
  return mapped ? `offset ${offset} (no source position)` : `offset ${offset}`
}

const groupsText = (n: number): string => `${n} ${n === 1 ? 'group' : 'groups'}`

/**
 * The lines to print after the numbers: the first 3 groups as a table, or with `all` every group with its sample.
 * `ref` is what the person typed for the release, such as `v13`.
 */
export function errorsLines(result: ReleaseErrors, ref: string, all: boolean): string[] {
  if (result.kind === 'missing') return [result.line]
  const { groups, mapped, mapError } = result
  if (groups.length === 0) return [`No errors reported for ${ref}.`]
  const lines: string[] = []
  if (all) {
    lines.push(`Errors for ${ref} (${groupsText(groups.length)})`)
    for (const group of groups) {
      const count = group.err > 0 ? `${group.reports - group.err} to ${group.reports}` : String(group.reports)
      lines.push('', `${count} reports, ${group.failed} failed, ${daysText(group)}`)
      group.sample.forEach((offset, i) => {
        lines.push(`  ${mapped ? positionText(offset, group.positions[i] ?? null) : `at ${offset}`}`)
      })
    }
  } else {
    const top = groups.slice(0, TOP)
    lines.push(`Top errors for ${ref} (${top.length} of ${groupsText(groups.length)})`)
    lines.push(
      formatTable(
        ['reports', 'failed', 'first day', 'last day', 'top frame'],
        top.map((group) => [
          reportsCell(group),
          String(group.failed),
          group.firstDay,
          group.lastDay,
          frameCell(group.top, group.positions[0] ?? null, mapped),
        ]),
      ),
    )
    if (groups.length > top.length) lines.push(`${groups.length - top.length} more: add --errors to list every group.`)
  }
  if (mapError !== null) {
    lines.push(mapErrorLine(ref, mapError))
  } else if (!mapped) {
    lines.push(
      `No source map is stored for ${ref}, so frames are bytecode offsets. Store one with \`torq source-map upload --release ${ref} <file>\`.`,
    )
  }
  return lines
}
