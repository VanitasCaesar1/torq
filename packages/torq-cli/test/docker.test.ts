import { expect, test } from 'bun:test'
import { rmSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { readTorqConfig, writeTorqConfig } from '../src/config'
import { runInit } from '../src/commands/init'
import { runDeploy } from '../src/commands/deploy'
import { runDockerDeploy } from '../src/commands/deploy-docker'
import {
  DOCKER_DIR,
  caddyfile,
  composeYaml,
  dockerCopyCommands,
  envFile,
  parseEnvFile,
  parseServerUrl,
  setEnvValues,
} from '../src/docker'
import { makeServerKey, readServerKeyPub, serverKeyPubOfSecret, writeServerKeyPub } from '../src/keys'
import { makeApp, makeContext } from './helpers'
import { makeRnApp } from './rn-helpers'

const SERVER = 'https://torq.example.com'
const DOCKERFILE = join(import.meta.dir, '../../torq-server/Dockerfile')

/** No server answers yet: every request fails, as it does before `docker compose up`. */
const nothingAnswers = (async () => {
  throw new TypeError('connection refused')
}) as unknown as typeof fetch

/** A Torq server answers at the address, as it does once the folder is running on the host. */
const torqAnswers = (async () => Response.json({ ok: true, version: '0.1.0', schema: 9 })) as unknown as typeof fetch

/** An app after `torq init --target docker`. */
async function dockerApp(serverUrl = SERVER) {
  const root = await makeApp({ name: 'MyApp' })
  const { ctx, lines } = makeContext(root)
  ctx.fetch = nothingAnswers
  await runInit(ctx, { noInstall: true, noPin: true, target: 'docker', serverUrl })
  return { root, ctx, lines }
}

const envOf = async (root: string) => parseEnvFile(await Bun.file(join(root, DOCKER_DIR, '.env')).text())

test('parseServerUrl takes an https origin and gives Caddy its host name', () => {
  expect(parseServerUrl('https://torq.example.com')).toEqual({
    origin: 'https://torq.example.com',
    domain: 'torq.example.com',
  })
  expect(parseServerUrl('https://Torq.Example.com/')).toEqual({
    origin: 'https://torq.example.com',
    domain: 'torq.example.com',
  })
  expect(parseServerUrl('https://localhost').domain).toBe('localhost')
})

test('parseServerUrl refuses plain http, a port, a path and anything that is not an address', () => {
  for (const bad of [
    'http://torq.example.com',
    'https://torq.example.com:8443',
    'https://torq.example.com/torq',
    'https://torq.example.com/?a=1',
    'https://user@torq.example.com',
    'torq.example.com',
    '',
  ]) {
    expect(() => parseServerUrl(bad)).toThrow(/not a server address for Docker/)
  }
})

test('the compose file has the services, volumes, env file and ports the design names', () => {
  const compose = Bun.YAML.parse(composeYaml()) as {
    services: Record<string, Record<string, unknown>>
    volumes: Record<string, unknown>
  }
  expect(Object.keys(compose.services).sort()).toEqual(['caddy', 'torq'])
  const { torq, caddy } = compose.services as { torq: Record<string, unknown>; caddy: Record<string, unknown> }
  expect(torq.image).toBe('ghcr.io/vanitascaesar1/torq-server:${TORQ_VERSION}')
  expect(torq.env_file).toBe('.env')
  expect(torq.volumes).toEqual(['torq-data:/data'])
  expect(torq.restart).toBe('unless-stopped')
  // Caddy is the only service the outside world, or the proxy's X-Forwarded-For, can come through.
  expect(torq.ports).toBeUndefined()
  expect(caddy.image).toBe('caddy:2')
  expect(caddy.ports).toEqual(['80:80', '443:443'])
  // Caddy gets the domain and nothing else from `.env`: never the admin token or the auth secret.
  expect(caddy.env_file).toBeUndefined()
  expect(caddy.environment).toEqual({ TORQ_DOMAIN: '${TORQ_DOMAIN}' })
  expect(caddy.volumes).toEqual(['./Caddyfile:/etc/caddy/Caddyfile:ro', 'caddy-data:/data'])
  expect(caddy.restart).toBe('unless-stopped')
  expect(Object.keys(compose.volumes).sort()).toEqual(['caddy-data', 'torq-data'])
})

test('the Caddyfile proxies to the port the image listens on, and the image runs what the e2e harness runs', async () => {
  const dockerfile = await Bun.file(DOCKERFILE).text()
  const port = /^ENV .*\bPORT=(\d+)/m.exec(dockerfile)?.[1]
  expect(port).toBe('8787')
  expect(dockerfile).toContain(`EXPOSE ${port}`)
  expect(dockerfile).toContain('HEALTHCHECK')
  // The check asks the port the server listens on, which `PORT` can change.
  expect(dockerfile).toContain(`'http://127.0.0.1:' + (process.env.PORT || ${port}) + '/v1/health'`)
  expect(caddyfile()).toContain(`reverse_proxy torq:${port}`)
  expect(caddyfile()).toContain('{$TORQ_DOMAIN} {')
  expect(caddyfile()).toContain('header Strict-Transport-Security "max-age=31536000"')
  // The image drops root, keeps its data in a volume, and starts the bundle the Bun target builds.
  expect(dockerfile).toMatch(/^FROM oven\/bun:1\.4\.5-slim@sha256:[0-9a-f]{64}$/m)
  expect(dockerfile).toMatch(/^USER bun$/m)
  expect(dockerfile).toMatch(/^ENV TORQ_DATA=\/data /m)
  expect(dockerfile).toMatch(/^VOLUME \/data$/m)
  expect(dockerfile).toMatch(/^CMD \["bun", "bun\.js"\]$/m)
  expect(dockerfile).toMatch(/^COPY dist\/bun\.js \.\/bun\.js$/m)
})

test('deploy writes the folder, and every variable the compose file and Caddyfile read is in .env', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const dir = join(root, DOCKER_DIR)
  expect(await Bun.file(join(dir, 'compose.yaml')).text()).toBe(composeYaml())
  expect(await Bun.file(join(dir, 'Caddyfile')).text()).toBe(caddyfile())

  const env = await envOf(root)
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(env.get('TORQ_VERSION')).toBe('0.1.0')
  expect(env.get('TORQ_DOMAIN')).toBe('torq.example.com')
  expect(env.get('TORQ_PUBLIC_URL')).toBe(SERVER)
  expect(env.get('TORQ_ADMIN_TOKEN')).toBe(token)
  expect(env.get('TORQ_AUTH_SECRET')).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(env.get('TORQ_TRUST_PROXY')).toBe('1')
  expect(env.get('RESEND_API_KEY')).toBe('')
  expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)

  const used = [
    ...[...composeYaml().matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]),
    ...[...caddyfile().matchAll(/\{\$(\w+)\}/g)].map((m) => m[1]),
  ]
  expect([...new Set(used)].sort()).toEqual(['TORQ_DOMAIN', 'TORQ_VERSION'])
  for (const name of used) expect(env.get(name as string)).toBeTruthy()
})

