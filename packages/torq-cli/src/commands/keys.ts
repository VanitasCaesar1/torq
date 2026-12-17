import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HealthResponse } from 'torq-protocol'
import { AdminApi } from '../api'
import type { ParsedCommand } from '../args'
import {
  findAppRoot,
  isExpoCng,
  detectFramework,
  readAdminTokenOnly,
  readPublicKeys,
  readTorqConfig,
  writeTorqConfig,
  type TorqConfig,
} from '../config'
import type { Context } from '../context'
import { DOCKER_DIR, dockerCopyCommands, parseEnvFile, setEnvValues } from '../docker'
import { CliError, HttpError } from '../errors'
import { readHealth, waitForHealth } from '../health'
import {
  makeServerKey,
  nextStatementSeq,
  parseServerKeyLine,
  readServerKeyPub,
  serverKeyPubOfSecret,
  signServerStatement,
  writeServerKeyPub,
  type ServerKeyPub,
} from '../keys'
import { androidManifestBlock, infoPlistBlock } from '../native-blocks'
import { WRANGLER, type WranglerRunner } from './deploy'

export interface KeysDeps {
  /** Runs wrangler, for the Cloudflare secrets. */
  wrangler: WranglerRunner
}

export type Slot = 'A' | 'B'

/** The device Worker's folder, where `torq deploy` keeps its wrangler config. */
export const SERVER_DIR = '.torq/server'

export const slotSecret = (slot: Slot): string => `TORQ_SERVER_KEY_${slot}`
export const otherSlot = (slot: Slot): Slot => (slot === 'A' ? 'B' : 'A')

function failure(step: string, result: { stderr: string; stdout: string }): CliError {
  return new CliError(`${step} failed:\n${(result.stderr || result.stdout).trim()}`)
}

/** The server key a health answer reports. Refuses a server that cannot sign, saying which fix applies. */
export function currentServerKey(health: HealthResponse, server: string, target: TorqConfig['target']): ServerKeyPub {
  if (health.protocol === undefined || health.protocol < 2) {
    throw new CliError(`the server at ${server} is older than protocol v2. Run \`torq deploy\` to upgrade it`)
  }
  if (health.serverKeyError) {
    throw new CliError(`the server cannot use its key: ${health.serverKeyError}. Run \`torq deploy\` or fix the secret`)
  }
  const key = health.serverKey ? parseServerKeyLine(health.serverKey) : null
  if (!key) {
    throw new CliError(
      target === 'docker'
        ? `the server at ${server} holds no server key. Run \`torq deploy\`, copy .torq/docker/ to the host and restart the container`
        : `the server at ${server} holds no server key. Run \`torq deploy\``,
    )
  }
  return key
}

/**
 * Rewrites `publicKeys` in `torq.json` from `.torq/` when they differ, for an Expo app that has the field or prebuilds
 * its native folders. The react-native-torq plugin reads the keys from `torq.json` first, and a build machine has no
 * `.torq/`, so a key rotation reaches a store build only through here. Returns whether it wrote the file.
 */
export async function refreshPublicKeys(
  ctx: Context,
  root: string,
  config: TorqConfig,
  publicKeys: string[],
): Promise<boolean> {
  const { framework, expo } = detectFramework(root)
  if (framework !== 'react-native' || !expo) return false
  if (config.publicKeys === undefined && !isExpoCng(root)) return false
  if (config.publicKeys?.join('\n') === publicKeys.join('\n')) return false
  await writeTorqConfig(root, { ...config, publicKeys })
  ctx.out('\nUpdated publicKeys in torq.json. Commit it: a prebuild on a build machine reads the keys from there.')
  return true
}

