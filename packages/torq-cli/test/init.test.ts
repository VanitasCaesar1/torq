import { expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { keyIdOf, signManifest, verifyManifest } from 'torq-protocol'
import { runInit } from '../src/commands/init'
import { keyIdOfPrivatePem } from '../src/keys'
import { makeApp, makeContext } from './helpers'

test('init writes torq.json, keys and .gitignore', async () => {
  const root = await makeApp({ name: 'MyApp' })
  await Bun.write(join(root, '.gitignore'), 'node_modules')
  const { ctx } = makeContext(join(root, 'src'))
  await runInit(ctx)

  expect(await Bun.file(join(root, 'torq.json')).json()).toEqual({
    appId: 'myapp',
    channel: 'production',
    server: null,
    workerName: 'torq',
    signedAnswers: true,
    minStatementSeq: 0,
  })
  const pem = await Bun.file(join(root, '.torq/private-key.pem')).text()
  expect(pem).toContain('BEGIN PRIVATE KEY')
  expect(statSync(join(root, '.torq/private-key.pem')).mode & 0o777).toBe(0o600)
  const [keyId, spki] = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim().split(':') as [
    string,
    string,
  ]
  expect(keyId).toMatch(/^[0-9a-f]{8}$/)
  expect(keyId).toBe(await keyIdOf(Uint8Array.from(atob(spki), (c) => c.charCodeAt(0))))
  expect(await keyIdOfPrivatePem(pem)).toBe(keyId)
  expect(await verifyManifest('x', await signManifest('x', pem), spki)).toBe(true)
  expect(await Bun.file(join(root, '.gitignore')).text()).toBe('node_modules\n.torq/\n')

  // The backup key pair is a second, different key pair, also owner-only.
  const backupPem = await Bun.file(join(root, '.torq/backup-private-key.pem')).text()
  expect(backupPem).toContain('BEGIN PRIVATE KEY')
  expect(backupPem).not.toBe(pem)
  expect(statSync(join(root, '.torq/backup-private-key.pem')).mode & 0o777).toBe(0o600)
  const [backupId, backupSpki] = (await Bun.file(join(root, '.torq/backup-public-key.txt')).text())
    .trim()
    .split(':') as [string, string]
  expect(backupId).not.toBe(keyId)
  expect(await keyIdOfPrivatePem(backupPem)).toBe(backupId)
  expect(await verifyManifest('x', await signManifest('x', backupPem), backupSpki)).toBe(true)
})

test('init warns to move the backup private key offline', async () => {
  const root = await makeApp()
  const { ctx, lines } = makeContext(root)
  await runInit(ctx)
  expect(lines.join('\n')).toMatch(/move \.torq\/backup-private-key\.pem offline.*delete the local copy/)
})

test('init refuses to overwrite', async () => {
  const root = await makeApp()
  const { ctx } = makeContext(root)
  await runInit(ctx)
  await expect(runInit(ctx)).rejects.toThrow(/already exists/)
})

test('init refuses an existing backup key before writing anything', async () => {
  const root = await makeApp()
  await Bun.write(join(root, '.torq/backup-private-key.pem'), 'kept')
  const { ctx } = makeContext(root)
  await expect(runInit(ctx)).rejects.toThrow(/backup-private-key\.pem already exists/)
  expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(false)
  expect(await Bun.file(join(root, '.torq/backup-private-key.pem')).text()).toBe('kept')
})
