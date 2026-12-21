// What NitroUI's own build reads from the app that Torq's split has to read too, so the app code Torq publishes is the
// app code in the binary. NitroUI's `bundleApp.ts` passes the app's bundler plugins and an env file to its bundler.
import { readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { usesNitroOta, type AppJson } from '../config'
import { CliError } from '../errors'
import { hasProviderBundler, type NitroUI } from './resolve'

/** An entry of app.json's `bundler.plugins`: a module name, or a module name with its options. */
export type PluginEntry = string | [string, unknown]

/** The app's bundler plugins, as NitroUI's bundler takes them. `root` is where the modules are resolved from. */
export interface AppPlugins {
  root: string
  entries: PluginEntry[]
}

/** App.json's `bundler.plugins`, checked the way NitroUI checks it: a list of names, or `[name, options]` pairs. */
export function parseBundlerPlugins(value: unknown): PluginEntry[] {
  if (value === undefined || value === null) return []
  const bad = (): never => {
    throw new CliError('app.json: bundler.plugins must be a list of module names or [module name, options] pairs')
  }
  if (!Array.isArray(value)) return bad()
  return value.map((entry: unknown): PluginEntry => {
    if (typeof entry === 'string' && entry.length > 0) return entry
    // NitroUI's schema is `z.tuple([z.string().min(1), z.unknown()])`, so a pair is exactly two items (zod 4.6.7 rejects `[name]`), and the options may be any value.
    if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length > 0) {
      return [entry[0], entry[1]]
    }
    return bad()
  })
}

/** The env file the last `nitro-ui prepare` recorded for a platform, absolute, or undefined when it recorded none. */
export function preparedEnvFile(root: string, platform: 'ios' | 'android'): string | undefined {
  let recorded: unknown
  try {
    if (platform === 'ios') {
      // `NITRO_ENV_FILE = <path>` in `.nitro/NitroUI.xcconfig`, which the Xcode bundle phase reads. An xcconfig value
      // writes `//` as `/$()/`, and an empty value means the app root's `.env` files.
      const text = readFileSync(join(root, '.nitro/NitroUI.xcconfig'), 'utf8')
      const line = text.split('\n').find((l) => /^NITRO_ENV_FILE\s*=/.test(l))
      recorded = line
        ?.slice(line.indexOf('=') + 1)
        .trim()
        .replaceAll('/$()/', '//')
    } else {
      // `envFile` in `.nitro/android/packages.json`, which the Gradle plugin passes to the bundle step as `--env-file`.
      recorded = (JSON.parse(readFileSync(join(root, '.nitro/android/packages.json'), 'utf8')) as { envFile?: unknown })
        .envFile
    }
  } catch {
    return undefined
  }
  if (typeof recorded !== 'string' || recorded === '') return undefined
  return isAbsolute(recorded) ? recorded : resolve(root, recorded)
}

/**
 * The env file the store build used, read from the same places NitroUI's own build reads it. `nitro-ui prepare
 * --env-file` records it in `.nitro/NitroUI.xcconfig` (iOS, where the Xcode bundle phase reads it back as
 * `NITRO_ENV_FILE`) and in `.nitro/android/packages.json` (Android, where Gradle passes it as `--env-file`). In order:
 *
 * 1. `NITRO_ENV_FILE` in Torq's environment, the variable NitroUI's Xcode phase reads. It is made absolute from the
 *    app root, as NitroUI's CLI does with `--env-file`.
 * 2. The file the last `prepare` recorded for this platform.
 * 3. Neither: the `.env` files in the app root, which NitroUI's bundler reads by itself.
 *
 * `warning` is set when the first two differ, because the binary was then prepared with another file.
 */
export function resolveEnvFile(
  root: string,
  platform: 'ios' | 'android',
  env: Record<string, string | undefined>,
): { file: string | undefined; warning: string | null } {
  const prepared = preparedEnvFile(root, platform)
  const selected = env.NITRO_ENV_FILE
  if (selected === undefined || selected === '') return { file: prepared, warning: null }
  const file = isAbsolute(selected) ? selected : resolve(root, selected)
  const warning =
    prepared !== undefined && prepared !== file
      ? `NITRO_ENV_FILE (${file}) is not the env file the last \`nitro-ui prepare\` recorded for ${platform} (${prepared}). Torq uses NITRO_ENV_FILE.`
      : null
  return { file, warning }
}

/** {@linkcode resolveEnvFile} without the warning. */
export function nitroEnvFile(
  root: string,
  platform: 'ios' | 'android',
  env: Record<string, string | undefined>,
): string | undefined {
  return resolveEnvFile(root, platform, env).file
}

/**
 * What Torq hands NitroUI's bundler beyond the entry: the app's bundler plugins (with the app root) and the env file,
 * as `bundleApp.ts` does. 0.3.x does not read either, so nothing is passed to it.
 */
export function appBundlerOptions(input: { root: string; app: AppJson; nitro: NitroUI; envFile?: string }): {
  appPlugins?: AppPlugins
  envFile?: string
} {
  if (!hasProviderBundler(input.nitro.cliVersion)) return {}
  return {
    appPlugins: { root: input.root, entries: parseBundlerPlugins(input.app.bundlerPlugins) },
    ...(input.envFile === undefined ? {} : { envFile: input.envFile }),
  }
}

/**
 * The refusal for an app built with NitroUI's `ota.enabled`. That build compiles the full public surface of React and
 * NitroUI into the framework (`fullSurface`), so its framework id is not the one Torq's split produces, and no update
 * from Torq would match the binary. 0.3.x ignores `ota`, so it is refused only on a release that reads it.
 */
export function requireNoNitroOtaBuild(app: AppJson, nitro: NitroUI): void {
  if (app.otaEnabled !== true || !hasProviderBundler(nitro.cliVersion)) return
  throw new CliError(
    'app.json has ota.enabled, so NitroUI builds the app against its full-surface framework, and its framework id is not ' +
      "the one Torq's split gives. An update from Torq could not run on that build. Set ota.enabled to false and build " +
      'the store app again, or update it with nitro-ota instead of Torq.',
  )
}

/** The doctor warning for an app that depends on `nitro-ota`, or null. */
export function nitroOtaWarning(root: string): string | null {
  if (!usesNitroOta(root)) return null
  return (
    "warning: this app depends on nitro-ota. It sets NitroUI's OTABundleProvider when the runtime starts, which replaces " +
    "Torq's, and only one of them can load updates. Remove nitro-ota to use Torq."
  )
}
