import { CliError } from './errors'

declare const __TORQ_CLI_VERSION__: string | undefined

/** The CLI's version, which is also the tag of the server image it deploys. `dev` when run from source. */
export function cliVersion(): string {
  return typeof __TORQ_CLI_VERSION__ === 'string' ? __TORQ_CLI_VERSION__ : 'dev'
}

export const DOCKER_IMAGE = 'ghcr.io/vanitascaesar1/torq-server'

/** The files `torq deploy` writes for the Docker target, in `.torq/docker/`. */
export const DOCKER_DIR = '.torq/docker'

/**
 * The commands that put the folder's files on the host, first time and every time after. `scp -r <dir> host:torq` would
 * copy the folder into an existing `torq/` as `torq/docker/`, so the server would keep its old `.env`. The files are named
 * one by one because `.env` is a dotfile that a glob misses; `scp` and `ssh` are all it needs.
 */
export function dockerCopyCommands(dir: string = DOCKER_DIR): string[] {
  const files = ['compose.yaml', 'Caddyfile', '.env'].map((name) => `${dir}/${name}`)
  return [
    `ssh user@host 'mkdir -p torq' && scp ${files.join(' ')} user@host:torq/`,
    "ssh user@host 'cd torq && docker compose up -d'",
  ]
}

/**
 * The address people and apps use for a Docker server. It must be an `https:` origin, because Caddy serves HTTPS only and
 * iOS blocks plain HTTP. The host name is Caddy's site address, so it takes no port and no path.
 */
export function parseServerUrl(text: string): { origin: string; domain: string } {
  const bad = () =>
    new CliError(
      `"${text}" is not a server address for Docker. Use https:// and a host name, for example https://torq.example.com`,
    )
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw bad()
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.search || url.hash || url.pathname !== '/')
    throw bad()
  return { origin: url.origin, domain: url.hostname }
}

/** One Caddy site: the body every site of this server has. */
const site = (address: string, service: string): string => `${address} {
  encode zstd gzip
  reverse_proxy ${service}
  header Strict-Transport-Security "max-age=31536000"
}
`

/**
 * The Caddyfile. Caddy gets the domain from `TORQ_DOMAIN`, the one value compose passes it from `.env`. A moved server
 * also serves its old console host (move-to-docker.md, MD7): with `consoleHost` there is a second site, whose name is
 * `TORQ_CONSOLE_DOMAIN`. Without one the output is the single site. `service` is what Caddy sends requests on to.
 */
export function caddyfile(consoleHost?: string, service = 'torq:8787'): string {
  const console = consoleHost === undefined ? '' : `\n${site('{$TORQ_CONSOLE_DOMAIN}', service)}`
  return site('{$TORQ_DOMAIN}', service) + console
}

/**
 * The compose file. `torq` publishes no port, so Caddy is the only one that can reach it. Caddy gets only the domains,
 * not the whole `.env` with the admin token and the auth secret: compose reads `.env` to fill in `${TORQ_DOMAIN}` and,
 * for a moved server, `${TORQ_CONSOLE_DOMAIN}`.
 */
export function composeYaml(consoleHost?: string): string {
  const consoleDomain = consoleHost === undefined ? '' : `, TORQ_CONSOLE_DOMAIN: "\${TORQ_CONSOLE_DOMAIN}"`
  return `services:
  torq:
    image: ${DOCKER_IMAGE}:\${TORQ_VERSION}
    env_file: .env
    volumes: [torq-data:/data]
    restart: unless-stopped
  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    environment: { TORQ_DOMAIN: "\${TORQ_DOMAIN}"${consoleDomain} }
    volumes: [./Caddyfile:/etc/caddy/Caddyfile:ro, caddy-data:/data]
    restart: unless-stopped
volumes: { torq-data: {}, caddy-data: {} }
`
}

