import {
  adminEndExperiment,
  adminGetExperiment,
  adminListExperiments,
  adminRaiseExperiment,
  adminStartExperiment,
  createRelease,
  insights,
  listBinaries,
  listReleases,
  listServerStatements,
  patchRelease,
  putServerStatement,
  rollback,
} from './admin'
import { handleBundle } from './bundles'
import type { DeviceEnv } from './env'
import { HttpError, errorResponse, json, methodNotAllowed } from './http'
import { handleFeedback, handleReplies } from './feedback'
import { healthBody } from './health'
import { handleLaunch } from './launch'
import { isMoving, movingResponse } from './moving'
import { actorOf, allows, TOKEN_ROWS, type TokenAction } from './permissions'
import { authenticateBearer } from './tokens'

const BUNDLE_PATH = /^\/v1\/bundles\/([^/]+)$/

async function route(request: Request, env: DeviceEnv, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method

  // Moving mode is an allow-list: health and a bundle's bytes, and nothing else (`moving.ts`).
  if (isMoving(env) && !(method === 'GET' && (path === '/v1/health' || BUNDLE_PATH.test(path)))) return movingResponse()

  if (path === '/v1/health') {
    return method === 'GET' ? json(await healthBody(env, { keys: true })) : methodNotAllowed()
  }
  if (path === '/v1/launch') return method === 'POST' ? handleLaunch(env, request, ctx) : methodNotAllowed()
  if (path === '/v1/feedback') return method === 'POST' ? handleFeedback(env, request) : methodNotAllowed()
  if (path === '/v1/feedback/replies') return method === 'GET' ? handleReplies(env, request) : methodNotAllowed()
  const bundle = BUNDLE_PATH.exec(path)
  if (bundle) return method === 'GET' ? handleBundle(env, bundle[1] ?? '') : methodNotAllowed()

  if (path.startsWith('/v1/admin/')) {
    // The admin token, or a personal or service token. Cookies are never read here.
    const principal = await authenticateBearer(env, request, new Date())
    if (!principal) return errorResponse('unauthorized', 'missing or wrong token')
    // A token acts only within its role (dashboard.md, "Permissions"); each route names its row of the table.
    const refused = (action: TokenAction) =>
      allows(TOKEN_ROWS[action], principal) ? null : errorResponse('forbidden', "your token's role can not do this")
    if (path === '/v1/admin/releases') {
      if (method === 'POST') return refused('release.upload') ?? createRelease(env, request, actorOf(principal))
      if (method === 'GET') return refused('read') ?? listReleases(env, url)
      return methodNotAllowed()
    }
    const release = /^\/v1\/admin\/releases\/([^/]+)$/.exec(path)
    if (release) {
      if (method !== 'PATCH') return methodNotAllowed()
      return refused('release.act') ?? patchRelease(env, request, release[1] ?? '', actorOf(principal))
    }
    if (path === '/v1/admin/experiments') {
      if (method === 'POST') return refused('release.act') ?? adminStartExperiment(env, request, actorOf(principal))
      if (method === 'GET') return refused('read') ?? adminListExperiments(env, url)
      return methodNotAllowed()
    }
    const experiment = /^\/v1\/admin\/experiments\/([^/]+)(?:\/(raise|end))?$/.exec(path)
    if (experiment) {
      const id = decodeURIComponent(experiment[1] ?? '')
      if (experiment[2] === undefined) {
        return method === 'GET' ? (refused('read') ?? adminGetExperiment(env, id)) : methodNotAllowed()
      }
      if (method !== 'POST') return methodNotAllowed()
      const act = experiment[2] === 'raise' ? adminRaiseExperiment : adminEndExperiment
      return refused('release.act') ?? act(env, request, id, actorOf(principal))
    }
    if (path === '/v1/admin/rollback') {
      if (method !== 'POST') return methodNotAllowed()
      return refused('release.act') ?? rollback(env, request, actorOf(principal))
    }
    if (path === '/v1/admin/binaries')
      return method === 'GET' ? (refused('read') ?? listBinaries(env, url)) : methodNotAllowed()
    if (path === '/v1/admin/server-statements') {
      return method === 'GET' ? (refused('read') ?? listServerStatements(env)) : methodNotAllowed()
    }
    const statement = /^\/v1\/admin\/server-statements\/([^/]+)$/.exec(path)
    if (statement) {
      if (method !== 'PUT') return methodNotAllowed()
      return refused('server.certify') ?? putServerStatement(env, request, statement[1] ?? '', actorOf(principal))
    }
    if (path === '/v1/admin/insights')
      return method === 'GET' ? (refused('read') ?? insights(env, url)) : methodNotAllowed()
  }
  return errorResponse('not_found', 'no such route')
}

export default {
  async fetch(request: Request, env: DeviceEnv, ctx?: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env, ctx)
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error.code, error.message)
      return errorResponse('internal', 'internal error')
    }
  },
}
