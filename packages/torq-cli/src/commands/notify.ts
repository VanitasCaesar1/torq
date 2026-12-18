import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { NotifyEnvironment, NotifyInstall } from 'torq-protocol'
import { generateKeyPair } from 'torq-protocol'
import { NotifyApi } from '../api'
import type { ParsedCommand } from '../args'
import { ensureGitignored, readCredential } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { formatTable } from '../table'
import { consoleUrl } from './console'
import { appOf } from './feedback'

/** An option's text, or undefined when it was not given. An empty value is refused. */
function text(parsed: ParsedCommand, name: string): string | undefined {
  const value = parsed.values[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '') throw new CliError(`--${name} needs a value`)
  return value
}

function required(parsed: ParsedCommand, name: string, usage: string): string {
  const value = text(parsed, name)
  if (value === undefined) throw new CliError(`missing --${name}. Usage: ${usage}`)
  return value
}

/** Reads a file the person named, with a sentence that names the option when it is not there. */
async function readFileFor(ctx: Context, name: string, path: string): Promise<string> {
  const file = Bun.file(isAbsolute(path) ? path : resolve(ctx.cwd, path))
  if (!(await file.exists())) throw new CliError(`--${name}: no file at ${path}`)
  return file.text()
}

/** A P-256 public key in PEM form, from the base64 SPKI that `generateKeyPair` returns. */
function publicPem(spkiBase64: string): string {
  const lines = spkiBase64.match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----\n`
}

const ENVIRONMENTS: readonly NotifyEnvironment[] = ['sandbox', 'production', 'all']
const USAGE_APNS = 'torq notify credentials apns --key <p8> --key-id <id> --team-id <id> --bundle-id <id>'

/** `torq notify credentials apns|fcm|list|remove`. Nothing here prints a key, a service account or a private key. */
async function credentials(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const [action, provider] = parsed.positionals
  switch (action) {
    case 'apns': {
      const environment = text(parsed, 'environment')
      if (environment !== undefined && !ENVIRONMENTS.includes(environment as NotifyEnvironment)) {
        throw new CliError('--environment must be sandbox, production or all')
      }
      const keyP8 = await readFileFor(ctx, 'key', required(parsed, 'key', USAGE_APNS))
      const { fingerprint } = await api.putApns({
        keyP8,
        keyId: required(parsed, 'key-id', USAGE_APNS),
        teamId: required(parsed, 'team-id', USAGE_APNS),
        topic: required(parsed, 'bundle-id', USAGE_APNS),
        ...(environment === undefined ? {} : { environment: environment as NotifyEnvironment }),
      })
      ctx.out(`Stored the APNs key. Fingerprint ${fingerprint}`)
      return
    }
    case 'fcm': {
      const file = required(parsed, 'service-account', 'torq notify credentials fcm --service-account <json>')
      let serviceAccount: unknown
      try {
        serviceAccount = JSON.parse(await readFileFor(ctx, 'service-account', file))
      } catch (error) {
        if (error instanceof CliError) throw error
        throw new CliError('--service-account must be the service account JSON file from Firebase')
      }
      if (typeof serviceAccount !== 'object' || serviceAccount === null || Array.isArray(serviceAccount)) {
        throw new CliError('--service-account must be the service account JSON file from Firebase')
      }
      const { fingerprint } = await api.putFcm({ serviceAccount: serviceAccount as Record<string, unknown> })
      ctx.out(`Stored the FCM service account. Fingerprint ${fingerprint}`)
      return
    }
    case 'list': {
      const { items } = await api.listCredentials()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No credentials yet.')
      ctx.out(
        formatTable(
          ['PROVIDER', 'ENVIRONMENT', 'DETAILS', 'FINGERPRINT', 'STATE'],
          items.map((item) => [
            item.provider,
            item.environment,
            Object.entries(item.meta)
              .map(([name, value]) => `${name}=${value}`)
              .join(' '),
            item.fingerprint,
            item.unreadable ? 'unreadable: upload it again' : item.breaker.state === 'open' ? 'paused' : 'ok',
          ]),
        ),
      )
      return
    }
    case 'remove': {
      if (provider !== 'apns' && provider !== 'fcm') {
        throw new CliError('expected apns or fcm. Usage: torq notify credentials remove <apns|fcm>')
      }
      await api.removeCredential(provider)
      ctx.out(`Removed the ${provider === 'apns' ? 'APNs' : 'FCM'} credential.`)
      return
    }
    default:
      throw new CliError('expected apns, fcm, list or remove. Usage: torq notify credentials <apns|fcm|list|remove>')
  }
}

/** `torq notify keys create|add|list|retire`. */
async function keys(ctx: Context, parsed: ParsedCommand, api: NotifyApi, root: string, appId: string): Promise<void> {
  const [action, argument] = parsed.positionals
  switch (action) {
    case 'create': {
      if (argument !== undefined) throw new CliError('`keys create` takes no argument. Usage: torq notify keys create')
      const path = join(root, '.torq', 'notify', `${appId}-user-key.pem`)
      if (await Bun.file(path).exists()) {
        throw new CliError(
          `${path} already exists. Move it away first: a new key would overwrite the private half of a key you may still use`,
        )
      }
      const pair = await generateKeyPair()
      await mkdir(dirname(path), { recursive: true })
      await ensureGitignored(root)
      // `mode` is applied at creation and `chmod` covers umask quirks, so the private half is owner-only from the start.
      await writeFile(path, pair.privatePem, { mode: 0o600 })
      await chmod(path, 0o600)
      let kid: string
      try {
        kid = (await api.addKey(publicPem(pair.publicSpkiBase64))).kid
      } catch (error) {
        // The key was never registered, so the file would only be in the way of the next try.
        await rm(path, { force: true })
        throw error
      }
      ctx.out(
        `Made user key ${kid}. The private half is in ${path} (mode 0600); keep it, and sign user tokens with it.`,
      )
      ctx.out(`The public half is uploaded. Tokens carry kid "${kid}" in their header.`)
      return
    }
    case 'add': {
      if (argument === undefined) throw new CliError('expected a PEM file. Usage: torq notify keys add <pem>')
      const pem = await readFileFor(ctx, 'pem', argument)
      // A private key never leaves this machine, even when it was named by mistake.
      if (/PRIVATE KEY/.test(pem)) {
        throw new CliError('that file holds a private key. Upload only the public key (BEGIN PUBLIC KEY)')
      }
      ctx.out(`Added user key ${(await api.addKey(pem)).kid}`)
      return
    }
    case 'list': {
      const { items } = await api.listKeys()
      if (parsed.values.json === true) return ctx.out(JSON.stringify({ items }, null, 2))
      if (items.length === 0) return ctx.out('No user keys yet.')
      ctx.out(
        formatTable(
          ['KID', 'ADDED', 'RETIRED'],
          items.map((item) => [item.kid, item.createdAt, item.retiredAt ?? '']),
        ),
      )
      return
    }
    case 'retire': {
      if (argument === undefined) throw new CliError('expected a kid. Usage: torq notify keys retire <kid>')
      await api.retireKey(argument)
      ctx.out(`Retired user key ${argument}. Tokens signed with it are refused from now on.`)
      return
    }
    default:
      throw new CliError('expected create, add, list or retire. Usage: torq notify keys <create|add|list|retire>')
  }
}

async function installs(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const user = text(parsed, 'user')
  const install = text(parsed, 'install')
  if (user !== undefined && install !== undefined) throw new CliError('use --user or --install, not both')
  const all: NotifyInstall[] = []
  let cursor: string | undefined
  // A page holds up to 100 and each is its own request, so a runaway server can't keep this running.
  for (let page = 0; page < 50; page++) {
    const result = await api.listInstalls({ user, install, cursor })
    all.push(...result.items)
    if (result.next === null) break
    cursor = result.next
  }
  if (parsed.values.json === true) return ctx.out(JSON.stringify({ items: all }, null, 2))
  if (all.length === 0) return ctx.out('No installs match.')
  ctx.out(
    formatTable(
      ['INSTALL', 'PLATFORM', 'PROVIDER', 'USER', 'PERMISSION', 'BINARY', 'CHANNEL', 'LAST LAUNCH'],
      all.map((item) => [
        item.installId,
        item.platform,
        item.provider,
        item.userId ?? '',
        item.permission,
        item.binaryVersion ?? '',
        item.channel ?? '',
        item.lastLaunchDay ?? '',
      ]),
    ),
  )
}

/** How long `torq notify test` waits for the push to leave, and how often it asks. */
const TEST_WAIT_MS = 10_000
const TEST_POLL_MS = 500
const SETTLED = new Set(['sent', 'bounced', 'undelivered', 'skipped'])

/** `torq notify test --install <id> [--title] [--body]`: queues a push and shows its status after up to 10 seconds. */
async function test(ctx: Context, parsed: ParsedCommand, api: NotifyApi): Promise<void> {
  const usage = 'torq notify test --install <id> [--title <text>] [--body <text>]'
  const installId = required(parsed, 'install', usage)
  const title = text(parsed, 'title')
  const body = text(parsed, 'body')
  const { messageId } = await api.test({
    installId,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
  })
  const waitUntil = Date.now() + TEST_WAIT_MS
  let message = await api.message(messageId)
  while (!SETTLED.has(message.status) && Date.now() < waitUntil) {
    await new Promise((resolve) => setTimeout(resolve, TEST_POLL_MS))
    message = await api.message(messageId)
  }
  if (parsed.values.json === true) return ctx.out(JSON.stringify(message, null, 2))
  ctx.out(`Message ${message.id}: ${message.status}${message.reason ? ` (${message.reason})` : ''}`)
  for (const delivery of message.deliveries) {
    ctx.out(
      `  ${delivery.provider} ${delivery.installId}: ${delivery.status}${delivery.reason ? ` (${delivery.reason})` : ''}`,
    )
  }
  if (message.status === 'queued' || message.status === 'sending' || message.status === 'delivery_attempted') {
    ctx.out(
      'Not sent yet. Run `torq notify credentials list`: a refused credential holds pushes until you upload it again.',
    )
  }
}

/** `torq notify credentials | keys | installs | test`: the notification routes under `/v1/notify/apps/<app>/`. */
export async function runNotify(ctx: Context, parsed: ParsedCommand): Promise<void> {
  if (parsed.subcommand === null)
    throw new CliError('expected a subcommand. Usage: torq notify <credentials|keys|installs|test>')
  const { root, url } = await consoleUrl(ctx)
  const appId = await appOf(ctx, parsed, root)
  const api = new NotifyApi(url, await readCredential(root, ctx), ctx.fetch, appId)
  switch (parsed.subcommand) {
    case 'credentials':
      return credentials(ctx, parsed, api)
    case 'keys':
      return keys(ctx, parsed, api, root, appId)
    case 'installs':
      return installs(ctx, parsed, api)
    case 'test':
      return test(ctx, parsed, api)
  }
}
