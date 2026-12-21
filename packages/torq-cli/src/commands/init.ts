import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPair } from 'torq-protocol'
import { stringOption, type ParsedCommand } from '../args'
import {
  detectFramework,
  ensureGitignored,
  findAppRoot,
  installedReactNativeVersion,
  otherUpdateSystem,
  otherUpdateSystemMessage,
  readAppJson,
  torqJsonPath,
  writeTorqConfig,
  type DeployTarget,
  type TorqConfig,
} from '../config'
import type { Context } from '../context'
import { parseServerUrl } from '../docker'
import { CliError } from '../errors'
import { installCommands, runInstall, runInstallCommand, shellLine, type InstallRunner } from '../install'
import { rnCheckPhaseScript, rnGradleLine, rnMainApplicationEdit, rnSceneDelegateEdit } from '../native-blocks'
import { writePin } from './pin'

/** What `torq init` starts or makes: the package manager, and the key pairs. Tests give fakes. */
export interface InitDeps {
  install: InstallRunner
  /** Makes each signing key pair. Defaults to torq-protocol's. */
  keyPair?: typeof generateKeyPair
}

export const realInitDeps: InitDeps = { install: runInstallCommand }

export interface InitOptions {
  noPin?: boolean
  /** Install nothing; print the commands to run instead. */
  noInstall?: boolean
  target?: DeployTarget
  /** The Docker server's address. Only with `target: "docker"`. */
  serverUrl?: string
}

export function initOptions(parsed: ParsedCommand): InitOptions {
  const target = stringOption(parsed.values.target)
  if (target !== undefined && target !== 'cloudflare' && target !== 'docker') {
    throw new CliError('--target must be "cloudflare" or "docker"')
  }
  return {
    noPin: parsed.values['no-pin'] === true,
    noInstall: parsed.values['no-install'] === true,
    target,
    serverUrl: stringOption(parsed.values['server-url']),
  }
}

