import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPair, parseManifest, sha256Hex, verifyManifest } from 'torq-protocol'
import { ENGINE } from 'torq-rn-fingerprint'
import { makeServerKey } from '../src/keys'
import { realRnBuildDeps } from '../src/bundle/rn/build'
import { firstImport } from '../src/bundle/rn/setup'
import { realCliDeps, runCli } from '../src/cli'
import { UPLOAD_WAIT } from '../src/upload-retry'
import { git, makeRepo, removeAll, write } from '../../torq-rn-fingerprint/test/repo.mjs'
import { cloudFetch, newCloud } from './cloud'
import { makeContext } from './helpers'
import {
  ADMIN_TOKEN,
  binaryRow,
  fakeRnDeps,
  frameworkEntry,
  installTorqPackage,
  makeRnApp,
  resetFakeConsole,
  RENDERS_PROVIDER_CODE,
  RN_ID,
  startFakeConsole,
  type FakeConsole,
} from './rn-helpers'

let fake: FakeConsole
beforeAll(() => {
  fake = startFakeConsole()
})
afterAll(() => {
  fake.stop()
  removeAll()
})
afterEach(() => resetFakeConsole(fake))

interface Ran {
  code: number
  out: string[]
  error: string
}

async function run(
  root: string,
  argv: string[],
  deps = fakeRnDeps().deps,
  env: Record<string, string> = { TORQ_ADMIN_TOKEN: ADMIN_TOKEN },
): Promise<Ran> {
  const { ctx, lines } = makeContext(root, env)
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await runCli(argv, ctx, { ...realCliDeps, rnBuild: deps })
    return { code, out: lines, error: errors.mock.calls.flat().join('\n') }
  } finally {
    errors.mockRestore()
  }
}

/** An app that has been through `torq init` and `torq deploy`: keys, a server and a console. */
async function deployedApp(
  options: { expo?: boolean; torq?: Record<string, unknown>; engine?: string | null } = {},
): Promise<string> {
  const root = await makeRnApp({ server: fake.url, console: fake.url, ...options.torq }, { expo: options.expo })
  const keys = await generateKeyPair()
  await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  await installTorqPackage(root, options.engine === undefined ? ENGINE : options.engine)
  return root
}

describe('publish --check', () => {
  test('exits without bundling or compiling, and exits 0 for a reported fingerprint', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps, calls } = fakeRnDeps()
    const { code, out } = await run(await deployedApp(), ['publish', '--check', '--platform', 'ios'], deps)
    expect(code).toBe(0)
    expect(out).toEqual(['Checking ios', `ios: can ship as an update (framework id ${RN_ID} reported since 1 Dec)`])
    expect(calls.fingerprint).toHaveLength(1)
    expect(calls.bundle).toHaveLength(0)
    expect(calls.compile).toHaveLength(0)
  })

  test('exits 10 for a fingerprint no build has, with the other platform not asked for', async () => {
    fake.frameworks.push(frameworkEntry('d'.repeat(64)))
    const { deps, calls } = fakeRnDeps()
    const { code, out } = await run(await deployedApp(), ['publish', '--check', '--platform', 'android'], deps)
    expect(code).toBe(10)
    expect(out.join('\n')).toContain(`android: needs a store build (no device has reported framework id ${RN_ID})`)
    expect(calls.bundle).toHaveLength(0)
  })

  test('--json keeps its keys', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { code, out } = await run(await deployedApp(), ['publish', '--check', '--json', '--platform', 'ios'])
    expect(code).toBe(0)
    expect(JSON.parse(out[0] as string)).toMatchObject({
      result: 'ota',
      platforms: [{ platform: 'ios', ota: true, frameworkId: RN_ID, source: 'reported' }],
      error: null,
    })
  })
})

describe('the reach report', () => {
  test("lists only the ids of this project's framework", async () => {
    const other = 'e'.repeat(64)
    const nitro = 'f'.repeat(64)
    fake.frameworks.push(
      frameworkEntry(RN_ID),
      frameworkEntry(other, { versions: ['1.0.0/1'] }),
      frameworkEntry(nitro, { versions: ['0.9.0/9'] }),
    )
    fake.rows.push(
      binaryRow(RN_ID),
      binaryRow(other, { framework: 'react-native', binaryVersion: '1.0.0/1' }),
      binaryRow(nitro, { framework: 'nitro-ui', binaryVersion: '0.9.0/9' }),
    )
    const { out } = await run(await deployedApp(), ['publish', '--check', '--platform', 'ios'])
    const report = out.find((line) => line.includes("won't get this update"))
    expect(report).toBe("ios: builds on other framework ids won't get this update: eeee… (1.0.0/1)")
  })

  test('an id the rows do not show stays in the report', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID), frameworkEntry('e'.repeat(64)))
    const { out } = await run(await deployedApp(), ['publish', '--check', '--platform', 'ios'])
    expect(out.join('\n')).toContain('eeee…')
  })
})