/** What to print for the binaries: the two native config blocks, with `SignedAnswers` and `MinStatementSeq`. */
export async function printNativeConfig(ctx: Context, root: string, config: TorqConfig, server: string): Promise<void> {
  const publicKeys = await readPublicKeys(root)
  await refreshPublicKeys(ctx, root, config, publicKeys)
  // An Expo app that prebuilds its native folders gets these blocks from the react-native-torq plugin.
  if (detectFramework(root).framework === 'react-native' && isExpoCng(root)) {
    ctx.out('\nThe react-native-torq plugin writes these at prebuild.')
    return
  }
  ctx.out('\nAdd this to Info.plist:\n')
  ctx.out(infoPlistBlock(config, server, publicKeys))
  ctx.out('\nAdd this inside <application> in AndroidManifest.xml:\n')
  ctx.out(androidManifestBlock(config, server, publicKeys))
}

async function writeOwnerOnly(path: string, text: string): Promise<void> {
  // Bun.write ignores `mode`, so node:fs writes the file owner-only, and chmod covers a file that already existed.
  await writeFile(path, text, { mode: 0o600 })
  await chmod(path, 0o600)
}

/** The `.env` of the Docker folder: its path and parsed values. */
async function readDockerEnv(root: string): Promise<{ path: string; text: string; values: Map<string, string> }> {
  const path = join(root, DOCKER_DIR, '.env')
  const file = Bun.file(path)
  if (!(await file.exists())) {
    throw new CliError(
      `${DOCKER_DIR}/.env not found. Run \`torq deploy\`, or copy the folder from the repo that deployed this server`,
    )
  }
  const text = await file.text()
  return { path, text, values: parseEnvFile(text) }
}

/** Slot letters in `.env` that hold a value. An empty value counts as unset. */
function slotsSet(values: Map<string, string>): Slot[] {
  return (['A', 'B'] as const).filter((slot) => (values.get(slotSecret(slot)) ?? '') !== '')
}

/**
 * Deletes the previous server key's slot, when no statement names it any more. On Cloudflare that is a Worker secret;
 * on Docker it is a line of `.env`, which the container reads at start.
 */
async function retirePreviousKey(
  ctx: Context,
  deps: KeysDeps,
  root: string,
  config: TorqConfig,
  health: HealthResponse,
  api: AdminApi,
): Promise<void> {
  const slot = health.previousServerKeySlot
  if (!slot) return
  const statements = await api.serverStatements()
  const stillNamed = statements.filter((s) => s.keyId === health.previousServerKeyId).map((s) => s.appId)
  if (stillNamed.length > 0) {
    ctx.out(
      `The previous server key (slot ${slot}) stays until these apps are certified: ${stillNamed.join(', ')}. ` +
        'Copy .torq/server-key.pub into each repo and run `torq keys certify` there.',
    )
    return
  }
  if (config.target === 'docker') {
    const env = await readDockerEnv(root).catch(() => null)
    const current = env?.values.get('TORQ_SERVER_KEY_CURRENT')
    const held = env && (current === 'A' || current === 'B') ? env.values.get(slotSecret(current)) : undefined
    const heldKey = held ? await serverKeyPubOfSecret(held) : null
    if (env && heldKey && heldKey.line === health.serverKey) {
      await writeOwnerOnly(env.path, setEnvValues(env.text, { [slotSecret(slot)]: '' }))
      ctx.out(`No statement names the previous server key. Removed ${slotSecret(slot)} from ${DOCKER_DIR}/.env.`)
    } else {
      ctx.out(
        `No statement names the previous server key. Remove ${slotSecret(slot)} from .env on the host by hand (this checkout's ` +
          `${DOCKER_DIR}/.env is not the one that holds the current key).`,
      )
    }
    ctx.out('Copy the folder and restart the container for it to take effect.')
    return
  }
  const cwd = join(root, SERVER_DIR)
  if (!(await Bun.file(join(cwd, 'wrangler.jsonc')).exists())) {
    ctx.out(
      `No statement names the previous server key. Delete the secret ${slotSecret(slot)} from the device Worker by hand ` +
        `(\`bunx ${WRANGLER} secret delete ${slotSecret(slot)}\` in the folder that deployed it).`,
    )
    return
  }
  const result = await deps.wrangler(['secret', 'delete', slotSecret(slot)], { cwd })
  if (result.code !== 0) throw failure(`secret delete ${slotSecret(slot)}`, result)
  ctx.out(`No statement names the previous server key. Deleted ${slotSecret(slot)} from the device Worker.`)
}

