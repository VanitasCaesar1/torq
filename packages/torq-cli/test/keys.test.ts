import { describe, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { base64UrlDecode, statementText, validateServerStatement } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { readTorqConfig, writeTorqConfig } from '../src/config'
import { printNativeConfig, runKeys } from '../src/commands/keys'
import { DOCKER_DIR, envFile, parseEnvFile } from '../src/docker'
import { generateKeyPairSync } from 'node:crypto'
import { keyIdOfPrivatePem, makeServerKey, readServerKeyPub, writeServerKeyPub, type ServerKeyPub } from '../src/keys'
import { cloudFetch, newCloud, secretWrangler, type Cloud } from './cloud'
import { makeApp, makeContext } from './helpers'
import { runInit } from '../src/commands/init'
import { makeRnApp } from './rn-helpers'

const SERVER = 'https://torq.test'
const ADMIN = 'admin-token-for-tests'

type Call = { args: string[]; stdin?: string; cwd: string }

interface TestApp {
  root: string
  ctx: ReturnType<typeof makeContext>['ctx']
  lines: string[]
  calls: Call[]
  keys: (argv: string[]) => Promise<void>
}

/** A key in slot A of the fake deployment, made once per cloud. Returns its public half. */
async function ensureServerKey(cloud: Cloud): Promise<ServerKeyPub> {
  const known = cloud.device.get('TORQ_SERVER_KEY_A')
  if (known) return (await import('../src/keys')).serverKeyPubOfSecret(known) as Promise<ServerKeyPub>
  const key = await makeServerKey()
  cloud.device.set('TORQ_SERVER_KEY_A', key.secret)
  cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
  return key
}

/** An app after `torq init` and `torq deploy` on the fake deployment. It holds the public key of the server's key. */
async function app(
  cloud: Cloud,
  name: string,
  options: { target?: 'docker'; copyKey?: boolean } = {},
): Promise<TestApp> {
  const root = await makeApp({ name })
  const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: ADMIN })
  ctx.fetch = cloudFetch(cloud)
  await runInit(ctx, { noInstall: true, noPin: true })
  const config = await readTorqConfig(root)
  await writeTorqConfig(root, {
    ...config,
    server: SERVER,
    console: SERVER,
    ...(options.target ? { target: options.target } : {}),
  })
  await mkdir(join(root, '.torq/server'), { recursive: true })
  await Bun.write(join(root, '.torq/server/wrangler.jsonc'), '{}')
  if (options.copyKey !== false) await writeServerKeyPub(root, await ensureServerKey(cloud))
  lines.length = 0
  const calls: Call[] = []
  const deps = { ...realCliDeps, wrangler: secretWrangler(cloud, calls) }
  const keys = async (argv: string[]) => {
    await runKeys(ctx, parseCommand(['keys', ...argv]) as ParsedCommand, { wrangler: deps.wrangler })
  }
  return { root, ctx, lines, calls, keys }
}

async function verifyStatement(statement: string, signature: string, spkiBase64: string): Promise<boolean> {
  const [, sig] = signature.split('.') as [string, string]
  const key = await crypto.subtle.importKey(
    'spki',
    Uint8Array.from(atob(spkiBase64), (c) => c.charCodeAt(0)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    base64UrlDecode(sig) as Uint8Array<ArrayBuffer>,
    new TextEncoder().encode(`torq-server-key-v1\n${statement}`),
  )
}

const releasePublic = async (root: string) => {
  const [keyId, spki] = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim().split(':') as [
    string,
    string,
  ]
  return { keyId, spki }
}

/** Nothing the CLI printed or sent to wrangler's arguments holds a private key or the admin token. */
function expectNoSecrets(cloud: Cloud, app: TestApp): void {
  const text = [...app.lines, ...app.calls.flatMap((c) => c.args)].join('\n')
  expect(text).not.toContain('PRIVATE KEY')
  expect(text).not.toContain(ADMIN)
  for (const [name, value] of cloud.device)
    if (name.startsWith('TORQ_SERVER_KEY_') && value.length > 8) expect(text).not.toContain(value)
}

test('certify signs the local server key with the release key, uploads it, and prints the native config', async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  await x.keys(['certify'])

  expect(cloud.uploads).toHaveLength(1)
  const [upload] = cloud.uploads as [Cloud['uploads'][number]]
  expect(upload.appId).toBe('appx')
  const fields = validateServerStatement(upload.statement)
  const local = (await readServerKeyPub(x.root)) as ServerKeyPub
  expect(fields).toMatchObject({ appId: 'appx', key: local.spki, server: SERVER, v: 1 })
  expect(upload.statement).toBe(statementText(fields))
  expect(fields.seq).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) - 5)
  const release = await releasePublic(x.root)
  expect(upload.signature.startsWith(`${release.keyId}.`)).toBe(true)
  expect(await verifyStatement(upload.statement, upload.signature, release.spki)).toBe(true)
  expect(new Set(cloud.tokens)).toEqual(new Set([ADMIN]))

  expect((await readTorqConfig(x.root)).minStatementSeq).toBe(fields.seq)
  const text = x.lines.join('\n')
  expect(text).toContain(`Certified app appx for server key ${local.keyId}`)
  expect(text).toContain('<key>SignedAnswers</key>\n  <true/>')
  expect(text).toContain(`<integer>${fields.seq}</integer>`)
  expect(text).toContain('android:name="dev.torq.SIGNED_ANSWERS" android:value="true"')
  expect(text).toContain(`android:name="dev.torq.MIN_STATEMENT_SEQ" android:value="${fields.seq}"`)
  // The server holds one key slot, so health reports no previous one and no wrangler command runs.
  expect(x.calls).toEqual([])
  expectNoSecrets(cloud, x)
})