test('deploy keeps target in torq.json and sets console to the server address', async () => {
  const { root, ctx } = await dockerApp()
  expect(await Bun.file(join(root, 'torq.json')).json()).toEqual({
    appId: 'myapp',
    channel: 'production',
    server: SERVER,
    workerName: 'torq',
    console: SERVER,
    target: 'docker',
    signedAnswers: true,
    minStatementSeq: 0,
  })
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect(await Bun.file(join(root, 'torq.json')).json()).toEqual({
    appId: 'myapp',
    channel: 'production',
    server: SERVER,
    workerName: 'torq',
    console: SERVER,
    target: 'docker',
    signedAnswers: true,
    minStatementSeq: 0,
  })
})

test('a second deploy keeps the session secret, the Resend key and settings added by hand, and follows the admin token', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const first = await envOf(root)
  const envPath = join(root, DOCKER_DIR, '.env')
  await Bun.write(
    envPath,
    `${await Bun.file(envPath).text()}`.replace('RESEND_API_KEY=', 'RESEND_API_KEY=re_abc') + 'TORQ_LAUNCH_LIMIT=60\n',
  )
  await Bun.write(join(root, '.torq/admin-token'), 'rotated-token\n')

  await runDockerDeploy(ctx, {}, '0.2.0')
  const second = await envOf(root)
  expect(second.get('TORQ_AUTH_SECRET')).toBe(first.get('TORQ_AUTH_SECRET') as string)
  expect(second.get('RESEND_API_KEY')).toBe('re_abc')
  expect(second.get('TORQ_LAUNCH_LIMIT')).toBe('60')
  expect(second.get('TORQ_VERSION')).toBe('0.2.0')
  expect(second.get('TORQ_ADMIN_TOKEN')).toBe('rotated-token')
  expect(statSync(envPath).mode & 0o777).toBe(0o600)
})

