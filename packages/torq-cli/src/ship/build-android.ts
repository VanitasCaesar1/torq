// The Android half of `torq build` (docs/designs/ship.md, D9, D10, D13): the upload key, the Gradle run that signs and
// numbers the bundle, and the checks on the file it makes. Every process goes through a runner, so a test can fake
// Gradle and keytool. The store passwords reach Gradle only through its environment, never its arguments.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Framework } from 'torq-protocol'
import { CliError } from '../errors'
import { childEnvironment, type Runner } from './certs'
import { childEnv } from './env'
import { runGradleTask, type Toolchain } from './gradle'
import { materialise, readStore } from './store'
import type { Session } from './session'
import type { StreamRunner } from './stream'

type Env = Record<string, string | undefined>

const KEYSTORE_FILE = 'upload.jks'
const UPLOAD_FILE = 'upload.json'
/** Where the Android Gradle Plugin writes a release bundle, under `android/`. */
const BUNDLE_DIR = 'app/build/outputs/bundle/release'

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
 * The Gradle arguments after the task: the init script, then the keystore, alias and number as project properties. No
 * password. A store build keeps every ABI the project builds, so NitroUI gets no `-PnitroUIAbis` (pack-smoke passes it
 * only for speed).
 */
export function gradleArguments(key: AndroidKey, buildNumber: number, initScript: string): string[] {
  return [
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
  const initScript = join(input.session.dir, RELEASE_SCRIPT)
  await writeFile(initScript, RELEASE_INIT_SCRIPT, { mode: 0o600 })
  return runGradleTask({
    toolchain: input.toolchain,
    task: ':app:bundleRelease',
    args: gradleArguments(input.key, input.buildNumber, initScript),
    env: gradleEnvironment(input.env, input.key),
    outputDir: BUNDLE_DIR,
    extension: '.aab',
    run: input.run,
    log: input.log,
  })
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
