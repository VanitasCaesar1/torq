import type { ConsoleEnv } from './env'
import { HttpError } from './http'

/**
 * 30 requests per 60 seconds per IP and route on `/v1/auth/*`, through the `AUTH_LIMIT` binding (approximate, and
 * counted per Cloudflare location). The IP is Cloudflare's own header, which a client can't set.
 */
export async function limitAuth(env: Pick<ConsoleEnv, 'AUTH_LIMIT'>, request: Request): Promise<void> {
  const { success } = await env.AUTH_LIMIT.limit({
    key: `${new URL(request.url).pathname}:${limitKey(clientIp(request))}`,
  })
  if (!success) throw new HttpError('rate_limited', 'too many requests; wait a minute and try again')
}

/** Cloudflare's own header, which a client can't set. `'unknown'` without it. */
export const clientIp = (request: Request) => request.headers.get('cf-connecting-ip') ?? 'unknown'

/**
 * What a rate limit counts an address as. An IPv4 address, an IPv4-mapped IPv6 address (as its IPv4 address), `'unknown'`
 * and anything else that is not an address are their own key. Any other IPv6 address is keyed by its /64: its first four
 * groups, in lower case and without leading zeros, then `::/64`. That is the block one subscriber usually holds.
 */
export function limitKey(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (v4) return v4[1] as string
  const [head = '', tail = ''] = ip.toLowerCase().split('::')
  const [a, b] = [head, tail].map((half) => (half ? half.split(':') : []))
  const groups = ip.includes('::') ? [...a!, ...'00000000'.split('').slice(a!.length + b!.length), ...b!] : a!
  return groups.length === 8 && groups.every((group) => /^[\da-f]{1,4}$/.test(group))
    ? `${groups
        .slice(0, 4)
        .map((group) => group.replace(/^0+(?=.)/, ''))
        .join(':')}::/64`
    : ip
}
