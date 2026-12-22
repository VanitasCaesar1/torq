// `torq sim build` (docs/designs/simulators.md, "The sim build"): a Release APK of the app that trusts only a key made
// for it and asks only 127.0.0.1 for updates. An overlay in a temporary folder replaces the `dev.torq.*` entries, so no
// tracked file changes and the framework id stays the store build's. The key lives in `sim.json` beside the APK.
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { generateKeyPair, sha256Hex, type Framework } from 'torq-protocol'
import { readArtifact, type ArtifactInfo } from '../artifact/read'
import { buildBundle, type BuildDeps } from '../bundle/build'
import { buildRnBundle, rnIdentity, type RnBuildDeps } from '../bundle/rn/build'
import { proveArtifact } from '../commands/binaries'
import { readAppJson, type TorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { childEnvironment, type Runner } from '../ship/certs'
import { childEnv } from '../ship/env'
import { checkToolchain, runGradleTask } from '../ship/gradle'
import { prepareProject } from '../ship/project'
import { closeSession, openSession, recoverSessions } from '../ship/session'
import type { StreamRunner } from '../ship/stream'

declare const __TORQ_CLI_VERSION__: string | undefined

type Env = Record<string, string | undefined>

/** Where a sim build asks for updates: the port a check forwards to its local server. */
export const SIM_SERVER = 'http://127.0.0.1:47187'
export const SIM_CHANNEL = 'torq-sim'
export const SIM_ABIS = ['x86_64', 'arm64-v8a'] as const
export type SimAbi = (typeof SIM_ABIS)[number]

/** With `banner: false` or no banner in the output, any release id does. */
const PLACEHOLDER_RELEASE_ID = '00000000-0000-7000-8000-000000000000'
/** Where the Android Gradle Plugin writes a release APK, under `android/`. */
const APK_DIR = 'app/build/outputs/apk/release'
const MAIN = 'android/app/src/main'
const NETWORK_CONFIG = 'torq_sim_network'
/** Android's published debug keystore defaults: public values, not secrets. */
const DEBUG_ALIAS = 'androiddebugkey'
const DEBUG_PASSWORD = 'android'

export const STORE_PASSWORD_VARIABLE = 'TORQ_SIM_STORE_PASSWORD'
export const KEY_PASSWORD_VARIABLE = 'TORQ_SIM_KEY_PASSWORD'

/** `sim.json`, beside `app.apk`. `privateKey` signs the updates a check gives this APK, and nothing else trusts it. */
export interface SimBuildInfo {
  v: 1
  appId: string
  applicationId: string
  framework: Framework
  frameworkId: string
  abi: SimAbi
  apkSha256: string
  commit: string | null
  dirty: boolean
  codeSha256: string
  versionName: string
  versionCode: number
  publicKey: string
  privateKey: string
  madeAt: string
  torqVersion: string
}

/** A sim build as a check needs it. A host's slot never gets the key, which stays on the developer's machine. */
export interface CheckedBuild {
  apk: string
  info: Omit<SimBuildInfo, 'privateKey'> & { privateKey?: string }
}

export interface SimBuild {
  dir: string
  apk: string
  info: SimBuildInfo
}

// ---- The overlay --------------------------------------------------------------------------------------------------

/**
 * The manifest laid over the app's. It has the highest priority, so these values replace the project's, and signed
 * answers are written out as `false` so the app's own `true` does not survive the merge. `publicKey` is
 * `<keyId>:<base64 SPKI>`.
 */
export function overlayManifest(publicKey: string): string {
  const meta = (name: string, value: string) =>
    `    <meta-data android:name="dev.torq.${name}" android:value="${value}" tools:replace="android:value" />`
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <application android:networkSecurityConfig="@xml/${NETWORK_CONFIG}" tools:replace="android:networkSecurityConfig">
${meta('SERVER', SIM_SERVER)}
${meta('CHANNEL', SIM_CHANNEL)}
${meta('PUBLIC_KEYS', publicKey)}
${meta('SIGNED_ANSWERS', 'false')}
    <meta-data android:name="dev.torq.SIM" android:value="true" />
  </application>
</manifest>
`
}

/** An XML text without its comments, so a commented-out element is never read. */
const uncommented = (xml: string): string => xml.replace(/<!--[\s\S]*?-->/g, '')

const attributeOf = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`).exec(tag)?.[2]

/**
 * What the app's main manifest says about the network: the `res/xml` file it names as its network security config, and
 * whether it allows clear text everywhere. Only a literal `true` counts for the second: React Native's
 * `${'$'}{usesCleartextTraffic}` placeholder is false in a release build.
 */
export function appNetworkSettings(manifest: string): { resource: string | null; clearText: boolean } {
  const tag = /<application\b(?:[^>"']|"[^"]*"|'[^']*')*>/.exec(uncommented(manifest))?.[0] ?? ''
  const named = attributeOf(tag, 'android:networkSecurityConfig')
  const resource = named === undefined ? null : /^@xml\/([A-Za-z0-9_]+)$/.exec(named)?.[1]
  if (resource === undefined)
    throw new CliError(
      `${MAIN}/AndroidManifest.xml sets android:networkSecurityConfig to "${named}", which Torq cannot find as a file. torq sim build copies a config named @xml/<name> from ${MAIN}/res/xml`,
    )
  return { resource, clearText: attributeOf(tag, 'android:usesCleartextTraffic') === 'true' }
}

/** Whether the app's config lets 127.0.0.1 use clear text, or null when it has no rule that names it. */
function loopbackPermitted(xml: string): boolean | null {
  const permitted = (tag: string) => {
    const value = attributeOf(tag, 'cleartextTrafficPermitted')
    return value === undefined ? undefined : value === 'true'
  }
  const base = permitted(/<base-config\b[^>]*>/.exec(xml)?.[0] ?? '')
  const open: (boolean | undefined)[] = []
  for (const match of xml.matchAll(/<(\/?)(domain-config|domain)\b([^>]*)>([^<]*)/g)) {
    const [, closing, element, attributes, text] = match as unknown as string[]
    if (element === 'domain-config') {
      if (closing) open.pop()
      else open.push(permitted(attributes as string) ?? open.at(-1))
    } else if (!closing && (text as string).trim() === '127.0.0.1') return open.at(-1) ?? base ?? false
  }
  return null
}

const LOOPBACK_RULE = `  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
`

/**
 * The sim build's network security config: the app's own (`own`, its text) with one more rule for 127.0.0.1, or only
 * that rule. With a config present Android ignores `usesCleartextTraffic`, so an app with no config that allows clear
 * text everywhere (`clearText`) gets a base rule that keeps doing so.
 */
export function simNetworkConfig(input: { own: string | null; clearText: boolean }): string {
  if (input.own === null) {
    const base = input.clearText ? '  <base-config cleartextTrafficPermitted="true" />\n' : ''
    return `<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n${base}${LOOPBACK_RULE}</network-security-config>\n`
  }
  const own = uncommented(input.own)
  const named = loopbackPermitted(own)
  // Android refuses a config that names a domain twice, so a rule of the app's own for 127.0.0.1 has to do.
  if (named === true) return own
  if (named === false)
    throw new CliError(
      'the app\'s network security config has a rule for 127.0.0.1 that does not allow clear text, so a sim build could not ask for updates. Add cleartextTrafficPermitted="true" to that rule',
    )
  const end = own.lastIndexOf('</network-security-config>')
  if (end < 0) throw new CliError("the app's network security config has no </network-security-config> to add to")
  return `${own.slice(0, end)}${LOOPBACK_RULE}${own.slice(end)}`
}

/** The sim build's config for the project in `root`, from its main manifest and the file that names. */
async function projectNetworkConfig(root: string): Promise<string> {
  const manifest = await readFile(join(root, MAIN, 'AndroidManifest.xml'), 'utf8').catch(() => null)
  if (manifest === null) throw new CliError(`${MAIN}/AndroidManifest.xml was not found`)
  const { resource, clearText } = appNetworkSettings(manifest)
  if (resource === null) return simNetworkConfig({ own: null, clearText })
  const file = `${MAIN}/res/xml/${resource}.xml`
  const own = await readFile(join(root, file), 'utf8').catch(() => null)
  if (own === null)
    throw new CliError(
      `${MAIN}/AndroidManifest.xml names @xml/${resource} as its network security config, but ${file} does not exist. torq sim build copies that file and adds one rule, so it has to be there`,
    )
  return simNetworkConfig({ own, clearText })
}

// ---- Gradle -------------------------------------------------------------------------------------------------------

/** The project properties the init script reads. Plain names, as for `GRADLE_PROPERTIES` in ship/build-android.ts. */
export const SIM_PROPERTIES = {
  storeFile: 'torqSimStoreFile',
  keyAlias: 'torqSimKeyAlias',
  storePassword: 'torqSimStorePassword',
  keyPassword: 'torqSimKeyPassword',
  manifest: 'torqSimManifest',
  res: 'torqSimRes',
} as const

/**
 * The Gradle init script of a sim build. It signs the release build type with the sim keystore and adds the overlay
 * manifest and resources to the release variant. Every value comes from a property, so nothing is pasted into Groovy,
 * and no project file changes.
 */
export const SIM_INIT_SCRIPT = `// Written by torq sim build for one run, then removed with its temporary folder.
gradle.beforeProject { project ->
  if (project.path != ':app') return
  project.pluginManager.withPlugin('com.android.application') {
    def prop = { String name ->
      def value = project.findProperty(name)?.toString()
      if (!value) throw new GradleException("torq sim build: Gradle did not receive the property " + name)
      value
    }
    def components = project.extensions.getByName('androidComponents')
    components.finalizeDsl({ android ->
      def key = android.signingConfigs.maybeCreate('torqSim')
      key.storeFile = project.file(prop('${SIM_PROPERTIES.storeFile}'))
      key.storePassword = prop('${SIM_PROPERTIES.storePassword}')
      key.keyAlias = prop('${SIM_PROPERTIES.keyAlias}')
      key.keyPassword = prop('${SIM_PROPERTIES.keyPassword}')
      android.buildTypes.getByName('release').signingConfig = key
    } as org.gradle.api.Action)
    components.onVariants(components.selector().withBuildType('release'), { variant ->
      variant.sources.manifests.addStaticManifestFile(prop('${SIM_PROPERTIES.manifest}'))
      variant.sources.res.addStaticSourceDirectory(prop('${SIM_PROPERTIES.res}'))
    } as org.gradle.api.Action)
  }
}
`

/** The keystore a sim build is signed with, and where it came from. */
export interface SimKeystore {
  path: string
  alias: string
  storePassword: string
  keyPassword: string
  source: 'torq.json' | 'debug' | 'new'
}

/**
 * The first of: torq.json's `sim.keystore`, the project's `android/app/debug.keystore`, and a key made in `tmp`. The
 * upload key in `.torq/store` is never read.
 */
export async function chooseKeystore(input: {
  root: string
  sim: TorqConfig['sim']
  env: Env
  tool: Runner
  tmp: string
  register: (value: string) => void
}): Promise<SimKeystore> {
  const { root, sim, env } = input
  if (sim?.keystore !== undefined && sim.alias !== undefined) {
    const path = resolve(root, sim.keystore)
    if (!existsSync(path)) throw new CliError(`torq.json: sim.keystore ${sim.keystore} does not exist`)
    const password = (name: string): string => {
      const value = env[name]
      if (value === undefined || value === '')
        throw new CliError(`torq.json names sim.keystore, so set ${name} to its password`)
      // The debug default is a public word, and masking it would blank every "android" Torq prints.
      if (value !== DEBUG_PASSWORD) input.register(value)
      return value
    }
    const storePassword = password(STORE_PASSWORD_VARIABLE)
    const keyPassword = password(KEY_PASSWORD_VARIABLE)
    return { path, alias: sim.alias, storePassword, keyPassword, source: 'torq.json' }
  }
  const defaults = { alias: DEBUG_ALIAS, storePassword: DEBUG_PASSWORD, keyPassword: DEBUG_PASSWORD }
  const debug = join(root, 'android/app/debug.keystore')
  if (existsSync(debug)) return { path: debug, ...defaults, source: 'debug' }
  const path = join(input.tmp, 'sim.keystore')
  const home = env.JAVA_HOME?.trim()
  const keytool = home ? join(home, 'bin', 'keytool') : 'keytool'
  const made = await input.tool(
    [
      keytool,
      '-genkeypair',
      ...['-keystore', path, '-storetype', 'PKCS12', '-alias', DEBUG_ALIAS],
      ...['-storepass', DEBUG_PASSWORD, '-keypass', DEBUG_PASSWORD],
      ...['-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Torq sim'],
    ],
    childEnvironment(env, {}),
  )
  if (made.code !== 0) throw new CliError(`keytool could not make a signing key (exit ${made.code})`)
  return { path, ...defaults, source: 'new' }
}

/** The Gradle arguments after the task. No password: those go through the environment. */
export function simGradleArguments(input: {
  initScript: string
  keystore: SimKeystore
  manifest: string
  res: string
  framework: Framework
  abi: SimAbi
}): string[] {
  const abiProperty = input.framework === 'nitro-ui' ? 'nitroUIAbis' : 'reactNativeArchitectures'
  return [
    '--init-script',
    input.initScript,
    `-P${SIM_PROPERTIES.storeFile}=${input.keystore.path}`,
    `-P${SIM_PROPERTIES.keyAlias}=${input.keystore.alias}`,
    `-P${SIM_PROPERTIES.manifest}=${input.manifest}`,
    `-P${SIM_PROPERTIES.res}=${input.res}`,
    `-P${abiProperty}=${input.abi}`,
  ]
}

/** `childEnv` (no `TORQ_*`) plus the two keystore passwords as Gradle project properties, which only Gradle gets. */
export function simGradleEnvironment(env: Env, keystore: SimKeystore): Record<string, string> {
  return {
    ...childEnv(env),
    [`ORG_GRADLE_PROJECT_${SIM_PROPERTIES.storePassword}`]: keystore.storePassword,
    [`ORG_GRADLE_PROJECT_${SIM_PROPERTIES.keyPassword}`]: keystore.keyPassword,
  }
}

// ---- Sim builds on disk -------------------------------------------------------------------------------------------

/** The cache key `--key-only` prints. A build stays good until the framework id changes. */
export const simBuildKey = (frameworkId: string, abi: SimAbi): string => `${frameworkId}-${abi}`

export const simBuildDir = (root: string, frameworkId: string, abi: SimAbi): string =>
  join(root, '.torq', 'sim', 'builds', `${frameworkId.slice(0, 12)}-${abi}`)

const TEXT_FIELDS = [
  'appId',
  'applicationId',
  'framework',
  'frameworkId',
  'abi',
  'apkSha256',
  'codeSha256',
  'versionName',
  'publicKey',
  'privateKey',
  'madeAt',
  'torqVersion',
] as const

/**
 * The sim build in `dir`: null when there is none, and `broken` when it cannot be used, or not as the build of
 * `expected`.
 */
export async function readSimBuild(
  dir: string,
  expected?: { frameworkId: string; abi: SimAbi },
): Promise<SimBuild | { broken: string } | null> {
  if (!existsSync(dir)) return null
  let info: SimBuildInfo
  try {
    info = JSON.parse(await readFile(join(dir, 'sim.json'), 'utf8')) as SimBuildInfo
  } catch {
    return { broken: 'sim.json is missing or not JSON' }
  }
  if (info?.v !== 1) return { broken: 'sim.json is not version 1' }
  const missing = TEXT_FIELDS.find((field) => typeof info[field] !== 'string' || info[field] === '')
  if (missing !== undefined || typeof info.versionCode !== 'number')
    return { broken: `sim.json has no ${missing ?? 'versionCode'}` }
  if (expected !== undefined && info.frameworkId !== expected.frameworkId)
    return { broken: 'it is for other native code' }
  if (expected !== undefined && info.abi !== expected.abi) return { broken: `it is for ${info.abi}` }
  const apk = join(dir, 'app.apk')
  const bytes = await readFile(apk).catch(() => null)
  if (bytes === null) return { broken: 'app.apk is missing' }
  if ((await sha256Hex(new Uint8Array(bytes))) !== info.apkSha256) return { broken: 'app.apk is not the one it names' }
  return { dir, apk, info }
}

/** The usable sim build of `frameworkId` and `abi` under `root`, or null. */
export async function findSimBuild(root: string, frameworkId: string, abi: SimAbi): Promise<SimBuild | null> {
  const found = await readSimBuild(simBuildDir(root, frameworkId, abi), { frameworkId, abi })
  return found !== null && !('broken' in found) ? found : null
}

/** Puts `app.apk` and `sim.json` into `dir`, each through a temporary file. `sim.json` goes last: it names the APK. */
async function copySimBuild(build: SimBuild, dir: string): Promise<SimBuild> {
  if (resolve(dir) === resolve(build.dir)) return build
  await mkdir(dir, { recursive: true })
  const apk = join(dir, 'app.apk')
  const tmp = await mkdtemp(join(dir, '.new-'))
  try {
    await copyFile(build.apk, join(tmp, 'app.apk'))
    await writeFile(join(tmp, 'sim.json'), await readFile(join(build.dir, 'sim.json')), { mode: 0o600 })
    await rename(join(tmp, 'app.apk'), apk)
    await rename(join(tmp, 'sim.json'), join(dir, 'sim.json'))
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
  return { dir, apk, info: build.info }
}

// ---- The checkout -------------------------------------------------------------------------------------------------

export interface SimBuildDeps {
  build: BuildDeps
  rnBuild: RnBuildDeps
  /** Expo, `nitro-ui` and Gradle: output goes to the person as it arrives. */
  run: StreamRunner
  /** `java` and `keytool`: short commands whose output is read. */
  tool: Runner
}

export interface Checkout {
  root: string
  config: TorqConfig
  framework: Framework
  expo: boolean
}

/** The checkout's framework id and its app code's hash, for Android. It builds the JavaScript and no native code. */
async function checkoutCode(
  checkout: Checkout,
  deps: SimBuildDeps,
): Promise<{ frameworkId: string; codeSha256: string }> {
  const { root, config, expo } = checkout
  if (checkout.framework === 'nitro-ui') {
    const { frameworkId, codeSha256 } = await buildBundle(
      {
        root,
        app: await readAppJson(root),
        platform: 'android',
        nitro: await deps.build.resolve(root),
        releaseId: PLACEHOLDER_RELEASE_ID,
        sourceMap: false,
        banner: false,
      },
      deps.build,
    )
    return { frameworkId, codeSha256 }
  }
  const built = await buildRnBundle(
    { root, config, platform: 'android', expo, releaseId: PLACEHOLDER_RELEASE_ID, sourceMap: false },
    deps.rnBuild,
  )
  await rm(built.tmp, { recursive: true, force: true })
  return { frameworkId: built.frameworkId, codeSha256: built.codeSha256 }
}

/** The framework id alone. For React Native that is the fingerprint, with no bundle. */
export async function checkoutFrameworkId(checkout: Checkout, deps: SimBuildDeps): Promise<string> {
  if (checkout.framework === 'nitro-ui') return (await checkoutCode(checkout, deps)).frameworkId
  const { root, config } = checkout
  return (await rnIdentity({ root, config, platform: 'android' }, deps.rnBuild)).frameworkId
}

// ---- The build ----------------------------------------------------------------------------------------------------

/** What differs between the APK Gradle made and the sim build that was asked for. */
export function simMismatches(info: ArtifactInfo, expected: { appId: string; publicKey: string }): string[] {
  const { config } = info
  const wrong = (name: string, ok: boolean) => (ok ? [] : [name])
  return [
    ...wrong('the app id', config.appId === expected.appId),
    ...wrong('the channel', config.channel === SIM_CHANNEL),
    ...wrong('the server', config.server === SIM_SERVER),
    ...wrong('the public key', config.publicKeys.length === 1 && config.publicKeys[0] === expected.publicKey),
    ...wrong('signed answers', !config.signedAnswers),
    ...wrong('the SIM marker', config.sim),
  ]
}

export interface SimBuildResult {
  build: SimBuild
  /** False when a matching build was already there. */
  built: boolean
  /** How this run signed the APK; null when nothing was built. */
  keystore: SimKeystore['source'] | null
}

/**
 * Makes the sim build of the checkout for `abi`, or finds the matching one. With `out`, the files are also put there.
 * `log` gets progress and the tools' output.
 */
export async function makeSimBuild(
  ctx: Context,
  checkout: Checkout,
  options: { abi: SimAbi; out?: string },
  deps: SimBuildDeps,
  log: (line: string) => void,
): Promise<SimBuildResult> {
  const { root, config, framework, expo } = checkout
  const { abi, out } = options
  const register = (value: string): void => ctx.registerSecret?.(value)
  const deliver = async (build: SimBuild, built: boolean, keystore: SimKeystore['source'] | null) => ({
    build: out === undefined ? build : await copySimBuild(build, out),
    built,
    keystore,
  })

  const before = await checkoutFrameworkId(checkout, deps)
  const found = await readSimBuild(simBuildDir(root, before, abi), { frameworkId: before, abi })
  if (found !== null) {
    if ('broken' in found) log(`The sim build for this native code is broken (${found.broken}), so it is built again`)
    else if (found.info.appId !== config.appId)
      log(`The sim build for this native code is for app "${found.info.appId}", so it is built again`)
    else {
      register(found.info.privateKey)
      return deliver(found, false, null)
    }
  }

  await recoverSessions(ctx.env, deps.tool).catch(() => [])
  // Before the project steps, which may write files of their own.
  const git = await headCommit(root)
  await prepareProject({ root, framework, expo, platform: 'android', env: ctx.env, run: deps.run, log })
  const toolchain = await checkToolchain(root, ctx.env, deps.tool)
  const network = await projectNetworkConfig(root)
  const code = await checkoutCode(checkout, deps)

  const pair = await generateKeyPair()
  const publicKey = `${pair.keyId}:${pair.publicSpkiBase64}`
  register(pair.privatePem)

  const session = await openSession(ctx.env)
  try {
    const res = join(session.dir, 'res')
    const manifest = join(session.dir, 'AndroidManifest.xml')
    const initScript = join(session.dir, 'torq-sim.gradle')
    await mkdir(join(res, 'xml'), { recursive: true })
    await writeFile(join(res, 'xml', `${NETWORK_CONFIG}.xml`), network)
    await writeFile(manifest, overlayManifest(publicKey))
    await writeFile(initScript, SIM_INIT_SCRIPT, { mode: 0o600 })
    const keystore = await chooseKeystore({
      root,
      sim: config.sim,
      env: ctx.env,
      tool: deps.tool,
      tmp: session.dir,
      register,
    })

    log(`Building the sim build for ${abi}`)
    const apk = await runGradleTask({
      toolchain,
      task: ':app:assembleRelease',
      args: simGradleArguments({ initScript, keystore, manifest, res, framework, abi }),
      env: simGradleEnvironment(ctx.env, keystore),
      outputDir: APK_DIR,
      extension: '.apk',
      run: deps.run,
      log,
    })

    // Read the APK back: a build that is not what was asked for must never be checked.
    const info = await readArtifact(apk, undefined, framework)
    const wrong = simMismatches(info, { appId: config.appId, publicKey })
    if (wrong.length > 0)
      throw new CliError(
        `the APK Gradle made is not the sim build that was asked for: wrong ${wrong.join(', ')}. Check that nothing else in the project sets dev.torq values`,
      )
    if (framework === 'nitro-ui') {
      // A NitroUI APK holds no framework id; its embedded bundle proves it, as `register` does.
      const nitro = await deps.build.resolve(root)
      await proveArtifact(
        { root, artifact: apk, appId: config.appId, nitro, allowSim: true, progress: log },
        deps.build,
      )
    } else if (info.frameworkId !== code.frameworkId) {
      throw new CliError(
        `the APK's framework id (${info.frameworkId?.slice(0, 12)}) is not this checkout's (${code.frameworkId.slice(0, 12)}), so no update from here would run on it. Run the build again without changing files while it runs`,
      )
    }

    const at = info.binaryVersion.lastIndexOf('/')
    const bytes = new Uint8Array(await readFile(apk))
    // It lies where a release APK goes, and someone could hand that file out.
    await rm(apk, { force: true })
    const record: SimBuildInfo = {
      v: 1,
      appId: config.appId,
      applicationId: info.bundleId,
      framework,
      frameworkId: code.frameworkId,
      abi,
      apkSha256: await sha256Hex(bytes),
      commit: git?.commit ?? null,
      dirty: git?.dirty === true,
      codeSha256: code.codeSha256,
      versionName: info.binaryVersion.slice(0, at),
      versionCode: Number(info.binaryVersion.slice(at + 1)),
      publicKey,
      privateKey: pair.privatePem,
      madeAt: new Date().toISOString(),
      torqVersion: typeof __TORQ_CLI_VERSION__ === 'string' ? __TORQ_CLI_VERSION__ : 'dev',
    }

    // Written beside its final name and renamed, so a killed run leaves no half build.
    const dir = simBuildDir(root, code.frameworkId, abi)
    await mkdir(join(dir, '..'), { recursive: true })
    const staging = await mkdtemp(join(dir, '..', '.new-'))
    try {
      await writeFile(join(staging, 'app.apk'), bytes)
      await writeFile(join(staging, 'sim.json'), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      await rm(dir, { recursive: true, force: true })
      await rename(staging, dir)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    return await deliver({ dir, apk: join(dir, 'app.apk'), info: record }, true, keystore.source)
  } finally {
    await closeSession(session, { security: deps.tool, env: ctx.env })
  }
}
