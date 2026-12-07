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