/**
 * Signs and uploads this app's statement for the server's current key (protocol-v2.md, "CLI", `certify`). It signs only
 * the key in the local `.torq/server-key.pub`, with a `seq` from the local clock and `torq.json`. Health and the stored
 * statements are only compared with it. Returns the config with the new `minStatementSeq`, already written.
 */
export async function certifyApp(
  ctx: Context,
  deps: KeysDeps,
  root: string,
  config: TorqConfig,
  options: { newStatementKey?: boolean } = {},
): Promise<TorqConfig> {
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  const server = config.server
  const health = await readHealth(ctx, server)
  const current = currentServerKey(health, server, config.target)
  const local = await readServerKeyPub(root)
  if (!local) {
    throw new CliError(
      'no .torq/server-key.pub. Copy it from the repo that deployed this server, then run `torq keys certify`',
    )
  }
  if (local.line !== current.line) {
    throw new CliError(
      `The server signs with another key (${current.keyId}, this folder has ${local.keyId}): copy the current .torq/server-key.pub`,
    )
  }
  const seq = nextStatementSeq(config.minStatementSeq)
  const api = new AdminApi(server, await readAdminTokenOnly(root, ctx), ctx.fetch)
  const stored = (await api.serverStatements()).find((row) => row.appId === config.appId)
  const signed = await signServerStatement(root, ctx, {
    appId: config.appId,
    server,
    key: local,
    seq,
    storedSignerKeyId: stored?.signerKeyId,
    newStatementKey: options.newStatementKey,
  })
  try {
    await api.putServerStatement(config.appId, signed)
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) {
      throw new CliError(
        `${error.message}. If another checkout certified this app later, pull its torq.json (minStatementSeq) and run \`torq keys certify\` again`,
      )
    }
    throw error
  }
  const updated: TorqConfig = { ...config, minStatementSeq: seq }
  await writeTorqConfig(root, updated)
  ctx.out(`Certified app ${config.appId} for server key ${current.keyId} (statement seq ${seq}).`)
  await retirePreviousKey(ctx, deps, root, updated, health, api)
  return updated
}

async function certify(ctx: Context, deps: KeysDeps, newStatementKey: boolean): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  const updated = await certifyApp(ctx, deps, root, config, { newStatementKey })
  await printNativeConfig(ctx, root, updated, updated.server as string)
}

/** Apps whose statement names a key other than `currentKeyId`: the ones still to certify after a rotation. */
async function appsOnOtherKeys(api: AdminApi, currentKeyId: string): Promise<string[]> {
  return (await api.serverStatements()).filter((s) => s.keyId !== currentKeyId).map((s) => s.appId)
}

