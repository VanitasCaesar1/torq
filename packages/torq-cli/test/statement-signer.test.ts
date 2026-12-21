import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { generateKeyPair, signLaunchAnswer, verifyLaunchEnvelope } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { readPublicKeys, readTorqConfig, writeTorqConfig } from '../src/config'
import { runInit } from '../src/commands/init'
import { runKeys } from '../src/commands/keys'
import { makeServerKey, writeServerKeyPub } from '../src/keys'
import { mkdir, rm } from 'node:fs/promises'
import { cloudFetch, newCloud, secretWrangler, type CloudFetchOptions } from './cloud'
import { makeApp, makeContext } from './helpers'

const SERVER = 'https://torq.test'

/** The envelope the server sends for one launch: the stored statement, and an answer signed with the server key. */
async function envelopeFor(secret: string, statement: { statement: string; signature: string }, request: Uint8Array) {
  const der = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const answer = JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: true })
  return JSON.stringify({
    answer,
    sig: await signLaunchAnswer(key, 200, request, answer),
    statement: statement.statement,
    statementSig: statement.signature,
  })
}

/** An app with a certified statement from the primary release key, as a store build would have shipped it. */
async function certifiedApp(fetchOptions: CloudFetchOptions = {}) {
  const cloud = newCloud()
  const root = await makeApp({ name: 'AppX' })
  const { ctx } = makeContext(root, { TORQ_ADMIN_TOKEN: 'admin-token-for-tests' })
  ctx.fetch = cloudFetch(cloud, fetchOptions)
  await runInit(ctx, { noInstall: true, noPin: true })
  await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: SERVER, console: SERVER })
  await mkdir(join(root, '.torq/server'), { recursive: true })
  await Bun.write(join(root, '.torq/server/wrangler.jsonc'), '{}')
  const serverKey = await makeServerKey()
  cloud.device.set('TORQ_SERVER_KEY_A', serverKey.secret)
  cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
  await writeServerKeyPub(root, serverKey)
  const keys = (argv: string[]) =>
    runKeys(ctx, parseCommand(['keys', ...argv]) as ParsedCommand, { wrangler: secretWrangler(cloud, []) })
  return { cloud, root, ctx, keys, serverKey }
}

/** Whether a build that trusts only `publicKeys` accepts the answer the server sends with `statement`. */
async function fieldBuildAccepts(
  app: Awaited<ReturnType<typeof certifiedApp>>,
  publicKeys: string[],
  statement: { statement: string; signature: string },
) {
  const config = await readTorqConfig(app.root)
  const request = new TextEncoder().encode('{"nonce":"n"}')
  const result = await verifyLaunchEnvelope(
    { releasePublicKeys: publicKeys, appId: config.appId, server: SERVER, statementSeq: 0 },
    200,
    request,
    await envelopeFor(app.serverKey.secret, statement, request),
  )
  return result.ok
}

/** The documented rotation: the new key joins the old one in the public keys, and signs from now on. */
async function rotateReleaseKey(app: Awaited<ReturnType<typeof certifiedApp>>) {
  const fresh = await generateKeyPair()
  const old = (await Bun.file(join(app.root, '.torq/public-key.txt')).text()).trim()
  await Bun.write(join(app.root, '.torq/public-key.txt'), `${fresh.keyId}:${fresh.publicSpkiBase64}\n${old}\n`)
  app.ctx.env.TORQ_PRIVATE_KEY = fresh.privatePem
  return fresh
}

const signerOf = (upload: { signature: string }) => upload.signature.split('.')[0]

describe('the release key that signs a server statement', () => {
  test('a first certify signs with the primary key', async () => {
    const app = await certifiedApp()
    await app.keys(['certify'])
    const primary = (await Bun.file(join(app.root, '.torq/public-key.txt')).text()).split(':')[0]
    expect(app.cloud.uploads).toHaveLength(1)
    expect(signerOf(app.cloud.uploads[0]!)).toBe(primary as string)
  })

  test('after a release-key rotation, certify keeps signing with the old key while .torq holds it', async () => {
    const app = await certifiedApp()
    await app.keys(['certify'])
    const fieldBuild = await readPublicKeys(app.root)
    await rotateReleaseKey(app)
    await app.keys(['certify'])
    expect(app.cloud.uploads).toHaveLength(2)
    expect(signerOf(app.cloud.uploads[1]!)).toBe(signerOf(app.cloud.uploads[0]!) as string)
    expect(await fieldBuildAccepts(app, fieldBuild, app.cloud.uploads[1]!)).toBe(true)
  })

  test('the backup private key signs when it is the one that signed the stored statement', async () => {
    const app = await certifiedApp()
    const backupPem = await Bun.file(join(app.root, '.torq/backup-private-key.pem')).text()
    app.ctx.env.TORQ_PRIVATE_KEY = backupPem
    await app.keys(['certify'])
    const fieldBuild = await readPublicKeys(app.root)
    await rotateReleaseKey(app)
    await rm(join(app.root, '.torq/private-key.pem'))
    await app.keys(['certify'])
    const stored = app.cloud.uploads[1]!
    expect(signerOf(stored)).toBe(signerOf(app.cloud.uploads[0]!) as string)
    expect(await fieldBuildAccepts(app, fieldBuild, stored)).toBe(true)
  })

  test('it refuses when the old private key is gone, and uploads nothing', async () => {
    const app = await certifiedApp()
    await app.keys(['certify'])
    const oldKeyId = signerOf(app.cloud.uploads[0]!)
    const fresh = await rotateReleaseKey(app)
    // The old primary and the backup are both gone from .torq; only the new key is left.
    await rm(join(app.root, '.torq/private-key.pem'))
    await rm(join(app.root, '.torq/backup-private-key.pem'))
    const error = await app.keys(['certify']).then(
      () => null,
      (e: Error) => e,
    )
    expect(error?.name).toBe('CliError')
    expect(error?.message).toContain(
      `Builds that do not trust key ${fresh.keyId} will ignore every answer from this server, rollbacks included`,
    )
    expect(error?.message).toContain(`private key ${oldKeyId}`)
    expect(error?.message).toContain('--new-statement-key')
    expect(app.cloud.uploads).toHaveLength(1)
  })

  test('--new-statement-key signs with the new primary key', async () => {
    const app = await certifiedApp()
    await app.keys(['certify'])
    const fresh = await rotateReleaseKey(app)
    await rm(join(app.root, '.torq/private-key.pem'))
    await rm(join(app.root, '.torq/backup-private-key.pem'))
    await app.keys(['certify', '--new-statement-key'])
    expect(signerOf(app.cloud.uploads[1]!)).toBe(fresh.keyId)
  })

  test('--new-statement-key still needs the new key in the public keys', async () => {
    const app = await certifiedApp()
    await app.keys(['certify'])
    const fresh = await generateKeyPair()
    app.ctx.env.TORQ_PRIVATE_KEY = fresh.privatePem
    await expect(app.keys(['certify', '--new-statement-key'])).rejects.toThrow('is not in .torq/public-key.txt')
  })

  test('a server that does not send signerKeyId gets the primary key, as before', async () => {
    const app = await certifiedApp({ noSignerKeyId: true })
    await app.keys(['certify'])
    const fresh = await rotateReleaseKey(app)
    await app.keys(['certify'])
    expect(signerOf(app.cloud.uploads[1]!)).toBe(fresh.keyId)
  })
})
