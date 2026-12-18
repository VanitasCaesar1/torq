import { useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useRef } from 'react'
import type { Item, ItemResponse, ItemState, ItemsResponse, UpdateItemRequest } from 'torq-protocol'
import { copy } from '@/copy'
import { ApiError, api, itemsQuery, keys, useMe } from '@/lib/api'
import { toast } from '@/lib/toast'

/** The inbox's filters, in the order the toggle lists them. `open` is the default. */
export const FILTERS = ['open', 'mine', 'alerts', 'reports', 'reminders'] as const
export type InboxFilter = (typeof FILTERS)[number]

export const parseFilter = (value: unknown): InboxFilter =>
  (FILTERS as readonly unknown[]).includes(value) ? (value as InboxFilter) : 'open'

/** The inbox's query string: the filter (Open is the default), a project from the switcher, and `confirm=pause`. */
export interface InboxSearch {
  filter?: InboxFilter
  appId?: string
  confirm?: 'pause'
}

export function validateInboxSearch(search: Record<string, unknown>): InboxSearch {
  const filter = parseFilter(search.filter)
  return {
    ...(filter !== 'open' ? { filter } : {}),
    ...(typeof search.appId === 'string' && search.appId ? { appId: search.appId } : {}),
    ...(search.confirm === 'pause' ? { confirm: 'pause' as const } : {}),
  }
}

/** `?filter=mine&appId=my-app`, or nothing. A link between items keeps the view; `confirm` is for one visit only. */
export function viewSearch(search: InboxSearch): string {
  const query = new URLSearchParams()
  if (search.filter && search.filter !== 'open') query.set('filter', search.filter)
  if (search.appId) query.set('appId', search.appId)
  const text = query.toString()
  return text ? `?${text}` : ''
}

type Key = Pick<Item, 'appId' | 'number'>

export const sameItem = (a: Key, b: Key): boolean => a.appId === b.appId && a.number === b.number

/** An item's address. `*` (the deployment's own item) is written as it is: the path accepts it. */
export const itemHref = (item: Key): string => `/inbox/${encodeURIComponent(item.appId)}/${item.number}`

/** Where an `item.opened` or `item.resolved` event on a chart goes: its item, in the project the chart belongs to. */
export const eventItemHref =
  (appId: string) =>
  (entry: { detail: Record<string, unknown> | null }): string | null => {
    const number = entry.detail?.number
    return typeof number === 'number' ? itemHref({ appId, number }) : null
  }

export const isUnresolved = (item: Item): boolean => item.state !== 'resolved'

/**
 * What the detail pane says for the two ramp kinds (docs/designs/guarded-rollouts.md, section 9): `ramp_held` reads
 * "Ramp held" with the hold's sentence and "Resume or cancel the ramp to close this."; `ramp_waiting` reads "Ramp
 * waiting" with the wait's sentence. The sentence is the one the check wrote into the item's numbers. Null for any
 * other kind.
 */
export function rampBlock(
  item: Pick<Item, 'kind' | 'detail'>,
): { heading: string; sentence: string | null; note: string | null } | null {
  if (item.kind !== 'ramp_held' && item.kind !== 'ramp_waiting') return null
  const sentence = item.detail?.sentence
  const words = copy.inbox.ramp
  return {
    heading: item.kind === 'ramp_held' ? words.heldTitle : words.waitingTitle,
    sentence: typeof sentence === 'string' && sentence !== '' ? sentence : null,
    note: item.kind === 'ramp_held' ? words.resume : null,
  }
}

/**
 * What the detail pane says for a `push_credential` item: the provider that refused the credential and the way to close
 * the alert, which is to upload the credential again. Null for any other kind.
 */
export function credentialBlock(
  item: Pick<Item, 'kind' | 'detail'>,
): { heading: string; sentence: string | null; note: string | null } | null {
  if (item.kind !== 'push_credential') return null
  const words = copy.inbox.credential
  const provider = item.detail?.provider
  const reason = item.detail?.reason
  const name = typeof provider === 'string' ? (words.providers[provider] ?? provider) : null
  return {
    heading: words.heading,
    sentence: name === null ? null : words.sentence(name, typeof reason === 'string' ? reason : null),
    note: words.close,
  }
}

/**
 * Newest first. An item has no id to sort by, so the order is the time it opened: a check that reopens an item sets
 * `firstAt` to now, so a reopened item counts as new. Ties go to the higher number.
 */
export const newest = (a: Item, b: Item): number =>
  b.firstAt.localeCompare(a.firstAt) || a.appId.localeCompare(b.appId) || b.number - a.number

