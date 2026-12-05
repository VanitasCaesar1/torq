import { HttpError } from './http'

/** True when the Content-Type header names `application/json`, with or without parameters such as a charset. */
function isJsonType(request: Request): boolean {
  return request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

/**
 * The rules for a request a browser makes with its cookies (dashboard.md, "Request rules"): an `X-Torq: 1` header and
 * an `Origin` equal to the console's own, then a JSON content type. A cross-site form or fetch can set neither the
 * custom header nor a matching origin, so a malicious page can't act as a signed-in member.
 *
 * Every route under `/v1/auth/` and every non-GET cookie request under `/v1/dash/` goes through this. A bearer request
 * never does: it carries no cookie, so there is nothing to forge.
 */
export function requireBrowserRules(request: Request): void {
  if (request.headers.get('x-torq') !== '1' || request.headers.get('origin') !== new URL(request.url).origin) {
    throw new HttpError('forbidden', 'requests must come from the console')
  }
  if (!isJsonType(request)) throw new HttpError('unsupported_media_type', 'content-type must be application/json')
}