test('deploy writes a 43-character TORQ_SECRETS_KEY once, keeps it on every later deploy, and never prints it', async () => {
  const { root, ctx, lines } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const first = (await envOf(root)).get('TORQ_SECRETS_KEY') as string
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
  // 32 random bytes: it decodes to 32 bytes.
  expect(Buffer.from(first, 'base64url')).toHaveLength(32)
  expect(lines.some((line) => line.includes('Created TORQ_SECRETS_KEY'))).toBe(true)
  expect(lines.join('\n')).not.toContain(first)

  lines.length = 0
  await runDockerDeploy(ctx, {}, '0.2.0')
  expect((await envOf(root)).get('TORQ_SECRETS_KEY')).toBe(first)
  expect(lines.some((line) => line.includes('Created TORQ_SECRETS_KEY'))).toBe(false)

  // Even a rotated admin token and a rewritten .env around it leave the key as it was.
  await runDockerDeploy(ctx, { rotateAdminToken: true }, '0.3.0')
  expect((await envOf(root)).get('TORQ_SECRETS_KEY')).toBe(first)
})

test('a fresh checkout refuses to make a token while a Torq server answers at the address', async () => {
  const { root, ctx } = await dockerApp()
  ctx.fetch = torqAnswers
  await expect(runDockerDeploy(ctx, {}, '0.1.0')).rejects.toThrow(
    /already answers at https:\/\/torq\.example\.com\. Copy \.torq\/admin-token from the repo that deployed this server, or run with --rotate-admin-token/,
  )
  expect(await Bun.file(join(root, '.torq/admin-token')).exists()).toBe(false)
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).exists()).toBe(false)

  // Something else at the address (a placeholder page, another app) is not a Torq server, so the first deploy goes on.
  ctx.fetch = (async () => new Response('<html>hello</html>', { status: 200 })) as unknown as typeof fetch
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect((await envOf(root)).get('TORQ_ADMIN_TOKEN')).toMatch(/^[0-9a-f]{64}$/)
})

test('with a token at hand, deploy asks the server only about its key and uses that token', async () => {
  const { root, ctx } = await dockerApp()
  const asked: string[] = []
  ctx.fetch = (async (url: string) => {
    asked.push(url)
    return torqAnswers(url)
  }) as unknown as typeof fetch

  await Bun.write(join(root, '.torq/admin-token'), 'copied-token\n')
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect((await envOf(root)).get('TORQ_ADMIN_TOKEN')).toBe('copied-token')

  await Bun.write(join(root, '.torq/admin-token'), '')
  ctx.env.TORQ_ADMIN_TOKEN = 'ci-token'
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect((await envOf(root)).get('TORQ_ADMIN_TOKEN')).toBe('ci-token')
  // Only the key check asked, once: the first deploy found no key in .env. The second one holds it, so it asks nothing.
  expect(asked).toEqual([`${SERVER}/v1/health`])
})

test('a token left in .env is kept and saved back to .torq/admin-token', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const token = (await envOf(root)).get('TORQ_ADMIN_TOKEN') as string
  const { rmSync } = await import('node:fs')
  rmSync(join(root, '.torq/admin-token'))
  ctx.fetch = torqAnswers

  await runDockerDeploy(ctx, {}, '0.2.0')
  expect((await envOf(root)).get('TORQ_ADMIN_TOKEN')).toBe(token)
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).toBe(token)
  expect(statSync(join(root, '.torq/admin-token')).mode & 0o777).toBe(0o600)
})

test('--rotate-admin-token writes a new token to the file and .env, and keeps the session secret', async () => {
  const { root, ctx, lines } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const first = await envOf(root)
  ctx.fetch = torqAnswers
  lines.length = 0

  await runDockerDeploy(ctx, { rotateAdminToken: true }, '0.1.0')
  const second = await envOf(root)
  const token = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  expect(token).not.toBe(first.get('TORQ_ADMIN_TOKEN') as string)
  expect(second.get('TORQ_ADMIN_TOKEN')).toBe(token)
  expect(second.get('TORQ_AUTH_SECRET')).toBe(first.get('TORQ_AUTH_SECRET') as string)
  const text = lines.join('\n')
  expect(text).toContain('Rotated the admin token')
  expect(text).toContain('docker compose up -d')
  expect(text).not.toContain(token)
})

