/**
 * The address of the notification pages. It is apart from `notify.ts` because the router reads it on every route, and
 * `notify.ts` (the preview, the writes) loads with the notification pages only. Keep it to what the router needs: the
 * whole file is in the chunk every page loads.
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

const FIELDS = ['appId', 'workflow', 'recipient', 'status', 'user', 'install', 'version'] as const

export function validateNotifySearch(search: Record<string, unknown>): NotifySearch {
  const found: NotifySearch = {}
  for (const name of FIELDS) {
    // The router's search parser reads `?appId=2048` as a number and `?workflow=true` as a boolean: both are still ids.
    const value =
      typeof search[name] === 'number' || typeof search[name] === 'boolean' ? String(search[name]) : search[name]
    if (typeof value === 'string' && value !== '') found[name] = value
  }
  if (found.status !== undefined && !(MESSAGE_STATUSES as readonly string[]).includes(found.status)) delete found.status
  if (found.version !== undefined && !/^\d{1,9}$/.test(found.version)) delete found.version
  return found
}
