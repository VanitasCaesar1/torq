// The Android half of `torq build` (docs/designs/ship.md, D9, D10, D13): the toolchain checks, the upload key, the Gradle
// run that signs and numbers the bundle, and the checks on the file it makes. Every process goes through a runner, so a
// test can fake Gradle and keytool. The store passwords reach Gradle only through its environment, never its arguments.
import { existsSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Framework } from 'torq-protocol'
import { CliError } from '../errors'
import { childEnvironment, type Runner } from './certs'
import { childEnv } from './env'
import { materialise, readStore } from './store'
import type { Session } from './session'
import type { StreamRunner } from './stream'

type Env = Record<string, string | undefined>

const MIN_JAVA = 17
const KEYSTORE_FILE = 'upload.jks'
const UPLOAD_FILE = 'upload.json'
/** Where the Android Gradle Plugin writes a release bundle, under `android/`. */
const BUNDLE_DIR = 'app/build/outputs/bundle/release'

/** What the Android build needs from the machine. */
export interface Toolchain {
  androidDir: string
}

/** The major version in `java -version`'s first line: `"17.0.9"` is 17, and the old `"1.8.0_392"` is 8. */
function javaMajor(text: string): number | null {
  const match = /version "(\d+)(?:\.(\d+))?/.exec(text)
  if (match === null) return null
  const major = Number(match[1])
  return major === 1 ? Number(match[2] ?? 0) : major
}

/** JDK 17 or later (`JAVA_HOME`, else `PATH`), the Android SDK (`ANDROID_HOME` or `ANDROID_SDK_ROOT`) and `android/gradlew`. */
export async function checkToolchain(root: string, env: Env, tool: Runner): Promise<Toolchain> {
  const home = env.JAVA_HOME?.trim()
  const java = home ? join(home, 'bin', 'java') : 'java'
  let version: string | null = null
  try {
    const result = await tool([java, '-version'], childEnvironment(env, {}))
    if (result.code === 0) version = (result.stderr + result.stdout).split('\n')[0] ?? ''
  } catch {
    // Not found: the message below says what to do.
  }
  if (version === null)
    throw new CliError(`Java was not found. Install JDK ${MIN_JAVA} or later and set JAVA_HOME, or put java on PATH`)
  const major = javaMajor(version)
  if (major === null || major < MIN_JAVA)
    throw new CliError(
      `Android builds need JDK ${MIN_JAVA} or later, and this is ${version.trim()}. Set JAVA_HOME to a newer JDK`,
    )
  const sdk = env.ANDROID_HOME?.trim() || env.ANDROID_SDK_ROOT?.trim()
  if (!sdk || !existsSync(sdk))
    throw new CliError('the Android SDK was not found. Set ANDROID_HOME (or ANDROID_SDK_ROOT) to its folder')
  const androidDir = join(root, 'android')
  if (!existsSync(join(androidDir, 'gradlew')))
    throw new CliError(
      'android/gradlew was not found. Run the build in a React Native or NitroUI app with an android/ folder',
    )
  return { androidDir }
}

/** The upload key: its keystore on disk (in the session's folder when it came from `TORQ_STORE_ANDROID`) and its facts. */
export interface AndroidKey {
  keystore: string
  alias: string
  /** The signing certificate's SHA-256, lower-case hex, as `credentials import-android` recorded it. */
  sha256: string
  storePassword: string
  keyPassword: string
}

/** Reads `upload.jks` and `upload.json` from the store, registering every secret, and puts the keystore on disk. */
export async function readAndroidKey(
  root: string,
  env: Env,
  session: Session,
  register: (value: string) => void,
): Promise<AndroidKey> {
  const store = await readStore(root, 'android', env, register)
  const info = store.files.get(UPLOAD_FILE)
  if (!store.files.has(KEYSTORE_FILE) || info === undefined)
    throw new CliError('no upload keystore is stored. Run `torq credentials import-android` first')
  let facts: Record<string, unknown>
  try {
    facts = JSON.parse(info.toString('utf8')) as Record<string, unknown>
  } catch {
    throw new CliError('the stored upload.json is not valid JSON. Import the keystore again')
  }
  const text = (name: string): string => {
    const value = facts[name]
    if (typeof value !== 'string' || value === '')
      throw new CliError(`the stored upload.json has no ${name}. Import the keystore again`)
    return value
  }
  const key = {
    alias: text('alias'),
    sha256: text('sha256').toLowerCase(),
    storePassword: text('storePassword'),
    keyPassword: text('keyPassword'),
  }
  register(key.storePassword)
  register(key.keyPassword)
  return { ...key, keystore: join(await materialise(store, session), KEYSTORE_FILE) }
}

/** The init script's name in the session's folder. */
export const RELEASE_SCRIPT = 'torq-release.gradle'

/** The project properties Torq gives Gradle. Plain names: `gradlew` runs under `/bin/sh`, and Ubuntu's (dash) drops an
 * environment variable whose name is not a shell identifier, such as `ORG_GRADLE_PROJECT_android.injected.…`. */
export const GRADLE_PROPERTIES = {
  storeFile: 'torqUploadStoreFile',
  keyAlias: 'torqUploadKeyAlias',
  storePassword: 'torqUploadStorePassword',
  keyPassword: 'torqUploadKeyPassword',
  versionCode: 'torqVersionCode',
} as const

