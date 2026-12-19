import { randomBytes } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  findAdminToken,
  findAppRoot,
  refuseAdminTokenConflict,
  readPublicKeys,
  readTorqConfig,
  writeTorqConfig,
} from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import {
  DOCKER_DIR,
  caddyfile,
  dockerCopyCommands,
  cliVersion,
  composeYaml,
  envFile,
  parseEnvFile,
  parseServerUrl,
} from '../docker'
import { makeServerKey, readServerKeyPub, serverKeyPubOfSecret, writeServerKeyPub } from '../keys'
import { androidManifestBlock, infoPlistBlock } from '../native-blocks'
import { refreshPublicKeys } from './keys'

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
  if (options.rotateAdminToken !== true) await refuseAdminTokenConflict(root, ctx)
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
  const admin = await adminTokenFor(ctx, root, origin, previous, rotate)
  const adminToken = admin.value
  // The session secret is made once. A redeploy keeps it, because a new one would end every member's session.
  const authSecret = previous.get('TORQ_AUTH_SECRET') || randomBytes(32).toString('base64url')
  // The secrets key is made once, too: a new one would leave every stored notification credential unreadable.
  const heldSecretsKey = previous.get('TORQ_SECRETS_KEY')
  const secretsKey = heldSecretsKey || randomBytes(32).toString('base64url')
  const keys = await serverKeysFor(ctx, root, origin, previous)
  // A moved server (move-to-docker.md, MD7) also serves its old console host, which `torq move` put in `.env`. A deploy
  // keeps it: the second Caddy site and the console origin stay.
  const heldConsole = previous.get('TORQ_CONSOLE_URL') || undefined
  const consoleSite = heldConsole === undefined ? undefined : parseServerUrl(heldConsole)

  await Bun.write(join(dir, 'compose.yaml'), composeYaml(consoleSite?.domain))
  await Bun.write(join(dir, 'Caddyfile'), caddyfile(consoleSite?.domain))
  // Bun.write ignores `mode`, so node:fs writes the file owner-only, and chmod covers a file that already existed.
  await writeFile(
    envPath,
    envFile({
      version,
      domain,
      publicUrl: origin,
      consoleDomain: consoleSite?.domain,
      consoleUrl: consoleSite?.origin,
      adminToken,
      authSecret,
      secretsKey,
      ...keys,
      previous,
    }),
    {
      mode: 0o600,
    },
  )
  await chmod(envPath, 0o600)
  // The token file is written only now: a deploy that stopped above has changed no file, so `.env` and
  // `.torq/admin-token` never hold different tokens.
  if (admin.save) {
    await saveAdminToken(root, adminToken)
    if (admin.created && !rotate) ctx.out('Created the admin token in .torq/admin-token')
  }

  // One process serves both. The console is at the server address, unless the server was moved and keeps its old console
  // host: then `torq.json` keeps that host as `console`, the same one `.env` and the second Caddy site name.
  const consoleUrl = consoleSite?.origin ?? origin
  // An app set up before 0.2 has no `signedAnswers`: it gets `true`. An explicit `false` is an opt-out that stays.
  const updated = { ...config, server: origin, console: consoleUrl, signedAnswers: config.signedAnswers ?? true }
  await writeTorqConfig(root, updated)

  const publicKeys = await readPublicKeys(root)
  if (!heldSecretsKey) {
    ctx.out(
      'Created TORQ_SECRETS_KEY in .torq/docker/.env. It seals the notification credentials: keep a copy of .env.',
    )
  }
  ctx.out(`Wrote ${DOCKER_DIR}/compose.yaml, Caddyfile and .env (server image version ${version}).`)
  await refreshPublicKeys(ctx, root, updated, publicKeys)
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
  ctx.out(consoleUrl === origin ? `\nServer and console: ${origin}` : `\nServer: ${origin}\nConsole: ${consoleUrl}`)
  ctx.out(
    '\nCopy the folder to your host and start it. DNS for the domain must already point at the host, and ports 80 and 443 must be open:\n',
  )
  for (const command of dockerCopyCommands()) ctx.out(`  ${command}`)
  ctx.out(
    '\nThe folder holds the admin token and the server keys, so copy it over a channel you trust. Run `torq deploy` again after a CLI update, copy the folder, and run `docker compose up -d`.',
  )
  ctx.out('\nOnce it is running, if no one owns the console yet, run `torq console claim` to set the owner.')
  ctx.out('\nAdd this to Info.plist:\n')
  ctx.out(infoPlistBlock(updated, origin, publicKeys))
  ctx.out('\nAdd this inside <application> in AndroidManifest.xml:\n')
  ctx.out(androidManifestBlock(updated, origin, publicKeys))
  ctx.out(
    "\nStart the container, then run `torq keys certify`. It signs this app's statement for the server key and prints the native config again, with MinStatementSeq.",
  )
}

