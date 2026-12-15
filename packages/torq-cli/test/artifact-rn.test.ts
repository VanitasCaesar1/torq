import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex, type RegisterBinaryRequest } from 'torq-protocol'
import { ENGINE, type Source } from 'torq-rn-fingerprint'
import { readArtifact } from '../src/artifact/read'
import type { BuildDeps } from '../src/bundle/build'
import type { RnBuildDeps } from '../src/bundle/rn/build'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import {
  writeRnAab,
  writeRnApk,
  writeRnApp,
  writeRnIpa,
  rnHermes,
  rnResource,
  type RnOptions,
} from './fixtures/artifacts/make-fixtures'
import { makeContext } from './helpers'
import { fakeRnDeps, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'

const ADMIN = 'admin-token-value-1234567890'
const SOURCES: Source[] = [
  { type: 'dir', id: 'ios', hash: '1'.repeat(64) },
  { type: 'package', id: 'node_modules/react-native/package.json', hash: '2'.repeat(64) },
]

let work: string
let counter = 0
let server: ReturnType<typeof Bun.serve>
let posts: RegisterBinaryRequest[] = []

const dir = async () => {
  const path = join(work, String(counter++))
  await mkdir(path, { recursive: true })
  return path
}

const refused = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected a refusal')
}

/** An Info.plist whose Torq block names the app `rn-app`. */
async function plist(): Promise<Uint8Array> {
  const text = await Bun.file(join(import.meta.dir, 'fixtures/artifacts/Info.xml.plist')).text()
  return new TextEncoder().encode(
    text.replace('<string>dev.example.app</string>\n\t\t<key>Channel', '<string>rn-app</string>\n\t\t<key>Channel'),
  )
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'torq-artifact-rn-'))
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 17 })
      if (url.pathname === '/v1/dash/binaries' && request.method === 'POST') {
        posts.push((await request.json()) as RegisterBinaryRequest)
        return Response.json({ binary: {}, minSeq: 7, alreadyRegistered: false, sameVersion: [] }, { status: 201 })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
})
afterAll(async () => {
  await server.stop(true)
  await rm(work, { recursive: true, force: true })
})
beforeEach(() => {
  posts = []
})

describe('readArtifact for React Native builds', () => {
  test('an .ipa with and without use_frameworks!, an .app, an .apk and an .aab read the same identity', async () => {
    const builds = {
      ipa: await writeRnIpa(await dir()),
      framework: await writeRnIpa(await dir(), { frameworks: true }),
      app: await writeRnApp(await dir()),
      appFramework: await writeRnApp(await dir(), { frameworks: true }),
    }
    for (const [label, path] of Object.entries(builds)) {
      const info = await readArtifact(path)
      expect(info.framework, label).toBe('react-native')
      expect(info.platform, label).toBe('ios')
      expect(info.frameworkId, label).toBe(RN_ID)
      expect(info.engine, label).toBe(ENGINE)
      expect(info.sources, label).toEqual(SOURCES)
      expect(info.bytecodeVersion, label).toBe(96)
      expect(info.bundle, label).toEqual(rnHermes())
      expect(info.bundleSha256, label).toBe(await sha256Hex(rnHermes()))
    }
    for (const path of [await writeRnApk(await dir()), await writeRnAab(await dir())]) {
      const info = await readArtifact(path)
      expect(info.framework, path).toBe('react-native')
      expect(info.platform, path).toBe('android')
      expect(info.frameworkId, path).toBe(RN_ID)
      expect(info.sources?.[0]?.id, path).toBe('android')
      expect(info.bytecodeVersion, path).toBe(96)
    }
  })

  test("copies of the resource in an App Clip or an extension are not the build's own", async () => {
    for (const extra of ['AppClips/Clip.app', 'PlugIns/Share.appex']) {
      const info = await readArtifact(await writeRnIpa(await dir(), { extra }))
      expect(info.frameworkId, extra).toBe(RN_ID)
    }
  })

  test('a debuggable Android build is refused, as Torq is off in it', async () => {
    for (const write of [writeRnApk, writeRnAab]) {
      const message = await refused(readArtifact(await write(await dir(), { manifest: 'debuggable' })))
      expect(message).toContain('debuggable build')
      expect(message).toContain('Release')
    }
  })

  test('a debuggable value that is a resource reference is refused, as Torq cannot tell', async () => {
    for (const write of [writeRnApk, writeRnAab]) {
      const message = await refused(readArtifact(await write(await dir(), { manifest: 'debuggable-reference' })))
      expect(message).toContain('cannot read')
    }
  })

  test('a build without the resource is a NitroUI build, and a React Native checkout is told', async () => {
    const path = await writeRnIpa(await dir(), { resource: null })
    expect(await refused(readArtifact(path, undefined, 'react-native'))).toContain('has no torq-binary.json')
  })

  test.each<[string, () => Promise<RnOptions>, string]>([
    ['a bundle that is text', async () => ({ bundle: new TextEncoder().encode('var a = 1') }), 'not Hermes bytecode'],
    ['no bundle', async () => ({ bundle: null }), 'no embedded bundle (main.jsbundle)'],
    ['a resource that is not JSON', async () => ({ resource: new TextEncoder().encode('{') }), 'it is not JSON'],
    ['v 2', async () => ({ resource: await rnResource('ios', { v: 2 }) }), 'v is not 1'],
    [
      'another framework',
      async () => ({ resource: await rnResource('ios', { framework: 'nitro-ui' }) }),
      'framework is not "react-native"',
    ],
    [
      'a short framework id',
      async () => ({ resource: await rnResource('ios', { frameworkId: 'abc' }) }),
      'frameworkId is not 64 hex',
    ],
    [
      'a bad engine',
      async () => ({ resource: await rnResource('ios', { engine: 'expo-fingerprint@0.22.0' }) }),
      'engine is not',
    ],
    [
      'sources that are not a list',
      async () => ({ resource: await rnResource('ios', { sources: {} }) }),
      'sources is not a list',
    ],
    [
      'a source without a hash',
      async () => ({ resource: await rnResource('ios', { sources: [{ type: 'dir', id: 'ios' }] }) }),
      'a source is not {type, id, hash}',
    ],
    [
      'the other platform',
      async () => ({ resource: await rnResource('android') }),
      'is for android, but this build is for ios',
    ],
    ['two resources', async () => ({ both: true }), 'holds 2 torq-binary.json files'],
  ])('refuses %s', async (_label, options, message) => {
    expect(await refused(readArtifact(await writeRnIpa(await dir(), await options())))).toContain(message)
  })
})