test('certify refuses when the server signs with another key than .torq/server-key.pub, and uploads nothing', async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  await writeServerKeyPub(x.root, await makeServerKey())
  await expect(x.keys(['certify'])).rejects.toThrow(
    /The server signs with another key .*: copy the current \.torq\/server-key\.pub/,
  )
  expect(cloud.uploads).toEqual([])
  expect((await readTorqConfig(x.root)).minStatementSeq).toBe(0)
})

test('certify says what to do when the file, the key or the protocol is missing', async () => {
  const cloud = newCloud()
  await ensureServerKey(cloud)
  const noFile = await app(cloud, 'NoFile', { copyKey: false })
  await expect(noFile.keys(['certify'])).rejects.toThrow(/no \.torq\/server-key\.pub\. Copy it from the repo/)

  const empty = newCloud()
  const noKey = await app(cloud, 'NoKey')
  noKey.ctx.fetch = cloudFetch(empty)
  await expect(noKey.keys(['certify'])).rejects.toThrow(/holds no server key\. Run `torq deploy`/)

  const old = await app(cloud, 'Old')
  old.ctx.fetch = cloudFetch(cloud, { v1: true })
  await expect(old.keys(['certify'])).rejects.toThrow(/older than protocol v2\. Run `torq deploy`/)

  const broken = newCloud()
  broken.device.set('TORQ_SERVER_KEY_A', 'not a key')
  broken.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
  const bad = await app(cloud, 'Bad')
  bad.ctx.fetch = cloudFetch(broken)
  await expect(bad.keys(['certify'])).rejects.toThrow(/cannot use its key: TORQ_SERVER_KEY_A is not a base64/)
  expect([...cloud.uploads, ...empty.uploads, ...broken.uploads]).toEqual([])
})

test("certify takes its seq from the clock and torq.json, never from the server's stored one", async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  const now = Math.floor(Date.now() / 1000)
  const signer = await keyIdOfPrivatePem(await Bun.file(join(x.root, '.torq/private-key.pem')).text())
  // The server holds a statement with a far higher seq. The upload is refused, and its seq is still the clock's.
  cloud.statements.set('appx', {
    appId: 'appx',
    seq: 2_100_000_000,
    keyId: 'aaaaaaaa',
    statement: '{}',
    signature: `${signer}.x`,
    uploadedAt: 'then',
  })
  await expect(x.keys(['certify'])).rejects.toThrow(/seq is lower than the stored one.*minStatementSeq/s)
  const tried = validateServerStatement(cloud.uploads[0]?.statement as string).seq
  expect(tried).toBeGreaterThanOrEqual(now - 5)
  expect(tried).toBeLessThan(now + 60)
  expect((await readTorqConfig(x.root)).minStatementSeq).toBe(0)

  // torq.json's minStatementSeq raises it: the larger of the clock and minStatementSeq + 1.
  cloud.statements.clear()
  await writeTorqConfig(x.root, { ...(await readTorqConfig(x.root)), minStatementSeq: 2_000_000_000 })
  await x.keys(['certify'])
  expect(validateServerStatement(cloud.uploads.at(-1)?.statement as string).seq).toBe(2_000_000_001)
  expect((await readTorqConfig(x.root)).minStatementSeq).toBe(2_000_000_001)
})

