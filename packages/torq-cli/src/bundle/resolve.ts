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
 * NitroUI's first release with `OTABundleProvider`, `ota.enabled`, app bundler plugins and an env file in the bundler:
 * 0.7.0 (prepared on NitroUI's main; `nitro-ui-torq`'s peer range names it too).
 */
const NITRO_UI_PROVIDER = '>=0.7.0'

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range)
  } catch {
    return false
  }
}

/** True when `version` is in 0.3.x or is NitroUI's first release with the provider or a later one. */
export function isSupportedNitroUIVersion(version: string): boolean {
  return satisfies(version, NITRO_UI_03) || satisfies(version, NITRO_UI_PROVIDER)
}

/**
 * True for NitroUI's first release with the provider and later ones. Its bundler reads `ota.enabled`, the app's bundler
 * plugins and an env file, which 0.3.x ignores.
 */
export function hasProviderBundler(version: string): boolean {
  return satisfies(version, NITRO_UI_PROVIDER)
}

/** Step 2 of the publish pipeline: cliDir from the app, bundlerDir from cliDir, hermesDir from bundlerDir. */
export async function resolveNitroUI(appRoot: string): Promise<NitroUI> {
  const cliDir = requirePackageDir(
    'nitro-ui-cli',
    appRoot,
    'Install NitroUI 0.3.x, or its first release with OTABundleProvider, in the app.',
  )
  const bundlerDir = requirePackageDir('nitro-ui-bundler', cliDir, 'nitro-ui-cli should depend on it.')
  const hermesDir = requirePackageDir('nitro-hermes', bundlerDir, 'nitro-ui-bundler should depend on it.')
  const pkg = (await Bun.file(join(cliDir, 'package.json')).json()) as { version?: string }
  const cliVersion = pkg.version ?? ''
  if (!isSupportedNitroUIVersion(cliVersion)) {
    throw new CliError(
      `nitro-ui-cli ${cliVersion || '(unknown version)'} is not supported; Torq needs ${NITRO_UI_03} or ${NITRO_UI_PROVIDER}`,
    )
  }
  return { cliDir, bundlerDir, hermesDir, cliVersion }
}
