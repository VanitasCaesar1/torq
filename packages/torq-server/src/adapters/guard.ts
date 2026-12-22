// The webhook guard (dashboard.md, "Docker" and the threat model). On Cloudflare a Worker can't reach a private network,
// so a target's address only has to look public. A container can reach its host's network, the cloud metadata service
// and its neighbours, so every outgoing notification here goes through this fetch:
//
//   * `https:` only;
//   * the host name is resolved once, and every address it gives must be public;
//   * the request goes to that checked address, with the original Host header and TLS server name, so a second
//     lookup can't send it somewhere else (DNS rebinding);
//   * a redirect is never followed.
import { isIP } from 'node:net'

export class BlockedAddressError extends Error {}

type V4Range = [string, number]

/** IPv4 ranges that are not the public internet: "this network", private, shared (CGNAT, Tailscale), loopback,
 * link-local (the cloud metadata address is 169.254.169.254), protocol and documentation ranges, multicast and reserved. */
export const V4_REFUSED: V4Range[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

function parseV4(text: string): number | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet > 255)) return null
  return (
    (((octets[0] as number) << 24) |
      ((octets[1] as number) << 16) |
      ((octets[2] as number) << 8) |
      (octets[3] as number)) >>>
    0
  )
}

const inV4 = (value: number, [base, bits]: V4Range) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (value & mask) >>> 0 === ((parseV4(base) as number) & mask) >>> 0
}

const v4IsPublic = (value: number) => !V4_REFUSED.some((range) => inV4(value, range))

/** Eight 16-bit groups, or null for anything that is not a valid IPv6 address (a zone id such as `%eth0` included). */
function parseV6(text: string): number[] | null {
  if (!/^[0-9a-f:.]+$/i.test(text)) return null
  let tail: number[] = []
  let body = text
  const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    const v4 = parseV4(dotted[1] as string)
    if (v4 === null) return null
    tail = [v4 >>> 16, v4 & 0xffff]
    body = `${text.slice(0, text.length - (dotted[1] as string).length)}0:0`
  }
  const halves = body.split('::')
  if (halves.length > 2) return null
  const read = (part: string) => (part === '' ? [] : part.split(':'))
  const head = read(halves[0] as string)
  const rest = halves.length === 2 ? read(halves[1] as string) : []
  const groups = [...head, ...(halves.length === 2 ? Array(8 - head.length - rest.length).fill('0') : []), ...rest]
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null
  const numbers = groups.map((group) => Number.parseInt(group, 16))
  if (tail.length === 2) numbers.splice(6, 2, ...tail)
  return numbers
}

function v6IsPublic(groups: number[]): boolean {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups
  const embedded = ((g << 16) | h) >>> 0
  // ::ffff:a.b.c.d (IPv4-mapped) and 64:ff9b::a.b.c.d (NAT64) reach the IPv4 address inside them.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return v4IsPublic(embedded)
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return v4IsPublic(embedded)
  // 6to4 (2002::/16) holds an IPv4 address in the next 32 bits.
  if (a === 0x2002) return v4IsPublic(((b << 16) | c) >>> 0)
  // Otherwise only global unicast, 2000::/3, minus its special-purpose blocks: 2001::/23 (protocol assignments,
  // Teredo), 2001:db8::/32 and 3fff::/20 (documentation).
  if ((a & 0xe000) !== 0x2000) return false
  if (a === 0x2001 && (b < 0x200 || b === 0xdb8)) return false
  if (a === 0x3fff && b < 0x1000) return false
  return true
}

/** True when the text is an IP address on the public internet. Anything that does not parse is refused. */
export function isPublicAddress(address: string): boolean {
  const v4 = isIP(address) === 4 ? parseV4(address) : null
  if (v4 !== null) return v4IsPublic(v4)
  const v6 = isIP(address) === 6 ? parseV6(address) : null
  return v6 !== null && v6IsPublic(v6)
}

export interface ResolvedAddress {
  address: string
  family: number
}

export interface GuardOptions {
  /** Resolves a host name to every address it has. Defaults to `Bun.dns.lookup`. */
  lookup?: (host: string) => Promise<ResolvedAddress[]>
  /** The real fetch. Defaults to the global one. */
  fetch?: typeof fetch
  /** What counts as allowed. Defaults to `isPublicAddress`; a test lets a local server through. */
  isAllowed?: (address: string) => boolean
  /** Extra options for the real fetch, such as the `tls` block a test needs to trust its own certificate. */
  init?: Record<string, unknown>
  log?: (line: string) => void
}

const defaultLookup = async (host: string): Promise<ResolvedAddress[]> =>
  (await Bun.dns.lookup(host, { family: 0 })).map(({ address, family }) => ({ address, family }))

/** A `fetch` that refuses anything but `https:` to public addresses, and connects to the address it checked. */
export function createGuardedFetch(options: GuardOptions = {}): typeof fetch {
  const lookup = options.lookup ?? defaultLookup
  const real = options.fetch ?? fetch
  const isAllowed = options.isAllowed ?? isPublicAddress
  const log = options.log ?? ((line: string) => console.warn(line))
  const { tls, ...rest } = (options.init ?? {}) as { tls?: Record<string, unknown> }

  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // The Workers' `Request` type takes a string or a Request, not both at once, so the union is split.
    const request =
      typeof input === 'string' || input instanceof URL ? new Request(String(input), init) : new Request(input, init)
    const url = new URL(request.url)
    // Only the host is logged: the rest of a notification link can be a secret.
    const refuse = (reason: string): never => {
      log(`notification not sent to ${url.host}: ${reason}`)
      throw new BlockedAddressError(reason)
    }
    if (url.protocol !== 'https:') refuse('only https: links are allowed')
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    const literal = isIP(host) !== 0
    const addresses = literal ? [{ address: host, family: isIP(host) }] : await lookup(host)
    if (addresses.length === 0) refuse('the host name has no address')
    // Every address must pass, not only the one used: a name with one public and one private address is refused.
    if (addresses.some(({ address }) => !isAllowed(address))) refuse('the host resolves to a private address')

    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
    const headers = new Headers(request.headers)
    headers.set('host', url.host)
    // IPv4 first: a container often has no IPv6 route, and a refused connection then moves on to the next address.
    const ordered = [...addresses].sort((a, b) => a.family - b.family)
    let last: unknown
    for (const { address, family } of ordered) {
      const pinned = new URL(url)
      pinned.hostname = family === 6 ? `[${address}]` : address
      try {
        return await real(pinned, {
          ...rest,
          method: request.method,
          headers,
          body,
          redirect: 'manual',
          signal: request.signal,
          // A server name is sent only for a host name: an address is not a valid one.
          ...(literal && !tls ? {} : { tls: { ...tls, ...(literal ? {} : { serverName: host }) } }),
        } as RequestInit)
      } catch (error) {
        // A timeout or a cancel is the caller's answer; only a failed connection tries the next address.
        if (request.signal.aborted) throw error
        last = error
      }
    }
    throw last
  }
  return guarded as typeof fetch
}
