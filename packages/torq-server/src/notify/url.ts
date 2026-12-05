// The address of a Slack, Discord or webhook target (dashboard.md, "Security"). It must be an `https:` link to a public host,
// with no login in it. This is the check a Worker can make by looking at the text; Docker, which can reach private
// networks, also resolves the host before sending (the webhook guard).
import { HttpError } from '../http'

const MAX_LENGTH = 2048

/** Hosts that mean "this machine" or "this network", by name. */
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/

/** The checked address, as a normalised link. Throws `invalid_request` for anything else. */
export function checkTargetUrl(value: unknown): string {
  const refuse = () => new HttpError('invalid_request', 'url must be an https: link to a public host')
  if (typeof value !== 'string' || value.length > MAX_LENGTH) throw refuse()
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw refuse()
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw refuse()
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  // An address in the link (`https://10.0.0.1/`, `https://[::1]/`) names no public service: refuse every one.
  if (host === '' || host.startsWith('[') || /^[\d.]+$/.test(host) || PRIVATE_NAME.test(host) || !host.includes('.')) {
    throw refuse()
  }
  return url.href
}
