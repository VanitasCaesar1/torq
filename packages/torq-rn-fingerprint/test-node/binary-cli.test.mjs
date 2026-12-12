// Runs the built `dist/torq-binary.mjs` under Node, the way react-native-torq's build steps run it, and checks it
// against the same program run by Bun from source. Needs Node 22.11 or later; `bun run test` builds `dist` first.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeRepo, removeAll } from '../test/repo.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const built = join(here, '../dist/torq-binary.mjs')
const source = join(here, '../src/binary-main.ts')
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'torq-binary-')))

after(() => {
  removeAll()
  rmSync(scratch, { recursive: true, force: true })
})

function runNode(args) {
  return spawnSync(process.execPath, [built, ...args], { encoding: 'utf8' })
}

function runBun(args) {
  const run = spawnSync('bun', [source, ...args], { encoding: 'utf8' })
  assert.equal(run.error, undefined, 'bun must be on PATH to run the reference program')
  return run
}

test('the Node version is one the program supports', () => {
  const [major, minor] = process.versions.node.split('.').map(Number)
  assert.ok(major > 22 || (major === 22 && minor >= 11), `Node 22.11 or later is needed, found ${process.version}`)
  assert.ok(existsSync(built), 'dist/torq-binary.mjs is missing: run `bun run build` first')
  assert.ok(existsSync(join(here, '../dist/ExpoConfigLoader.js')), 'dist/ExpoConfigLoader.js is missing')
})

describe('torq-binary.mjs under Node', () => {
  for (const [fixture, platforms] of [
    ['bare-089', ['ios', 'android']],
    ['expo-59-cng', ['ios', 'android']],
  ]) {
    for (const platform of platforms) {
      test(`${fixture} ${platform}: the file equals the one Bun writes`, () => {
        const root = makeRepo(fixture)
        const nodeOut = join(scratch, `node-${fixture}-${platform}`)
        const bunOut = join(scratch, `bun-${fixture}-${platform}`)
        const args = (out) => ['--platform', platform, '--root', root, '--out', out]
        const node = runNode(args(nodeOut))
        assert.equal(node.status, 0, node.stderr)
        const bun = runBun(args(bunOut))
        assert.equal(bun.status, 0, bun.stderr)
        const fromNode = JSON.parse(readFileSync(join(nodeOut, 'torq-binary.json'), 'utf8'))
        const fromBun = JSON.parse(readFileSync(join(bunOut, 'torq-binary.json'), 'utf8'))
        assert.match(fromNode.writer, /^react-native-torq@\d+\.\d+\.\d+/)
        // Only the writer differs: the built file names react-native-torq's version, the source run has none.
        assert.deepEqual({ ...fromNode, writer: '' }, { ...fromBun, writer: '' })
        assert.equal(fromNode.v, 1)
        assert.equal(fromNode.framework, 'react-native')
        assert.equal(fromNode.platform, platform)
        assert.match(fromNode.frameworkId, /^[0-9a-f]{64}$/)
        assert.equal(fromNode.engine, 'expo-fingerprint@0.22.0+torq1')
        assert.ok(fromNode.sources.every((s) => s.type && s.id && /^[0-9a-f]{64}$/.test(s.hash)))
      })
    }
  }

  test('the output folder is created, with its parents', () => {
    const root = makeRepo('bare-089')
    const out = join(scratch, 'a/b/c')
    assert.equal(runNode(['--platform', 'ios', '--root', root, '--out', out]).status, 0)
    assert.ok(existsSync(join(out, 'torq-binary.json')))
  })

  test('a nativeSalt in torq.json changes the id, as the CLI computes it', () => {
    const root = makeRepo('bare-089')
    const idOf = (out) => JSON.parse(readFileSync(join(out, 'torq-binary.json'), 'utf8')).frameworkId
    const plain = join(scratch, 'plain')
    const salted = join(scratch, 'salted')
    assert.equal(runNode(['--platform', 'ios', '--root', root, '--out', plain]).status, 0)
    spawnSync('sh', ['-c', `printf '{"nativeSalt":"gradle-2"}' > torq.json`], { cwd: root })
    assert.equal(runNode(['--platform', 'ios', '--root', root, '--out', salted]).status, 0)
    assert.notEqual(idOf(plain), idOf(salted))
  })

  test('exit 1 with one line starting react-native-torq: when the fingerprint cannot see native packages', () => {
    const root = makeRepo('bare-089', { autolinking: null })
    const run = runNode(['--platform', 'android', '--root', root, '--out', join(scratch, 'refused')])
    assert.equal(run.status, 1)
    const lines = run.stderr.trim().split('\n')
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^react-native-torq: /)
    assert.ok(!existsSync(join(scratch, 'refused/torq-binary.json')))
  })

  test('exit 1 for a folder that is not an app', () => {
    const run = runNode(['--platform', 'ios', '--root', scratch, '--out', join(scratch, 'none')])
    assert.equal(run.status, 1)
    assert.match(run.stderr, /^react-native-torq: /)
  })

  test('exit 2 with the usage line for a missing or unknown option', () => {
    for (const args of [
      [],
      ['--platform', 'ios'],
      ['--platform', 'ios', '--root', scratch],
      ['--platform', 'windows', '--root', scratch, '--out', scratch],
      ['--platform', 'ios', '--root', scratch, '--out', scratch, '--nope'],
    ]) {
      const run = runNode(args)
      assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`)
      assert.match(run.stderr, /usage: node torq-binary\.mjs --platform ios\|android --root <app root> --out <folder>/)
    }
  })
})