/** The filter's rule over one item. A resolved item is in no view, so a Resolve (or its Undo) moves it at once. */
export function matches(item: Item, filter: InboxFilter, memberId: string | null): boolean {
  if (!isUnresolved(item)) return false
  switch (filter) {
    case 'open':
      return true
    case 'mine':
      return memberId !== null && item.assignee === memberId
    case 'alerts':
      return item.severity === 'alert'
    case 'reports':
      return item.severity === 'report'
    case 'reminders':
      return item.severity === 'reminder'
  }
}

const SEVERITIES = ['alert', 'reminder', 'report'] as const
const UNRESOLVED = ['open', 'acknowledged'] as const

/**
 * Every filter reads the same lists, one per severity and unresolved state, and narrows them here. That keeps one set of
 * requests and one cache entry per list, so a change patches every view at once. Each list is the newest 100 of its
 * own severity, so a flood of reports can't push an open alert out of the page.
 */
const unresolved = () =>
  UNRESOLVED.flatMap((state) => SEVERITIES.map((severity) => itemsQuery(`${state}-${severity}`, { state, severity })))

/**
 * The inbox's list for a filter (and, from the project switcher, one app): the lists merged, newest first. It
 * has what `usePageStatus` reads, so a failed refresh shows the page's one Retry row.
 */
export function useInboxItems(filter: InboxFilter, appId?: string, enabled = true) {
  const memberId = useMe().data?.member?.id ?? null
  return useQueries({
    queries: unresolved().map((q) => ({ ...q, enabled })),
    combine: (results) => {
      const seen = new Set<string>()
      const items = results
        .flatMap((r) => r.data?.items ?? [])
        .filter((i) => {
          const id = `${i.appId}/${i.number}`
          if (seen.has(id)) return false
          seen.add(id)
          return matches(i, filter, memberId) && (appId === undefined || i.appId === appId)
        })
        .sort(newest)
      const times = results.map((r) => r.dataUpdatedAt)
      return {
        items,
        isPending: results.some((r) => r.isPending),
        isError: results.some((r) => r.isError),
        error: results.find((r) => r.error)?.error ?? null,
        isRefetchError: results.some((r) => r.isRefetchError),
        isFetching: results.some((r) => r.isFetching),
        dataUpdatedAt: times.length === 0 ? 0 : Math.min(...times),
        refetch: () => Promise.all(results.map((r) => r.refetch())),
      }
    },
  })
}

/** The top bar's count: the items Open shows, and whether one of them is an alert. Nothing until both lists are in. */
export function useInboxCount(enabled = true): { count: number; alert: boolean } {
  const { items, isPending } = useInboxItems('open', undefined, enabled)
  if (isPending) return { count: 0, alert: false }
  return { count: items.length, alert: items.some((i) => i.severity === 'alert') }
}

// ---- Feedback ------------------------------------------------------------------------------------------------------

/** The Feedback page's views, in the order the toggle lists them. `open` is the default. */
export const SHOWS = ['open', 'mine', 'resolved'] as const
export type FeedbackShow = (typeof SHOWS)[number]

export const parseShow = (value: unknown): FeedbackShow =>
  (SHOWS as readonly unknown[]).includes(value) ? (value as FeedbackShow) : 'open'

/** The Feedback page's query string: the view (Open is the default) and a project from the switcher. */
export interface FeedbackSearch {
  show?: FeedbackShow
  appId?: string
}

export function validateFeedbackSearch(search: Record<string, unknown>): FeedbackSearch {
  const show = parseShow(search.show)
  return {
    ...(show !== 'open' ? { show } : {}),
    ...(typeof search.appId === 'string' && search.appId ? { appId: search.appId } : {}),
  }
}

/** `?show=mine&appId=my-app`, or nothing. A link between reports keeps the view. */
export function showSearch(search: FeedbackSearch): string {
  const query = new URLSearchParams()
  if (search.show && search.show !== 'open') query.set('show', search.show)
  if (search.appId) query.set('appId', search.appId)
  const text = query.toString()
  return text ? `?${text}` : ''
}

/** A report's address on the Feedback page: the same report as `/inbox/:appId/:number`, with this page's list beside it. */
export const reportHref = (item: Key): string => `/feedback/${encodeURIComponent(item.appId)}/${item.number}`

/**
 * The Feedback page's list for a view (and, from the project switcher, one app). `Open` and `Mine` read the open and
 * the
 * acknowledged reports (`Mine` keeps the ones assigned to the member); `Resolved` reads the resolved ones, and only
 * asks
 * for them when it is chosen. Each is the newest 100: a report has no id the client can page by.
 */
