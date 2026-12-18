import type { HealthResponse } from 'torq-protocol'
import type { Context } from './context'
import { CliError } from './errors'

/** How long, and how often, the CLI asks health whether a new server key has arrived. Tests make it short. */
export const HEALTH_WAIT = { timeoutMs: 30_000, intervalMs: 1_000 }

/** `GET /v1/health` of the server in torq.json: the device Worker on Cloudflare, the one process on Docker. */
export async function readHealth(ctx: Pick<Context, 'fetch'>, server: string): Promise<HealthResponse> {
  let body: unknown
  try {
    const response = await ctx.fetch(`${server}/v1/health`, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`the server answered ${response.status}`)
    body = await response.json()
  } catch (error) {
    throw new CliError(`could not read ${server}/v1/health (${error instanceof Error ? error.message : String(error)})`)
  }
  if (typeof body !== 'object' || body === null || (body as { ok?: unknown }).ok !== true) {
    throw new CliError(`${server}/v1/health did not answer the way a Torq server does`)
  }
  return body as HealthResponse
}

/** Asks health until `done` accepts it, for up to `HEALTH_WAIT.timeoutMs`. Returns the last answer, accepted or not. */
export async function waitForHealth(
  ctx: Pick<Context, 'fetch'>,
  server: string,
  done: (health: HealthResponse) => boolean,
): Promise<HealthResponse> {
  const deadline = Date.now() + HEALTH_WAIT.timeoutMs
  let last: HealthResponse | null = null
  let failure: unknown = null
  for (;;) {
    try {
      last = await readHealth(ctx, server)
      failure = null
      if (done(last)) return last
    } catch (error) {
      failure = error
    }
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, HEALTH_WAIT.intervalMs))
  }
  if (last === null) throw failure instanceof Error ? failure : new CliError('could not read /v1/health')
  return last
}

/** The first migration with experiments (`0012`). A server on an earlier schema does not know the routes or `stopped`. */
export const EXPERIMENTS_SCHEMA = 12

/** The schema a health answer reports. A v4.1 server leaves it out, which counts as 2. */
export const schemaOf = (health: HealthResponse): number => health.schema ?? 2

/** Stops, before anything is uploaded or written, when the server is too old for experiments. */
export async function requireExperimentServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  if (schemaOf(await readHealth(ctx, server)) < EXPERIMENTS_SCHEMA) {
    throw new CliError('This server is too old for experiments. Run `torq deploy` to upgrade it, then try again.')
  }
}

/** The first migration with registered builds (`0013`). A server on an earlier schema has no register routes. */
export const REGISTER_SCHEMA = 13

/** Stops, before anything is sent, when the server is too old to register builds. `server` is the console's URL. */
export async function requireRegisterServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  if (schemaOf(await readHealth(ctx, server)) < REGISTER_SCHEMA) {
    throw new CliError('This server is too old to register builds. Run `torq deploy` to upgrade it, then try again.')
  }
}

/** The first migration with error groups (`0016`). A server on an earlier schema counts `js_error@...` reasons as new `stats` rows. */
export const ERRORS_SCHEMA = 16

/** What a person reads when a bundle reports error frames and the server, on `schema`, is older than error groups. */
export const errorsTooOld = (schema: number): string =>
  `This bundle reports error positions, which this server (schema ${schema}) would count as unknown failure reasons. Run \`torq deploy\` first, or publish with --force.`

/** The refusal for a server older than error groups, or null. Reads `/v1/health`. */
export async function errorsServerProblem(ctx: Pick<Context, 'fetch'>, server: string): Promise<string | null> {
  const schema = schemaOf(await readHealth(ctx, server))
  return schema < ERRORS_SCHEMA ? errorsTooOld(schema) : null
}

/** What `torq insights` prints in place of a release's errors when the server is older than error groups. */
export const errorsReadTooOld = (schema: number | null): string =>
  `Errors not shown: this server${schema === null ? '' : ` (schema ${schema})`} is too old for error groups. Run \`torq deploy\` to upgrade it.`

/** Stops, before anything is uploaded, when a bundle that reports error frames meets a server older than error groups. */
export async function refuseOldErrorsServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  const problem = await errorsServerProblem(ctx, server)
  if (problem !== null) throw new CliError(problem)
}

/** The first migration with ramps (`0014`). A server on an earlier schema does not know the ramp routes. */
export const RAMPS_SCHEMA = 14

/** What a person reads when the server, or a ramp route on its console, is older than ramps. */
export const RAMPS_TOO_OLD = 'This server is too old for ramps. Run `torq deploy` to upgrade it, then try again.'

/** Stops, before anything is uploaded or sent, when the server is too old for ramps. */
export async function requireRampServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  if (schemaOf(await readHealth(ctx, server)) < RAMPS_SCHEMA) throw new CliError(RAMPS_TOO_OLD)
}

/** The first migration with assets (`0017`). A server on an earlier schema refuses the manifest's `assets` field. */
export const ASSETS_SCHEMA = 17

/** What a person reads when the server, or an asset route on its console, is older than assets. */
export const ASSETS_TOO_OLD =
  'This server is too old for update assets. Run `torq deploy` to upgrade it, then try again.'

/** Stops, before anything is uploaded or signed, when the server is too old for assets (CUJ 7). */
export async function requireAssetServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  if (schemaOf(await readHealth(ctx, server)) < ASSETS_SCHEMA) throw new CliError(ASSETS_TOO_OLD)
}

/** The first migration with build numbers and store uploads (`0022`). A server on an earlier schema lacks the routes. */
export const SHIP_SCHEMA = 22

/** Stops, before anything is sent, when the server is too old for build numbers. `server` is the console's URL. */
export async function requireShipServer(ctx: Pick<Context, 'fetch'>, server: string): Promise<void> {
  if (schemaOf(await readHealth(ctx, server)) < SHIP_SCHEMA) {
    throw new CliError('This server is too old for build numbers. Run `torq deploy` to upgrade it, then try again.')
  }
}