describe('publish', () => {
  test('publishes a signed React Native release, with its map', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const root = await deployedApp()
    const { deps, calls } = fakeRnDeps()
    const { code, out } = await run(root, ['publish', '--platform', 'ios', '--message', 'Fix the cart'], deps)
    expect(code).toBe(0)
    expect(out.join('\n')).toMatch(/Published ios release v1 \(.+\) on channel production, rollout 100%/)
    expect(fake.posted).toHaveLength(1)
    const [posted] = fake.posted as [(typeof fake.posted)[number]]
    const manifest = parseManifest(posted.manifest)
    expect(manifest).toMatchObject({
      framework: 'react-native',
      frameworkId: RN_ID,
      platform: 'ios',
      requires: { classes: [], images: [], fonts: [] },
    })
    expect(manifest).not.toHaveProperty('assets')
    const spki = (await Bun.file(join(root, '.torq/public-key.txt')).text()).trim().split(':')[1] as string
    expect(await verifyManifest(posted.manifest, posted.signature, spki)).toBe(true)
    // The compiler got the banner and React Native's flags plus -g0, and the map was stored before the release.
    expect(calls.compile[0]?.code.startsWith(`globalThis.__torqUpdateId="${manifest.id}";\n`)).toBe(true)
    expect(calls.compile[0]?.options.flags).toEqual(['-emit-binary', '-max-diagnostic-width=80', '-O', '-g0'])
    expect(calls.bundle[0]?.env.NODE_ENV).toBe('production')
    expect(fake.maps.map((m) => m.id)).toEqual([manifest.id])
  })

  test('refuses a fingerprint no device or registered build has, as NitroUI does', async () => {
    const { code, error } = await run(await deployedApp(), ['publish', '--platform', 'ios'])
    expect(code).toBe(1)
    expect(error).toContain('no device has reported this framework id')
    expect(fake.posted).toHaveLength(0)
  })

  test('an unreadable list of registered builds stops a publish, and --force goes on with a note', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rowsStatus = 503
    const root = await deployedApp()
    const refused = await run(root, ['publish', '--platform', 'ios'])
    expect(refused.code).toBe(1)
    expect(refused.error).toContain('could not be read (')
    expect(refused.error).toContain(
      'so the Hermes bytecode versions of registered builds were not checked; try again, or pass --force',
    )
    expect(fake.posted).toHaveLength(0)
    const forced = await run(root, ['publish', '--platform', 'ios', '--force'])
    expect(forced.code).toBe(0)
    expect(forced.out.join('\n')).toContain(
      'the Hermes bytecode versions of registered builds were not checked (the console answered 503); publishing because',
    )
    expect(forced.out.join('\n')).not.toContain('https://')
    expect(forced.out.join('\n')).toContain('publishing because of --force')
    expect(fake.posted).toHaveLength(1)
  })

  test('an unreadable list of registered builds is read once and noted for each platform', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rowsStatus = 503
    const forced = await run(await deployedApp(), ['publish', '--platform', 'all', '--force'])
    expect(forced.code).toBe(0)
    const text = forced.out.join('\n')
    expect(text.split('bytecode versions of registered builds were not checked').length - 1).toBe(2)
    expect(text).toContain('note: ios: the Hermes bytecode versions')
    expect(text).toContain('note: android: the Hermes bytecode versions')
    expect(fake.reads.filter((read) => read === 'rows')).toHaveLength(1)
    expect(fake.reads.filter((read) => read === 'group')).toHaveLength(2)
  })

  test('a version devices reported that differs from hermesc warns, and the release is still published', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rows.push(binaryRow(RN_ID, { reportedBytecodeVersion: 99 }))
    const r = await run(await deployedApp(), ['publish', '--platform', 'ios'], fakeRnDeps({ bytecodeVersion: 96 }).deps)
    expect(r.code).toBe(0)
    expect(fake.posted).toHaveLength(1)
    const warning =
      "ios: warning: devices on build 1.0.0/1 (framework id cccccccc…) reported Hermes bytecode version 99 since 1 Dec, and this machine's hermesc writes version 96. Those devices will refuse this update. Publish with the hermes-compiler the store build used, or register the build with `torq binaries register`."
    expect(r.out).toContain(warning)
    expect(r.out.filter((l) => l.startsWith('  warning: devices on build 1.0.0/1'))).toHaveLength(1)
    const check = await run(await deployedApp(), ['publish', '--check', '--platform', 'ios', '--json'])
    expect(check.code).toBe(0)
    expect(JSON.parse(check.out.join('\n')).platforms[0].bytecodeWarnings).toEqual([
      { binaryVersion: '1.0.0/1', source: 'reported', version: 99, local: 96, since: '2026-12-01' },
    ])
  })

  test('a registered build refuses on its registered version and does not warn on the reported one', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rows.push(binaryRow(RN_ID, { bytecodeVersion: 96, reportedBytecodeVersion: 99 }))
    const r = await run(await deployedApp(), ['publish', '--platform', 'ios'], fakeRnDeps({ bytecodeVersion: 96 }).deps)
    expect(r.code).toBe(0)
    expect(r.out.join('\n')).not.toContain('warning: devices on build')
  })

  test('a console older than 0.7 is noted once for both platforms, and nothing is refused', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rows.push(binaryRow(RN_ID, { reportedBytecodeVersion: undefined }))
    const r = await run(await deployedApp(), ['publish', '--check', '--platform', 'all'])
    expect(r.code).toBe(0)
    const text = `${r.out.join('\n')}\n${r.error}`
    expect(text.split('the Hermes bytecode versions devices reported were not checked').length - 1).toBe(1)
    expect(text).toContain('(the console is older than 0.6.1; run `torq deploy`)')
  })

  test('--force does not go past a refused credential on the list of registered builds', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rowsStatus = 401
    const { code } = await run(await deployedApp(), ['publish', '--platform', 'ios', '--force'])
    expect(code).toBe(1)
    expect(fake.posted).toHaveLength(0)
  })

  test('publishes nothing for a bundle without __torqClient', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps } = fakeRnDeps({ bundleCode: 'console.log(1)' })
    const { code, error } = await run(await deployedApp(), ['publish', '--platform', 'ios'], deps)
    expect(code).toBe(1)
    expect(error).toContain("The bundle has no __torqClient: import 'react-native-torq' in the app's entry file")
    expect(fake.posted).toHaveLength(0)
  })

  test('publishes a bundle that does not render <TorqProvider>: only doctor reports it', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps } = fakeRnDeps({ bundleCode: "globalThis.__torqClient = {}\nconsole.log('app')\n" })
    const { code } = await run(await deployedApp(), ['publish', '--platform', 'ios'], deps)
    expect(code).toBe(0)
    expect(fake.posted).toHaveLength(1)
  })

  test('removes what the bundle command wrote when it is done', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps, calls } = fakeRnDeps()
    await run(await deployedApp(), ['publish', '--platform', 'ios'], deps)
    expect(existsSync(calls.bundle[0]?.tmp as string)).toBe(false)
  })
})