test('deploy tightens a .env that was left readable', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const { chmodSync } = await import('node:fs')
  chmodSync(join(root, DOCKER_DIR, '.env'), 0o644)
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect(statSync(join(root, DOCKER_DIR, '.env')).mode & 0o777).toBe(0o600)
})

test('deploy prints the copy and start commands and the native config blocks, and never the secrets', async () => {
  const { root, ctx, lines } = await dockerApp()
  lines.length = 0
  await runDockerDeploy(ctx, {}, '0.1.0')
  const text = lines.join('\n')
  expect(text).toContain(
    "ssh user@host 'mkdir -p torq' && scp .torq/docker/compose.yaml .torq/docker/Caddyfile .torq/docker/.env user@host:torq/",
  )
  expect(text).not.toContain('scp -r')
  expect(text).toContain('docker compose up -d')
  expect(text).toContain(`<string>${SERVER}</string>`)
  expect(text).toContain(`android:value="${SERVER}"`)
  const env = await envOf(root)
  expect(text).not.toContain(env.get('TORQ_ADMIN_TOKEN') as string)
  expect(text).not.toContain(env.get('TORQ_AUTH_SECRET') as string)
})

test('deploy tells the operator to claim the console once the server is running, after the start commands', async () => {
  const { ctx, lines } = await dockerApp()
  lines.length = 0
  await runDockerDeploy(ctx, {}, '0.1.0')
  const text = lines.join('\n')
  const hint = 'Once it is running, if no one owns the console yet, run `torq console claim` to set the owner.'
  expect(text).toContain(hint)
  expect(text.indexOf('docker compose up -d')).toBeLessThan(text.indexOf(hint))
  expect(text.indexOf(hint)).toBeLessThan(text.indexOf('Add this to Info.plist'))
})

test('run from source, deploy warns that no image has the tag dev', async () => {
  const { ctx, lines } = await dockerApp()
  await runDockerDeploy(ctx, {})
  expect(lines.join('\n')).toMatch(/runs from source.*TORQ_VERSION is `dev`/)
})

test('deploy refuses --domain, a missing server and a server that is not an https origin', async () => {
  const { root, ctx } = await dockerApp()
  await expect(runDockerDeploy(ctx, { domain: 'torq.example.com' }, '0.1.0')).rejects.toThrow(
    /--domain is for Cloudflare/,
  )

  const config = await readTorqConfig(root)
  await writeTorqConfig(root, { ...config, server: null })
  await expect(runDockerDeploy(ctx, {}, '0.1.0')).rejects.toThrow(/no server/)
  await writeTorqConfig(root, { ...config, server: 'https://torq.example.com/path' })
  await expect(runDockerDeploy(ctx, {}, '0.1.0')).rejects.toThrow(/not a server address for Docker/)
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).exists()).toBe(false)
})

test('runDeploy on a Docker app writes the folder and never asks for the bundled Workers or runs wrangler', async () => {
  const { root, ctx } = await dockerApp()
  const load = () => {
    throw new Error('the bundled server must not be looked up for Docker')
  }
  await runDeploy(ctx, load)
  expect(await Bun.file(join(root, DOCKER_DIR, 'compose.yaml')).exists()).toBe(true)
  expect(await Bun.file(join(root, '.torq/server/wrangler.jsonc')).exists()).toBe(false)
})

test('torq init --target docker, then torq deploy, through the command line', async () => {
  const root = await makeApp({ name: 'MyApp' })
  const { ctx } = makeContext(root)
  ctx.fetch = nothingAnswers
  const deps: CliDeps = {
    ...realCliDeps,
    init: {
      install: async () => {
        throw new Error('--no-install must not run a package manager')
      },
    },
    deploy: () => {
      throw new Error('the bundled server must not be looked up for Docker')
    },
    wrangler: async () => {
      throw new Error('wrangler must not run for Docker')
    },
  }
  expect(
    await runCli(['init', '--no-pin', '--no-install', '--target', 'docker', '--server-url', SERVER], ctx, deps),
  ).toBe(0)
  expect(await runCli(['deploy'], ctx, deps)).toBe(0)
  expect((await readTorqConfig(root)).target).toBe('docker')
  expect((await envOf(root)).get('TORQ_PUBLIC_URL')).toBe(SERVER)
  expect(await runCli(['init', '--help'], ctx, deps)).toBe(0)
})

