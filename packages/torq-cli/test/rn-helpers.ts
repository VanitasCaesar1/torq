// Fakes for the React Native publish path: the steps that touch Metro, hermesc and the fingerprint library, and a small
// app folder that needs none of them.
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ENGINE } from 'torq-rn-fingerprint'
import type { RnBuildDeps } from '../src/bundle/rn/build'
import type { RnBundleCommand } from '../src/bundle/rn/bundle'

export const RN_ID = 'c'.repeat(64)

/** A Hermes file's first bytes, with `version`, then `extra`. */
export function hermesBytes(version = 96, extra = [1, 2, 3]): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, version, 0, 0, 0, ...extra])
}

/** Metro's map for a two-line bundle: line 1 maps to `App.js` line 1, line 2 to `App.js` line 2. */
export const METRO_MAP = JSON.stringify({
  version: 3,
  sources: ['App.js'],
  names: [],
  mappings: 'AAAA;AACA',
  sourcesContent: ['one\ntwo\n'],
})

/** hermesc's map for the same bundle after a one-line banner: bytecode (line 1, column 0) is `main.js` line 2. */
export const HERMES_MAP = JSON.stringify({
  version: 3,
  sources: ['main.js'],
  names: [],
  mappings: 'AACA',
  x_hermes_function_offsets: { '0': [0] },
})

export const BUNDLE_WITH_CLIENT = "globalThis.__torqClient = {}\nconsole.log('app')\n"

export interface RnCalls {
  fingerprint: { root: string; platform: string; salt?: string }[]
  bundle: RnBundleCommand[]
  compile: { hermesc: string; code: string; options: { sourceMap: boolean; flags?: readonly string[] } }[]
}

export interface FakeRn {
  deps: RnBuildDeps
  calls: RnCalls
}

/** `RnBuildDeps` with every step faked. Each takes an override. */
export function fakeRnDeps(
  options: Omit<Partial<RnBuildDeps>, 'bytecodeVersion'> & {
    bundleCode?: string
    bytecodeVersion?: number
    produced?: number
  } = {},
): FakeRn {
  const { bundleCode, produced, bytecodeVersion, ...overrides } = options
  const calls: RnCalls = { fingerprint: [], bundle: [], compile: [] }
  const version = typeof bytecodeVersion === 'number' ? bytecodeVersion : 96
  const deps: RnBuildDeps = {
    fingerprint: async (input) => {
      calls.fingerprint.push(input)
      return { frameworkId: RN_ID, engine: ENGINE, sources: [] }
    },
    findHermesc: () => '/fake/hermesc',
    bytecodeVersion: async () => version,
    entry: async ({ root }) => join(root, 'index.js'),
    bundle: async (command) => {
      calls.bundle.push(command)
      return { code: bundleCode ?? BUNDLE_WITH_CLIENT, map: METRO_MAP, assetsDir: join(command.tmp, 'assets') }
    },
    compile: async (hermesc, code, options) => {
      calls.compile.push({ hermesc, code, options })
      return { bytecode: hermesBytes(produced ?? version), ...(options.sourceMap ? { map: HERMES_MAP } : {}) }
    },
    ...overrides,
  }
  return { deps, calls }
}

/** A React Native app folder: `package.json`, `torq.json` and an entry file that imports the package first. */
export async function makeRnApp(
  torq: Record<string, unknown> | null = {},
  options: { expo?: boolean; packageJson?: Record<string, unknown> } = {},
): Promise<string> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'torq-rn-app-')))
  const dependencies = { 'react-native': '0.89.0', ...(options.expo ? { expo: '~59.0.0' } : {}) }
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'rn-app', dependencies, ...options.packageJson }))
  await writeFile(join(root, 'index.js'), "import 'react-native-torq'\nimport './App'\n")
  // The bundle command's script is found here; the fakes never run it.
  await mkdir(join(root, 'node_modules/react-native'), { recursive: true })
  await writeFile(join(root, 'node_modules/react-native/package.json'), '{"name":"react-native","version":"0.89.0"}')
  if (torq !== null) {
    await writeFile(
      join(root, 'torq.json'),
      JSON.stringify({
        appId: 'rn-app',
        channel: 'production',
        server: null,
        workerName: 'torq',
        framework: 'react-native',
        ...torq,
      }),
    )
  }
  return root
}

