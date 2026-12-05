// The client IP rule (dashboard.md, "Rate limits"). The handlers read the client's address from `cf-connecting-ip`,
// which on Cloudflare only Cloudflare can set. Here the entry point sets it itself, from one of two places:
//
//   * `TORQ_TRUST_PROXY=1`: the proxy in front (Caddy, the only peer in the compose file) put the client's address at
//     the end of `X-Forwarded-For`. The last entry is the one the nearest proxy added; the ones before it came from the
//     client and mean nothing.
//   * otherwise: the address of the socket. `X-Forwarded-For` is ignored, so a client can't pick its own address.
//
// Either way a `cf-connecting-ip` the client sent is thrown away.
import { isIP } from 'node:net'

/** `::ffff:10.0.0.7` is the same client as `10.0.0.7`; one spelling keeps the limits from counting it twice. */
const plain = (address: string) => address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1')

export function clientIp(headers: Headers, socketAddress: string | null, trustProxy: boolean): string {
  if (trustProxy) {
    const last = headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
    if (last && isIP(last) !== 0) return plain(last)
  }
  return socketAddress ? plain(socketAddress) : 'unknown'
}

/** The request's headers with `cf-connecting-ip` set to the checked address and no `X-Forwarded-*` left. */
export function withClientIp(headers: Headers, ip: string): Headers {
  const next = new Headers(headers)
  next.delete('x-forwarded-for')
  next.delete('x-forwarded-host')
  next.delete('x-forwarded-proto')
  next.set('cf-connecting-ip', ip)
  return next
}
