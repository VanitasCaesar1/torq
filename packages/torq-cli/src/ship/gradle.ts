// What `torq build` and `torq sim build` share: the checks that the machine can build Android, and one Gradle task that
// makes one file. Every process goes through a runner, so a test can fake Gradle.
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CliError } from '../errors'
import { childEnvironment, type Runner } from './certs'
import type { StreamRunner } from './stream'

type Env = Record<string, string | undefined>

const MIN_JAVA = 17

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

/**
 * Runs `./gradlew <task> --no-daemon <args>` in `android/` and returns the one file it made with `extension` in
 * `outputDir` (relative to `android/`). Older files there are removed first, so the file is this run's. `env` is
 * exactly Gradle's environment.
 */
export async function runGradleTask(input: {
  toolchain: Toolchain
  task: string
  args: string[]
  env: Record<string, string>
  outputDir: string
  extension: `.${string}`
  run: StreamRunner
  log: (line: string) => void
}): Promise<string> {
  const { toolchain, extension, outputDir } = input
  const folder = join(toolchain.androidDir, outputDir)
  const list = async () => (await readdir(folder).catch(() => [] as string[])).filter((n) => n.endsWith(extension))
  for (const name of await list()) await rm(join(folder, name), { force: true })
  const code = await input.run(['./gradlew', input.task, '--no-daemon', ...input.args], {
    cwd: toolchain.androidDir,
    env: input.env,
    onLine: input.log,
  })
  if (code !== 0) throw new CliError(`Gradle failed (exit ${code}). Its output is above`)
  const made = await list()
  if (made.length !== 1)
    throw new CliError(
      `Gradle finished but ${made.length === 0 ? 'made no' : 'made more than one'} ${extension} in android/${outputDir}`,
    )
  return join(folder, made[0] as string)
}