export function useFeedbackItems(show: FeedbackShow, appId?: string, enabled = true) {
  const memberId = useMe().data?.member?.id ?? null
  const scopes = show === 'resolved' ? ['resolved'] : ['open', 'acknowledged']
  return useQueries({
    queries: scopes.map((state) => ({
      ...itemsQuery(`feedback-${state}`, { kind: 'feedback', state }),
      enabled,
    })),
    combine: (results) => {
      const seen = new Set<string>()
      const items = results
        .flatMap((r) => r.data?.items ?? [])
        .filter((i) => {
          const id = `${i.appId}/${i.number}`
          if (seen.has(id)) return false
          seen.add(id)
          if (appId !== undefined && i.appId !== appId) return false
          return show !== 'mine' || (memberId !== null && i.assignee === memberId)
        })
        .sort(newest)
      const times = results.map((r) => r.dataUpdatedAt)
      return {
        items,
        isPending: results.some((r) => r.isPending),
        isError: results.some((r) => r.isError),
        error: results.find((r) => r.error)?.error ?? null,
        isRefetchError: results.some((r) => r.isRefetchError),
        isFetching: results.some((r) => r.isFetching),
        dataUpdatedAt: times.length === 0 ? 0 : Math.min(...times),
        refetch: () => Promise.all(results.map((r) => r.refetch())),
      }
    },
  })
}

// ---- Changes ------------------------------------------------------------------------------------------------------

export type ItemChange =
  | { kind: 'state'; to: ItemState }
  | { kind: 'assign'; to: { id: string; name: string } | null }
  | { kind: 'tags'; add: string[]; remove: string[] }

const requestOf = (change: ItemChange): UpdateItemRequest => {
  switch (change.kind) {
    case 'state':
      return { state: change.to }
    case 'assign':
      return { assignee: change.to?.id ?? null }
    case 'tags':
      return {
        ...(change.add.length > 0 ? { addTags: change.add } : {}),
        ...(change.remove.length > 0 ? { removeTags: change.remove } : {}),
      }
  }
}

/** The item as the change leaves it, before the server has answered. */
function applied(item: Item, change: ItemChange): Item {
  switch (change.kind) {
    case 'state':
      return { ...item, state: change.to }
    case 'assign':
      return { ...item, assignee: change.to?.id ?? null, assigneeName: change.to?.name ?? null }
    case 'tags':
      return item
  }
}

export const withTags = (tags: string[], add: string[], remove: string[]): string[] =>
  [...tags.filter((t) => !remove.includes(t)), ...add.filter((t) => !tags.includes(t))].sort()

/**
 * Maps every cached list that holds the item, and the item's own answer. Then each list the inbox reads
 * takes the item or lets it go to match its state: if it did that only when the lists were fetched again, the item
 * would be in neither for a moment, and its row (and the focus on it) would go.
 */
export function patch(
  client: QueryClient,
  key: Key,
  change: (item: Item) => Item,
  tags?: (tags: string[]) => string[],
): void {
  // A tag change moves the item's own `tags` too, so a list row shows it at once.
  const apply = (i: Item): Item => {
    const next = change(i)
    return tags ? { ...next, tags: tags(next.tags) } : next
  }
  let changed: Item | null = null
  client.setQueriesData<ItemsResponse>({ queryKey: keys.items }, (old) =>
    old
      ? {
          items: old.items.map((i) => {
            if (!sameItem(i, key)) return i
            changed = apply(i)
            return changed
          }),
        }
      : old,
  )
  client.setQueryData<ItemResponse>(keys.item(key.appId, key.number), (old) => {
    if (!old) return old
    changed ??= apply(old.item)
    return { ...old, item: apply(old.item), tags: tags ? tags(old.tags) : old.tags }
  })
  const now = changed as Item | null
  if (now === null) return
  for (const { scope, state, holds } of SCOPES) {
    if (!holds(now)) continue
    client.setQueryData<ItemsResponse>([...keys.items, scope], (old) => {
      if (!old) return old
      const held = old.items.some((i) => sameItem(i, key))
      if (now.state === state && !held) return { items: [now, ...old.items] }
      if (now.state !== state && held) return { items: old.items.filter((i) => !sameItem(i, key)) }
      return old
    })
  }
}

/** The lists that hold items by state: the inbox's six (a severity each), and the Feedback page's three (reports only). */
const SCOPES: { scope: string; state: ItemState; holds: (item: Item) => boolean }[] = [
  ...UNRESOLVED.flatMap((state) =>
    SEVERITIES.map((severity) => ({
      scope: `${state}-${severity}`,
      state,
      holds: (item: Item) => item.severity === severity,
    })),
  ),
  ...(['open', 'acknowledged', 'resolved'] as const).map((state) => ({
    scope: `feedback-${state}`,
    state,
    holds: (item: Item) => item.kind === 'feedback',
  })),
]