/** The keys `torq deploy` sets in `.env`, in the order it writes them. */
const MANAGED = [
  'TORQ_VERSION',
  'TORQ_DOMAIN',
  'TORQ_PUBLIC_URL',
  'TORQ_CONSOLE_DOMAIN',
  'TORQ_CONSOLE_URL',
  'TORQ_ADMIN_TOKEN',
  'TORQ_AUTH_SECRET',
  'TORQ_SECRETS_KEY',
  'TORQ_TRUST_PROXY',
  'TORQ_SERVER_KEY_A',
  'TORQ_SERVER_KEY_B',
  'TORQ_SERVER_KEY_CURRENT',
  'RESEND_API_KEY',
] as const

/** `KEY=value` lines, ignoring blanks and comments. Values are taken as written, as `docker compose` reads them. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (match) values.set(match[1] as string, (match[2] as string).trim())
  }
  return values
}

export interface EnvInput {
  version: string
  domain: string
  publicUrl: string
  /**
   * A moved server's old console host and its origin (move-to-docker.md, MD7). Both are set or neither is; with neither
   * the two lines are left out of the file.
   */
  consoleDomain?: string
  consoleUrl?: string
  adminToken: string
  /** Kept from the last deploy: replacing it would end every member's session. */
  authSecret: string
  /**
   * 32 random bytes in base64url that seal the notification credentials, kept from the last deploy: a new one would make
   * every stored credential unreadable. Empty counts as unset.
   */
  secretsKey?: string
  /**
   * The server key slots (protocol-v2.md): each the base64 of a PKCS #8 DER, and the letter of the current one. Each is
   * optional, and an empty value counts as unset. They are private keys, so only `.env` ever holds them.
   */
  serverKeyA?: string
  serverKeyB?: string
  serverKeyCurrent?: string
  /** What the previous `.env` held, so a redeploy keeps the Resend key and any setting added by hand. */
  previous: Map<string, string>
}

/** The `.env` text: the managed keys, then whatever else the previous file held. */
export function envFile(input: EnvInput): string {
  const managed: Record<(typeof MANAGED)[number], string> = {
    TORQ_VERSION: input.version,
    TORQ_DOMAIN: input.domain,
    TORQ_PUBLIC_URL: input.publicUrl,
    TORQ_CONSOLE_DOMAIN: input.consoleDomain ?? '',
    TORQ_CONSOLE_URL: input.consoleUrl ?? '',
    TORQ_ADMIN_TOKEN: input.adminToken,
    TORQ_AUTH_SECRET: input.authSecret,
    TORQ_SECRETS_KEY: input.secretsKey ?? '',
    TORQ_TRUST_PROXY: '1',
    TORQ_SERVER_KEY_A: input.serverKeyA ?? '',
    TORQ_SERVER_KEY_B: input.serverKeyB ?? '',
    TORQ_SERVER_KEY_CURRENT: input.serverKeyCurrent ?? '',
    RESEND_API_KEY: input.previous.get('RESEND_API_KEY') ?? '',
  }
  const lines = ['# Written by `torq deploy`. It holds secrets, so keep it private.']
  // The console lines belong to a moved server only, so a file without them is as it always was.
  const moved = (key: string) => key === 'TORQ_CONSOLE_DOMAIN' || key === 'TORQ_CONSOLE_URL'
  for (const key of MANAGED) if (!moved(key) || managed[key] !== '') lines.push(`${key}=${managed[key]}`)
  const kept = [...input.previous].filter(([key]) => !(MANAGED as readonly string[]).includes(key))
  if (kept.length > 0) lines.push('', '# Added by hand')
  for (const [key, value] of kept) lines.push(`${key}=${value}`)
  return `${lines.join('\n')}\n`
}

/**
 * `.env` text with the given keys set: a line that already sets one is replaced in place, and a missing one is added at
 * the end. Every other line stays as it is, so a hand-made setting survives.
 */
export function setEnvValues(text: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values))
  const lines = text.split('\n').map((line) => {
    const name = /^\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1]
    if (name === undefined || !pending.has(name)) return line
    const value = pending.get(name) as string
    pending.delete(name)
    return `${name}=${value}`
  })
  while (lines.at(-1) === '') lines.pop()
  for (const [name, value] of pending) lines.push(`${name}=${value}`)
  return `${lines.join('\n')}\n`
}