/**
 * A Gradle init script that signs and numbers the app's release build from Torq's properties. The Android Gradle Plugin
 * has its own `android.injected.*` properties, but CI showed a React Native 0.89 `bundleRelease` keeping the project's
 * versionCode with them, and their password variables never reach Gradle on Linux (see `GRADLE_PROPERTIES`). So:
 * - `finalizeDsl`, which runs after the project's own `android {}` block, adds a signing config and gives it to the
 *   release build type;
 * - `onVariants` sets the release variant's versionCode on every output.
 * A missing property is an error, never a silent fallback to the project's signing. The script holds no secret and
 * changes no project file; it lives in the session's folder and goes with it.
 */
export const RELEASE_INIT_SCRIPT = `// Written by torq build for one run, then removed with its session folder.
gradle.beforeProject { project ->
  if (project.path != ':app') return
  project.pluginManager.withPlugin('com.android.application') {
    def prop = { String name ->
      def value = project.findProperty(name)?.toString()
      if (!value) throw new GradleException("torq build: Gradle did not receive the property " + name)
      value
    }
    def components = project.extensions.getByName('androidComponents')
    components.finalizeDsl({ android ->
      def upload = android.signingConfigs.maybeCreate('torqUpload')
      upload.storeFile = project.file(prop('${GRADLE_PROPERTIES.storeFile}'))
      upload.storePassword = prop('${GRADLE_PROPERTIES.storePassword}')
      upload.keyAlias = prop('${GRADLE_PROPERTIES.keyAlias}')
      upload.keyPassword = prop('${GRADLE_PROPERTIES.keyPassword}')
      android.buildTypes.getByName('release').signingConfig = upload
    } as org.gradle.api.Action)
    def number = Integer.parseInt(prop('${GRADLE_PROPERTIES.versionCode}'))
    components.onVariants(components.selector().withBuildType('release'), { variant ->
      variant.outputs.each { output -> output.versionCode.set(number) }
    } as org.gradle.api.Action)
  }
}
`

/**
 * The Gradle arguments: the init script, then the keystore, alias and number as project properties. No password. A
 * store build keeps every ABI the project builds, so NitroUI gets no `-PnitroUIAbis` (pack-smoke passes it only for
 * speed).
 */
export function gradleArguments(key: AndroidKey, buildNumber: number, initScript: string): string[] {
  return [
    './gradlew',
    ':app:bundleRelease',
    '--no-daemon',
    '--init-script',
    initScript,
    `-P${GRADLE_PROPERTIES.storeFile}=${key.keystore}`,
    `-P${GRADLE_PROPERTIES.keyAlias}=${key.alias}`,
    `-P${GRADLE_PROPERTIES.versionCode}=${buildNumber}`,
  ]
}

/** `childEnv` (no `TORQ_*`) plus the two store passwords as Gradle project properties, which only Gradle gets (D10). */
export function gradleEnvironment(env: Env, key: AndroidKey): Record<string, string> {
  return {
    ...childEnv(env),
    [`ORG_GRADLE_PROJECT_${GRADLE_PROPERTIES.storePassword}`]: key.storePassword,
    [`ORG_GRADLE_PROJECT_${GRADLE_PROPERTIES.keyPassword}`]: key.keyPassword,
  }
}

/** Builds the signed bundle and returns the one `.aab` Gradle made. An older one in the folder is removed first. */
export async function runGradle(input: {
  toolchain: Toolchain
  key: AndroidKey
  buildNumber: number
  framework: Framework
  session: Session
  env: Env
  run: StreamRunner
  log: (line: string) => void
}): Promise<string> {
  const folder = join(input.toolchain.androidDir, BUNDLE_DIR)
  for (const name of await readdir(folder).catch(() => [] as string[]))
    if (name.endsWith('.aab')) await rm(join(folder, name), { force: true })
  const initScript = join(input.session.dir, RELEASE_SCRIPT)
  await writeFile(initScript, RELEASE_INIT_SCRIPT, { mode: 0o600 })
  const code = await input.run(gradleArguments(input.key, input.buildNumber, initScript), {
    cwd: input.toolchain.androidDir,
    env: gradleEnvironment(input.env, input.key),
    onLine: input.log,
  })
  if (code !== 0) throw new CliError(`Gradle failed (exit ${code}). Its output is above`)
  const made = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith('.aab'))
  if (made.length !== 1)
    throw new CliError(
      `Gradle finished but ${made.length === 0 ? 'made no' : 'made more than one'} .aab in android/${BUNDLE_DIR}`,
    )
  return join(folder, made[0] as string)
}

/** A file name part from a version name: letters, digits and `._+-` only, so no name can leave `.torq/builds/`. */
export const safeName = (text: string): string => text.replace(/[^A-Za-z0-9._+-]/g, '_')

/**
 * `keytool -printcert -jarfile`: the bundle must be signed with the stored upload key (its SHA-256 is in upload.json), and
 * never with Gradle's debug key.
 */
export async function checkSigner(aab: string, expectedSha256: string, env: Env, tool: Runner): Promise<void> {
  const result = await tool(['keytool', '-printcert', '-jarfile', aab], childEnvironment(env, {}))
  const text = result.stdout + result.stderr
  if (/^\s*Owner:.*CN=Android Debug/im.test(text))
    throw new CliError(
      'the bundle is signed with the Android debug key, not the stored upload key. Nothing was uploaded',
    )
  const found = [...text.matchAll(/SHA-?256:\s*([0-9A-F:]{95})/gi)].map((match) =>
    (match[1] as string).replaceAll(':', '').toLowerCase(),
  )
  if (result.code !== 0 || found.length === 0)
    throw new CliError('keytool found no signature on the bundle, so it is not signed with the upload key')
  if (!found.includes(expectedSha256))
    throw new CliError(
      'the bundle is signed with a key other than the stored upload key (its SHA-256 differs from upload.json)',
    )
}
