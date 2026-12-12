// Error groups in the console (error-reports.md, "Error groups in the console"): the words a group's row and its
// sample are made of, and the write that clears a release's groups. The map and its lookups are `source-map.ts`.
import { useQueryClient } from '@tanstack/react-query'
import type { ClearErrorsResponse, ErrorGroup, ErrorsResponse } from 'torq-protocol'
import type { Position } from 'torq-protocol/symbolicate'
import { dayLabel } from '@/components/chart/events'
import { copy } from '@/copy'
import { api, keys } from '@/lib/api'

/** `src/cart.ts:7:37`, or `bytecode 3217` when the map has no position for the offset (or there is no map). */
export function topText(offset: number, position: Position | null | undefined): string {
  return position ? `${position.source}:${position.line}:${position.column}` : copy.errorGroups.bytecode(offset)
}

/** `9 Dec`, `9–11 Dec` or `30 Nov – 2 Dec`: the UTC days a group was seen on. */
export function dayRange(first: string, last: string): string {
  if (first === last) return dayLabel(first)
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })
    .formatRange(new Date(`${first}T00:00:00Z`), new Date(`${last}T00:00:00Z`))
    .replace('Sept', 'Sep')
}

/** "214 reports · ended the update on 41 devices · 9–11 Dec": the middle part only when a device's update ended. */
export function detailLine(group: ErrorGroup): string {
  const words = copy.errorGroups
  return [
    words.reports(group.reports, group.err > 0),
    ...(group.failed > 0 ? [words.ended(group.failed)] : []),
    dayRange(group.firstDay, group.lastDay),
  ].join(words.sep)
}

/** The sample as text, one frame a line: `at src/cart.ts:7:37`, or `at 3217` where the map has no position. */
export function sampleText(sample: readonly number[], positions: readonly (Position | null | undefined)[]): string {
  return sample
    .map((offset, index) => {
      const position = positions[index]
      return position ? `at ${position.source}:${position.line}:${position.column}` : `at ${offset}`
    })
    .join('\n')
}

/**
 * `DELETE /v1/dash/releases/:id/errors`. Nothing on screen changes until the server has answered; then the cached list
 * is empty (new groups start at once), and the audit rows are read again for the `release.errors_cleared` row.
 */
export function useClearErrors() {
  const client = useQueryClient()
  return async (releaseId: string): Promise<number> => {
    const { cleared } = await api<ClearErrorsResponse>(`/v1/dash/releases/${encodeURIComponent(releaseId)}/errors`, {
      method: 'DELETE',
    })
    client.setQueryData<ErrorsResponse>(keys.errors(releaseId), (old) => (old ? { ...old, groups: [] } : old))
    void client.invalidateQueries({ queryKey: keys.audit(releaseId) })
    void client.invalidateQueries({ queryKey: ['audit-log'] })
    return cleared
  }
}