describe('torq binaries register for React Native builds', () => {
  const nitroDeps: BuildDeps = {
    resolve: async () => {
      throw new Error('NitroUI was looked for in a React Native app')
    },
    split: async () => ({ app: '', fonts: [] }),
    compile: async () => ({ bytecode: new Uint8Array() as Uint8Array<ArrayBuffer> }),
  }

  async function checkout(): Promise<string> {
    const root = await makeRnApp({ appId: 'rn-app', console: `http://localhost:${server.port}` })
    await installTorqPackage(root)
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
    return root
  }

  async function build(): Promise<string> {
    return writeRnIpa(await dir(), { plist: await plist() })
  }

  async function run(root: string, argv: string[], rn: RnBuildDeps) {
    const { ctx, lines } = makeContext(root, {})
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    const deps: CliDeps = { ...realCliDeps, build: nitroDeps, rnBuild: rn }
    try {
      const code = await runCli(argv, ctx, deps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  /** A build in another folder: the same JavaScript, and another input path recorded in the bytecode. */
  const rebuilt = () => rnHermes({ tail: '/Volumes/other/DerivedData/main.jsbundle' }) as Uint8Array<ArrayBuffer>
  const same = (compile: () => Uint8Array<ArrayBuffer> = rebuilt) => {
    const fake = fakeRnDeps({ fingerprint: async () => ({ frameworkId: RN_ID, engine: ENGINE, sources: SOURCES }) })
    const record = fake.deps.compile
    fake.deps.compile = async (hermesc, code, options) => ({
      ...(await record(hermesc, code, options)),
      bytecode: compile(),
    })
    return fake
  }

  test('registers a build whose fingerprint and bundle equal the checkout, without looking for NitroUI', async () => {
    const root = await checkout()
    const { deps, calls } = same()
    const result = await run(root, ['binaries', 'register', await build()], deps)
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('proved: fingerprint and bundle source equal this checkout')
    expect(posts).toEqual([
      {
        appId: 'rn-app',
        platform: 'ios',
        frameworkId: RN_ID,
        binaryVersion: '2.4.0/45',
        framework: 'react-native',
        engine: ENGINE,
        bytecodeVersion: 96,
        bundleSha256: await sha256Hex(rnHermes()),
        signedAnswers: true,
        channel: 'production',
        commit: null,
      },
    ])
    // The store build's bundle: no banner, React Native's flags without -g0.
    expect(calls.compile).toHaveLength(1)
    expect(calls.compile[0]?.code).not.toContain('__torqUpdateId')
    expect(calls.compile[0]?.options.flags).toEqual(['-emit-binary', '-max-diagnostic-width=80', '-O'])
  })

  test('a fingerprint difference exits 1 and names the sources that differ', async () => {
    const changed: Source[] = [
      { type: 'dir', id: 'ios', hash: '9'.repeat(64) },
      { type: 'package', id: 'node_modules/react-native/package.json', hash: '2'.repeat(64) },
      { type: 'package', id: 'node_modules/react-native-extra/package.json', hash: '3'.repeat(64) },
    ]
    const { deps, calls } = fakeRnDeps({
      fingerprint: async () => ({ frameworkId: 'd'.repeat(64), engine: ENGINE, sources: changed }),
    })
    const result = await run(await checkout(), ['binaries', 'register', await build(), '--dry-run'], deps)
    expect(result.code).toBe(1)
    expect(result.err).toContain('updates published from this checkout will not reach this build')
    expect(result.err).toContain('changed:               ios (dir)')
    expect(result.err).toContain('only in this checkout: node_modules/react-native-extra/package.json (package)')
    expect(calls.bundle).toEqual([])
    expect(posts).toEqual([])
  })

  test('a rebuild that differs from the embedded bundle only in its recorded path passes', async () => {
    const { deps } = same()
    expect(rebuilt()).not.toEqual(rnHermes())
    const result = await run(await checkout(), ['binaries', 'register', await build()], deps)
    expect(result.code, result.err).toBe(0)
    expect(posts).toHaveLength(1)
  })

  test('another source hash exits 1, prints both hashes and sends nothing', async () => {
    const { deps } = same(() => rnHermes({ hash: 0x22 }) as Uint8Array<ArrayBuffer>)
    const result = await run(await checkout(), ['binaries', 'register', await build()], deps)
    expect(result.code).toBe(1)
    expect(result.err).toContain('embedded bundle was not built from this checkout')
    expect(result.err).toContain(`embedded bundle source hash: ${'11'.repeat(20)}`)
    expect(result.err).toContain(`this checkout's build:       ${'22'.repeat(20)}`)
    expect(result.err).toContain('Likely causes')
    expect(posts).toEqual([])
  })

  test('another bytecode version exits 1', async () => {
    const { deps } = fakeRnDeps({
      fingerprint: async () => ({ frameworkId: RN_ID, engine: ENGINE, sources: SOURCES }),
      bytecodeVersion: 99,
      compile: async () => ({ bytecode: rnHermes({ version: 99 }) as Uint8Array<ArrayBuffer> }),
    })
    const result = await run(await checkout(), ['binaries', 'register', await build()], deps)
    expect(result.code).toBe(1)
    expect(result.err).toContain('embedded bytecode version: 96')
    expect(result.err).toContain("this checkout's build:     99")
    expect(posts).toEqual([])
  })

  test('--skip-bundle-parity skips the bundle check only', async () => {
    const differing = fakeRnDeps({
      fingerprint: async () => ({ frameworkId: RN_ID, engine: ENGINE, sources: SOURCES }),
      compile: async () => ({ bytecode: rnHermes({ hash: 0x33 }) as Uint8Array<ArrayBuffer> }),
    })
    const root = await checkout()
    const skipped = await run(root, ['binaries', 'register', await build(), '--skip-bundle-parity'], differing.deps)
    expect(skipped.code, skipped.err).toBe(0)
    expect(skipped.out).toContain('warning: the bundle parity check was skipped')
    expect(differing.calls.bundle).toEqual([])
    expect(posts).toHaveLength(1)

    const wrong = fakeRnDeps({
      fingerprint: async () => ({ frameworkId: 'd'.repeat(64), engine: ENGINE, sources: [] }),
    })
    const refusedToo = await run(root, ['binaries', 'register', await build(), '--skip-bundle-parity'], wrong.deps)
    expect(refusedToo.code).toBe(1)
    expect(refusedToo.err).toContain('will not reach this build')
  })

  test('a React Native checkout refuses a build without the resource', async () => {
    const path = await writeRnIpa(await dir(), { plist: await plist(), resource: null })
    const result = await run(await checkout(), ['binaries', 'register', path], same().deps)
    expect(result.code).toBe(1)
    expect(result.err).toContain('has no torq-binary.json')
  })

  test('a NitroUI checkout refuses a React Native build, and the flag is for React Native only', async () => {
    const root = await makeRnApp({ appId: 'rn-app', framework: 'nitro-ui', console: `http://localhost:${server.port}` })
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'nitro-app', dependencies: {} }))
    const nitro: BuildDeps = {
      ...nitroDeps,
      resolve: async () => ({ cliDir: '/c', bundlerDir: '/b', hermesDir: '/h', cliVersion: '0.3.0' }),
    }
    const { ctx } = makeContext(root, {})
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(['binaries', 'register', await build(), '--dry-run'], ctx, {
        ...realCliDeps,
        build: nitro,
      })
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('this is a React Native build, but this checkout is a NitroUI app')
      const flag = await runCli(['binaries', 'register', await build(), '--skip-bundle-parity'], ctx, {
        ...realCliDeps,
        build: nitro,
      })
      expect(flag).toBe(1)
      expect(errors.join('\n')).toContain('--skip-bundle-parity applies to React Native builds only')
    } finally {
      spy.mockRestore()
    }
  })
})