async function rotateCloudflare(ctx: Context, deps: KeysDeps, root: string, config: TorqConfig): Promise<void> {
  const server = config.server as string
  const api = new AdminApi(server, await readAdminTokenOnly(root, ctx), ctx.fetch)
  const health = await readHealth(ctx, server)
  const old = currentServerKey(health, server, config.target)
  const oldSlot = health.serverKeySlot
  if (!oldSlot) throw new CliError('the server reports no current key slot. Run `torq deploy`')
  if (health.previousServerKeySlot) {
    const remaining = await appsOnOtherKeys(api, old.keyId)
    throw new CliError(
      `both key slots are set: certify the remaining apps first. ` +
        (remaining.length > 0
          ? `Still on the previous key: ${remaining.join(', ')}. Copy .torq/server-key.pub into each repo and run \`torq keys certify\` there`
          : 'Run `torq keys certify` to remove the previous key'),
    )
  }
  const cwd = join(root, SERVER_DIR)
  if (!(await Bun.file(join(cwd, 'wrangler.jsonc')).exists())) {
    throw new CliError('the device Worker is not deployed from this folder yet. Run `torq deploy` first')
  }
  const slot = otherSlot(oldSlot)
  const fresh = await makeServerKey()
  // The public half is saved before the secrets are set, so a failed `secret put` never leaves a key on the server that
  // this folder does not know. The old file comes back if the first put fails.
  const previousPub = await readServerKeyPub(root)
  await writeServerKeyPub(root, fresh)
  const put = await deps.wrangler(['secret', 'put', slotSecret(slot)], { cwd, stdin: fresh.secret })
  if (put.code !== 0) {
    if (previousPub) await writeServerKeyPub(root, previousPub)
    throw failure(`secret put ${slotSecret(slot)}`, put)
  }
  const flip = await deps.wrangler(['secret', 'put', 'TORQ_SERVER_KEY_CURRENT'], { cwd, stdin: slot })
  if (flip.code !== 0) {
    throw new CliError(
      `${failure('secret put TORQ_SERVER_KEY_CURRENT', flip).message}\nThe new key is in slot ${slot} and .torq/server-key.pub holds it. ` +
        `Make it current: echo ${slot} | (cd ${SERVER_DIR} && bunx ${WRANGLER} secret put TORQ_SERVER_KEY_CURRENT), then run \`torq keys certify\``,
    )
  }
  ctx.out(`Created a new server key (${fresh.keyId}) in slot ${slot} and made it current. Wrote .torq/server-key.pub.`)
  const seen = await waitForHealth(ctx, server, (h) => h.serverKey === fresh.line)
  if (seen.serverKey !== fresh.line) {
    throw new CliError(
      'the server does not report the new key yet. Wait a little, then run `torq keys certify` to certify this app',
    )
  }
  const updated = await certifyApp(ctx, deps, root, config)
  await printNativeConfig(ctx, root, updated, server)
}

async function rotateDocker(ctx: Context, root: string, config: TorqConfig): Promise<void> {
  const env = await readDockerEnv(root)
  const set = slotsSet(env.values)
  const current = env.values.get('TORQ_SERVER_KEY_CURRENT')
  if ((current !== 'A' && current !== 'B') || !set.includes(current)) {
    throw new CliError(
      `${DOCKER_DIR}/.env has no current server key. Run \`torq deploy\`, or copy the folder from the repo that deployed this server`,
    )
  }
  if (set.length === 2) {
    let remaining: string[] = []
    try {
      const api = new AdminApi(config.server as string, await readAdminTokenOnly(root, ctx), ctx.fetch)
      const health = await readHealth(ctx, config.server as string)
      if (health.serverKey) remaining = await appsOnOtherKeys(api, health.serverKey.split(':')[0] as string)
    } catch {
      // The server may be stopped: the list is only a help.
    }
    throw new CliError(
      'both key slots are set: certify the remaining apps first' +
        (remaining.length > 0 ? ` (still on the previous key: ${remaining.join(', ')})` : '') +
        '. Run `torq keys certify` in each app repo against the running server',
    )
  }
  const slot = otherSlot(current)
  const fresh = await makeServerKey()
  await writeOwnerOnly(
    env.path,
    setEnvValues(env.text, { [slotSecret(slot)]: fresh.secret, TORQ_SERVER_KEY_CURRENT: slot }),
  )
  await writeServerKeyPub(root, fresh)
  ctx.out(`Created a new server key (${fresh.keyId}) in slot ${slot}, made it current, and wrote .torq/server-key.pub.`)
  ctx.out('Copy the folder, restart, then run `torq keys certify`.')
  for (const command of dockerCopyCommands()) ctx.out(`  ${command}`)
}

async function rotate(ctx: Context, deps: KeysDeps): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  if (config.target === 'docker') return rotateDocker(ctx, root, config)
  return rotateCloudflare(ctx, deps, root, config)
}

export async function runKeys(ctx: Context, parsed: ParsedCommand, deps: KeysDeps): Promise<void> {
  switch (parsed.subcommand) {
    case 'certify':
      return certify(ctx, deps, parsed.values['new-statement-key'] === true)
    case 'rotate-server':
      return rotate(ctx, deps)
    default:
      throw new CliError('expected a subcommand. Usage: torq keys <certify|rotate-server>')
  }
}