describe('doctor', () => {
  test('prints the fingerprint, hermesc, the bundle command, the client and the engine check, and exits 0', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const root = await deployedApp()
    const { code, out } = await run(root, ['doctor', '--platform', 'ios'])
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(out).toContain(`ios: fingerprint ${RN_ID}`)
    expect(out).toContain(`ios: engine ${ENGINE}`)
    expect(out).toContain('ios: 0 sources')
    expect(out).toContain('ios: hermesc /fake/hermesc (Hermes bytecode version 96)')
    expect(out).toContain('ios: bundle settings: template defaults')
    expect(text).toMatch(/ios: bundle command: node .*react-native\/scripts\/bundle\.js --platform ios --dev false/)
    expect(text).toContain('<tmp>/main.js')
    expect(out).toContain('ios: __torqClient: found')
    expect(out).toContain('ios: TorqProvider: rendered')
    expect(out).toContain(`ios: engine check: ok (react-native-torq names ${ENGINE})`)
    expect(fake.posted).toHaveLength(0)
  })

  test('a problem is printed and fails it: no __torqClient, an engine mismatch, no hermesc', async () => {
    const root = await deployedApp({ engine: 'expo-fingerprint@0.21.0+torq0' })
    const { deps } = fakeRnDeps({
      bundleCode: 'console.log(1)',
      findHermesc: () => {
        throw new Error('hermes-compiler has no hermesc for win32-x64.')
      },
    })
    const first = await run(root, ['doctor', '--platform', 'ios'], deps)
    expect(first.code).toBe(1)
    expect(first.out.join('\n')).toContain('ios: hermesc: hermes-compiler has no hermesc for win32-x64.')
    expect(first.out.join('\n')).toContain('ios: engine check: FAILED.')
    expect(first.error).toContain('2 problem(s) with this React Native setup; see above')
    const second = await run(await deployedApp(), ['doctor', '--platform', 'ios'], fakeRnDeps({ bundleCode: 'x' }).deps)
    expect(second.code).toBe(1)
    expect(second.out.join('\n')).toContain(
      "ios: __torqClient: NOT FOUND. Import 'react-native-torq' in the app's entry file.",
    )
  })

  test('an app that imports react-native-torq but never renders <TorqProvider> fails it', async () => {
    const { deps } = fakeRnDeps({ bundleCode: "globalThis.__torqClient = {}\nconsole.log('app')\n" })
    const { code, out, error } = await run(await deployedApp(), ['doctor', '--platform', 'ios'], deps)
    expect(code).toBe(1)
    const text = out.join('\n')
    expect(text).toContain('ios: __torqClient: found')
    expect(text).toContain(
      "ios: TorqProvider: NOT FOUND. Wrap the app's root component in <TorqProvider>; without it a Release build never checks for updates.",
    )
    expect(error).toContain('1 problem(s) with this React Native setup; see above')
  })

  test('refuses a project with another update system, word for word', async () => {
    const root = await deployedApp()
    await write(
      root,
      'package.json',
      JSON.stringify({ dependencies: { 'react-native': '0.89.0', 'expo-updates': '1.0.0' } }),
    )
    const { code, error, out } = await run(root, ['doctor'])
    expect(code).toBe(1)
    expect(error).toContain(
      'torq doctor: this project uses expo-updates. Remove it first: two update systems would both choose the bundle.',
    )
    expect(out).toEqual([])
  })

  describe('the bundle settings warning', () => {
    const WORDS = ['entryFile', 'ENTRY_FILE', 'bundleConfig', 'extraPackagerArgs', 'hermesFlags'] as const
    const FILES = [
      ['android/app/build.gradle', 'react { entryFile = file("index.js") }'],
      ['ios/App.xcodeproj/project.pbxproj', 'shellScript = "export WORD=1";'],
      ['ios/.xcode.env', 'export WORD=1'],
    ] as const

    for (const word of WORDS) {
      test(`${word} in a build file, with no bundle block in torq.json`, async () => {
        for (const [file, text] of FILES) {
          const root = await deployedApp()
          await mkdir(join(root, file, '..'), { recursive: true })
          await writeFile(join(root, file), text.replace('WORD', word).replace('entryFile', word))
          const { code, out } = await run(root, ['doctor', '--platform', 'android'])
          expect(code).toBe(0)
          expect(out.join('\n')).toContain(`warning: ${file} mentions ${word}, and torq.json has no "bundle" block.`)
        }
      })
    }

    test('no warning with a bundle block, or without the words', async () => {
      const withBlock = await deployedApp({ torq: { bundle: { android: { entryFile: 'index.js' } } } })
      await mkdir(join(withBlock, 'android/app'), { recursive: true })
      await writeFile(join(withBlock, 'android/app/build.gradle'), 'entryFile = "index.js"')
      expect((await run(withBlock, ['doctor', '--platform', 'android'])).out.join('\n')).not.toContain('mentions')
      const plain = await deployedApp()
      await mkdir(join(plain, 'android/app'), { recursive: true })
      await writeFile(join(plain, 'android/app/build.gradle'), 'apply plugin: "com.android.application"')
      expect((await run(plain, ['doctor', '--platform', 'android'])).out.join('\n')).not.toContain('mentions')
    })

    test("no warning for the words in comments, as the templates' build.gradle has them", async () => {
      const root = await deployedApp()
      await mkdir(join(root, 'android/app'), { recursive: true })
      await mkdir(join(root, 'ios'), { recursive: true })
      await writeFile(
        join(root, 'android/app/build.gradle'),
        [
          'react {',
          '    // entryFile = file("../js/MyApplication.android.js")',
          '    /* bundleConfig = file(../rn-cli.config.js)',
          '       extraPackagerArgs = [] */',
          '    //   hermesFlags = ["-O", "-output-source-map"]',
          '}',
        ].join('\n'),
      )
      await writeFile(
        join(root, 'ios/.xcode.env'),
        '# export ENTRY_FILE=index.js\nexport NODE_BINARY=$(command -v node)',
      )
      expect((await run(root, ['doctor', '--platform', 'android'])).out.join('\n')).not.toContain('mentions')
    })
  })

  test('the first import, the Podfile.lock and the setup checks', async () => {
    const root = await deployedApp()
    await writeFile(join(root, 'index.js'), "import './App'\nimport 'react-native-torq'\n")
    await mkdir(join(root, 'ios/App'), { recursive: true })
    await writeFile(join(root, 'ios/Podfile'), '')
    await writeFile(join(root, 'ios/App/AppDelegate.swift'), 'class A {}')
    const { out } = await run(root, ['doctor', '--platform', 'ios'])
    const text = out.join('\n')
    expect(text).toContain(
      "is not 'react-native-torq'. Headless error reports and the rejection tracker need it first.",
    )
    expect(text).toContain('warning: ios/Podfile.lock is not tracked.')
    expect(text).toContain('warning: no Swift file under ios/ calls Torq.bundleURL()')
    await writeFile(join(root, 'ios/App/AppDelegate.swift'), 'if let url = Torq.bundleURL() { return url }')
    await writeFile(join(root, 'index.js'), "// the entry\nimport 'react-native-torq'\nimport './App'\n")
    const again = (await run(root, ['doctor', '--platform', 'ios'])).out.join('\n')
    expect(again).not.toContain('Torq.bundleURL()')
    expect(again).not.toContain("is not 'react-native-torq'")
  })

  test('firstImport reads the first import past comments, and require', () => {
    expect(firstImport("/* a */\n// b\nimport 'react-native-torq'\nimport 'x'")).toBe('react-native-torq')
    expect(firstImport("import { a } from './a'\nimport 'react-native-torq'")).toBe('./a')
    expect(firstImport("require('react-native-torq')")).toBe('react-native-torq')
    expect(firstImport('const a = 1')).toBeNull()
  })
})