test('init: Docker needs a server address, and a server address needs Docker', async () => {
  const a = await makeApp()
  await expect(runInit(makeContext(a).ctx, { noInstall: true, noPin: true, target: 'docker' })).rejects.toThrow(
    /needs --server-url/,
  )
  await expect(
    runInit(makeContext(a).ctx, { noInstall: true, noPin: true, target: 'docker', serverUrl: 'http://x.test' }),
  ).rejects.toThrow(/not a server address for Docker/)
  // Nothing was written by the refusals.
  expect(await Bun.file(join(a, 'torq.json')).exists()).toBe(false)
  expect(await Bun.file(join(a, '.torq/private-key.pem')).exists()).toBe(false)

  await expect(runInit(makeContext(a).ctx, { noInstall: true, noPin: true, serverUrl: SERVER })).rejects.toThrow(
    /only for --target docker/,
  )
  await expect(
    runInit(makeContext(a).ctx, { noInstall: true, noPin: true, target: 'cloudflare', serverUrl: SERVER }),
  ).rejects.toThrow(/only for --target docker/)
})

test('init --target cloudflare is the default and writes no target', async () => {
  const root = await makeApp()
  await runInit(makeContext(root).ctx, { noInstall: true, noPin: true, target: 'cloudflare' })
  expect(await Bun.file(join(root, 'torq.json')).json()).toEqual({
    appId: 'myapp',
    channel: 'production',
    server: null,
    workerName: 'torq',
    signedAnswers: true,
    minStatementSeq: 0,
  })
})

test('torq init --target refuses a name that is not a target', async () => {
  const root = await makeApp()
  const { ctx } = makeContext(root)
  expect(await runCli(['init', '--target', 'k8s'], ctx, realCliDeps)).toBe(1)
  expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(false)
})

test('torq.json: target is read, kept and checked', async () => {
  const { root } = await dockerApp()
  expect((await readTorqConfig(root)).target).toBe('docker')
  const raw = (await Bun.file(join(root, 'torq.json')).json()) as Record<string, unknown>
  await Bun.write(join(root, 'torq.json'), JSON.stringify({ ...raw, target: 'cloudflare' }))
  expect((await readTorqConfig(root)).target).toBe('cloudflare')
  await Bun.write(join(root, 'torq.json'), JSON.stringify({ ...raw, target: 'nomad' }))
  await expect(readTorqConfig(root)).rejects.toThrow(/target must be/)
  const { target: _target, ...without } = raw
  await Bun.write(join(root, 'torq.json'), JSON.stringify(without))
  expect((await readTorqConfig(root)).target).toBeUndefined()
})

test('torq console email on Docker points at the .env file instead of wrangler', async () => {
  const { ctx } = await dockerApp()
  const deps: CliDeps = {
    ...realCliDeps,
    wrangler: async () => {
      throw new Error('wrangler must not run for Docker')
    },
  }
  const withKey = { ...ctx, readStdin: async () => 're_secretkey' }
  const errors: string[] = []
  const original = console.error
  console.error = (line: string) => void errors.push(line)
  try {
    expect(await runCli(['console', 'email'], withKey, deps)).toBe(1)
  } finally {
    console.error = original
  }
  expect(errors.join('\n')).toMatch(/\.torq\/docker\/\.env/)
  expect(errors.join('\n')).not.toContain('re_secretkey')
})

// ---- Server keys (protocol-v2.md) -------------------------------------------------------------------------------

const KEY_NAMES = ['TORQ_SERVER_KEY_A', 'TORQ_SERVER_KEY_B', 'TORQ_SERVER_KEY_CURRENT'] as const

test('a first Docker deploy makes the server key in slot A, writes its public half and says to run certify', async () => {
  const { root, ctx, lines } = await dockerApp()
  lines.length = 0
  await runDockerDeploy(ctx, {}, '0.1.0')
  const env = await envOf(root)
  const secret = env.get('TORQ_SERVER_KEY_A') as string
  expect(secret).toMatch(/^[A-Za-z0-9+/]+=*$/)
  expect(env.get('TORQ_SERVER_KEY_B')).toBe('')
  expect(env.get('TORQ_SERVER_KEY_CURRENT')).toBe('A')
  expect(statSync(join(root, DOCKER_DIR, '.env')).mode & 0o777).toBe(0o600)
  const pub = await readServerKeyPub(root)
  expect(pub?.line).toBe((await serverKeyPubOfSecret(secret))?.line)

  const text = lines.join('\n')
  expect(text).toContain('Start the container, then run `torq keys certify`')
  expect(text).toContain('<key>SignedAnswers</key>')
  expect(text).toContain('<integer>0</integer>')
  expect(text).not.toContain(secret)
  expect((await readTorqConfig(root)).signedAnswers).toBe(true)
  // It stops there: the container is not running, so nothing was signed and no statement was uploaded.
  expect((await readTorqConfig(root)).minStatementSeq).toBe(0)
})