test('certify signs with a release key the binaries trust, not any key', async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  const { generateKeyPair } = await import('torq-protocol')
  const stranger = await generateKeyPair()
  x.ctx.env.TORQ_PRIVATE_KEY = stranger.privatePem
  await expect(x.keys(['certify'])).rejects.toThrow(
    new RegExp(`signing key \\(${stranger.keyId}\\) is not in \\.torq/public-key\\.txt`),
  )
  expect(cloud.uploads).toEqual([])
})

/** Two apps on one deployment, with the key in slot A made current and both certified. Then slot B becomes current. */
async function leakedKeyScenario() {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  const y = await app(cloud, 'AppY')
  await x.keys(['certify'])
  await y.keys(['certify'])
  x.lines.length = 0
  return { cloud, x, y }
}

test('rotate-server fills the empty slot, makes it current, certifies this app and lists the apps left on the old key', async () => {
  const { cloud, x, y } = await leakedKeyScenario()
  const oldSecret = cloud.device.get('TORQ_SERVER_KEY_A') as string
  const oldPub = (await readServerKeyPub(x.root)) as ServerKeyPub
  x.calls.length = 0
  await x.keys(['rotate-server'])

  // The old key's slot is never touched or read back: the new key goes into B, and B becomes current.
  expect(cloud.device.get('TORQ_SERVER_KEY_A')).toBe(oldSecret)
  expect(cloud.device.get('TORQ_SERVER_KEY_B')).toMatch(/^[A-Za-z0-9+/]+=*$/)
  expect(cloud.device.get('TORQ_SERVER_KEY_CURRENT')).toBe('B')
  expect(x.calls.map((c) => `${c.args.join(' ')} @${c.cwd.replace(x.root, '')}`)).toEqual([
    'secret put TORQ_SERVER_KEY_B @/.torq/server',
    'secret put TORQ_SERVER_KEY_CURRENT @/.torq/server',
  ])
  expect(x.calls[1]?.stdin).toBe('B')
  const fresh = (await readServerKeyPub(x.root)) as ServerKeyPub
  expect(fresh.keyId).not.toBe(oldPub.keyId)
  expect(cloud.statements.get('appx')?.keyId).toBe(fresh.keyId)
  expect(cloud.statements.get('appy')?.keyId).toBe(oldPub.keyId)
  // Slot A stays because Y still names it, and the output says what Y has to do.
  expect(x.calls.some((c) => c.args[1] === 'delete')).toBe(false)
  const text = x.lines.join('\n')
  expect(text).toContain('stays until these apps are certified: appy')
  expect(text).toContain('Copy .torq/server-key.pub')
  expect(text).toContain('SignedAnswers')
  expectNoSecrets(cloud, x)

  // Y copies the new public key and certifies. No statement names A any more, so A is deleted.
  await Bun.write(join(y.root, '.torq/server-key.pub'), `${fresh.line}\n`)
  await y.keys(['certify'])
  expect(cloud.statements.get('appy')?.keyId).toBe(fresh.keyId)
  expect(y.calls.map((c) => c.args.join(' '))).toEqual(['secret delete TORQ_SERVER_KEY_A'])
  expect(cloud.device.has('TORQ_SERVER_KEY_A')).toBe(false)
  expect(y.lines.join('\n')).toContain('Deleted TORQ_SERVER_KEY_A')
  expectNoSecrets(cloud, y)
})

test('rotate-server refuses while both slots are set, and names the apps still to certify', async () => {
  const { cloud, x, y } = await leakedKeyScenario()
  await x.keys(['rotate-server'])
  x.calls.length = 0
  const before = new Map(cloud.device)
  await expect(x.keys(['rotate-server'])).rejects.toThrow(/certify the remaining apps first.*appy/s)
  await expect(y.keys(['rotate-server'])).rejects.toThrow(/certify the remaining apps first/)
  expect(x.calls).toEqual([])
  expect(cloud.device).toEqual(before)
})

