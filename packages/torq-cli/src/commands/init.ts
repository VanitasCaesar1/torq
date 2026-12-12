import { mkdir, readFile, writeFile } from 'node:fs/promises'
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
import { rnCheckPhaseScript, rnGradleLine, rnMainApplicationEdit, rnSceneDelegateEdit } from '../native-blocks'
import { writePin } from './pin'

export interface InitOptions {
  noPin?: boolean
  target?: DeployTarget
  /** The Docker server's address. Only with `target: "docker"`. */
  serverUrl?: string
}

export function initOptions(parsed: ParsedCommand): InitOptions {
  const target = stringOption(parsed.values.target)
  if (target !== undefined && target !== 'cloudflare' && target !== 'docker') {
    throw new CliError('--target must be "cloudflare" or "docker"')
  }
  return { noPin: parsed.values['no-pin'] === true, target, serverUrl: stringOption(parsed.values['server-url']) }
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

/** The first file under `root` matching `glob` whose text holds `needle` (any file without one); null when none does. */
async function findFile(root: string, glob: string, needle?: string): Promise<string | null> {
  for await (const file of new Bun.Glob(glob).scan({ cwd: root })) {
    if (file.includes('/Pods/') || file.includes('/build/')) continue
    if (needle === undefined || (await Bun.file(join(root, file)).text()).includes(needle)) return file
  }
  return null
}

/** What to do next in a React Native project: the plugin for Expo, the edits `native-blocks.ts` holds for a bare app. */
async function rnNextSteps(ctx: Context, root: string, expo: boolean): Promise<void> {
  if (expo) {
    ctx.out('Next, add the plugin and the packages:')
    ctx.out('  npx expo install react-native-torq react-native-nitro-modules')
    ctx.out('  in app.json (or app.config.js): "plugins": ["react-native-torq"]')
    ctx.out('  npx expo prebuild')
    ctx.out('torq.json holds publicKeys: commit it, so an EAS or CI prebuild has the keys.')
    return
  }
  const swift = (await findFile(root, 'ios/**/*.swift', 'override func bundleURL()')) ?? 'ios/<App>/AppDelegate.swift'
  const kotlin = (await findFile(root, 'android/app/src/main/**/MainApplication.kt')) ?? 'MainApplication.kt'
  ctx.out('Next, install react-native-torq and react-native-nitro-modules, run `pod install`, and make these edits.')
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

export async function runInit(ctx: Context, options: InitOptions = {}): Promise<void> {
  const { noPin = false, target } = options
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
  if (await Bun.file(torqJsonPath(root)).exists()) throw new CliError('torq.json already exists; init does nothing')
  const privateKeyPath = join(root, '.torq/private-key.pem')
  if (await Bun.file(privateKeyPath).exists())
    throw new CliError('.torq/private-key.pem already exists; init does not overwrite keys')
  const backupPath = join(root, '.torq/backup-private-key.pem')
  if (await Bun.file(backupPath).exists())
    throw new CliError('.torq/backup-private-key.pem already exists; init does not overwrite keys')

  const name = app === null ? await rnAppName(root) : app.name
  const appId = app === null ? rnAppId(name) : name.toLowerCase()
  if (!/^[a-z0-9-]{1,64}$/.test(appId)) {
    throw new CliError(
      app === null
        ? `torq init: the app name "${name}" does not make a valid appId`
        : `app.json name "${name}" does not make a valid appId`,
    )
  }
  const keys = await generateKeyPair()
  const backup = await generateKeyPair()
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
  await writeTorqConfig(root, config)
  await mkdir(join(root, '.torq'), { recursive: true })
  // Bun.write ignores `mode`, so node:fs writes the keys owner-only.
  await writeFile(privateKeyPath, keys.privatePem, { mode: 0o600 })
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  await writeFile(backupPath, backup.privatePem, { mode: 0o600 })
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
    await rnNextSteps(ctx, root, expo)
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