test('a Docker redeploy keeps the key slots and the public file as they are', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const first = await envOf(root)
  const pub = await Bun.file(join(root, '.torq/server-key.pub')).text()
  ctx.fetch = torqAnswers
  await runDockerDeploy(ctx, {}, '0.2.0')
  const second = await envOf(root)
  for (const name of KEY_NAMES) expect(second.get(name)).toBe(first.get(name) as string)
  expect(await Bun.file(join(root, '.torq/server-key.pub')).text()).toBe(pub)
})

test('a Docker deploy rewrites a missing .torq/server-key.pub from the key .env holds', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const pub = await Bun.file(join(root, '.torq/server-key.pub')).text()
  const { rmSync } = await import('node:fs')
  rmSync(join(root, '.torq/server-key.pub'))
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect(await Bun.file(join(root, '.torq/server-key.pub')).text()).toBe(pub)
})

test('a Docker deploy stops when .torq/server-key.pub names another key than .env holds', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const before = await envOf(root)
  const other = await makeServerKey()
  await writeServerKeyPub(root, other)
  await expect(runDockerDeploy(ctx, {}, '0.1.0')).rejects.toThrow(/differs from the current server key/)
  const after = await envOf(root)
  for (const name of KEY_NAMES) expect(after.get(name)).toBe(before.get(name) as string)
})

test('with only one slot and no current set, a Docker deploy names that slot current', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const env = await envOf(root)
  const key = env.get('TORQ_SERVER_KEY_A') as string
  await Bun.write(
    join(root, DOCKER_DIR, '.env'),
    envFile({
      version: '0.1.0',
      domain: 'torq.example.com',
      publicUrl: SERVER,
      adminToken: env.get('TORQ_ADMIN_TOKEN') as string,
      authSecret: env.get('TORQ_AUTH_SECRET') as string,
      serverKeyB: key,
      previous: new Map(),
    }),
  )
  await runDockerDeploy(ctx, {}, '0.1.0')
  const after = await envOf(root)
  expect(after.get('TORQ_SERVER_KEY_B')).toBe(key)
  expect(after.get('TORQ_SERVER_KEY_A')).toBe('')
  expect(after.get('TORQ_SERVER_KEY_CURRENT')).toBe('B')
})

test('a Docker deploy with no key slot stops when a server at the address already holds a key', async () => {
  const { root, ctx } = await dockerApp()
  await Bun.write(join(root, '.torq/admin-token'), 'copied-token\n')
  ctx.fetch = (async () =>
    Response.json({ ok: true, version: '0.2.0', protocol: 2, serverKey: 'abcd1234:AAAA' })) as unknown as typeof fetch
  await expect(runDockerDeploy(ctx, {}, '0.2.0')).rejects.toThrow(
    /Copy \.torq\/docker\/\.env and \.torq\/server-key\.pub from the repo that deployed this server/,
  )
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).exists()).toBe(false)
  expect(await Bun.file(join(root, '.torq/server-key.pub')).exists()).toBe(false)

  // A server with no key (an older one, or none) does not stop it.
  ctx.fetch = torqAnswers
  await runDockerDeploy(ctx, {}, '0.2.0')
  expect((await envOf(root)).get('TORQ_SERVER_KEY_CURRENT')).toBe('A')
})

test('envFile writes the key names, empty when unset, and an empty value counts as unset', async () => {
  const base = {
    version: '1',
    domain: 'd',
    publicUrl: 'https://d',
    adminToken: 't',
    authSecret: 's',
    previous: new Map(),
  }
  const none = parseEnvFile(envFile(base))
  for (const name of KEY_NAMES) expect(none.get(name)).toBe('')
  const some = parseEnvFile(envFile({ ...base, serverKeyA: 'AAA', serverKeyCurrent: 'A' }))
  expect([some.get('TORQ_SERVER_KEY_A'), some.get('TORQ_SERVER_KEY_B'), some.get('TORQ_SERVER_KEY_CURRENT')]).toEqual([
    'AAA',
    '',
    'A',
  ])
  // The managed names are not repeated under "Added by hand" when the previous file held them.
  const text = envFile({
    ...base,
    previous: new Map([
      ['TORQ_SERVER_KEY_A', 'OLD'],
      ['X', '1'],
    ]),
  })
  expect(text.match(/TORQ_SERVER_KEY_A=/g)).toHaveLength(1)
  expect(text).toContain('# Added by hand\nX=1')
})

