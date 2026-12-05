export interface CookieNames {
  session: string
  /** A signed copy of the session's role, valid for 5 minutes, that saves a database read on most GET requests. */
  cache: string
  /** Holds the id of the WebAuthn challenge a browser is answering. */
  challenge: string
}

const PRODUCTION: CookieNames = {
  session: '__Host-torq_session',
  cache: '__Host-torq_cache',
  challenge: '__Host-torq_challenge',
}

// WebKit stores no `Secure` cookie over plain HTTP, and the `__Host-` prefix needs `Secure`. Local browser tests use
// these names over http://localhost.
const DEV: CookieNames = { session: 'torq_session', cache: 'torq_cache', challenge: 'torq_challenge' }

export function cookieNames(dev: boolean): CookieNames {
  return dev ? DEV : PRODUCTION
}

export function readCookies(request: Request): Record<string, string> {
  const cookies: Record<string, string> = {}
  for (const part of (request.headers.get('cookie') ?? '').split(/;\s*/)) {
    const at = part.indexOf('=')
    if (at > 0) cookies[part.slice(0, at)] = part.slice(at + 1)
  }
  return cookies
}

/** A cookie for the console's own origin: `HttpOnly`, `SameSite=Strict` and, outside a dev request, `Secure`. */
export function setCookie(name: string, value: string, maxAgeSeconds: number, dev: boolean): string {
  return `${name}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Strict${dev ? '' : '; Secure'}`
}

export function clearCookie(name: string, dev: boolean): string {
  return setCookie(name, '', 0, dev)
}

/** The response with these `Set-Cookie` headers added. */
export function withCookies(response: Response, cookies: string[]): Response {
  if (cookies.length === 0) return response
  const headers = new Headers(response.headers)
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(response.body, { status: response.status, headers })
}