/** Installs a stub `react-native-torq` that names `engine`. */
export async function installTorqPackage(root: string, engine: string | null = ENGINE): Promise<void> {
  const dir = join(root, 'node_modules/react-native-torq')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'react-native-torq',
      version: '0.5.0',
      ...(engine === null ? {} : { torq: { fingerprintEngine: engine } }),
    }),
  )
}

export interface FakeConsole {
  url: string
  /** The `frameworks` the grouped read answers. */
  frameworks: Record<string, unknown>[]
  /** The `binaries` the plain read answers. */
  rows: Record<string, unknown>[]
  /** What was asked of `/v1/dash/binaries`, in order: `group` and `framework`. */
  reads: string[]
  posted: { manifest: string; signature: string; bundle: Uint8Array; rolloutPercent: string }[]
  maps: { id: string; body: Uint8Array<ArrayBuffer> }[]
  stop(): void
}

export const ADMIN_TOKEN = 'secret'

/** A server and console in one: just the routes a publish and a check touch. */
export function startFakeConsole(): FakeConsole {
  const state: FakeConsole = {
    url: '',
    frameworks: [],
    rows: [],
    reads: [],
    posted: [],
    maps: [],
    stop: () => {},
  }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 16 })
      if (request.headers.get('authorization') !== `Bearer ${ADMIN_TOKEN}`)
        return Response.json({ error: 'unauthorized', message: 'no' }, { status: 401 })
      if (url.pathname === '/v1/admin/experiments') return Response.json({ experiments: [] })
      if (url.pathname === '/v1/dash/binaries') {
        const grouped = url.searchParams.get('group') === 'framework'
        state.reads.push(grouped ? 'group' : 'rows')
        return Response.json(grouped ? { frameworks: state.frameworks } : { binaries: state.rows })
      }
      const map = /^\/v1\/dash\/releases\/([^/]+)\/source-map$/.exec(url.pathname)
      if (map && request.method === 'PUT') {
        state.maps.push({ id: map[1] as string, body: new Uint8Array(await request.arrayBuffer()) })
        return Response.json({
          sourceMap: { bytes: 1, sha256: url.searchParams.get('sha256'), uploadedAt: 'x', uploadedBy: 'a' },
        })
      }
      if (url.pathname === '/v1/admin/releases' && request.method === 'POST') {
        const form = await request.formData()
        state.posted.push({
          manifest: form.get('manifest') as string,
          signature: form.get('signature') as string,
          bundle: new Uint8Array(await (form.get('bundle') as File).arrayBuffer()),
          rolloutPercent: form.get('rolloutPercent') as string,
        })
        return Response.json({ release: { label: state.posted.length } })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
  state.url = `http://localhost:${server.port}`
  state.stop = () => void server.stop(true)
  return state
}

/** A `frameworks` entry for the grouped read. */
export function frameworkEntry(
  frameworkId: string,
  options: { firstSeen?: string | null; registeredAt?: string | null; versions?: string[] } = {},
): Record<string, unknown> {
  const { firstSeen = '2026-12-01', registeredAt = null, versions = [] } = options
  return {
    frameworkId,
    firstSeen,
    registeredAt,
    source: firstSeen === null ? 'registered' : 'reported',
    signedAnswers: false,
    versions: versions.map((binaryVersion) => ({
      binaryVersion,
      firstSeen,
      registeredAt,
      channel: null,
      commit: null,
    })),
  }
}

/** A row of the plain read. */
export function binaryRow(
  frameworkId: string,
  options: { framework?: string; bytecodeVersion?: number | null; binaryVersion?: string } = {},
): Record<string, unknown> {
  return {
    frameworkId,
    binaryVersion: options.binaryVersion ?? '1.0.0/1',
    firstSeen: '2026-12-01',
    getsNow: null,
    source: 'reported',
    registeredAt: null,
    framework: options.framework ?? 'react-native',
    engine: null,
    bytecodeVersion: options.bytecodeVersion ?? null,
    bundleSha256: null,
    channel: null,
  }
}
