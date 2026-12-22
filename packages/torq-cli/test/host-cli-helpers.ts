// A checkout with a sim build and a saved host, and `torq` run in it with a clock, a Ctrl+C and an `ssh` of the test's.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { generateKeyPair, sha256Hex } from 'torq-protocol'
import type { RnBuildDeps } from '../src/bundle/rn/build'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { HostDeps } from '../src/commands/sim-host'
import type { SimBuildInfo } from '../src/sim/build'
import { saveHost, type SshDeps } from '../src/sim/host/hosts'
import { axml } from './fixtures/artifacts/axml'
import { rnHermes, rnResource, zipOf } from './fixtures/artifacts/make-fixtures'
import { fakeRnDeps, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'

export const APP_ID = 'dev-example-app'
export const PACKAGE = 'dev.example.app'
export const TOKEN = `torq_sim_${'k'.repeat(43)}`

export async function project(gate: { url: string }, changes: Partial<SimBuildInfo> = {}) {
  const root = await makeRnApp({
    appId: APP_ID,
    channel: 'production',
    server: 'https://torq.example.com',
    workerName: 'torq',
    signedAnswers: true,
  })
  await installTorqPackage(root)
  await saveHost(root, 'vps', { url: gate.url, token: TOKEN, tokenName: 'me@laptop' })
  const buildDir = join(root, 'simbuild')
  mkdirSync(buildDir)
  const apk = await zipOf([
    {
      name: 'AndroidManifest.xml',
      data: axml({ package: PACKAGE, versionName: '2.4.0', versionCode: '45', metaData: { 'dev.torq.SIM': 'true' } }),
    },
    { name: 'assets/torq-binary.json', data: await rnResource('android', { frameworkId: RN_ID }) },
    { name: 'assets/index.android.bundle', data: rnHermes() },
  ])
  writeFileSync(join(buildDir, 'app.apk'), apk)
  const pair = await generateKeyPair()
  const info: SimBuildInfo = {
    v: 1,
    appId: APP_ID,
    applicationId: PACKAGE,
    framework: 'react-native',
    frameworkId: RN_ID,
    abi: 'x86_64',
    apkSha256: await sha256Hex(new Uint8Array(apk)),
    commit: null,
    dirty: false,
    codeSha256: 'd'.repeat(64),
    versionName: '2.4.0',
    versionCode: 45,
    publicKey: `${pair.keyId}:${pair.publicSpkiBase64}`,
    privateKey: pair.privatePem,
    madeAt: '2026-12-22T00:00:00.000Z',
    torqVersion: 'test',
    ...changes,
  }
  writeFileSync(join(buildDir, 'sim.json'), JSON.stringify(info))
  return { root, buildDir, info }
}

/**
 * What a real `ssh` does once it has signed in: it listens on the socket of its `-L` and sends on what comes, here to a
 * port of this machine. Returns what stops it.
 */
export function forwards(argv: string[], port: number): () => void {
  const server = createServer({ allowHalfOpen: true }, (near) => {
    const far = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
    near.on('error', () => far.destroy())
    far.on('error', () => near.destroy())
    near.pipe(far)
    far.pipe(near)
  })
  server.listen((argv[3] as string).replace(/:127\.0\.0\.1:7788$/, ''))
  return () => void server.close()
}

/** A keeper's part of the record: the port it holds, once the command has written the record. */
export function keeperAt(file: string, port: number): void {
  if (!existsSync(file)) return void setTimeout(() => keeperAt(file, port), 5)
  writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), port }))
}

export interface World {
  time: number
  slept: number[]
  interrupt: () => void
  ssh: string[][]
  /** What was opened in the browser. */
  opened: string[]
  deps: HostDeps
  /** The fake Metro and compiler. Without it, a bundle with no assets. */
  rnBuild?: RnBuildDeps
}

/** A clock that passes at once, a Ctrl+C that the test presses, and an `ssh` that answers as `answer` says. */
export function world(
  answer: (command: string) => { code?: number; stdout?: string; stderr?: string } = () => ({}),
): World {
  const made = {
    time: 0,
    slept: [] as number[],
    ssh: [] as string[][],
    opened: [] as string[],
    interrupt: () => {},
  } as World
  const ssh: SshDeps = {
    run: async (argv) => {
      made.ssh.push(argv)
      return { code: 0, stdout: '', stderr: '', ...answer(argv.join(' ')) }
    },
    lookup: async () => ['203.0.113.7'],
    who: () => ({ user: 'me', machine: "my laptop's" }),
  }
  made.deps = {
    tunnel: realCliDeps.simHost.tunnel,
    ssh,
    clock: {
      now: () => made.time,
      sleep: async (ms) => {
        made.slept.push(ms)
        made.time += ms
      },
    },
    open: async (url) => void made.opened.push(url),
    onInterrupt: (handler) => {
      made.interrupt = handler
      return () => void (made.interrupt = () => {})
    },
  }
  return made
}

export interface Ran {
  code: number
  out: string
  err: string
}

export async function torq(
  root: string,
  argv: string[],
  on: World = world(),
  env: Record<string, string> = {},
  secret?: string,
): Promise<Ran> {
  const out: string[] = []
  const err: string[] = []
  const deps: CliDeps = { ...realCliDeps, rnBuild: on.rnBuild ?? fakeRnDeps().deps, simHost: on.deps }
  const code = await runCli(
    argv,
    {
      cwd: root,
      env: { TORQ_EXPERIMENTAL_SIM: '1', PATH: '/usr/bin', HOME: root, ...env },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetch: globalThis.fetch,
      readStdin: () => Promise.reject(new Error('no stdin')),
      readSecret: (_, instead) =>
        secret === undefined ? Promise.reject(new Error(`no prompt. ${instead}`)) : Promise.resolve(secret),
    },
    deps,
  )
  return { code, out: out.join('\n'), err: err.join('\n') }
}