/**
 * The server key slots for `.env` (protocol-v2.md, "CLI", `deploy` on Docker). A `.env` that holds a slot keeps its slots
 * as they are. With none, an existing `.torq/server-key.pub` stops the deploy (the key may be on a running server), and
 * so does a server that already answers with a key: copy the other checkout's folder. Otherwise a new key goes in slot
 * A. A missing `.torq/server-key.pub` is written from the key `.env` holds; a different one stops the deploy.
 */
async function serverKeysFor(
  ctx: Context,
  root: string,
  origin: string,
  previous: Map<string, string>,
): Promise<{ serverKeyA?: string; serverKeyB?: string; serverKeyCurrent?: string }> {
  let a = previous.get('TORQ_SERVER_KEY_A') ?? ''
  const b = previous.get('TORQ_SERVER_KEY_B') ?? ''
  let current = previous.get('TORQ_SERVER_KEY_CURRENT') ?? ''
  if (a === '' && b === '') {
    // A server key this folder already knows belongs to a server that may be running: a new one would replace it.
    if (await readServerKeyPub(root)) {
      throw new CliError(
        '.torq/server-key.pub exists but .torq/docker/.env holds no server key. ' +
          'Copy .torq/docker/.env from the checkout that deployed this server, ' +
          'or delete .torq/server-key.pub to start a new server on purpose',
      )
    }
    if (await serverReportsKey(ctx, origin)) {
      throw new CliError(
        `The server at ${origin} already holds a server key. ` +
          'Copy .torq/docker/.env and .torq/server-key.pub from the repo that deployed this server',
      )
    }
    const key = await makeServerKey()
    await writeServerKeyPub(root, key)
    ctx.out(`Created the server key ${key.keyId} in slot A of .torq/docker/.env and wrote .torq/server-key.pub`)
    a = key.secret
    current = 'A'
  } else {
    if (current !== 'A' && current !== 'B') {
      if (a !== '' && b !== '') {
        throw new CliError(
          'Both server key slots are set in .torq/docker/.env but TORQ_SERVER_KEY_CURRENT is not. Set it to A or B and run `torq deploy` again',
        )
      }
      current = a !== '' ? 'A' : 'B'
    }
    const held = await serverKeyPubOfSecret(current === 'A' ? a : b)
    const local = await readServerKeyPub(root)
    if (held && !local) {
      // The public half comes from the private key in this repo's own .env, never from the network.
      await writeServerKeyPub(root, held)
      ctx.out(`Wrote .torq/server-key.pub for the server key ${held.keyId} in .torq/docker/.env`)
    } else if (held && local && local.line !== held.line) {
      throw new CliError(
        '.torq/server-key.pub differs from the current server key in .torq/docker/.env. ' +
          'Copy both from the repo that deployed this server, or run `torq keys rotate-server` there',
      )
    }
  }
  return { serverKeyA: a, serverKeyB: b, serverKeyCurrent: current }
}

/** True when `/v1/health` at the address reports a server key. A failed or slow request is false. */
async function serverReportsKey(ctx: Context, origin: string): Promise<boolean> {
  try {
    const response = await ctx.fetch(`${origin}/v1/health`, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) return false
    const body = (await response.json()) as { serverKey?: unknown } | null
    return typeof body?.serverKey === 'string' && body.serverKey !== ''
  } catch {
    return false
  }
}

/** Writes `.torq/admin-token`, owner-only. */
async function saveAdminToken(root: string, value: string): Promise<void> {
  const file = join(root, '.torq/admin-token')
  await mkdir(join(root, '.torq'), { recursive: true })
  await writeFile(file, `${value}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
}

/**
 * The admin token for `.env`: `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`, then the last `.env`. With none of them,
 * a new one is made only when no Torq server answers at the address yet. A running server already has a token that
 * other checkouts and CI use, and copying a folder with a new one over it would lock them all out. It writes no file:
 * `save` says whether `.torq/admin-token` has to be written once `.env` is, and `created` whether the token is new.
 */
async function adminTokenFor(
  ctx: Context,
  root: string,
  origin: string,
  previous: Map<string, string>,
  rotate: boolean,
): Promise<{ value: string; save: boolean; created: boolean }> {
  if (!rotate) {
    const found = await findAdminToken(root, ctx)
    if (found) return { value: found, save: false, created: false }
    const kept = previous.get('TORQ_ADMIN_TOKEN')
    if (kept) return { value: kept, save: true, created: false }
    if (await torqServerAnswers(ctx, origin)) {
      throw new CliError(
        `A Torq server already answers at ${origin}. ` +
          'Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token',
      )
    }
  }
  return { value: randomBytes(32).toString('hex'), save: true, created: true }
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