test('setEnvValues replaces a line in place, adds a missing one, and leaves other lines alone', () => {
  const text = '# note\nA=1\n\nB=2\nC=3\n'
  expect(setEnvValues(text, { B: '', D: '4' })).toBe('# note\nA=1\n\nB=\nC=3\nD=4\n')
  expect(setEnvValues('A=1', { A: '2' })).toBe('A=2\n')
})

test('deploy on Docker rewrites publicKeys in an Expo app after a key rotation, with native folders in git or not', async () => {
  const KEY = (id: string) => `${id}:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE`
  for (const native of [false, true]) {
    const root = await makeRnApp({ target: 'docker', server: SERVER, publicKeys: [KEY('00000001')] }, { expo: true })
    if (native) await mkdir(join(root, 'ios'), { recursive: true })
    await mkdir(join(root, '.torq'), { recursive: true })
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000002')}\n`)
    const { ctx, lines } = makeContext(root)
    ctx.fetch = nothingAnswers
    await runDockerDeploy(ctx, {}, '0.1.0')
    expect((await readTorqConfig(root)).publicKeys).toEqual([KEY('00000002')])
    expect(lines.join('\n')).toContain('Updated publicKeys in torq.json.')
  }
})

test('Docker deploy stops, changing nothing, when TORQ_ADMIN_TOKEN differs from .torq/admin-token', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.5.0')
  const file = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  const env = await Bun.file(join(root, DOCKER_DIR, '.env')).text()
  const stale = { ...ctx, env: { TORQ_ADMIN_TOKEN: 'stale-token' } }
  const error = await runDockerDeploy(stale, {}, '0.5.0').catch((e: Error) => e)
  expect((error as Error).message).toContain('differs from .torq/admin-token')
  expect((error as Error).message).not.toContain('stale-token')
  expect((error as Error).message).not.toContain(file)
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).text()).toBe(env)
  // Rotating ignores the variable, as on Cloudflare.
  await runDockerDeploy(stale, { rotateAdminToken: true }, '0.5.0')
  expect((await Bun.file(join(root, '.torq/admin-token')).text()).trim()).not.toBe(file)
})

test('a Docker deploy with no key slot in .env keeps an existing .torq/server-key.pub, even when nothing answers', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.5.0')
  const pub = await Bun.file(join(root, '.torq/server-key.pub')).text()
  // A checkout that has .torq/ but lost (or never had) .torq/docker/.env, while the host is unreachable.
  await Bun.write(join(root, DOCKER_DIR, '.env'), '')
  await expect(runDockerDeploy(ctx, {}, '0.5.0')).rejects.toThrow(
    /server-key\.pub exists but .*\.env holds no server key.*Copy .*\.env from the checkout that deployed this server.*delete .*server-key\.pub/s,
  )
  expect(await Bun.file(join(root, '.torq/server-key.pub')).text()).toBe(pub)
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).text()).toBe('')
  // Deleting the file is the way to start a new server on purpose.
  rmSync(join(root, '.torq/server-key.pub'))
  await runDockerDeploy(ctx, {}, '0.5.0')
  expect(await Bun.file(join(root, '.torq/server-key.pub')).text()).not.toBe(pub)
})

test('a Docker deploy that stops on a server-key mismatch changes no file, even with --rotate-admin-token', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.5.0')
  const tokenFile = join(root, '.torq/admin-token')
  const before = await Bun.file(tokenFile).text()
  const env = await Bun.file(join(root, DOCKER_DIR, '.env')).text()
  await writeServerKeyPub(root, await makeServerKey()) // another repo's server-key.pub
  await expect(runDockerDeploy(ctx, { rotateAdminToken: true }, '0.5.0')).rejects.toThrow(/server-key\.pub differs/)
  expect(await Bun.file(tokenFile).text()).toBe(before)
  expect(await Bun.file(join(root, DOCKER_DIR, '.env')).text()).toBe(env)
})

