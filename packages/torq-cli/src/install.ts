// What `torq init` installs into the app, and how. The commands are plain argument lists: tests give their own runner,
// and `--no-install` prints them for a person to run.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import reactNativeTorq from '../../react-native-torq/package.json'
import type { Framework } from './config'
import { cliVersion } from './docker'
import { CliError } from './errors'
import { childEnv } from './ship/env'

export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm'

/** The range of `react-native-nitro-modules` that react-native-torq accepts, read from its package.json at build time. */
export const NITRO_MODULES_RANGE: string = reactNativeTorq.peerDependencies['react-native-nitro-modules']

/** One command `torq init` runs in the app's folder. */
export interface InstallCommand {
  argv: string[]
}

/** Runs one install command in `cwd`, with the package manager's output on the terminal. Returns its exit code. */
export type InstallRunner = (argv: string[], cwd: string, env: Record<string, string>) => Promise<number>

export const runInstallCommand: InstallRunner = async (argv, cwd, env) => {
  try {
    const child = Bun.spawn(argv, { cwd, env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    return await child.exited
  } catch (error) {
    // Bun throws when it cannot start the program: it is not on the PATH, or the folder or its permissions are wrong.
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(
      `torq init: could not start \`${argv[0]}\` (${reason}). If it is not installed, install it (for pnpm or Yarn, \`corepack enable\` may do it), or run \`torq init --no-install\` and install the packages yourself.`,
    )
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const LOCKFILES: ReadonlyArray<[string, PackageManager]> = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['npm-shrinkwrap.json', 'npm'],
  ['package-lock.json', 'npm'],
]

/**
 * The package manager of the app: the `packageManager` field of its package.json, else the first lockfile in the app
 * folder or any folder above it (a monorepo keeps its lockfile at the top), else Bun, which the CLI runs on.
 */
export function detectPackageManager(root: string): PackageManager {
  const field = readJson(join(root, 'package.json'))?.packageManager
  if (typeof field === 'string') {
    const name = field.split('@')[0]
    if (name === 'bun' || name === 'pnpm' || name === 'yarn' || name === 'npm') return name
  }
  let dir = root
  for (;;) {
    for (const [file, manager] of LOCKFILES) if (existsSync(join(dir, file))) return manager
    const parent = dirname(dir)
    if (parent === dir) return 'bun'
    dir = parent
  }
}

/**
 * Yarn 2 and later (Berry) has no `-W`; Classic needs it at a workspace root. The `packageManager` field decides, else a
 * `.yarnrc.yml`, else a `yarn.lock` with a `__metadata:` line (Berry writes one, Classic does not).
 */
function isYarnBerry(root: string): boolean {
  const field = readJson(join(root, 'package.json'))?.packageManager
  if (typeof field === 'string' && field.startsWith('yarn@')) return !field.startsWith('yarn@1.')
  let dir = root
  for (;;) {
    if (existsSync(join(dir, '.yarnrc.yml'))) return true
    const lock = join(dir, 'yarn.lock')
    if (existsSync(lock)) return /^__metadata:/m.test(readFileSync(lock, 'utf8'))
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

/** The flag that lets the package manager add to a workspace root, or none when the app is not one or needs none. */
function workspaceRootFlag(manager: PackageManager, root: string): string[] {
  if (manager === 'pnpm') return existsSync(join(root, 'pnpm-workspace.yaml')) ? ['-w'] : []
  if (manager !== 'yarn') return []
  const workspaces = readJson(join(root, 'package.json'))?.workspaces
  const isRoot =
    Array.isArray(workspaces) ||
    (workspaces !== null &&
      typeof workspaces === 'object' &&
      Array.isArray((workspaces as Record<string, unknown>).packages))
  return isRoot && !isYarnBerry(root) ? ['-W'] : []
}

function addArgv(manager: PackageManager, dev: boolean, specs: string[], root: string): string[] {
  const flags = [...(dev ? [manager === 'bun' ? '-d' : '-D'] : []), ...workspaceRootFlag(manager, root)]
  switch (manager) {
    case 'bun':
      return ['bun', 'add', ...flags, ...specs]
    case 'pnpm':
      return ['pnpm', 'add', ...flags, ...specs]
    case 'yarn':
      return ['yarn', 'add', ...flags, ...specs]
    case 'npm':
      return ['npm', 'install', ...flags, ...specs]
  }
}

/** The package names in the app's `dependencies` and `devDependencies`. */
function listedPackages(root: string): Set<string> {
  const pkg = readJson(join(root, 'package.json'))
  const names = new Set<string>()
  for (const field of ['dependencies', 'devDependencies']) {
    const group = pkg?.[field]
    if (group !== null && typeof group === 'object') for (const name of Object.keys(group)) names.add(name)
  }
  return names
}

/** The SDKs and the CLI are released with one version number, so `^<version>` matches the CLI that runs. */
function pinned(name: string): string {
  const version = cliVersion()
  return version === 'dev' ? name : `${name}@^${version}`
}

/** The commands that install what the app lacks, dependencies first. Empty when everything is listed. */
export function installCommands(root: string, framework: Framework, expo: boolean): InstallCommand[] {
  const listed = listedPackages(root)
  const manager = detectPackageManager(root)
  const missing = (specs: Array<[string, string]>): string[] =>
    specs.filter(([name]) => !listed.has(name)).map(([, spec]) => spec)
  const commands: InstallCommand[] = []
  if (framework === 'react-native') {
    const specs = missing([
      ['react-native-torq', pinned('react-native-torq')],
      ['react-native-nitro-modules', `react-native-nitro-modules@${NITRO_MODULES_RANGE}`],
    ])
    if (specs.length > 0) {
      commands.push({
        argv: expo ? ['npx', 'expo', 'install', `--${manager}`, ...specs] : addArgv(manager, false, specs, root),
      })
    }
  } else {
    const specs = missing([['nitro-ui-torq', pinned('nitro-ui-torq')]])
    if (specs.length > 0) commands.push({ argv: addArgv(manager, false, specs, root) })
  }
  const cli = missing([['torq-cli', pinned('torq-cli')]])
  if (cli.length > 0) commands.push({ argv: addArgv(manager, true, cli, root) })
  return commands
}

/** The command as a person would type it: an argument with a character the shell reads gets single quotes. */
export function shellLine(argv: string[]): string {
  return argv.map((arg) => (/^[\w@./:^~=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(' ')
}

/**
 * Runs the commands in order, one line printed for each that worked. A failure throws a CliError that names the command,
 * so a person can run it and then run `torq init` again; the commands that worked are skipped on the rerun, because their
 * packages are listed by then.
 */
export async function runInstall(
  commands: InstallCommand[],
  root: string,
  env: Record<string, string | undefined>,
  run: InstallRunner,
  out: (line: string) => void,
): Promise<void> {
  for (const { argv } of commands) {
    const line = shellLine(argv)
    const code = await run(argv, root, childEnv(env))
    if (code !== 0) {
      throw new CliError(
        `torq init: \`${line}\` failed (exit code ${code}). torq.json and the keys were not written. Run it yourself in ${root}, then run \`torq init\` again.`,
      )
    }
    out(`Ran \`${line}\`.`)
  }
}