describe('signed answers in a React Native app', () => {
  const signed = () => fake.frameworks.push({ ...frameworkEntry(RN_ID), signedAnswers: true })

  test('the protocol check reads react-native-torq, not nitro-ui-torq', async () => {
    signed()
    const root = await deployedApp({ torq: { signedAnswers: true, minStatementSeq: 0 } })
    await Bun.write(
      join(root, 'node_modules/react-native-torq/package.json'),
      JSON.stringify({ name: 'react-native-torq', version: '0.4.0', torq: { fingerprintEngine: ENGINE, protocol: 1 } }),
    )
    const { out } = await run(root, ['doctor', '--platform', 'ios'])
    const text = out.join('\n')
    expect(text).toContain('the installed react-native-torq does not support protocol v2')
    expect(text).toContain('Upgrade react-native-torq to 0.5 or later')
    expect(text).not.toContain('nitro-ui-torq')
  })

  test('--force still refuses an old package when the rows read failed on an earlier platform', async () => {
    // Only Android's binaries have signed answers; iOS's rows read fails first and must not hide that.
    fake.platformFrameworks = {
      ios: [frameworkEntry(RN_ID)],
      android: [{ ...frameworkEntry(RN_ID), signedAnswers: true }],
    }
    fake.rowsStatus = 503
    const root = await deployedApp({ torq: { signedAnswers: true, minStatementSeq: 0 } })
    await Bun.write(
      join(root, 'node_modules/react-native-torq/package.json'),
      JSON.stringify({ name: 'react-native-torq', version: '0.4.0', torq: { fingerprintEngine: ENGINE, protocol: 1 } }),
    )
    const { code, error, out } = await run(root, ['publish', '--platform', 'all', '--force'])
    expect(code).toBe(1)
    expect([error, ...out].join('\n')).toContain('the installed react-native-torq does not support protocol v2')
    expect(fake.posted).toHaveLength(0)
  })

  test('a protocol 2 package raises no problem about the package', async () => {
    signed()
    const root = await deployedApp({ torq: { signedAnswers: true, minStatementSeq: 0 } })
    await Bun.write(
      join(root, 'node_modules/react-native-torq/package.json'),
      JSON.stringify({ name: 'react-native-torq', version: '0.5.0', torq: { fingerprintEngine: ENGINE, protocol: 2 } }),
    )
    const { out } = await run(root, ['doctor', '--platform', 'ios'])
    const text = out.join('\n')
    expect(text).not.toContain('does not support protocol v2: an update')
    expect(text).not.toContain('nitro-ui-torq')
  })
})