test('rotate-server alternates slots: the next rotation, after A is deleted, fills A', async () => {
  const { cloud, x, y } = await leakedKeyScenario()
  await x.keys(['rotate-server'])
  await Bun.write(join(y.root, '.torq/server-key.pub'), await Bun.file(join(x.root, '.torq/server-key.pub')).text())
  await y.keys(['certify'])
  expect(cloud.device.has('TORQ_SERVER_KEY_A')).toBe(false)
  await y.keys(['rotate-server'])
  expect(cloud.device.get('TORQ_SERVER_KEY_CURRENT')).toBe('A')
  expect(cloud.device.has('TORQ_SERVER_KEY_A')).toBe(true)
})

test('a failed put of the new slot leaves the old .torq/server-key.pub; a failed flip says how to finish', async () => {
  const { cloud, x } = await leakedKeyScenario()
  const before = await Bun.file(join(x.root, '.torq/server-key.pub')).text()
  const inner = secretWrangler(cloud)
  const failing = (match: string) => async (args: string[], options: { cwd: string; stdin?: string }) =>
    args.join(' ') === match ? { code: 1, stdout: '', stderr: 'put failed' } : inner(args, options)

  await expect(
    runKeys(x.ctx, parseCommand(['keys', 'rotate-server']) as ParsedCommand, {
      wrangler: failing('secret put TORQ_SERVER_KEY_B'),
    }),
  ).rejects.toThrow(/secret put TORQ_SERVER_KEY_B failed:\nput failed/)
  expect(await Bun.file(join(x.root, '.torq/server-key.pub')).text()).toBe(before)
  expect(cloud.device.has('TORQ_SERVER_KEY_B')).toBe(false)

  await expect(
    runKeys(x.ctx, parseCommand(['keys', 'rotate-server']) as ParsedCommand, {
      wrangler: failing('secret put TORQ_SERVER_KEY_CURRENT'),
    }),
  ).rejects.toThrow(
    /The new key is in slot B and \.torq\/server-key\.pub holds it\. Make it current.*torq keys certify/s,
  )
  expect(await Bun.file(join(x.root, '.torq/server-key.pub')).text()).not.toBe(before)
})

test('rotate-server needs a deployed server and the admin token', async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX')
  const undeployed = await makeApp({ name: 'Local' })
  const local = makeContext(undeployed, { TORQ_ADMIN_TOKEN: ADMIN })
  await runInit(local.ctx, { noInstall: true, noPin: true })
  await expect(
    runKeys(local.ctx, parseCommand(['keys', 'rotate-server']) as ParsedCommand, { wrangler: secretWrangler(cloud) }),
  ).rejects.toThrow(/no server yet\. Run `torq deploy`/)
  x.ctx.env.TORQ_ADMIN_TOKEN = undefined
  await expect(x.keys(['rotate-server'])).rejects.toThrow(/no admin token/)
})

test('torq keys is a command with certify and rotate-server, and each has help', async () => {
  const { ctx, lines } = makeContext(await makeApp())
  expect(await runCli(['keys', '--help'], ctx, realCliDeps)).toBe(0)
  expect(lines.join('\n')).toContain('certify')
  expect(lines.join('\n')).toContain('rotate-server')
  lines.length = 0
  expect(await runCli(['keys', 'certify', '--help'], ctx, realCliDeps)).toBe(0)
  expect(lines.join('\n')).toContain('Usage: torq keys certify')
  lines.length = 0
  expect(await runCli(['help'], ctx, realCliDeps)).toBe(0)
  expect(lines.join('\n')).toContain('keys')
})

// ---- Docker ----------------------------------------------------------------------------------------------------

/** A Docker app: the `.env` holds the key in slot A, and the fake server reads the same values. */
async function dockerApp(cloud: Cloud, name: string) {
  const x = await app(cloud, name, { target: 'docker' })
  const secret = cloud.device.get('TORQ_SERVER_KEY_A') as string
  await mkdir(join(x.root, DOCKER_DIR), { recursive: true })
  await Bun.write(
    join(x.root, DOCKER_DIR, '.env'),
    envFile({
      version: '0.1.0',
      domain: 'torq.test',
      publicUrl: SERVER,
      adminToken: ADMIN,
      authSecret: 'session',
      serverKeyA: secret,
      serverKeyCurrent: 'A',
      previous: new Map([['MY_SETTING', 'kept']]),
    }),
  )
  return x
}
const dockerEnv = async (root: string) => parseEnvFile(await Bun.file(join(root, DOCKER_DIR, '.env')).text())

