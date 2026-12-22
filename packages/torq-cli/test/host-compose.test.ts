import { describe, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { runCli, realCliDeps } from '../src/cli'
import { parseEnvFile } from '../src/docker'
import { blockList, simCaddyfile, simCompose, simEnv } from '../src/sim/host/compose'
import { makeApp, makeContext } from './helpers'

type Service = Record<string, unknown> & { environment?: Record<string, string> }
const parsed = (withCaddy: boolean) =>
  Bun.YAML.parse(simCompose(withCaddy)) as {
    services: Record<string, Service>
    volumes: Record<string, unknown>
    networks: Record<string, unknown>
  }

describe('the compose file', () => {
  test("is the design's: the gate on loopback, the slot with four capabilities, and no way to Docker", () => {
    const { services, volumes, networks } = parsed(false)
    expect(Object.keys(services)).toEqual(['gate', 'sim-1', 'sdk'])
    expect(Object.keys(networks)).toEqual(['out', 'sim-1'])
    expect(Object.keys(volumes)).toEqual(['gate', 'sim-1-data', 'sdk'])
    expect(services.gate).toMatchObject({
      image: 'ghcr.io/vanitascaesar1/torq-sim:${TORQ_SIM_VERSION}',
      command: 'gate',
      user: '2000',
      read_only: true,
      mem_limit: '1g',
      tmpfs: ['/tmp'],
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges'],
      ports: ['127.0.0.1:7788:7788'],
      volumes: ['gate:/gate'],
      networks: ['out', 'sim-1'],
    })
    expect(services['sim-1']).toMatchObject({
      command: 'slot',
      read_only: true,
      tmpfs: ['/tmp:size=256m'],
      devices: ['/dev/kvm'],
      cap_drop: ['ALL'],
      cap_add: ['NET_ADMIN', 'SETUID', 'SETGID', 'SETPCAP'],
      security_opt: ['no-new-privileges'],
      mem_limit: '6g',
      cpuset: '0-3',
      pids_limit: 4096,
      volumes: ['sim-1-data:/data', 'sdk:/sdk:ro'],
      networks: ['sim-1'],
      restart: 'always',
    })
    expect(services['sim-1']?.ports).toBeUndefined()
    expect(services.sdk).toMatchObject({ command: 'sdk', profiles: ['setup'], volumes: ['sdk:/sdk'] })
    for (const withCaddy of [false, true]) {
      const text = simCompose(withCaddy)
      expect(text).not.toContain('privileged:')
      expect(text).not.toContain('docker.sock')
      expect(text).not.toContain('network_mode')
      expect(text).not.toContain('env_file')
      expect(text).not.toMatch(/TORQ_ADMIN|TORQ_AUTH|TORQ_TOKEN/)
    }
  })

  test('keeps the output of every service that stays from filling the disk', () => {
    for (const name of ['gate', 'sim-1', 'caddy'])
      expect(parsed(true).services[name]?.logging).toEqual({
        driver: 'json-file',
        options: { 'max-size': '10m', 'max-file': '3' },
      })
  })

  test('names every setting, since compose only fills in ${...} from .env', () => {
    const { services } = parsed(true)
    expect(Object.keys(services.gate?.environment ?? {})).toEqual([
      'SIM_NAME',
      'SIM_SLOTS',
      'SIM_SECRET_1',
      'SIM_ORIGIN',
      'SIM_IDLE_MINUTES',
      'SIM_MAX_MINUTES',
      'SIM_KEEP_DAYS',
      'SIM_KEEP_GB',
    ])
    expect(Object.keys(services['sim-1']?.environment ?? {})).toEqual(['SIM_SECRET', 'SIM_DNS', 'SIM_BLOCK'])
    expect(services.gate?.environment).toMatchObject({ SIM_IDLE_MINUTES: '${SIM_IDLE_MINUTES:-30}' })
    expect(services['sim-1']?.environment).toMatchObject({ SIM_DNS: '${SIM_DNS:-1.1.1.1}' })
  })

  test('with a domain, adds Caddy in front of the gate, and only then opens ports to the world', () => {
    const { services, volumes } = parsed(true)
    expect(services.caddy).toMatchObject({
      image: 'caddy:2',
      ports: ['80:80', '443:443'],
      networks: ['out'],
      environment: { TORQ_DOMAIN: '${SIM_DOMAIN}' },
    })
    expect(Object.keys(volumes)).toContain('caddy-data')
    expect(simCaddyfile()).toContain('reverse_proxy gate:7788')
  })

  test('adds each blocked address once', () => {
    expect(blockList('1.2.3.4, 168.63.129.16', ['1.2.3.4', '5.6.7.8'])).toBe('1.2.3.4,168.63.129.16,5.6.7.8')
    expect(blockList('', [])).toBe('')
    expect(blockList("'1.2.3.4' # mine", [])).toBe('1.2.3.4')
  })

  test('running init again keeps the secret, the name, the domain and what was added by hand', () => {
    const first = simEnv({ version: '1.0.0', previous: null, domain: 'sims.example.com', addresses: ['1.2.3.4'] })
    const held = parseEnvFile(first.text)
    expect(held.get('SIM_ORIGIN')).toBe('https://sims.example.com')
    expect(held.get('SIM_SECRET_1')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const edited = `${first.text.replace('SIM_NAME=vps', 'SIM_NAME=office')}SIM_KEEP_DAYS=3\n`
    const again = parseEnvFile(simEnv({ version: '1.1.0', previous: edited }).text)
    expect(again.get('TORQ_SIM_VERSION')).toBe('1.1.0')
    expect(again.get('SIM_SECRET_1')).toBe(held.get('SIM_SECRET_1') as string)
    expect(again.get('SIM_NAME')).toBe('office')
    expect(again.get('SIM_KEEP_DAYS')).toBe('3')
    expect(again.get('SIM_DOMAIN')).toBe('sims.example.com')
    expect(again.get('SIM_BLOCK')).toBe('1.2.3.4')
    // A proxy of the server's own takes the place of Caddy.
    const moved = simEnv({ version: '1.1.0', previous: edited, origin: 'https://proxy.example.com:8443' })
    expect(moved.domain).toBe('')
    expect(parseEnvFile(moved.text).get('SIM_ORIGIN')).toBe('https://proxy.example.com:8443')
    // Fresh secrets for another folder.
    expect(parseEnvFile(simEnv({ version: '1', previous: null }).text).get('SIM_SECRET_1')).not.toBe(
      held.get('SIM_SECRET_1') as string,
    )
  })
})

describe('torq sim-host init', () => {
  async function init(argv: string[], lookup: (name: string) => Promise<string[]> = async () => ['203.0.113.7']) {
    const root = await makeApp()
    const { ctx, lines } = makeContext(root, { TORQ_EXPERIMENTAL_SIM: '1' })
    const errors: string[] = []
    ctx.err = (line) => errors.push(line)
    const code = await runCli(['sim-host', 'init', ...argv], ctx, {
      ...realCliDeps,
      simHost: { ...realCliDeps.simHost, ssh: { ...realCliDeps.simHost.ssh, lookup } },
    })
    const dir = join(root, '.torq/sim-host')
    const file = async (name: string) =>
      (await Bun.file(join(dir, name)).exists()) ? Bun.file(join(dir, name)).text() : null
    return { code, root, dir, file, out: lines.join('\n'), err: errors.join('\n') }
  }

  test('writes a private .env and no Caddyfile, and prints the next steps', async () => {
    const ran = await init([])
    expect(ran.code).toBe(0)
    expect(statSync(join(ran.dir, '.env')).mode & 0o777).toBe(0o600)
    expect(await ran.file('compose.yaml')).toBe(simCompose(false))
    expect(await ran.file('Caddyfile')).toBeNull()
    expect(await Bun.file(join(ran.root, '.gitignore')).text()).toContain('.torq/')
    for (const step of [
      'docker compose run --rm sdk',
      'docker compose up -d',
      'torq sim-host add',
      'mkdir -p torq-sim',
      'user@server:torq-sim/',
    ])
      expect(ran.out).toContain(step)
    expect(ran.out).not.toContain('torq-sim/.env .torq')
    expect(ran.out).toContain('a Linux machine of its own')
    const secret = parseEnvFile((await ran.file('.env')) as string).get('SIM_SECRET_1') as string
    expect(ran.out + ran.err).not.toContain(secret)
  })

  test('--domain adds Caddy and blocks the addresses of the name', async () => {
    const ran = await init(['--domain', 'Sims.Example.com'])
    expect(await ran.file('compose.yaml')).toBe(simCompose(true))
    expect(await ran.file('Caddyfile')).toBe(simCaddyfile())
    const env = parseEnvFile((await ran.file('.env')) as string)
    expect(env.get('SIM_BLOCK')).toBe('203.0.113.7')
    expect(env.get('SIM_ORIGIN')).toBe('https://sims.example.com')
    expect(ran.out).toContain('Caddyfile')
  })

  test('--domain with no address yet says to run it again', async () => {
    const ran = await init(['--domain', 'sims.example.com'], async () => {
      throw new Error('ENOTFOUND')
    })
    expect(ran.code).toBe(0)
    expect(ran.err).toContain('SIM_BLOCK')
  })

  test('a second run says to fetch the server’s .env before the copy', async () => {
    const first = await init([])
    const { ctx, lines } = makeContext(first.root, { TORQ_EXPERIMENTAL_SIM: '1' })
    await runCli(['sim-host', 'init'], ctx, realCliDeps)
    expect(lines.join('\n')).toContain(
      'mkdir -p .torq/sim-host && scp user@server:torq-sim/.env .torq/sim-host/.env && torq sim-host init',
    )
  })

  test('--origin with a private address says to add the public one', async () => {
    const asked: string[] = []
    const ran = await init(['--origin', 'https://vps.tail.ts.net'], async (name) => {
      asked.push(name)
      return ['100.82.1.2']
    })
    expect(asked).toEqual(['vps.tail.ts.net'])
    expect(ran.err).toContain("Add the server's public address")
  })

  test('--origin sets the origin only', async () => {
    const ran = await init(['--origin', 'https://vps.tail.ts.net:8443/'])
    expect(await ran.file('compose.yaml')).toBe(simCompose(false))
    expect(parseEnvFile((await ran.file('.env')) as string).get('SIM_ORIGIN')).toBe('https://vps.tail.ts.net:8443')
  })

  test.each([
    [['--domain', 'https://x.example.com']],
    [['--origin', 'http://x.example.com']],
    [['--origin', 'https://x.example.com/sims']],
    [['--domain', 'a.example.com', '--origin', 'https://b.example.com']],
  ])('refuses %p and writes nothing', async (argv) => {
    const ran = await init(argv)
    expect(ran.code).toBe(1)
    expect(await ran.file('.env')).toBeNull()
  })
  test.each([
    ['http://x.example.com', '--origin must start with https://'],
    ['https://x.example.com/sims', '--origin must have no path'],
    ['https://x.example.com/?a=1', '--origin must have no user name, query or #'],
  ])('says what is wrong with --origin %s', async (origin, said) => {
    expect((await init(['--origin', origin])).err).toContain(said)
  })
})
