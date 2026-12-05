import { useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { oldestFetch } from '@/lib/api'
import { useOnline } from '@/lib/online'

/**
 * What a page's queries say about the page as a whole. A first load that fails is an error inside its Panel. A refresh
 * that fails keeps the data and shows one row for the page (not one per panel), unless the browser is offline: then
 * the offline banner says it, and the row stays away.
 */
export function usePageStatus(results: Pick<UseQueryResult, 'isRefetchError' | 'dataUpdatedAt' | 'isFetching'>[]) {
  const online = useOnline()
  const client = useQueryClient()
  const stale = online && results.some((r) => r.isRefetchError)
  return {
    stale,
    since: oldestFetch(results),
    retrying: results.some((r) => r.isRefetchError && r.isFetching),
    retry: () => void client.refetchQueries({ type: 'active' }),
  }
}