describe('a statement older than the one torq.json last signed, in a React Native app', () => {
  /** The fake console, with the health and statement routes of a protocol v2 server that holds `seq`. */
  async function runAgainstStatement(root: string, argv: string[], seq: number) {
    const cloud = newCloud()
    const key = await makeServerKey()
    cloud.device.set('TORQ_SERVER_KEY_A', key.secret)
    cloud.device.set('TORQ_SERVER_KEY_CURRENT', 'A')
    cloud.statements.set('rn-app', {
      appId: 'rn-app',
      seq,
      keyId: key.keyId,
      statement: '{}',
      signature: 'x',
      uploadedAt: 'then',
    })
    const answer = cloudFetch(cloud)
    const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: ADMIN_TOKEN })
    ctx.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname
      return path === '/v1/health' || path.startsWith('/v1/admin/server-statements')
        ? answer(input, init)
        : fetch(input, init)
    }) as typeof fetch
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const code = await runCli(argv, ctx, { ...realCliDeps, rnBuild: fakeRnDeps().deps })
      return { code, out: lines.join('\n'), error: errors.mock.calls.flat().join('\n') }
    } finally {
      errors.mockRestore()
    }
  }

  const message =
    /The server's statement for rn-app \(seq 5\) is older than the one this checkout last signed \(seq 9\)/
  const app = () => deployedApp({ torq: { signedAnswers: true, minStatementSeq: 9 } })

  test('publish refuses before any upload, even with --force', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { code, error } = await runAgainstStatement(await app(), ['publish', '--platform', 'ios', '--force'], 5)
    expect(code).toBe(1)
    expect(error).toMatch(message)
    expect(fake.posted).toHaveLength(0)
  })

  test('doctor lists it, and an equal seq lists nothing', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const behind = await runAgainstStatement(await app(), ['doctor', '--platform', 'ios'], 5)
    expect(behind.code).toBe(1)
    expect(behind.out).toMatch(message)
    const level = await runAgainstStatement(await app(), ['doctor', '--platform', 'ios'], 9)
    expect(level.out).not.toContain('older than the one this checkout last signed')
  })

  test('publish --check lists it', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { code, out, error } = await runAgainstStatement(await app(), ['publish', '--check', '--platform', 'ios'], 5)
    expect(code).not.toBe(0)
    expect(out + error).toMatch(message)
  })
})

