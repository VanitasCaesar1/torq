import type { ConsoleEnv } from './env'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'

async function route(request: Request, env: ConsoleEnv): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path === '/v1/health') {
    return request.method === 'GET'
      ? json({ ok: true, version: __TORQ_VERSION__, schema: __TORQ_SCHEMA__ })
      : methodNotAllowed()
  }
  // The assets config sends only /v1/* to this code. Every other path is a file, or the single-page fallback.
  if (path.startsWith('/v1/')) return errorResponse('not_found', 'no such route')
  return env.ASSETS.fetch(request)
}

export default {
  async fetch(request: Request, env: ConsoleEnv): Promise<Response> {
    try {
      return await route(request, env)
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error.code, error.message)
      return errorResponse('internal', 'internal error')
    }
  },
}
