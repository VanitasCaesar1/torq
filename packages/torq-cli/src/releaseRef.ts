import type { Platform } from 'torq-protocol'
import type { AdminApi } from './api'
import { CliError } from './errors'

/** How many releases the list endpoint returns at most; a label older than the newest of them can't be looked up. */
export const RELEASE_LIST_LIMIT = 100

export type ReleaseRef = { kind: 'label'; label: number } | { kind: 'id'; id: string }

/** `v13` is label 13; anything else is a release id. A release id is a UUID, so it never looks like a label. */
export function parseReleaseRef(arg: string): ReleaseRef {
  return /^v[1-9][0-9]*$/.test(arg) ? { kind: 'label', label: Number(arg.slice(1)) } : { kind: 'id', id: arg }
}

/** The usage error for a label with no single platform to count it in. Labels are numbered per platform and channel. */
export function labelNeedsPlatform(arg: string): CliError {
  return new CliError(
    `${arg} is a label, which is counted per platform and channel: add --platform ios or --platform android`,
  )
}

/**
 * Turns `v13` or a release id into a release id. An id passes through unchecked. A label is looked up in the newest
 * releases of that app, platform and channel. A server older than 0.4 sends no labels, so nothing is guessed from it.
 */
export async function resolveRelease(
  api: Pick<AdminApi, 'listReleases'>,
  target: { appId: string; platform: Platform; channel: string; ref: string },
): Promise<string> {
  const ref = parseReleaseRef(target.ref)
  if (ref.kind === 'id') return ref.id
  const { appId, platform, channel } = target
  const releases = await api.listReleases({ appId, platform, channel, limit: RELEASE_LIST_LIMIT })
  // A 0.3 server leaves `label` out of every row, even though the type says it is there.
  const labels = releases.map((r) => (r as { label?: unknown }).label).filter((n): n is number => typeof n === 'number')
  if (releases.length > 0 && labels.length === 0) {
    throw new CliError('this server is too old for labels; run `torq deploy`')
  }
  const found = releases.find((r) => r.label === ref.label)
  if (found) return found.id
  if (releases.length >= RELEASE_LIST_LIMIT && ref.label < Math.min(...labels)) {
    throw new CliError(`${target.ref} is not among the newest ${RELEASE_LIST_LIMIT} releases; pass the release id`)
  }
  throw new CliError(`no release ${target.ref} on ${platform}/${channel}`)
}
