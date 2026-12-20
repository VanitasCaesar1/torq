// Builds a temporary git repository from a fixture, for the fingerprint tests (Bun) and the Node test.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = join(here, '..')
const made = []

/** Fixtures keep dotfiles under their npm names (`gitignore`, `_xcode.env`), as the templates do; a project has them as `.gitignore`. */
function restoreDotNames(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    let name = entry.name
    if (name === 'gitignore' || name.startsWith('_')) {
      name = `.${name.replace(/^_/, '')}`
      renameSync(join(dir, entry.name), join(dir, name))
    }
    if (entry.isDirectory()) restoreDotNames(join(dir, name))
  }
}

/**
 * Runs git in a test repository. Automatic maintenance and gc are off: after a commit git may start them in the
 * background, and a test that copies the repository then finds `.git/objects/maintenance.lock` appear or vanish mid-copy.
 */
export function git(root, ...args) {
  const config = ['-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0']
  return execFileSync('git', ['-C', root, ...config, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  })
}

/** The fixture's folder in the installed `node_modules` of this package. */
function installed(alias) {
  return realpathSync(join(packageDir, 'node_modules', alias))
}

/** `{ ios: 'ReactNative088' ...}` style choices: which installed packages a fixture links. */
const LINKS = {
  'bare-088': { 'react-native': 'react-native-088' },
  'bare-089': { 'react-native': 'react-native' },
  'expo-58-cng': { 'react-native': 'react-native-088', expo: 'expo-58' },
  'expo-59-cng': { 'react-native': 'react-native', expo: 'expo' },
  'expo-59-bare': { 'react-native': 'react-native', expo: 'expo' },
}

/**
 * Copies `test/fixtures/<name>` to a new folder, commits it, and links `node_modules/react-native` (and `expo`) to the
 * installed packages. Without Expo, a stub `react-native` CLI answers `config` with `autolinking` (the dependencies the
 * real CLI would list), because the real CLI is not installed. Null `autolinking` leaves the stub out, as a project
 * whose CLI is missing is.
 */
export function makeRepo(name, { autolinking = {}, commit = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `torq-fp-${name}-`)))
  made.push(root)
  cpSync(join(here, 'fixtures', name), root, { recursive: true })
  restoreDotNames(root)
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
  for (const [link, alias] of Object.entries(LINKS[name]))
    symlinkSync(installed(alias), join(root, 'node_modules', link))
  if (!LINKS[name].expo && autolinking !== null) stubReactNativeCli(root, autolinking)
  git(root, 'init', '-q', '-b', 'main')
  if (commit) {
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'fixture')
  }
  return root
}

/** The answer of `react-native config`: the folder and the autolinked packages, each by its folder and platforms. */
export function stubReactNativeCli(root, dependencies = {}) {
  const config = { root, reactNativePath: join(root, 'node_modules/react-native'), dependencies, project: {} }
  const bin = join(root, 'node_modules/.bin/react-native')
  writeFileSync(bin, `#!/bin/sh\ncat <<'TORQ_EOF'\n${JSON.stringify(config)}\nTORQ_EOF\n`)
  chmodSync(bin, 0o755)
}

export function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}

export function removeAll() {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export function commitAll(root, message = 'change') {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '--allow-empty', '-m', message)
}
