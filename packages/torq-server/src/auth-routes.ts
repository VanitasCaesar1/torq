// The sign-in routes under /v1/auth/ (dashboard.md, "Sign-in").
import { clearCookie, cookieNames, readCookies, withCookies } from './cookies'
import { isDevRequest } from './clock'
import { sha256Url } from './encoding'
import type { ConsoleEnv } from './env'
import { errorResponse, json, methodNotAllowed } from './http'
import { limitAuth } from './rate-limit'
import { requireBrowserRules } from './request-rules'

/** Ends the session and clears every cookie this console sets. It is idempotent: no session is still a success. */
async function signOut(request: Request, env: ConsoleEnv): Promise<Response> {
  const dev = isDevRequest(env, request)
  const names = cookieNames(dev)
  const raw = readCookies(request)[names.session]
  if (raw)
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?')
      .bind(await sha256Url(raw))
      .run()
  return withCookies(json({ ok: true }), [
    clearCookie(names.session, dev),
    clearCookie(names.cache, dev),
    clearCookie(names.challenge, dev),
  ])
}

export async function handleAuth(request: Request, env: ConsoleEnv): Promise<Response> {
  const handlers: Record<string, (request: Request, env: ConsoleEnv) => Promise<Response>> = {
    '/v1/auth/signout': signOut,
  }
  const handler = handlers[new URL(request.url).pathname]
  if (!handler) return errorResponse('not_found', 'no such route')
  if (request.method !== 'POST') return methodNotAllowed()
  // Only browsers call these routes. Each IP gets 30 requests a minute per route, and a request needs the console's own
  // origin, a custom header and JSON.
  await limitAuth(env, request)
  requireBrowserRules(request)
  return handler(request, env)
}
