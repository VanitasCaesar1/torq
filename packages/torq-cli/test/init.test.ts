import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as protocol from 'torq-protocol'
import { keyIdOf, signManifest, verifyManifest } from 'torq-protocol'
import { readPublicKeys } from '../src/config'
import { cliVersion } from '../src/docker'
import { runInit, type InitDeps } from '../src/commands/init'
import { NITRO_MODULES_RANGE, runInstallCommand } from '../src/install'
import { keyIdOfPrivatePem } from '../src/keys'
import { rnCheckPhaseScript, rnGradleLine, rnMainApplicationEdit, rnSceneDelegateEdit } from '../src/native-blocks'
import { makeRepo, removeAll } from '../../torq-rn-fingerprint/test/repo.mjs'
import { makeApp, makeContext } from './helpers'
import { makeRnApp } from './rn-helpers'

afterAll(removeAll)

interface InstallCall {
  argv: string[]
  cwd: string
  env: Record<string, string>
}

/** A package manager that runs nothing: it records each command and exits with `codes` in turn (0 when they run out). */
function fakeInstall(...codes: number[]): { deps: InitDeps; calls: InstallCall[] } {
  const calls: InstallCall[] = []
  const queue = [...codes]
  return {
    calls,
    deps: {
      install: (argv, cwd, env) => {
        calls.push({ argv, cwd, env })
        return Promise.resolve(queue.shift() ?? 0)
      },
    },
  }
}

const lines = (calls: InstallCall[]): string[] => calls.map((call) => call.argv.join(' '))

test('init writes torq.json, keys and .gitignore', async () => {
  const root = await makeApp({ name: 'MyApp' })
  await Bun.write(join(root, '.gitignore'), 'node_modules')
  const { ctx } = makeContext(join(root, 'src'))
  await runInit(ctx, {}, fakeInstall().deps)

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
  await runInit(ctx, {}, fakeInstall().deps)
  expect(lines.join('\n')).toMatch(/move \.torq\/backup-private-key\.pem offline.*delete the local copy/)
})

test('init refuses to overwrite', async () => {
  const root = await makeApp()
  const { ctx } = makeContext(root)
  await runInit(ctx, {}, fakeInstall().deps)
  await expect(runInit(ctx, {}, fakeInstall().deps)).rejects.toThrow(/already exists/)
})

test('init refuses an existing backup key before writing anything', async () => {
  const root = await makeApp()
  await Bun.write(join(root, '.torq/backup-private-key.pem'), 'kept')
  const { ctx } = makeContext(root)
  await expect(runInit(ctx, {}, fakeInstall().deps)).rejects.toThrow(/backup-private-key\.pem already exists/)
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
    await runInit(ctx, {}, fakeInstall().deps)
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
    expect(out).toContain('add "react-native-torq" to "plugins" in app.json')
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
      await expect(runInit(ctx, {}, fakeInstall().deps)).rejects.toThrow(
        `torq init: this project uses ${name}. Remove it first: two update systems would both choose the bundle.`,
      )
      await nothingWritten(root)
    }
  })

  test('refuses a React Native version outside 0.88 and 0.89', async () => {
    for (const version of ['0.87.2', '0.90.0']) {
      const root = await rn(version)
      const { ctx } = makeContext(root)
      await expect(runInit(ctx, {}, fakeInstall().deps)).rejects.toThrow(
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
    await expect(runInit(ctx, {}, fakeInstall().deps)).rejects.toThrow(
      'torq init: the new architecture is off (newArchEnabled=false in android/gradle.properties). Torq needs it.',
    )
    await nothingWritten(root)
    await writeFile(join(root, 'android/gradle.properties'), 'newArchEnabled=true\n')
    await run(root)
  })
})