/** The app's name for a React Native appId: `expo.slug`, else the `name` of `app.json`, else of `package.json`. */
async function rnAppName(root: string): Promise<string> {
  const read = async (file: string): Promise<Record<string, unknown>> => {
    try {
      const value: unknown = JSON.parse(await readFile(join(root, file), 'utf8'))
      return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  const app = await read('app.json')
  const expo = (app.expo ?? {}) as Record<string, unknown>
  for (const value of [expo.slug, app.name, (await read('package.json')).name]) {
    if (typeof value === 'string' && value !== '') return value
  }
  throw new CliError('torq init: no app name found. Set "name" in app.json (or "expo.slug" for an Expo app).')
}

/** `HelloWorld` becomes `helloworld`; characters outside `[a-z0-9-]` are dropped. */
function rnAppId(name: string): string {
  return name
    .replace(/^@[^/]+\//, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 64)
}

/** The refusals of `torq init` for a React Native project, before anything is written. */
async function refuseRn(root: string): Promise<void> {
  const other = otherUpdateSystem(root)
  if (other !== null) throw new CliError(`torq init: ${otherUpdateSystemMessage(other)}`)
  const version = installedReactNativeVersion(root)
  if (version !== null && !Bun.semver.satisfies(version, '>=0.88.0 <0.90.0')) {
    throw new CliError(`torq init: React Native ${version} is not supported. Torq supports 0.88 and 0.89.`)
  }
  const properties = Bun.file(join(root, 'android/gradle.properties'))
  if ((await properties.exists()) && /^\s*newArchEnabled\s*=\s*false\s*$/m.test(await properties.text())) {
    throw new CliError(
      'torq init: the new architecture is off (newArchEnabled=false in android/gradle.properties). Torq needs it.',
    )
  }
}

/** Refuses when torq.json or a key exists. `again` is the check after the install, where a parallel init may have run. */
async function refuseExisting(root: string, again: boolean): Promise<void> {
  const note = again ? ' (another `torq init` may have run meanwhile)' : ''
  if (await Bun.file(torqJsonPath(root)).exists())
    throw new CliError(`torq.json already exists; init does nothing${note}`)
  if (await Bun.file(join(root, '.torq/private-key.pem')).exists())
    throw new CliError(`.torq/private-key.pem already exists; init does not overwrite keys${note}`)
  if (await Bun.file(join(root, '.torq/backup-private-key.pem')).exists())
    throw new CliError(`.torq/backup-private-key.pem already exists; init does not overwrite keys${note}`)
}

/** The first file under `root` matching `glob` whose text holds `needle` (any file without one); null when none does. */
async function findFile(root: string, glob: string, needle?: string): Promise<string | null> {
  for await (const file of new Bun.Glob(glob).scan({ cwd: root })) {
    if (file.includes('/Pods/') || file.includes('/build/')) continue
    if (needle === undefined || (await Bun.file(join(root, file)).text()).includes(needle)) return file
  }
  return null
}

/** 'dynamic' when an app.config file exists (it decides the plugins); else whether app.json lists the plugin. */
async function expoPluginState(root: string): Promise<'present' | 'dynamic' | 'missing'> {
  if (
    ['app.config.js', 'app.config.ts', 'app.config.mjs', 'app.config.cjs'].some((file) => existsSync(join(root, file)))
  )
    return 'dynamic'
  try {
    const raw: unknown = JSON.parse(await readFile(join(root, 'app.json'), 'utf8'))
    if (raw !== null && typeof raw === 'object') {
      const record = raw as Record<string, unknown>
      const expo =
        record.expo !== null && typeof record.expo === 'object' ? (record.expo as Record<string, unknown>) : record
      const plugins = Array.isArray(expo.plugins) ? (expo.plugins as unknown[]) : []
      const listed = (entry: unknown): boolean => {
        const name = Array.isArray(entry) ? entry[0] : entry
        return name === 'react-native-torq' || (typeof name === 'string' && name.startsWith('react-native-torq/'))
      }
      if (plugins.some(listed)) return 'present'
    }
  } catch {
    // No static app.json, or one that does not parse: treat the plugin as not listed.
  }
  return 'missing'
}

/** What to do next in a React Native project: the plugin for Expo, the edits `native-blocks.ts` holds for a bare app. */
async function rnNextSteps(
  ctx: Context,
  root: string,
  expo: boolean,
  installed: boolean,
  noInstall: boolean,
): Promise<void> {
  if (expo) {
    if (noInstall && !installed) {
      ctx.out('First run the install commands printed above.')
      ctx.out('`npx expo install` adds the plugin to a static app.json itself; add it by hand only if it did not.')
    }
    const plugin = await expoPluginState(root)
    if (plugin === 'present') {
      ctx.out('The "react-native-torq" plugin is already in app.json. Next:')
    } else if (plugin === 'dynamic') {
      ctx.out('Next, make sure your app.config includes "react-native-torq" in "plugins", then:')
    } else {
      ctx.out(
        'Next, add "react-native-torq" to "plugins" in app.json, for example "plugins": ["react-native-torq"], then:',
      )
    }
    ctx.out('  npx expo prebuild')
    ctx.out('torq.json holds publicKeys: commit it, so an EAS or CI prebuild has the keys.')
    return
  }
  const swift = (await findFile(root, 'ios/**/*.swift', 'override func bundleURL()')) ?? 'ios/<App>/AppDelegate.swift'
  const kotlin = (await findFile(root, 'android/app/src/main/**/MainApplication.kt')) ?? 'MainApplication.kt'
  ctx.out(
    installed
      ? 'Next, run `pod install` in ios/, and make these edits.'
      : 'Next, install react-native-torq and react-native-nitro-modules, run `pod install` in ios/, and make these edits.',
  )
  ctx.out(`\nIn ${swift} (it holds \`override func bundleURL()\`):\n`)
  ctx.out(rnSceneDelegateEdit())
  ctx.out(`\nIn ${kotlin}:\n`)
  ctx.out(rnMainApplicationEdit())
  ctx.out('\nIn android/app/build.gradle, right after `apply plugin: "com.facebook.react"`:\n')
  ctx.out(rnGradleLine())
  ctx.out('\nIn Xcode, add a Run Script build phase to the app target, named "Torq: check identity resource", last:\n')
  ctx.out(rnCheckPhaseScript())
  ctx.out('Then run `torq deploy`, which prints the Info.plist and AndroidManifest.xml blocks to add.')
}

export async function runInit(ctx: Context, options: InitOptions = {}, deps: InitDeps = realInitDeps): Promise<void> {
  const { noPin = false, noInstall = false, target } = options
  // Checked before anything is written, so a bad address leaves no torq.json behind.
  let server: string | null = null
  if (target === 'docker') {
    if (!options.serverUrl)
      throw new CliError('--target docker needs --server-url, for example https://torq.example.com')
    server = parseServerUrl(options.serverUrl).origin
  } else if (options.serverUrl !== undefined) {
    throw new CliError('--server-url is only for --target docker. On Cloudflare, `torq deploy` sets the server')
  }
  const root = findAppRoot(ctx.cwd)
  const { framework, expo } = detectFramework(root)
  const rn = framework === 'react-native'
  if (rn) await refuseRn(root)
  const app = rn ? null : await readAppJson(root)
  await refuseExisting(root, false)
  const privateKeyPath = join(root, '.torq/private-key.pem')
  const backupPath = join(root, '.torq/backup-private-key.pem')

  const name = app === null ? await rnAppName(root) : app.name
  const appId = app === null ? rnAppId(name) : name.toLowerCase()
  if (!/^[a-z0-9-]{1,64}$/.test(appId)) {
    throw new CliError(
      app === null
        ? `torq init: the app name "${name}" does not make a valid appId`
        : `app.json name "${name}" does not make a valid appId`,
    )
  }
  // After every refusal and before the first write: a failed install writes no torq.json or keys, so a rerun works.
  const commands = installCommands(root, framework, expo)
  if (commands.length === 0) {
    ctx.out('The Torq packages are already in package.json; nothing to install.')
  } else if (noInstall) {
    ctx.out('Skipped the install (--no-install). Run:')
    for (const { argv } of commands) ctx.out(`  ${shellLine(argv)}`)
  } else {
    await runInstall(commands, root, ctx.env, deps.install, ctx.out)
  }
  // The install can take a while: look again, so a torq.json or key another `torq init` wrote meanwhile is kept.
  await refuseExisting(root, true)
  const keyPair = deps.keyPair ?? generateKeyPair
  const keys = await keyPair()
  const backup = await keyPair()
  // The default target is not written, so a Cloudflare project's torq.json stays as it was. An Expo app also gets its
  // public keys (not secret), because an EAS or CI prebuild starts from a checkout without `.torq/`.
  const config: TorqConfig = {
    appId,
    channel: 'production',
    server,
    workerName: 'torq',
    ...(target === 'docker' ? { console: server as string, target } : {}),
    ...(rn ? { framework: 'react-native' as const } : {}),
    signedAnswers: true,
    minStatementSeq: 0,
    ...(rn && expo
      ? { publicKeys: [`${keys.keyId}:${keys.publicSpkiBase64}`, `${backup.keyId}:${backup.publicSpkiBase64}`] }
      : {}),
  }
  // Exclusive create (`wx`), so a file that appears between the check and the write is never overwritten.
  // A write that loses the race removes what this run already wrote, so no torq.json is left without its keys.
  const created: string[] = []
  try {
    await writeTorqConfig(root, config, true)
    created.push(torqJsonPath(root))
    await mkdir(join(root, '.torq'), { recursive: true })
    // Bun.write ignores `mode`, so node:fs writes the keys owner-only.
    await writeFile(privateKeyPath, keys.privatePem, { mode: 0o600, flag: 'wx' })
    created.push(privateKeyPath)
    const publicPath = join(root, '.torq/public-key.txt')
    await Bun.write(publicPath, `${keys.keyId}:${keys.publicSpkiBase64}\n`)
    created.push(publicPath)
    await writeFile(backupPath, backup.privatePem, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      for (const file of created) await rm(file, { force: true })
      throw new CliError(
        'torq.json or a key already exists; init does not overwrite them (another `torq init` may have run meanwhile)',
      )
    }
    throw error
  }
  await Bun.write(join(root, '.torq/backup-public-key.txt'), `${backup.keyId}:${backup.publicSpkiBase64}\n`)

  await ensureGitignored(root)

  ctx.out(
    `Wrote torq.json (appId "${appId}", channel "production"${target === 'docker' ? `, target "docker", server ${server}` : ''}).`,
  )
  ctx.out(`Wrote .torq/private-key.pem and .torq/public-key.txt. Key id: ${keys.keyId}.`)
  ctx.out(`Wrote .torq/backup-private-key.pem and .torq/backup-public-key.txt. Backup key id: ${backup.keyId}.`)
  ctx.out(
    'Warning: move .torq/backup-private-key.pem offline (a password manager or offline storage) and delete the local copy. ' +
      'Keep .torq/backup-public-key.txt: `torq deploy` prints both public keys.',
  )
  if (rn) {
    await rnNextSteps(ctx, root, expo, !noInstall || commands.length === 0, noInstall)
  } else if (noPin)
    ctx.out('Skipped the framework pin (--no-pin). Run `torq pin` later; see the docs on framework id stability.')
  else {
    try {
      for (const line of await writePin(root)) ctx.out(line)
    } catch (error) {
      ctx.out(
        `Framework pin not written: ${error instanceof Error ? error.message : String(error)}. Run \`torq pin\` once the dependencies are installed.`,
      )
    }
  }
  ctx.out(
    `Keep the private key secret; CI can pass it as TORQ_PRIVATE_KEY. Next: \`torq deploy\`${target === 'docker' ? ' (it writes the Docker folder)' : ''}.`,
  )
}
