import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileBytecode, hermescBytecodeVersion } from '../src/bundle/hermes'
import { runRnBundle } from '../src/bundle/rn/bundle'
import { openInBrowser } from '../src/commands/console'
import { runWrangler } from '../src/commands/deploy'
import { headCommit } from '../src/git'
import { childEnv } from '../src/ship/env'
import { realNumberDeps } from '../src/ship/numbers'

describe('childEnv', () => {
  test('removes TORQ_* variables but keeps TORQ_EXPERIMENTAL_SHIP and everything else', () => {
    const out = childEnv({
      TORQ_TOKEN: 't',
      TORQ_ADMIN_TOKEN: 'a',
      TORQ_PRIVATE_KEY: 'k',
      TORQ_EXPERIMENTAL_SHIP: '1',
      PATH: '/bin',
      CLOUDFLARE_API_TOKEN: 'c',
    })
    expect(out).toEqual({ TORQ_EXPERIMENTAL_SHIP: '1', PATH: '/bin', CLOUDFLARE_API_TOKEN: 'c' })
  })

  test('removes the variables a password flag names, and undefined values', () => {
    const out = childEnv({ MY_P12_PASS: 'x', KEEP: 'y', GONE: undefined }, ['MY_P12_PASS'])
    expect(out).toEqual({ KEEP: 'y' })
  })

  test('does not change its input', () => {
    const input = { TORQ_TOKEN: 't', A: 'b', U: undefined }
    childEnv(input, ['A'])
    expect(input).toEqual({ TORQ_TOKEN: 't', A: 'b', U: undefined })
  })
})

describe('child processes', () => {
  let dir: string
  let savedPath: string | undefined
  const saved: Record<string, string | undefined> = {}
  const SECRETS = ['TORQ_TOKEN', 'TORQ_ADMIN_TOKEN', 'TORQ_PRIVATE_KEY', 'TORQ_EXPERIMENTAL_SHIP']

  /** A script on PATH that writes its environment to `<dir>/<name>.env`, then runs `extra`. */
  const fake = async (name: string, extra = '') => {
    const path = join(dir, 'bin', name)
    await writeFile(path, `#!/bin/sh\nenv > "${join(dir, name)}.env"\n${extra}\n`)
    await chmod(path, 0o755)
    return path
  }
  const seen = async (name: string) => (await readFile(join(dir, `${name}.env`), 'utf8')).split('\n')
  const expectClean = async (name: string) => {
    const lines = await seen(name)
    for (const secret of ['TORQ_TOKEN', 'TORQ_ADMIN_TOKEN', 'TORQ_PRIVATE_KEY']) {
      expect(lines.some((line) => line.startsWith(`${secret}=`))).toBe(false)
    }
    expect(lines).toContain('TORQ_EXPERIMENTAL_SHIP=1')
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'torq-env-'))
    await mkdir(join(dir, 'bin'))
    savedPath = process.env.PATH
    for (const name of SECRETS) saved[name] = process.env[name]
    process.env.TORQ_TOKEN = 'secret-token'
    process.env.TORQ_ADMIN_TOKEN = 'secret-admin'
    process.env.TORQ_PRIVATE_KEY = 'secret-key'
    process.env.TORQ_EXPERIMENTAL_SHIP = '1'
    process.env.PATH = `${join(dir, 'bin')}:${savedPath ?? ''}`
  })
  afterAll(async () => {
    process.env.PATH = savedPath
    for (const name of SECRETS) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    await rm(dir, { recursive: true, force: true })
  })

  test('git', async () => {
    await fake('git', 'exit 1')
    await headCommit(dir)
    await expectClean('git')
  })

  test('hermesc -version', async () => {
    const hermesc = await fake('hermesc-version', 'echo "HBC bytecode version: 99"')
    expect(await hermescBytecodeVersion(hermesc)).toBe(99)
    await expectClean('hermesc-version')
  })

  test('hermesc compile', async () => {
    const hermesc = await fake('hermesc-compile', 'echo x > main.hbc')
    await compileBytecode(hermesc, 'code', { sourceMap: false })
    await expectClean('hermesc-compile')
  })

  test('the React Native bundle command', async () => {
    const node = await fake('node-fake', 'echo v22.12.0')
    const tmp = join(dir, 'rn-tmp')
    await mkdir(tmp)
    await writeFile(join(tmp, 'main.js'), 'x')
    await runRnBundle({
      node,
      args: ['script.js'],
      env: { ...process.env, NODE_ENV: 'production' },
      cwd: dir,
      tmp,
      map: null,
    })
    await expectClean('node-fake')
  })

  test('wrangler', async () => {
    await fake('bunx')
    await runWrangler(['whoami'], { cwd: dir })
    await expectClean('bunx')
  })

  test('the browser opener', async () => {
    await fake(process.platform === 'darwin' ? 'open' : 'xdg-open')
    if (process.platform !== 'win32') await openInBrowser('https://example.com')
    if (process.platform !== 'win32') await expectClean(process.platform === 'darwin' ? 'open' : 'xdg-open')
  })

  test('xcodebuild', async () => {
    await fake('xcodebuild')
    await realNumberDeps.xcodeSettings(join(dir, 'App.xcodeproj'))
    await expectClean('xcodebuild')
  })
})

describe('spawn sites that need native tools', () => {
  const root = join(import.meta.dir, '../src')
  const sites = [
    'bundle/split.ts',
    'bundle/rn/bundle.ts',
    'bundle/rn/setup.ts',
    'commands/pin.ts',
    'commands/console.ts',
    'commands/deploy.ts',
    'bundle/hermes.ts',
    'git.ts',
    'ship/numbers.ts',
  ]

  test.each(sites)('%s passes a cleaned environment to every spawn', async (file) => {
    const source = await readFile(join(root, file), 'utf8')
    const spawns = source.match(/Bun\.spawn\(/g) ?? []
    expect(spawns.length).toBeGreaterThan(0)
    const cleaned = source.match(/env: (?:\{ \.\.\.)?childEnv\(/g) ?? []
    expect(cleaned.length).toBeGreaterThanOrEqual(spawns.length)
  })
})
