import type { ConsoleEnv } from './env'
import { HttpError } from './http'

/**
 * 30 requests per 60 seconds per IP and route on `/v1/auth/*`, through the `AUTH_LIMIT` binding (approximate, and
 * counted per Cloudflare location). The IP is Cloudflare's own header, which a client can't set.
 */
export async function limitAuth(env: Pick<ConsoleEnv, 'AUTH_LIMIT'>, request: Request): Promise<void> {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const { success } = await env.AUTH_LIMIT.limit({ key: `${new URL(request.url).pathname}:${ip}` })
  if (!success) throw new HttpError('rate_limited', 'too many requests; wait a minute and try again')
}
