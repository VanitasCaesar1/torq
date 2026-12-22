// The files `torq sim-host init` writes (docs/designs/sim-host.md, "The compose file"). Every setting is named in the
// compose file, because compose uses `.env` only to fill in `${...}`.
import { randomBytes } from 'node:crypto'
import { isIP, isIPv4 } from 'node:net'
import { isPublicAddress } from 'torq-server/src/adapters/guard'
import { caddyfile, parseEnvFile, setEnvValues } from '../../docker'
import { GATE_PORT } from './protocol'

export const SIM_HOST_DIR = '.torq/sim-host'
export const SIM_IMAGE = 'ghcr.io/vanitascaesar1/torq-sim'

/** Docker keeps a container's output for ever, and it survives the restarts that wipe a slot. */
const LOGGING = '    logging: { driver: json-file, options: { max-size: 10m, max-file: "3" } }'

/** Caddy in front of the gate, as `torq deploy` puts it in front of the server. */
const CADDY = `  caddy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    environment: { TORQ_DOMAIN: "\${SIM_DOMAIN}" }
    volumes: [./Caddyfile:/etc/caddy/Caddyfile:ro, caddy-data:/data]
    networks: [out]
    restart: unless-stopped
${LOGGING}
`

export function simCompose(withCaddy: boolean): string {
  return `services:
  gate:
    image: ${SIM_IMAGE}:\${TORQ_SIM_VERSION}
    command: gate
    user: "2000"
    read_only: true
    mem_limit: 1g
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges]
    ports: ["127.0.0.1:7788:7788"]
    environment:
      SIM_NAME: \${SIM_NAME}
      SIM_SLOTS: sim-1
      SIM_SECRET_1: \${SIM_SECRET_1}
      SIM_ORIGIN: \${SIM_ORIGIN:-}
      SIM_IDLE_MINUTES: \${SIM_IDLE_MINUTES:-30}
      SIM_MAX_MINUTES: \${SIM_MAX_MINUTES:-120}
      SIM_KEEP_DAYS: \${SIM_KEEP_DAYS:-7}
      SIM_KEEP_GB: \${SIM_KEEP_GB:-10}
    volumes: [gate:/gate]
    networks: [out, sim-1]
    restart: unless-stopped
${LOGGING}
  sim-1:
    image: ${SIM_IMAGE}:\${TORQ_SIM_VERSION}
    command: slot
    read_only: true
    tmpfs: ["/tmp:size=256m"]
    devices: [/dev/kvm]
    cap_drop: [ALL]
    cap_add: [NET_ADMIN, SETUID, SETGID, SETPCAP]
    security_opt: [no-new-privileges]
    mem_limit: 6g
    cpuset: "0-3"
    pids_limit: 4096
    environment:
      SIM_SECRET: \${SIM_SECRET_1}
      SIM_DNS: \${SIM_DNS:-1.1.1.1}
      SIM_BLOCK: \${SIM_BLOCK:-}
    volumes: [sim-1-data:/data, sdk:/sdk:ro]
    networks: [sim-1]
    restart: always
${LOGGING}
  sdk:
    image: ${SIM_IMAGE}:\${TORQ_SIM_VERSION}
    command: sdk
    profiles: [setup]
    volumes: [sdk:/sdk]
${withCaddy ? CADDY : ''}networks: { out: {}, sim-1: {} }
volumes: { gate: {}, sim-1-data: {}, sdk: {}${withCaddy ? ', caddy-data: {}' : ''} }
`
}

export const simCaddyfile = (): string => caddyfile(undefined, `gate:${GATE_PORT}`)

/** The entries of a `SIM_BLOCK` value as compose reads it: without a `#` comment or the quotes around it. */
export function blockEntries(value: string): string[] {
  const read = (line: string) =>
    line
      .replace(/(^|\s)#.*$/, '')
      .trim()
      .replace(/^(["'])(.*)\1$/, '$2')
  return value.split('\n').flatMap((line) =>
    read(line)
      .split(/[\s,]+/)
      .filter(Boolean),
  )
}

/** An IP address or range, as `start.sh` takes it. It refuses to start the slot with anything else. */
export function isBlockEntry(entry: string): boolean {
  const [address = '', bits, ...more] = entry.split('/')
  const family = isIP(address)
  if (family === 0 || more.length > 0) return false
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128))
}

/** True when one of the entries is on the public internet. A private one is refused by the firewall anyway. */
export const namesPublic = (entries: readonly string[]): boolean =>
  entries.some((entry) => {
    const address = entry.split('/')[0] as string
    return isIPv4(address) && isPublicAddress(address)
  })

/** The addresses in a `SIM_BLOCK` value, and the new ones, each once. */
export function blockList(current: string, more: readonly string[]): string {
  return [...new Set([...blockEntries(current), ...more])].join(',')
}

export interface SimEnvInput {
  version: string
  /** What `.env` holds now, or null on the first run. */
  previous: string | null
  /** `--domain`, with the addresses it was looked up to. */
  domain?: string
  addresses?: readonly string[]
  /** `--origin`. */
  origin?: string
}

/**
 * The `.env` text. The secret, the name and every setting added by hand stay. Without `--domain` and `--origin` the
 * address of the last run stays too, so running `init` again for a new version does not drop Caddy.
 */
export function simEnv(input: SimEnvInput): { text: string; domain: string } {
  const previous = input.previous ?? '# Written by `torq sim-host init`. It holds secrets, so keep it private.\n'
  const held = parseEnvFile(previous)
  const domain = input.domain ?? (input.origin === undefined ? (held.get('SIM_DOMAIN') ?? '') : '')
  const origin = input.domain !== undefined ? `https://${input.domain}` : (input.origin ?? held.get('SIM_ORIGIN') ?? '')
  const text = setEnvValues(previous, {
    TORQ_SIM_VERSION: input.version,
    SIM_NAME: held.get('SIM_NAME') || 'vps',
    SIM_SECRET_1: held.get('SIM_SECRET_1') || randomBytes(32).toString('base64url'),
    SIM_ORIGIN: origin,
    SIM_DOMAIN: domain,
    SIM_BLOCK: blockList(held.get('SIM_BLOCK') ?? '', input.addresses ?? []),
  })
  return { text, domain }
}
