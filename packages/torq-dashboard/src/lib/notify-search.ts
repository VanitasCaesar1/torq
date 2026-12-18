/**
 * The address of the notification pages. It is apart from `notify.ts` because the router reads it on every route, and
 * `notify.ts` (the preview, the writes) loads with the notification pages only.
 */

/**
 * What the notification pages keep in the address: the app (the switcher's choice) and each page's filters. Back and
 * Forward and a pasted link restore them. Every value is text, and a value the page can't use is dropped.
 */
export interface NotifySearch {
  appId?: string
  workflow?: string
  recipient?: string
  status?: string
  user?: string
  install?: string
  /** A workflow's version the detail page shows. */
  version?: string
}

/** The statuses `GET …/messages?status=` accepts. */
export const MESSAGE_STATUSES = [
  'queued',
  'sending',
  'delivery_attempted',
  'sent',
  'bounced',
  'undelivered',
  'skipped',
] as const

export function validateNotifySearch(search: Record<string, unknown>): NotifySearch {
  // The router's search parser reads `?appId=2048` as a number and `?workflow=true` as a boolean: both are still ids.
  const text = (value: unknown): string | undefined =>
    typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : typeof value === 'string' && value !== ''
        ? value
        : undefined
  const status = text(search.status)
  const found: NotifySearch = {
    appId: text(search.appId),
    workflow: text(search.workflow),
    recipient: text(search.recipient),
    status: status !== undefined && (MESSAGE_STATUSES as readonly string[]).includes(status) ? status : undefined,
    user: text(search.user),
    install: text(search.install),
    version:
      typeof search.version === 'string' || typeof search.version === 'number'
        ? text(String(search.version).match(/^\d{1,9}$/)?.[0])
        : undefined,
  }
  return Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined)) as NotifySearch
}

/** A path with the search that is set, so a tab or a row keeps the app and the filters it was given. */
export function notifyHref(path: string, search: NotifySearch = {}): string {
  const query = Object.entries(search)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`)
    .join('&')
  return query === '' ? path : `${path}?${query}`
}

/** The recipient filter of the log: `u:<user id>` or `i:<install id>`. */
export const validRecipientFilter = (value: string): boolean => /^[ui]:./.test(value) && value.length <= 258
