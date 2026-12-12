import { afterAll, describe, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { keyIdOf, signManifest, verifyManifest } from 'torq-protocol'
import { readPublicKeys } from '../src/config'
import { runInit } from '../src/commands/init'
import { keyIdOfPrivatePem } from '../src/keys'
import { rnCheckPhaseScript, rnGradleLine, rnMainApplicationEdit, rnSceneDelegateEdit } from '../src/native-blocks'
import { makeRepo, removeAll } from '../../torq-rn-fingerprint/test/repo.mjs'
import { makeApp, makeContext } from './helpers'
import { makeRnApp } from './rn-helpers'

afterAll(removeAll)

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

describe('init in a React Native project', () => {
  const rn = async (version = '0.89.0') => {
    const root = await makeRnApp(null)
    await writeFile(
      join(root, 'node_modules/react-native/package.json'),
      JSON.stringify({ name: 'react-native', version }),
    )
    return root
  }
  const run = async (root: string) => {
    const { ctx, lines } = makeContext(root)
    await runInit(ctx)
    return lines.join('\n')
  }
  const nothingWritten = async (root: string) => {
    expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(false)
    expect(await Bun.file(join(root, '.torq/private-key.pem')).exists()).toBe(false)
  }

  test('a bare app: framework react-native, no publicKeys, no pin, and the native edits', async () => {
    const root = makeRepo('bare-089')
    const out = await run(root)
    expect(await Bun.file(join(root, 'torq.json')).json()).toEqual({
      appId: 'helloworld',
      channel: 'production',
      server: null,
      workerName: 'torq',
      framework: 'react-native',
      signedAnswers: true,
      minStatementSeq: 0,
    })
    expect(await Bun.file(join(root, 'src/torq-framework-pin.ts')).exists()).toBe(false)
    expect(out).not.toContain('framework pin')
    expect(out).toContain('In ios/HelloWorld/SceneDelegate.swift (it holds `override func bundleURL()`):')
    expect(out).toContain(rnSceneDelegateEdit())
    expect(out).toContain('In android/app/src/main/java/com/helloworld/MainApplication.kt:')
    expect(out).toContain(rnMainApplicationEdit())
    expect(out).toContain('In android/app/build.gradle')
    expect(out).toContain(rnGradleLine())
    expect(out).toContain('"Torq: check identity resource"')
    expect(out).toContain(rnCheckPhaseScript())
    expect(await Bun.file(join(root, '.torq/private-key.pem')).exists()).toBe(true)
    expect(await Bun.file(join(root, '.gitignore')).text()).toContain('.torq/')
  })

  test('an Expo app: publicKeys, primary then backup, and the plugin line', async () => {
    const root = makeRepo('expo-59-cng')
    const out = await run(root)
    const config = (await Bun.file(join(root, 'torq.json')).json()) as Record<string, unknown>
    // The appId comes from `expo.slug`.
    expect(config).toMatchObject({ appId: 'expo-59-cng', framework: 'react-native' })
    const primary = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim()
    const backup = (await Bun.file(join(root, '.torq/backup-public-key.txt')).text()).trim()
    expect(config.publicKeys).toEqual([primary, backup])
    expect(out).toContain('"plugins": ["react-native-torq"]')
    expect(out).toContain('npx expo prebuild')
    expect(out).not.toContain(rnSceneDelegateEdit())
    // The same keys `readPublicKeys` gives, which is what deploy and certify keep it equal to.
    expect(await readPublicKeys(root)).toEqual([primary, backup])
  })

  test('the appId drops characters outside a-z, 0-9 and -', async () => {
    const root = await rn()
    await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'My_App 2!', displayName: 'x' }))
    await run(root)
    expect(((await Bun.file(join(root, 'torq.json')).json()) as { appId: string }).appId).toBe('myapp2')
  })

  test('refuses another update system, word for word, before writing anything', async () => {
    for (const name of [
      'expo-updates',
      'react-native-code-push',
      '@revopush/react-native-code-push',
      '@code-push-next/react-native-code-push',
      '@hot-updater/react-native',
      'react-native-update',
      'react-native-ota-hot-update',
    ]) {
      const root = await makeRnApp(null, { packageJson: { devDependencies: { [name]: '1.0.0' } } })
      const { ctx } = makeContext(root)
      await expect(runInit(ctx)).rejects.toThrow(
        `torq init: this project uses ${name}. Remove it first: two update systems would both choose the bundle.`,
      )
      await nothingWritten(root)
    }
  })

  test('refuses a React Native version outside 0.88 and 0.89', async () => {
    for (const version of ['0.87.2', '0.90.0']) {
      const root = await rn(version)
      const { ctx } = makeContext(root)
      await expect(runInit(ctx)).rejects.toThrow(
        `torq init: React Native ${version} is not supported. Torq supports 0.88 and 0.89.`,
      )
      await nothingWritten(root)
    }
    for (const version of ['0.88.0', '0.89.3']) await run(await rn(version))
  })

  test('refuses the old architecture', async () => {
    const root = await rn()
    await mkdir(join(root, 'android'), { recursive: true })
    await writeFile(join(root, 'android/gradle.properties'), 'org.gradle.jvmargs=-Xmx2g\nnewArchEnabled=false\n')
    const { ctx } = makeContext(root)
    await expect(runInit(ctx)).rejects.toThrow(
      'torq init: the new architecture is off (newArchEnabled=false in android/gradle.properties). Torq needs it.',
    )
    await nothingWritten(root)
    await writeFile(join(root, 'android/gradle.properties'), 'newArchEnabled=true\n')
    await run(root)
  })
})
