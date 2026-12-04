import { handleAuth } from './auth-routes'
import { handleDash } from './dash'
import type { ConsoleEnv } from './env'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'

/** The headers every response from this Worker's code carries. Static files get theirs from `_headers`. */
const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value)
  // Sign-in and the API answer for one member, so no cache may keep them.
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

async function route(request: Request, env: ConsoleEnv): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path === '/v1/health') {
    return request.method === 'GET'
      ? json({ ok: true, version: __TORQ_VERSION__, schema: __TORQ_SCHEMA__ })
      : methodNotAllowed()
  }
  if (path.startsWith('/v1/auth/')) return handleAuth(request, env)
  if (path.startsWith('/v1/dash/')) return handleDash(request, env)
  // The assets config sends only /v1/* to this code. Every other path is a file, or the single-page fallback.
  if (path.startsWith('/v1/')) return errorResponse('not_found', 'no such route')
  return env.ASSETS.fetch(request)
}

export default {
  async fetch(request: Request, env: ConsoleEnv): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith('/v1/')) return env.ASSETS.fetch(request)
    try {
      return withSecurityHeaders(await route(request, env))
    } catch (error) {
      if (error instanceof HttpError) return withSecurityHeaders(errorResponse(error.code, error.message))
      return withSecurityHeaders(errorResponse('internal', 'internal error'))
    }
  },
}
