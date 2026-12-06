import { randomBytes } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { findAdminToken, findAppRoot, readPublicKeys, readTorqConfig, writeTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { DOCKER_DIR, caddyfile, cliVersion, composeYaml, envFile, parseEnvFile, parseServerUrl } from '../docker'
import { androidManifestBlock, infoPlistBlock } from '../native-blocks'

/**
 * `torq deploy` for `"target": "docker"`: writes `.torq/docker/` (compose file, Caddyfile and `.env`) and deploys nothing.
 * The operator copies that folder to the host and runs `docker compose up -d`.
 */
export async function runDockerDeploy(
  ctx: Context,
  options: { domain?: string; force?: boolean; rotateAdminToken?: boolean },
  version: string = cliVersion(),
): Promise<void> {
  if (options.domain !== undefined) {
    throw new CliError(
      '--domain is for Cloudflare. On Docker the domain is the host of `server` in torq.json: ' +
        'change it there, or run `torq init --target docker --server-url <url>` in a new app',
    )
  }
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (!config.server) {
    throw new CliError(
      'torq.json has no server. Set it to the address of your Docker host, for example https://torq.example.com',
    )
  }
  const { origin, domain } = parseServerUrl(config.server)

  const dir = join(root, DOCKER_DIR)
  await mkdir(dir, { recursive: true })
  const envPath = join(dir, '.env')
  const previousFile = Bun.file(envPath)
  const previous = (await previousFile.exists()) ? parseEnvFile(await previousFile.text()) : new Map<string, string>()
  const rotate = options.rotateAdminToken === true
  const adminToken = await adminTokenFor(ctx, root, origin, previous, rotate)
  // The session secret is made once. A redeploy keeps it, because a new one would end every member's session.
  const authSecret = previous.get('TORQ_AUTH_SECRET') || randomBytes(32).toString('base64url')

  await Bun.write(join(dir, 'compose.yaml'), composeYaml())
  await Bun.write(join(dir, 'Caddyfile'), caddyfile())
  // Bun.write ignores `mode`, so node:fs writes the file owner-only, and chmod covers a file that already existed.
  await writeFile(envPath, envFile({ version, domain, publicUrl: origin, adminToken, authSecret, previous }), {
    mode: 0o600,
  })
  await chmod(envPath, 0o600)

  // One process serves both, so the console is at the same address.
  const updated = { ...config, server: origin, console: origin }
  await writeTorqConfig(root, updated)

  const publicKeys = await readPublicKeys(root)
  ctx.out(`Wrote ${DOCKER_DIR}/compose.yaml, Caddyfile and .env (server image version ${version}).`)
  if (rotate) {
    ctx.out(
      'Rotated the admin token in .torq/admin-token and .env. The server keeps the old one until you copy the folder and run `docker compose up -d`.',
    )
    if (ctx.env.TORQ_ADMIN_TOKEN?.trim()) {
      ctx.out('TORQ_ADMIN_TOKEN is set here and still holds the old token. Update it, or unset it to use the file.')
    }
  }
  if (version === 'dev') {
    ctx.out(
      'Warning: this CLI runs from source, so TORQ_VERSION is `dev` and no image has that tag. Set TORQ_VERSION in .env to a published version.',
    )
  }
  ctx.out(`\nServer and console: ${origin}`)
  ctx.out(
    '\nCopy the folder to your host and start it. DNS for the domain must already point at the host, and ports 80 and 443 must be open:\n',
  )
  ctx.out(`  scp -r ${DOCKER_DIR} user@host:torq`)
  ctx.out("  ssh user@host 'cd torq && docker compose up -d'")
  ctx.out(
    '\nThe folder holds the admin token, so copy it over a channel you trust. Run `torq deploy` again after a CLI update, copy the folder, and run `docker compose up -d`.',
  )
  ctx.out('\nOnce it is running, if no one owns the console yet, run `torq console claim` to set the owner.')
  ctx.out('\nAdd this to Info.plist:\n')
  ctx.out(infoPlistBlock(updated, origin, publicKeys))
  ctx.out('\nAdd this inside <application> in AndroidManifest.xml:\n')
  ctx.out(androidManifestBlock(updated, origin, publicKeys))
}

/**
 * The admin token for `.env`: `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`, then the last `.env`. With none of them,
 * a new one is made only when no Torq server answers at the address yet. A running server already has a token that
 * other checkouts and CI use, and copying a folder with a new one over it would lock them all out.
 */
async function adminTokenFor(
  ctx: Context,
  root: string,
  origin: string,
  previous: Map<string, string>,
  rotate: boolean,
): Promise<string> {
  const file = join(root, '.torq/admin-token')
  const save = async (value: string) => {
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(file, `${value}\n`, { mode: 0o600 })
    await chmod(file, 0o600)
  }
  if (!rotate) {
    const found = await findAdminToken(root, ctx)
    if (found) return found
    const kept = previous.get('TORQ_ADMIN_TOKEN')
    if (kept) {
      await save(kept)
      return kept
    }
    if (await torqServerAnswers(ctx, origin)) {
      throw new CliError(
        `A Torq server already answers at ${origin}. ` +
          'Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token',
      )
    }
  }
  const token = randomBytes(32).toString('hex')
  await save(token)
  if (!rotate) ctx.out('Created the admin token in .torq/admin-token')
  return token
}

/** True when `/v1/health` at the address answers the way a Torq server does. A failed or slow request is false. */
async function torqServerAnswers(ctx: Context, origin: string): Promise<boolean> {
  try {
    const response = await ctx.fetch(`${origin}/v1/health`, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) return false
    const body = (await response.json()) as { ok?: unknown; version?: unknown } | null
    return body?.ok === true && typeof body.version === 'string'
  } catch {
    return false
  }
}
