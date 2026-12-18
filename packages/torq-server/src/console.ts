import { handleAuth } from './auth-routes'
import { checksStatus, runChecks } from './checks/run'
import { handleDash } from './dash'
import type { ConsoleEnv } from './env'
import { healthBody } from './health'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'
import { isMoving, movingResponse } from './moving'

/** The headers every response from this Worker's code carries. Static files get theirs from `_headers`. */
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}

export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  // A route that sets one of these itself keeps its value: a screenshot's `Content-Security-Policy: sandbox` is stricter.
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) if (!headers.has(name)) headers.set(name, value)
  // Sign-in and the API answer for one member, so no cache may keep them.
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

async function route(request: Request, env: ConsoleEnv): Promise<Response> {
  const path = new URL(request.url).pathname
  // Moving mode is an allow-list: health only (`moving.ts`). The console has no bundles route.
  if (isMoving(env) && !(request.method === 'GET' && path === '/v1/health')) return movingResponse()
  if (path === '/v1/health') {
    if (request.method !== 'GET') return methodNotAllowed()
    // `checks.lastOk` is how an outside monitor sees that the job still runs. A database that can't answer must not
    // make the health route fail, so the field then reads as never.
    const checks = await checksStatus(env.DB).catch(() => ({ lastOk: null, skipped: 0 }))
    // On Cloudflare this Worker holds no keys, so its health has `protocol` and no key fields. Docker's one process
    // answers for the server, so there it reports the keys too.
    return json({ ...(await healthBody(env, { keys: !env.DEVICE })), checks })
  }
  if (path.startsWith('/v1/auth/')) return handleAuth(request, env)
  if (path.startsWith('/v1/dash/')) return handleDash(request, env)
  // The assets config sends only /v1/* to this code. Every other path is a file, or the single-page fallback.
  if (path.startsWith('/v1/')) return errorResponse('not_found', 'no such route')
  return env.ASSETS.fetch(request)
}

export default {
  /** The cron trigger, every 15 minutes: one pass of the checks. A failed pass is recorded in `check_runs`. */
  async scheduled(controller: ScheduledController, env: ConsoleEnv): Promise<void> {
    // A moving server runs no pass: a check would act on data that is about to be copied (`moving.ts`).
    if (isMoving(env)) return
    await runChecks(env, new Date(controller.scheduledTime))
  },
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
