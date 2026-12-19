// What NitroUI's own build reads from the app that Torq's split has to read too, so the app code Torq publishes is the
// app code in the binary. NitroUI's `bundleApp.ts` passes the app's bundler plugins and an env file to its bundler.
import { isAbsolute, resolve } from 'node:path'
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
    if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length > 0) {
      return [entry[0], entry[1]]
    }
    return bad()
  })
}

/**
 * The env file the store build used, from `NITRO_ENV_FILE`: NitroUI's Xcode build phase reads the same variable, and
 * `nitro-ui android --env-file` has no other trace for Torq to read. It is made absolute from the app root, as NitroUI's
 * CLI does with `--env-file`. Unset or empty means the `.env` files in the app root, which NitroUI's bundler reads by
 * itself.
 */
export function nitroEnvFile(root: string, env: Record<string, string | undefined>): string | undefined {
  const selected = env.NITRO_ENV_FILE
  if (selected === undefined || selected === '') return undefined
  return isAbsolute(selected) ? selected : resolve(root, selected)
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