test('a Docker deploy with no token anywhere that stops on a server key leaves no .torq/admin-token behind', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.5.0')
  const envPath = join(root, DOCKER_DIR, '.env')
  const lines = (await Bun.file(envPath).text()).split('\n').filter((line) => !line.startsWith('TORQ_ADMIN_TOKEN='))
  await Bun.write(envPath, lines.join('\n'))
  rmSync(join(root, '.torq/admin-token'))
  await writeServerKeyPub(root, await makeServerKey()) // another repo's server-key.pub
  await expect(runDockerDeploy(ctx, {}, '0.5.0')).rejects.toThrow(/server-key\.pub differs/)
  expect(await Bun.file(join(root, '.torq/admin-token')).exists()).toBe(false)
})

test('a Docker deploy writes .torq/admin-token with the same token it writes to .env', async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.5.0')
  const file = (await Bun.file(join(root, '.torq/admin-token')).text()).trim()
  expect((await envOf(root)).get('TORQ_ADMIN_TOKEN')).toBe(file)
  expect(statSync(join(root, '.torq/admin-token')).mode & 0o777).toBe(0o600)
})

test('a console host gives Caddy a second site and the env its two lines; without one nothing changes', () => {
  expect(caddyfile('console.torq.example.com')).toContain('{$TORQ_CONSOLE_DOMAIN} {')
  expect(caddyfile('console.torq.example.com')).toContain(caddyfile())
  expect(caddyfile()).not.toContain('TORQ_CONSOLE_DOMAIN')
  expect(composeYaml()).not.toContain('TORQ_CONSOLE_DOMAIN')
  const compose = Bun.YAML.parse(composeYaml('console.torq.example.com')) as {
    services: { caddy: { environment: Record<string, string> | string[] } }
  }
  expect(JSON.stringify(compose.services.caddy.environment)).toContain('TORQ_CONSOLE_DOMAIN')

  const base = {
    version: '1',
    domain: 'torq.example.com',
    publicUrl: SERVER,
    adminToken: 't',
    authSecret: 's',
    previous: new Map(),
  }
  const without = envFile(base)
  expect(without).not.toContain('TORQ_CONSOLE')
  const withConsole = parseEnvFile(
    envFile({ ...base, consoleDomain: 'console.torq.example.com', consoleUrl: 'https://console.torq.example.com' }),
  )
  expect(withConsole.get('TORQ_CONSOLE_DOMAIN')).toBe('console.torq.example.com')
  expect(withConsole.get('TORQ_CONSOLE_URL')).toBe('https://console.torq.example.com')
  // The two names are managed: a caller that passes them gets one line each, and an old copy is never "added by hand".
  const again = envFile({
    ...base,
    consoleDomain: 'console.torq.example.com',
    consoleUrl: 'https://console.torq.example.com',
    previous: withConsole,
  })
  expect(again.match(/TORQ_CONSOLE_DOMAIN=/g)).toHaveLength(1)
  expect(again).not.toContain('Added by hand')
})

test('dockerCopyCommands copies from the folder it is given', () => {
  expect(dockerCopyCommands('.torq/move/docker')[0]).toContain('.torq/move/docker/.env')
  expect(dockerCopyCommands()[0]).toContain(`${DOCKER_DIR}/.env`)
})

test("a Docker deploy keeps a console host that differs from the server's", async () => {
  const { root, ctx } = await dockerApp()
  await runDockerDeploy(ctx, {}, '0.1.0')
  const path = join(root, DOCKER_DIR, '.env')
  const text = await Bun.file(path).text()
  await Bun.write(
    path,
    `${text}\nTORQ_CONSOLE_DOMAIN=console.torq.example.com\nTORQ_CONSOLE_URL=https://console.torq.example.com\n`,
  )
  await runDockerDeploy(ctx, {}, '0.1.0')
  expect(await Bun.file(join(root, DOCKER_DIR, 'Caddyfile')).text()).toContain('{$TORQ_CONSOLE_DOMAIN}')
  expect((await readTorqConfig(root)).console).toBe('https://console.torq.example.com')
})

test("the Caddyfile of torq deploy is as it was, and a sim host's proxies to its gate", () => {
  expect(caddyfile()).toBe(
    '{$TORQ_DOMAIN} {\n  encode zstd gzip\n  reverse_proxy torq:8787\n  header Strict-Transport-Security "max-age=31536000"\n}\n',
  )
  expect(caddyfile(undefined, 'gate:7788')).toBe(caddyfile().replace('torq:8787', 'gate:7788'))
  expect(caddyfile('old.example.com', 'gate:7788').match(/reverse_proxy gate:7788/g)).toHaveLength(2)
})
