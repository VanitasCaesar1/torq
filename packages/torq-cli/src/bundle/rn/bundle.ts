// Step 2 of the React Native publish pipeline (react-native.md, section 8): the bundle command a store build runs, as a
// child process under Node. Metro runs under Node, never under Bun (R13).
import { createRequire } from 'node:module'
import { mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Platform } from 'torq-protocol'
import type { BundleSettings } from '../../config'
import { CliError } from '../../errors'
import { findPackageDir } from '../resolve'
import { childEnv } from '../../ship/env'

/** The oldest Node that runs React Native 0.88 and 0.89's Metro (their own `engines`). */
export const MIN_NODE = '22.11.0'

/** What `runRnBundle` runs and where. `args[0]` is the script. */
export interface RnBundleCommand {
  node: string
  args: string[]
  env: Record<string, string | undefined>
  /** The app root, where the child runs. */
  cwd: string
  /** The folder holding `main.js`, its map and `assets/`. */
  tmp: string
  /** The map's file name in `tmp`: `main.js.map` when absent, null when the command writes none. */
  map?: string | null
}

export interface RnBundleResult {
  /** The bundle's JavaScript. */
  code: string
  /** Metro's source map of `code`. */
  map: string
  /** The folder the bundle command wrote the assets to. */
  assetsDir: string
}

/** Node: `NODE_BINARY`, else `node` on `PATH`. */
export function nodeBinary(env: Record<string, string | undefined> = process.env): string {
  return env.NODE_BINARY?.trim() || 'node'
}

/**
 * `@expo/cli`'s entry file, resolved from `expo`'s folder as Expo's own Xcode phase resolves it
 * (`require.resolve('@expo/cli', { paths: [require.resolve('expo/package.json')] })`): its `exports` name
 * `build/src/index.js` in SDK 58 and 59.
 */
export function expoCliPath(root: string): string {
  const expoDir = findPackageDir('expo', root)
  if (expoDir === null) throw new CliError('cannot find expo from the app. Install its dependencies first.')
  try {
    return createRequire(join(expoDir, 'package.json')).resolve('@expo/cli')
  } catch {
    throw new CliError("cannot find @expo/cli from expo. Install the app's dependencies first.")
  }
}

/** The script of the command: React Native's `scripts/bundle.js`, or `@expo/cli`'s `export:embed` for an Expo app. */
function bundleScript(root: string, expo: boolean): string[] {
  if (expo) return [expoCliPath(root), 'export:embed']
  const reactNative = findPackageDir('react-native', root)
  if (reactNative === null) throw new CliError('cannot find react-native from the app. Install its dependencies first.')
  return [join(reactNative, 'scripts/bundle.js')]
}

/**
 * The entry file of an Expo app as Expo's own Xcode phase resolves it: `node -e "require('<expo>/scripts/resolveAppEntry')"
 * <root> <platform> absolute`. The script reads its arguments from `process.argv[1]`, which `-e` makes the first one.
 */
export async function resolveExpoEntry(
  root: string,
  platform: Platform,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const expoDir = findPackageDir('expo', root)
  if (expoDir === null) throw new CliError('cannot find expo from the app. Install its dependencies first.')
  const script = `require(${JSON.stringify(join(expoDir, 'scripts/resolveAppEntry'))})`
  const child = Bun.spawn([nodeBinary(env), '-e', script, root, platform, 'absolute'], {
    cwd: root,
    env: childEnv(env),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const entry = stdout.trim().split('\n').pop()?.trim() ?? ''
  if (exit !== 0 || entry === '') {
    throw new CliError(`cannot resolve the app's entry file (exit ${exit}):\n${(stderr || stdout).trim()}`)
  }
  return entry
}

/**
 * The bundle command for one platform, with no side effect. `entry` is the entry file already resolved: the
 * `entryFile` setting from `torq.json`, `index.<platform>.js` or `index.js` for a bare app (see `bareEntry`), `resolveExpoEntry` for an Expo app. The child's
 * environment is `env` with `NODE_ENV=production`, so a Babel config's `env.production` applies as in a store build.
 */
export function rnBundleCommand(input: {
  root: string
  platform: Platform
  expo: boolean
  settings?: BundleSettings
  tmp: string
  entry: string
  env?: Record<string, string | undefined>
  /**
   * The command of the store build rather than of `publish`. Metro writes `//# sourceMappingURL=<map file name>` at the
   * end of the bundle when it is given a map to write, and that line is compiled in, so the store build's flags decide
   * the bytes. Xcode's phase passes no map (unless the build sets `SOURCEMAP_FILE`). Gradle's task always does, as
   * `index.android.bundle.packager.map` (`BundleHermesCTask.kt`, not checked against a build).
   */
  store?: boolean
}): RnBundleCommand {
  const { root, platform, expo, settings, tmp, entry } = input
  const map = input.store === true ? (platform === 'ios' ? null : 'index.android.bundle.packager.map') : 'main.js.map'
  const env = input.env ?? process.env
  const config = settings?.config
  return {
    node: nodeBinary(env),
    args: [
      ...bundleScript(root, expo),
      '--platform',
      platform,
      '--dev',
      'false',
      '--minify',
      'false',
      '--entry-file',
      entry,
      ...(config === undefined ? [] : ['--config', isAbsolute(config) ? config : join(root, config)]),
      ...(settings?.extraArgs ?? []),
      '--reset-cache',
      '--bundle-output',
      join(tmp, 'main.js'),
      ...(map === null ? [] : ['--sourcemap-output', join(tmp, map), '--sourcemap-sources-root', root]),
      '--assets-dest',
      join(tmp, 'assets'),
    ],
    env: { ...env, NODE_ENV: 'production' },
    cwd: root,
    tmp,
    map,
  }
}

/** Refuses a Node older than `MIN_NODE`. `version` is what `node --version` prints. */
export function assertNodeVersion(version: string): void {
  const found = version.trim().replace(/^v/, '')
  if (!Bun.semver.satisfies(found, `>=${MIN_NODE}`)) {
    throw new CliError(
      `Node ${found} is too old to run React Native's bundle command. Torq needs Node ${MIN_NODE} or later.`,
    )
  }
}

/** Runs `node --version` for the command's Node. */
async function nodeVersion(command: RnBundleCommand): Promise<string> {
  try {
    const child = Bun.spawn([command.node, '--version'], { env: childEnv(command.env), stdout: 'pipe', stderr: 'pipe' })
    const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (exit === 0 && stdout.trim() !== '') return stdout
  } catch {
    // Fall through to the message below.
  }
  throw new CliError(`cannot run \`${command.node} --version\`. Install Node ${MIN_NODE} or later, or set NODE_BINARY.`)
}

/** Runs the command and reads what it wrote. A non-zero exit is an error holding the command's output. */
export async function runRnBundle(command: RnBundleCommand): Promise<RnBundleResult> {
  assertNodeVersion(await nodeVersion(command))
  const assetsDir = join(command.tmp, 'assets')
  await mkdir(assetsDir, { recursive: true })
  const child = Bun.spawn([command.node, ...command.args], {
    cwd: command.cwd,
    env: childEnv(command.env),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exit !== 0) throw new CliError(`the bundle command failed (exit ${exit}):\n${(stderr || stdout).trim()}`)
  return {
    code: await readFile(join(command.tmp, 'main.js'), 'utf8'),
    map: command.map === null ? '' : await readFile(join(command.tmp, command.map ?? 'main.js.map'), 'utf8'),
    assetsDir,
  }
}