describe('init installs the packages', () => {
  const version = cliVersion()
  const spec = (name: string) => (version === 'dev' ? name : `${name}@^${version}`)
  const nitro = `react-native-nitro-modules@${NITRO_MODULES_RANGE}`

  const nitroApp = async (files: Record<string, string> = {}, packageJson?: object) => {
    const root = await makeApp()
    if (packageJson !== undefined) await writeFile(join(root, 'package.json'), JSON.stringify(packageJson))
    for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text)
    return root
  }
  const run = async (root: string, options = {}, env: Record<string, string | undefined> = {}) => {
    const { ctx, lines: out } = makeContext(root, env)
    const fake = fakeInstall()
    await runInit(ctx, { noPin: true, ...options }, fake.deps)
    return { calls: fake.calls, out: out.join('\n') }
  }

  test('NitroUI with a bun lockfile: nitro-ui-torq, then torq-cli as a dev dependency, in the app folder', async () => {
    const root = await nitroApp({ 'bun.lock': '' })
    const { calls, out } = await run(root)
    expect(lines(calls)).toEqual([`bun add ${spec('nitro-ui-torq')}`, `bun add -d ${spec('torq-cli')}`])
    expect(calls.every((call) => call.cwd === root)).toBe(true)
    expect(out).toContain(`Ran \`bun add ${spec('nitro-ui-torq')}\`.`)
    expect(out).toContain(`Ran \`bun add -d ${spec('torq-cli')}\`.`)
    expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(true)
  })

  test('pins to the CLI version, and to nothing when the CLI is unbuilt', () => {
    expect(spec('torq-cli')).toBe(version === 'dev' ? 'torq-cli' : `torq-cli@^${version}`)
  })

  test('bun.lockb means bun, and no lockfile means bun', async () => {
    expect(lines((await run(await nitroApp({ 'bun.lockb': '' }))).calls)[0]!).toStartWith('bun add ')
    expect(lines((await run(await nitroApp())).calls)[0]).toStartWith('bun add ')
  })

  test('pnpm, yarn and npm lockfiles choose their manager and flags', async () => {
    const cases: Array<[string, string, string, string]> = [
      ['pnpm-lock.yaml', 'pnpm', 'pnpm add ', 'pnpm add -D '],
      ['yarn.lock', 'yarn', 'yarn add ', 'yarn add -D '],
      ['package-lock.json', 'npm', 'npm install ', 'npm install -D '],
      ['npm-shrinkwrap.json', 'npm', 'npm install ', 'npm install -D '],
    ]
    for (const [lockfile, , dependency, dev] of cases) {
      const { calls } = await run(await nitroApp({ [lockfile]: '' }))
      expect(lines(calls)).toEqual([`${dependency}${spec('nitro-ui-torq')}`, `${dev}${spec('torq-cli')}`])
    }
  })

  describe('workspace roots', () => {
    const rootApp = (packageJson: object, files: Record<string, string> = {}) => nitroApp(files, packageJson)
    const both = (flag: string, manager: string) => [
      `${manager} add ${flag}${spec('nitro-ui-torq')}`,
      `${manager} add -D ${flag}${spec('torq-cli')}`,
    ]

    test('Yarn Classic root (workspaces array or object): -W', async () => {
      for (const workspaces of [['packages/*'], { packages: ['packages/*'] }]) {
        const root = await rootApp({ name: 'x', workspaces }, { 'yarn.lock': '' })
        expect(lines((await run(root)).calls)).toEqual(both('-W ', 'yarn'))
      }
      const field = await rootApp({ name: 'x', workspaces: ['a'], packageManager: 'yarn@1.22.22' })
      expect(lines((await run(field)).calls)[0]).toStartWith('yarn add -W ')
    })

    test('Yarn Berry root (packageManager yarn@4 or .yarnrc.yml): no -W', async () => {
      const field = await rootApp({ name: 'x', workspaces: ['a'], packageManager: 'yarn@4.5.0' }, { 'yarn.lock': '' })
      expect(lines((await run(field)).calls)).toEqual(both('', 'yarn'))
      const rc = await rootApp({ name: 'x', workspaces: ['a'] }, { 'yarn.lock': '', '.yarnrc.yml': '' })
      expect(lines((await run(rc)).calls)).toEqual(both('', 'yarn'))
    })

    test('a Berry yarn.lock (__metadata) at a root: no -W', async () => {
      const root = await rootApp({ name: 'x', workspaces: ['a'] }, { 'yarn.lock': '__metadata:\n  version: 8\n' })
      expect(lines((await run(root)).calls)).toEqual(both('', 'yarn'))
    })

    test('a Yarn child workspace: no -W', async () => {
      const parent = await mkdtemp(join(tmpdir(), 'torq-cli-yarn-'))
      await writeFile(join(parent, 'package.json'), JSON.stringify({ name: 'r', workspaces: ['apps/*'] }))
      await writeFile(join(parent, 'yarn.lock'), '')
      const root = join(parent, 'apps/mine')
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'MyApp' }))
      expect(lines((await run(root)).calls)).toEqual(both('', 'yarn'))
    })

    test('a pnpm root with pnpm-workspace.yaml: -w', async () => {
      const root = await rootApp({ name: 'x' }, { 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': 'packages:\n  - a\n' })
      expect(lines((await run(root)).calls)).toEqual(both('-w ', 'pnpm'))
    })

    test('a pnpm child workspace: no -w', async () => {
      const parent = await mkdtemp(join(tmpdir(), 'torq-cli-pnpm-'))
      await writeFile(join(parent, 'pnpm-lock.yaml'), '')
      await writeFile(join(parent, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
      const root = join(parent, 'apps/mine')
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'MyApp' }))
      expect(lines((await run(root)).calls)).toEqual(both('', 'pnpm'))
    })
  })

  test('a lockfile in a folder above the app counts', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'torq-cli-mono-'))
    await writeFile(join(parent, 'pnpm-lock.yaml'), '')
    const root = join(parent, 'apps/mine')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'app.json'), JSON.stringify({ name: 'MyApp' }))
    expect(lines((await run(root)).calls)[0]).toStartWith('pnpm add ')
  })

  test('the packageManager field wins over a lockfile', async () => {
    const root = await nitroApp({ 'package-lock.json': '' }, { name: 'x', packageManager: 'pnpm@9.1.0' })
    expect(lines((await run(root)).calls)[0]).toStartWith('pnpm add ')
  })

  test('an Expo app installs the SDK through npx expo install, and torq-cli with its package manager', async () => {
    const root = await makeRnApp(null, { expo: true })
    await writeFile(join(root, 'yarn.lock'), '')
    const { calls, out } = await run(root)
    expect(lines(calls)).toEqual([
      `npx expo install --yarn ${spec('react-native-torq')} ${nitro}`,
      `yarn add -D ${spec('torq-cli')}`,
    ])
    expect(out).not.toContain('npx expo install react-native-torq react-native-nitro-modules')
    expect(out).toContain('Next, add "react-native-torq" to "plugins" in app.json')
    expect(out).not.toContain('check the plugin')
  })

  describe('the Expo plugin step', () => {
    const expoApp = async (files: Record<string, string> = {}) => {
      const root = await makeRnApp(null, { expo: true })
      for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text)
      return root
    }
    const appJson = (plugins: unknown[]) => JSON.stringify({ expo: { name: 'x', slug: 'x', plugins } })

    test('the plugin is listed (string or array form): says it is set', async () => {
      for (const entry of ['react-native-torq', ['react-native-torq', { a: 1 }]]) {
        const { out } = await run(await expoApp({ 'app.json': appJson(['other', entry]) }))
        expect(out).toContain('The "react-native-torq" plugin is already in app.json.')
        expect(out).toContain('npx expo prebuild')
        expect(out).not.toContain('add "react-native-torq"')
      }
    })

    test('app.json without it and no dynamic config: tells the person to add it', async () => {
      const { out } = await run(await expoApp({ 'app.json': appJson(['other']) }))
      expect(out).toContain('Next, add "react-native-torq" to "plugins" in app.json')
      expect(out).toContain('npx expo prebuild')
    })

    test('a dynamic app.config: tells the person to make sure it includes the plugin', async () => {
      for (const file of ['app.config.js', 'app.config.ts']) {
        const { out } = await run(await expoApp({ 'app.json': appJson([]), [file]: 'export default {}' }))
        expect(out).toContain('make sure your app.config includes "react-native-torq" in "plugins"')
        expect(out).toContain('npx expo prebuild')
      }
    })

    test('app.json without the expo wrapper, a path-form entry, and app.config.mjs or .cjs', async () => {
      const bare = await run(
        await expoApp({ 'app.json': JSON.stringify({ name: 'x', plugins: ['react-native-torq'] }) }),
      )
      expect(bare.out).toContain('The "react-native-torq" plugin is already in app.json.')
      const path = await run(await expoApp({ 'app.json': appJson(['react-native-torq/app.plugin.js']) }))
      expect(path.out).toContain('The "react-native-torq" plugin is already in app.json.')
      for (const file of ['app.config.mjs', 'app.config.cjs']) {
        const { out } = await run(
          await expoApp({ 'app.json': appJson(['react-native-torq']), [file]: 'export default {}' }),
        )
        expect(out).toContain('make sure your app.config includes "react-native-torq" in "plugins"')
      }
    })

    test('--no-install: run the printed install commands first', async () => {
      const { calls, out } = await run(await expoApp({ 'app.json': appJson([]) }), { noInstall: true })
      expect(calls).toEqual([])
      expect(out).toContain('First run the install commands printed above.')
      expect(out).toContain('adds the plugin to a static app.json itself')
      expect(out.indexOf('Skipped the install')).toBeLessThan(out.indexOf('First run the install commands'))
      expect(out.indexOf('First run the install commands')).toBeLessThan(out.indexOf('npx expo prebuild'))
    })
  })

  test('an Expo app with no lockfile uses one manager for both commands', async () => {
    const root = await makeRnApp(null, { expo: true })
    const { calls } = await run(root)
    expect(lines(calls)).toEqual([
      `npx expo install --bun ${spec('react-native-torq')} ${nitro}`,
      `bun add -d ${spec('torq-cli')}`,
    ])
  })

  test('a program that is not installed throws a CliError that says so', async () => {
    await expect(runInstallCommand(['torq-no-such-program', 'add', 'x'], tmpdir(), {})).rejects.toThrow(
      /could not start `torq-no-such-program`/,
    )
  })

  test('a bare React Native app adds both packages as dependencies, and the next step starts with pod install', async () => {
    const root = await makeRnApp(null)
    await writeFile(join(root, 'package-lock.json'), '')
    const { calls, out } = await run(root)
    expect(lines(calls)).toEqual([
      `npm install ${spec('react-native-torq')} ${nitro}`,
      `npm install -D ${spec('torq-cli')}`,
    ])
    expect(out).toContain('Next, run `pod install` in ios/, and make these edits.')
  })

  test('the Nitro modules range is the one react-native-torq accepts', async () => {
    const peers = (
      (await Bun.file(join(import.meta.dir, '../../react-native-torq/package.json')).json()) as {
        peerDependencies: Record<string, string>
      }
    ).peerDependencies
    expect(NITRO_MODULES_RANGE).toBe(peers['react-native-nitro-modules']!)
  })

  test('a package already listed is skipped, and nothing runs when all are listed', async () => {
    const root = await nitroApp(
      {},
      { name: 'x', dependencies: { 'nitro-ui-torq': '^1.0.0' }, devDependencies: { 'torq-cli': '^1.0.0' } },
    )
    const { calls, out } = await run(root)
    expect(calls).toEqual([])
    expect(out).toContain('nothing to install')

    const partial = await makeRnApp(null, {
      packageJson: { dependencies: { 'react-native': '0.89.0', 'react-native-torq': '^1.0.0' } },
    })
    expect(lines((await run(partial)).calls)).toEqual([`bun add ${nitro}`, `bun add -d ${spec('torq-cli')}`])
  })

  test('--no-install runs nothing and prints the commands, quoted for a shell', async () => {
    const root = await makeRnApp(null)
    const { calls, out } = await run(root, { noInstall: true })
    expect(calls).toEqual([])
    expect(out).toContain('Skipped the install (--no-install). Run:')
    expect(out).toContain(`  bun add ${spec('react-native-torq')} '${nitro}'`)
    expect(out).toContain(`  bun add -d ${spec('torq-cli')}`)
    expect(out).toContain('Next, install react-native-torq and react-native-nitro-modules, run `pod install` in ios/')
    expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(true)
  })

  test('a failing install throws, names the command and writes nothing', async () => {
    const root = await nitroApp({ 'pnpm-lock.yaml': '' })
    const { ctx } = makeContext(root)
    const fake = fakeInstall(1)
    await expect(runInit(ctx, { noPin: true }, fake.deps)).rejects.toThrow(
      `\`pnpm add ${spec('nitro-ui-torq')}\` failed (exit code 1)`,
    )
    expect(fake.calls).toHaveLength(1)
    expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(false)
    expect(existsSync(join(root, '.torq'))).toBe(false)
    // A rerun works once the install does.
    await runInit(ctx, { noPin: true }, fakeInstall().deps)
    expect(await Bun.file(join(root, 'torq.json')).exists()).toBe(true)
  })

  test('the child process gets no TORQ_ variable and keeps the rest', async () => {
    const { calls } = await run(
      await nitroApp(),
      {},
      { TORQ_PRIVATE_KEY: 'secret', TORQ_ADMIN_TOKEN: 'x', PATH: '/bin' },
    )
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(Object.keys(call.env).filter((name) => name.startsWith('TORQ_'))).toEqual([])
      expect(call.env.PATH).toBe('/bin')
    }
  })

  test('a torq.json that appears during the install is kept and init refuses', async () => {
    const root = await nitroApp()
    const { ctx } = makeContext(root)
    const deps: InitDeps = {
      install: async () => {
        await writeFile(join(root, 'torq.json'), 'parallel')
        return 0
      },
    }
    await expect(runInit(ctx, { noPin: true }, deps)).rejects.toThrow(/torq\.json already exists.*another `torq init`/)
    expect(await Bun.file(join(root, 'torq.json')).text()).toBe('parallel')
    expect(existsSync(join(root, '.torq/private-key.pem'))).toBe(false)
  })

  test('a private key that appears during the install is never overwritten', async () => {
    const root = await nitroApp()
    const { ctx } = makeContext(root)
    const deps: InitDeps = {
      install: async () => {
        await mkdir(join(root, '.torq'), { recursive: true })
        await writeFile(join(root, '.torq/private-key.pem'), 'parallel')
        return 0
      },
    }
    await expect(runInit(ctx, { noPin: true }, deps)).rejects.toThrow(/private-key\.pem already exists/)
    expect(await Bun.file(join(root, '.torq/private-key.pem')).text()).toBe('parallel')
    expect(existsSync(join(root, 'torq.json'))).toBe(false)
  })

  test('a refusal comes before the install', async () => {
    const root = await makeApp()
    await Bun.write(join(root, 'torq.json'), '{}')
    const { ctx } = makeContext(root)
    const fake = fakeInstall()
    await expect(runInit(ctx, {}, fake.deps)).rejects.toThrow(/already exists/)
    expect(fake.calls).toEqual([])
  })
})

describe('a file that appears after the re-check', () => {
  // Stub the key generator so the racing file lands after the re-check and before the exclusive writes.
  const race = async (file: string) => {
    const root = await makeApp()
    const deps: InitDeps = {
      ...fakeInstall().deps,
      keyPair: async () => {
        await mkdir(join(root, '.torq'), { recursive: true })
        await writeFile(join(root, file), 'parallel')
        return protocol.generateKeyPair()
      },
    }
    const { ctx } = makeContext(root, {})
    await expect(runInit(ctx, { noPin: true }, deps)).rejects.toThrow(/does not overwrite/)
    expect(await Bun.file(join(root, file)).text()).toBe('parallel')
    return root
  }

  test('a key: it is kept and this run leaves none of its own files', async () => {
    for (const file of ['.torq/private-key.pem', '.torq/backup-private-key.pem']) {
      const root = await race(file)
      expect(existsSync(join(root, 'torq.json'))).toBe(false)
      for (const other of ['.torq/private-key.pem', '.torq/public-key.txt', '.torq/backup-private-key.pem']) {
        if (other !== file) expect(existsSync(join(root, other))).toBe(false)
      }
    }
  })
})
