import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CliError } from '../errors'

export interface NitroUI {
  cliDir: string
  bundlerDir: string
  hermesDir: string
  cliVersion: string
}

/** Directory of `<name>/package.json` found by walking up `node_modules` folders from `from`, as Node does. */
export function findPackageDir(name: string, from: string): string | null {
  let dir: string
  try {
    dir = realpathSync(from)
  } catch {
    return null
  }
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function requirePackageDir(name: string, from: string, why: string): string {
  const dir = findPackageDir(name, from)
  if (!dir) throw new CliError(`cannot find ${name} from ${from}. ${why}`)
  return dir
}

/** The NitroUI line the docs still support. */
const NITRO_UI_03 = '>=0.3.0 <0.4.0'

/**
 * NitroUI 0.7: the first release with `OTABundleProvider`, `ota.enabled`, app bundler plugins and an env file in the
 * bundler. `nitro-ui-torq`'s peer range names the same line. 0.4.0 to 0.6.1 have none of it, and 0.8 and later have not
 * been checked against Torq's split.
 */
const NITRO_UI_PROVIDER = '>=0.7.0 <0.8.0'

/**
 * The `nitro-ui-cli` versions Torq works with: `NITRO_UI_03` and `NITRO_UI_PROVIDER`, written out because the docs site
 * reads this line (apps/docs/lib/support.ts).
 */
export const NITRO_UI_SUPPORTED_RANGE = '>=0.3.0 <0.4.0 || >=0.7.0 <0.8.0'

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range)
  } catch {
    return false
  }
}

/** True for 0.3.x and for 0.7.x, the two NitroUI lines Torq publishes for. */
export function isSupportedNitroUIVersion(version: string): boolean {
  return satisfies(version, NITRO_UI_SUPPORTED_RANGE)
}

/**
 * True for 0.7.x, the line whose bundler reads `ota.enabled`, the app's bundler plugins and an env file, which 0.3.x
 * ignores.
 */
export function hasProviderBundler(version: string): boolean {
  return satisfies(version, NITRO_UI_PROVIDER)
}

/** The refusal for a `nitro-ui-cli` version outside 0.3.x and 0.7.x, with what to do about it. */
export function unsupportedNitroUIMessage(version: string): string {
  const shown = version || '(unknown version)'
  const head = `nitro-ui-cli ${shown} is not supported; Torq needs ${NITRO_UI_03} or ${NITRO_UI_PROVIDER}.`
  if (satisfies(version, '>=0.4.0 <0.7.0')) {
    return (
      `${head} NitroUI 0.4 to 0.6 are not supported. Upgrade NitroUI to 0.7.x and use nitro-ui-torq 0.7.0 or later, ` +
      'or stay on NitroUI 0.3.x with nitro-ui-torq 0.6.x.'
    )
  }
  if (satisfies(version, '>=0.8.0')) {
    return `${head} Torq has not been checked against this NitroUI release. Use NitroUI 0.7.x with nitro-ui-torq 0.7.0 or later.`
  }
  return `${head} Use NitroUI 0.7.x with nitro-ui-torq 0.7.0 or later, or NitroUI 0.3.x with nitro-ui-torq 0.6.x.`
}

/** Step 2 of the publish pipeline: cliDir from the app, bundlerDir from cliDir, hermesDir from bundlerDir. */
export async function resolveNitroUI(appRoot: string): Promise<NitroUI> {
  const cliDir = requirePackageDir(
    'nitro-ui-cli',
    appRoot,
    'Install NitroUI 0.7.x (or 0.3.x with nitro-ui-torq 0.6.x) in the app.',
  )
  const bundlerDir = requirePackageDir('nitro-ui-bundler', cliDir, 'nitro-ui-cli should depend on it.')
  const hermesDir = requirePackageDir('nitro-hermes', bundlerDir, 'nitro-ui-bundler should depend on it.')
  const pkg = (await Bun.file(join(cliDir, 'package.json')).json()) as { version?: string }
  const cliVersion = pkg.version ?? ''
  if (!isSupportedNitroUIVersion(cliVersion)) {
    throw new CliError(unsupportedNitroUIMessage(cliVersion))
  }
  return { cliDir, bundlerDir, hermesDir, cliVersion }
}