/** The fixture repositories hold real React Native and Expo packages, so these run the real fingerprint. */
describe('doctor on a project the fingerprint reads', () => {
  const realFingerprint = () => ({ ...fakeRnDeps().deps, fingerprint: realRnBuildDeps.fingerprint })

  test('prints the fingerprint, the engine and the source count for each platform, and exits 0', async () => {
    const app = makeRepo('expo-59-cng')
    const { code, out } = await run(app, ['doctor'], realFingerprint())
    expect(code).toBe(0)
    const ios = out.find((line) => line.startsWith('ios: fingerprint '))
    const android = out.find((line) => line.startsWith('android: fingerprint '))
    expect(ios).toMatch(/^ios: fingerprint [0-9a-f]{64}$/)
    expect(android).toMatch(/^android: fingerprint [0-9a-f]{64}$/)
    expect(ios?.slice(-64)).not.toBe(android?.slice(-64))
    expect(out.filter((line) => /^(ios|android): engine [^c]/.test(line))).toEqual([
      `ios: engine ${ENGINE}`,
      `android: engine ${ENGINE}`,
    ])
    expect(out.filter((line) => /^(ios|android): \d+ sources$/.test(line))).toHaveLength(2)
    // An Expo app that does not list the plugin is told.
    expect(out.join('\n')).toContain('warning: "react-native-torq" is not in the Expo config\'s plugins')
  })

  test('--platform limits it to one platform', async () => {
    const app = makeRepo('expo-59-cng')
    const { code, out } = await run(app, ['doctor', '--platform', 'android'], realFingerprint())
    expect(code).toBe(0)
    expect(out.filter((line) => line.startsWith('ios:'))).toEqual([])
    expect(out.filter((line) => line.startsWith('android:')).length).toBeGreaterThanOrEqual(3)
  })

  test('the plugin in the Expo config clears the setup warning', async () => {
    const app = makeRepo('expo-59-cng')
    const config = JSON.parse(await Bun.file(join(app, 'app.json')).text()) as { expo: Record<string, unknown> }
    config.expo.plugins = ['react-native-torq']
    write(app, 'app.json', JSON.stringify(config))
    // Expo resolves a plugin it is told of, so the package has to be there.
    write(
      app,
      'node_modules/react-native-torq/package.json',
      JSON.stringify({ name: 'react-native-torq', main: 'app.plugin.js', torq: { fingerprintEngine: ENGINE } }),
    )
    write(app, 'node_modules/react-native-torq/app.plugin.js', 'module.exports = (config) => config')
    const { code, out } = await run(app, ['doctor', '--platform', 'ios'], realFingerprint())
    expect(code).toBe(0)
    expect(out.join('\n')).not.toContain('is not in the Expo config')
    expect(out.join('\n')).not.toContain('could not be read')
  })

  test('works from a folder inside the app and reads nativeSalt from torq.json', async () => {
    const app = makeRepo('expo-59-cng')
    const idOf = async () => {
      const { code, out } = await run(join(app, 'src'), ['doctor', '--platform', 'ios'], realFingerprint())
      expect(code).toBe(0)
      return out.find((line) => line.startsWith('ios: fingerprint '))
    }
    write(app, 'src/x.js', '')
    const plain = await idOf()
    write(
      app,
      'torq.json',
      JSON.stringify({ appId: 'x', channel: 'production', server: null, workerName: 'w', nativeSalt: 'one' }),
    )
    const salted = await idOf()
    expect(salted).not.toBe(plain)
    write(
      app,
      'torq.json',
      JSON.stringify({ appId: 'x', channel: 'production', server: null, workerName: 'w', nativeSalt: 'two' }),
    )
    expect(await idOf()).not.toBe(salted)
  })

  test('names the platform and the fix when the fingerprint cannot see native packages', async () => {
    const app = makeRepo('bare-089', { autolinking: null })
    const { code, error, out } = await run(app, ['doctor', '--platform', 'ios'], realFingerprint())
    expect(code).toBe(1)
    expect(error).toMatch(/ios: the fingerprint has no .*npx react-native config/)
    expect(out).toEqual(['Building ios'])
  })

  test('the Podfile.lock warning for a bare app whose lock file git does not track', async () => {
    const app = makeRepo('bare-089')
    const before = await run(app, ['doctor', '--platform', 'ios'], realFingerprint())
    expect(before.out.join('\n')).toContain('warning: ios/Podfile.lock is not tracked.')
    write(app, 'ios/Podfile.lock', 'PODS: []\n')
    expect((await run(app, ['doctor', '--platform', 'ios'], realFingerprint())).out.join('\n')).toContain(
      'warning: ios/Podfile.lock is not tracked.',
    )
    git(app, 'add', 'ios/Podfile.lock')
    const after = await run(app, ['doctor', '--platform', 'ios'], realFingerprint())
    expect(after.out.join('\n')).not.toContain('Podfile.lock is not tracked')
  })
})