test('on Docker, rotate-server rewrites .env, writes the public key and stops without touching the server', async () => {
  const cloud = newCloud()
  const x = await dockerApp(cloud, 'AppX')
  const oldSecret = (await dockerEnv(x.root)).get('TORQ_SERVER_KEY_A')
  const requests = cloud.requests.length
  await x.keys(['rotate-server'])

  const env = await dockerEnv(x.root)
  expect(env.get('TORQ_SERVER_KEY_A')).toBe(oldSecret as string)
  expect(env.get('TORQ_SERVER_KEY_B')).toMatch(/^[A-Za-z0-9+/]+=*$/)
  expect(env.get('TORQ_SERVER_KEY_CURRENT')).toBe('B')
  expect(env.get('MY_SETTING')).toBe('kept')
  expect(statSync(join(x.root, DOCKER_DIR, '.env')).mode & 0o777).toBe(0o600)
  expect((await readServerKeyPub(x.root))?.line).not.toBe(
    (await (await import('../src/keys')).serverKeyPubOfSecret(oldSecret as string))?.line,
  )
  expect(x.lines.join('\n')).toContain('Copy the folder, restart, then run `torq keys certify`')
  expect(cloud.requests.length).toBe(requests)
  expect(cloud.uploads).toEqual([])
  expect(x.calls).toEqual([])
  const text = x.lines.join('\n')
  expect(text).not.toContain(env.get('TORQ_SERVER_KEY_B') as string)
  expect(text).not.toContain(oldSecret as string)

  // Both slots are now set, so another rotation is refused until the apps are certified.
  await expect(x.keys(['rotate-server'])).rejects.toThrow(/certify the remaining apps first/)
})

test('on Docker, certify removes the previous slot from .env when no statement names it, and says to restart', async () => {
  const cloud = newCloud()
  const x = await dockerApp(cloud, 'AppX')
  await x.keys(['certify'])
  await x.keys(['rotate-server'])
  // The container restarts with the new .env: the fake server follows it.
  const env = await dockerEnv(x.root)
  for (const name of ['TORQ_SERVER_KEY_A', 'TORQ_SERVER_KEY_B', 'TORQ_SERVER_KEY_CURRENT']) {
    cloud.device.set(name, env.get(name) as string)
  }
  x.lines.length = 0
  await x.keys(['certify'])
  const after = await dockerEnv(x.root)
  expect(after.get('TORQ_SERVER_KEY_A')).toBe('')
  expect(after.get('TORQ_SERVER_KEY_B')).toBe(env.get('TORQ_SERVER_KEY_B') as string)
  expect(after.get('MY_SETTING')).toBe('kept')
  const text = x.lines.join('\n')
  expect(text).toContain('Removed TORQ_SERVER_KEY_A from .torq/docker/.env')
  expect(text).toContain('restart the container')
  expect(statSync(join(x.root, DOCKER_DIR, '.env')).mode & 0o777).toBe(0o600)
})

test("on Docker, certify leaves .env alone when this checkout's .env is not the one that holds the current key", async () => {
  const cloud = newCloud()
  const x = await dockerApp(cloud, 'AppX')
  await x.keys(['certify'])
  const other = await makeServerKey()
  // The server runs on a rotated pair that this checkout's .env does not hold.
  cloud.device.set('TORQ_SERVER_KEY_B', other.secret)
  cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'B')
  await writeServerKeyPub(x.root, other)
  const before = await Bun.file(join(x.root, DOCKER_DIR, '.env')).text()
  x.lines.length = 0
  await x.keys(['certify'])
  expect(await Bun.file(join(x.root, DOCKER_DIR, '.env')).text()).toBe(before)
  const text = x.lines.join('\n')
  expect(text).toContain('Remove TORQ_SERVER_KEY_A from .env on the host by hand')
  expect(text).toContain('restart the container')
})

test('a Docker app with no .env cannot rotate, and says to deploy', async () => {
  const cloud = newCloud()
  const x = await app(cloud, 'AppX', { target: 'docker' })
  await expect(x.keys(['rotate-server'])).rejects.toThrow(/\.torq\/docker\/\.env not found\. Run `torq deploy`/)
})