/** Where the item stands in the cache now: the item itself, from a list or its own answer, and its tags. */
function cached(client: QueryClient, key: Key): { item: Item | null; tags: string[] } {
  const own = client.getQueryData<ItemResponse>(keys.item(key.appId, key.number))
  const lists = client.getQueriesData<ItemsResponse>({ queryKey: keys.items })
  const found = own?.item ?? lists.flatMap(([, data]) => data?.items ?? []).find((i) => sameItem(i, key)) ?? null
  return { item: found, tags: own?.tags ?? found?.tags ?? [] }
}

const reasonOf = (error: unknown): string =>
  error instanceof ApiError && error.code !== 'offline'
    ? copy.errors.serverSentence(error.message)
    : copy.errors.networkLine

const failureOf = (change: ItemChange, number: number, reason: string): string => {
  if (change.kind === 'state') {
    const what = change.to === 'acknowledged' ? 'acknowledge' : change.to === 'resolved' ? 'resolve' : 'reopen'
    return copy.inbox.failed[what](number, reason)
  }
  return copy.inbox.failed[change.kind === 'assign' ? 'assign' : 'tag'](number, reason)
}

/**
 * An inbox change applies at once and is saved in the background. If saving fails, the item goes back to what it was
 * and an error toast says what didn't save. Changes to one item are sent in the order they were made, so a Resolve and
 * the Undo after it reach the server as they were pressed. Everything a change touches is fetched again behind it: the
 * lists, the item, the projects' counts, the release's open alert, and the audit rows.
 */
export function useItemWrites() {
  const client = useQueryClient()
  const chains = useRef(new Map<string, Promise<unknown>>())

  const settle = (key: Key) => {
    void client.invalidateQueries({ queryKey: keys.items })
    void client.invalidateQueries({ queryKey: keys.item(key.appId, key.number) })
    void client.invalidateQueries({ queryKey: keys.projects })
    void client.invalidateQueries({ queryKey: ['release'] })
    void client.invalidateQueries({ queryKey: ['audit'] })
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }

  /** Applies the change now, sends it in its turn, and resolves once the server has answered (or rejects, reverted). */
  function write(key: Key, change: ItemChange): Promise<void> {
    const before = cached(client, key)
    void client.cancelQueries({ queryKey: keys.items })
    patch(
      client,
      key,
      (i) => applied(i, change),
      change.kind === 'tags' ? (t) => withTags(t, change.add, change.remove) : undefined,
    )
    const send = async () => {
      try {
        const answer = await api<ItemResponse>(`/v1/dash/items/${encodeURIComponent(key.appId)}/${key.number}`, {
          method: 'POST',
          body: requestOf(change),
        })
        patch(client, key, () => answer.item)
        client.setQueryData<ItemResponse>(keys.item(key.appId, key.number), (old) => ({ ...old, ...answer }))
        settle(key)
      } catch (error) {
        // Put back only what this change touched: another change to the item may have been made since.
        patch(
          client,
          key,
          (i) =>
            before.item === null
              ? i
              : change.kind === 'state'
                ? { ...i, state: before.item.state }
                : change.kind === 'assign'
                  ? { ...i, assignee: before.item.assignee, assigneeName: before.item.assigneeName }
                  : i,
          change.kind === 'tags'
            ? (t) =>
                withTags(
                  t,
                  change.remove.filter((x) => before.tags.includes(x)),
                  change.add.filter((x) => !before.tags.includes(x)),
                )
            : undefined,
        )
        settle(key)
        throw error
      }
    }
    const id = `${key.appId}/${key.number}`
    const turn = (chains.current.get(id) ?? Promise.resolve()).catch(() => undefined).then(send)
    chains.current.set(id, turn)
    const clear = () => {
      if (chains.current.get(id) === turn) chains.current.delete(id)
    }
    turn.then(clear, clear)
    return turn
  }

  /** Writes, and says what didn't save if it fails. */
  const run = (key: Key, change: ItemChange): Promise<boolean> =>
    write(key, change).then(
      () => true,
      (error: unknown) => {
        toast.error(failureOf(change, key.number, reasonOf(error)))
        return false
      },
    )

  const reopen = (key: Key) => void run(key, { kind: 'state', to: 'open' })

  return {
    acknowledge: (key: Key) => void run(key, { kind: 'state', to: 'acknowledged' }),
    /** Resolved at once, with a toast that offers Undo (reopen). A failure takes the toast away and says what didn't save. */
    resolve: (key: Key) => {
      const id = toast.withAction(copy.toast.resolved(key.number), {
        label: copy.actions.undo,
        onAction: () => reopen(key),
      })
      void run(key, { kind: 'state', to: 'resolved' }).then((ok) => {
        if (!ok) toast.dismiss(id)
      })
    },
    reopen,
    assign: (key: Key, to: { id: string; name: string } | null) => void run(key, { kind: 'assign', to }),
    tag: (key: Key, add: string[], remove: string[] = []) => void run(key, { kind: 'tags', add, remove }),
  }
}