/** A bundle step that writes `files` (path to text) into the folder the command is given, as Metro does. */
function bundleWith(files: Record<string, string>, code?: string) {
  return fakeRnDeps({
    ...(code === undefined ? {} : { bundleCode: code }),
    bundle: async (command) => {
      const assetsDir = join(command.tmp, 'assets')
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(assetsDir, path, '..'), { recursive: true })
        await writeFile(join(assetsDir, path), text)
      }
      return {
        code:
          code ??
          `globalThis.__torqClient = {}\nglobalThis.__torqAssets = 1\n${RENDERS_PROVIDER_CODE}console.log('app')\n`,
        map: '{"version":3,"sources":[],"names":[],"mappings":""}',
        assetsDir,
      }
    },
  })
}

const FILES = { 'assets/src/b.png': 'bee', 'assets/src/a.png': 'ay', 'drawable-mdpi/c.png': 'sea' }

describe('assets', () => {
  test('lists the files, stores the list before the release, and signs its hash into the manifest', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps } = bundleWith(FILES)
    const { code, out } = await run(await deployedApp(), ['publish', '--platform', 'ios'], deps)
    expect(code).toBe(0)
    expect(fake.lists).toHaveLength(1)
    const [list] = fake.lists as [(typeof fake.lists)[number]]
    const parsed = JSON.parse(list.text) as { v: number; files: { key: string; from: string; size: number }[] }
    expect(parsed.files.map((f) => f.key)).toEqual(['assets/src/a.png', 'assets/src/b.png', 'drawable-mdpi/c.png'])
    expect(parsed.files.every((f) => f.from === 'update')).toBe(true)
    expect(parsed.files.map((f) => f.size)).toEqual([2, 3, 3])
    const manifest = parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest)
    expect(manifest.assets).toEqual({ sha256: list.sha256, size: new TextEncoder().encode(list.text).byteLength })
    expect(await sha256Hex(new TextEncoder().encode(list.text))).toBe(list.sha256)
    expect(fake.missingAsked).toHaveLength(1)
    expect(fake.missingAsked[0]).toContain(list.sha256)
    // The files, then the list, then the release.
    expect(fake.events.map((e) => e.split(' ')[0])).toEqual(['file', 'file', 'file', 'list', 'release'])
    expect(out).toContain('ios: Assets: 3 files, 8 B. Uploaded 3 files (8 B) and the list.')
  })

  test('no files: no assets in the manifest, no asset request, and an old server is fine', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.schema = 16
    const { code } = await run(await deployedApp(), ['publish', '--platform', 'ios'])
    expect(code).toBe(0)
    expect(parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest)).not.toHaveProperty('assets')
    expect(fake.missingAsked).toEqual([])
    expect(fake.lists).toEqual([])
  })

  test('an old server stops the publish before any upload', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.schema = 16
    const { code, error } = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
    expect(code).toBe(1)
    expect(error).toContain('This server is too old for update assets. Run `torq deploy`')
    expect(fake.lists).toEqual([])
    expect(fake.maps).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('a key the rule refuses names the file and exits 1, with nothing uploaded', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps } = bundleWith({ 'assets/src/b c.png': 'x' })
    const { code, error } = await run(await deployedApp(), ['publish', '--platform', 'ios'], deps)
    expect(code).toBe(1)
    expect(error).toContain('ios: the asset assets/src/b c.png cannot be listed: it uses a character other than')
    expect(fake.lists).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('more than 10,000 files exit 1', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const files: Record<string, string> = {}
    for (let i = 0; i < 10_001; i++) files[`assets/f${i}.png`] = 'x'
    const { code, error } = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(files).deps)
    expect(code).toBe(1)
    expect(error).toContain('This release lists 10001 asset files; the limit is 10000.')
    expect(fake.posted).toEqual([])
  }, 60_000)

  test('no console in torq.json exits 1', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.rows.push(binaryRow(RN_ID))
    const root = await deployedApp({ torq: { console: null } })
    const { code, error } = await run(root, ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
    expect(code).toBe(1)
    expect(error).toContain('torq.json has no console, which stores the asset list.')
    expect(fake.posted).toEqual([])
  })

  test('--dry-run uploads nothing and prints the asset line', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { code, out } = await run(
      await deployedApp(),
      ['publish', '--dry-run', '--platform', 'ios'],
      bundleWith(FILES).deps,
    )
    expect(code).toBe(0)
    expect(out).toContain('ios: assets: 3 files, 8 B; 3 ship in the update (8 B)')
    expect(out).toContain('server: takes update assets (schema 17)')
    expect(fake.lists).toEqual([])
    expect(fake.missingAsked).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('a 400 naming assets, and a 404 from the missing route, each say the server is being updated', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.oldParser = true
    const first = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
    expect(first.code).toBe(1)
    expect(first.error).toContain('the server is being updated; try again')
    fake.oldParser = false
    fake.assetStatuses.push(404)
    const second = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
    expect(second.code).toBe(1)
    expect(second.error).toContain('the server is being updated; try again')
    expect(fake.posted).toEqual([])
  })

  test('the list upload retries a 503 twice, through retryUpload', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const before = [...UPLOAD_WAIT.delaysMs]
    UPLOAD_WAIT.delaysMs = [0, 0]
    try {
      // `missing` answers, the three files are stored, then the list PUT fails twice and the third try stores it.
      fake.assetStatuses.push(200, 200, 200, 200, 503, 503)
      const { code } = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
      expect(code).toBe(0)
      expect(fake.lists).toHaveLength(3)
      expect(fake.posted).toHaveLength(1)
      fake.lists.length = 0
      fake.posted.length = 0
      fake.stored.clear()
      fake.assetStatuses.push(200, 200, 200, 200, 503, 503, 503)
      const failed = await run(await deployedApp(), ['publish', '--platform', 'ios'], bundleWith(FILES).deps)
      expect(failed.code).toBe(1)
      expect(fake.lists).toHaveLength(3)
      expect(fake.posted).toEqual([])
    } finally {
      UPLOAD_WAIT.delaysMs = before
    }
  })

  test('doctor: the Gradle line, RCTUseAssetCatalog, other transformers and the server schema', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    fake.schema = 16
    const root = await deployedApp()
    await mkdir(join(root, 'android/app'), { recursive: true })
    await writeFile(join(root, 'android/app/build.gradle'), 'apply plugin: "com.facebook.react"\n')
    await mkdir(join(root, 'ios/App'), { recursive: true })
    await writeFile(join(root, 'ios/App/Info.plist'), '<dict><key>RCTUseAssetCatalog</key>\n<true/></dict>')
    const code = `${'globalThis.__torqClient = {}'}\nglobalThis.__torqAssets = 1\nx.addCustomSourceTransformer(a)\ny.addCustomSourceTransformer(b)\n`
    const { out } = await run(root, ['doctor'], bundleWith(FILES, code).deps)
    const text = out.join('\n')
    expect(text).toContain('warning: android/app/build.gradle does not apply react-native-torq')
    expect(text).toContain('ios: note: RCTUseAssetCatalog is on')
    // A build that cannot tell which files it holds downloads them; it does not refuse the release.
    expect(text).toContain('downloads every other file once')
    expect(text).toContain('downloads every listed png, jpg and jpeg image once')
    expect(text).toContain('refuses any release that lists a file over 25 MiB')
    expect(text).toContain('refuses a release that lists one over 25 MiB, which it cannot confirm')
    expect(text).not.toContain('refuses every release')
    expect(text).not.toContain('refuses a release that lists files')
    expect(text).toContain('ios: warning: the bundle calls setCustomSourceTransformer or addCustomSourceTransformer')
    expect(text).toContain('problem: server: schema 16 is too old for update assets (needs 17)')
    const fixed = fakeRnDeps()
    await writeFile(join(root, 'android/app/build.gradle'), 'apply from: "x/torq-assets.gradle"\n')
    fake.schema = 17
    const again = (await run(root, ['doctor', '--platform', 'android'], fixed.deps)).out.join('\n')
    expect(again).not.toContain('torq-assets.gradle')
    expect(again).toContain('server: takes update assets (schema 17)')
  })
})