describe('printNativeConfig for a React Native app', () => {
  const cng = async (publicKeys: string[]) => {
    const root = await makeRnApp({ publicKeys, server: SERVER }, { expo: true })
    await mkdir(join(root, '.torq'), { recursive: true })
    return root
  }
  const printed = async (root: string) => {
    const { ctx, lines } = makeContext(root)
    await printNativeConfig(ctx, root, await readTorqConfig(root), SERVER)
    return lines.join('\n')
  }
  const KEY = (id: string) => `${id}:MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE`

  test('an Expo CNG app gets one line instead of the blocks, and a rotated key reaches torq.json', async () => {
    const root = await cng([KEY('00000001')])
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000002')}\n`)
    await Bun.write(join(root, '.torq/backup-public-key.txt'), `${KEY('00000003')}\n`)
    const first = await printed(root)
    expect(first).toContain('The react-native-torq plugin writes these at prebuild.')
    expect(first).toContain('Updated publicKeys in torq.json.')
    expect(first).not.toContain('Info.plist')
    expect((await readTorqConfig(root)).publicKeys).toEqual([KEY('00000002'), KEY('00000003')])
    // The same keys again: no rewrite, no message.
    const again = await printed(root)
    expect(again).toContain('The react-native-torq plugin writes these at prebuild.')
    expect(again).not.toContain('Updated publicKeys')
  })

  test('a bare React Native app, and a NitroUI app, still get the blocks', async () => {
    const bare = await makeRnApp({ server: SERVER })
    await mkdir(join(bare, '.torq'), { recursive: true })
    await Bun.write(join(bare, '.torq/public-key.txt'), `${KEY('00000002')}\n`)
    const out = await printed(bare)
    expect(out).toContain('Add this to Info.plist:')
    expect(out).toContain('dev.torq.PUBLIC_KEYS')
    expect((await readTorqConfig(bare)).publicKeys).toBeUndefined()
  })

  test('an Expo app with its native folders in git is not CNG: it gets the blocks', async () => {
    const root = await cng([KEY('00000001')])
    await mkdir(join(root, 'ios'), { recursive: true })
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000001')}\n`)
    expect(await printed(root)).toContain('Add this to Info.plist:')
  })

  test('an Expo app with its native folders in git still gets a rotated key in torq.json', async () => {
    const root = await cng([KEY('00000001')])
    await mkdir(join(root, 'ios'), { recursive: true })
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000002')}\n`)
    const out = await printed(root)
    expect(out).toContain('Updated publicKeys in torq.json.')
    expect(out).toContain('Add this to Info.plist:')
    expect((await readTorqConfig(root)).publicKeys).toEqual([KEY('00000002')])
  })

  test('an Expo app with native folders in git and no publicKeys field does not get the field', async () => {
    const root = await makeRnApp({ server: SERVER }, { expo: true })
    await mkdir(join(root, '.torq'), { recursive: true })
    await mkdir(join(root, 'ios'), { recursive: true })
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000002')}\n`)
    const out = await printed(root)
    expect(out).toContain('Add this to Info.plist:')
    expect(out).not.toContain('Updated publicKeys')
    expect((await readTorqConfig(root)).publicKeys).toBeUndefined()
  })

  test('an Expo app that git-ignores ios/ and android/ is CNG even with the folders on disk', async () => {
    const root = await cng([KEY('00000001')])
    await mkdir(join(root, 'ios'), { recursive: true })
    await mkdir(join(root, 'android'), { recursive: true })
    await Bun.write(join(root, '.gitignore'), '/ios\nandroid/\n.torq/\n')
    await Bun.write(join(root, '.torq/public-key.txt'), `${KEY('00000001')}\n`)
    expect(await printed(root)).toContain('The react-native-torq plugin writes these at prebuild.')
  })
})

describe('keyIdOfPrivatePem', () => {
  const pem = (namedCurve: string, format: 'pkcs8' | 'sec1') =>
    generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: format, format: 'pem' }) as string

  test('takes a PKCS#8 P-256 key', async () => {
    expect(await keyIdOfPrivatePem(pem('prime256v1', 'pkcs8'))).toMatch(/^[0-9a-f]{8}$/)
  })

  test('refuses what signing refuses: a SEC1 key and a P-384 key', async () => {
    await expect(keyIdOfPrivatePem(pem('prime256v1', 'sec1'))).rejects.toThrow('not a P-256 PKCS#8')
    await expect(keyIdOfPrivatePem(pem('secp384r1', 'pkcs8'))).rejects.toThrow('not a P-256 PKCS#8')
  })
})
