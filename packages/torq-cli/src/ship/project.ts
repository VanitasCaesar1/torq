// The native project step of a build (docs/designs/ship.md, "How a build runs"): what makes the `android/` or `ios/`
// folder that Gradle or Xcode builds. Every step runs with `childEnv` and shows its output as it goes. PR 9 adds the
// iOS pods step to `projectSteps`.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Framework, Platform } from 'torq-protocol'
import { expoCliPath, nodeBinary } from '../bundle/rn/bundle'
import { CliError } from '../errors'
import { childEnv } from './env'
import type { StreamRunner } from './stream'

type Env = Record<string, string | undefined>

export interface ProjectStep {
  label: string
  argv: string[]
}

/** `node_modules/.bin/nitro-ui`, looked for in `root` and each folder above it, as Node looks for a package. */
function nitroUiBinary(root: string): string {
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', '.bin', 'nitro-ui')
    if (existsSync(candidate)) return candidate
    if (dirname(dir) === dir)
      throw new CliError("cannot find nitro-ui in node_modules/.bin. Install the app's dependencies first.")
  }
}

/** The commands that make the native project: Expo's prebuild, NitroUI's prepare, nothing for a bare React Native app. */
export function projectSteps(
  root: string,
  framework: Framework,
  expo: boolean,
  platform: Platform,
  env: Env,
): ProjectStep[] {
  if (framework === 'nitro-ui') return [{ label: 'nitro-ui prepare', argv: [nitroUiBinary(root), 'prepare'] }]
  if (expo) {
    return [
      {
        label: `expo prebuild (${platform})`,
        argv: [nodeBinary(env), expoCliPath(root), 'prebuild', '--clean', '--no-install', '--platform', platform],
      },
    ]
  }
  return []
}

/** Runs the steps in order and stops at the first that fails. `log` gets progress and each line of the tools' output. */
export async function prepareProject(input: {
  root: string
  framework: Framework
  expo: boolean
  platform: Platform
  env: Env
  run: StreamRunner
  log: (line: string) => void
}): Promise<void> {
  const { root, platform, log } = input
  for (const step of projectSteps(root, input.framework, input.expo, platform, input.env)) {
    log(`Running ${step.label}`)
    // `CI=1` keeps Expo from asking questions: nobody is at its standard input.
    const env = { ...childEnv(input.env), ...(input.expo ? { CI: '1' } : {}) }
    const code = await input.run(step.argv, { cwd: root, env, onLine: log })
    if (code !== 0) throw new CliError(`${step.label} failed (exit ${code})`)
  }
}
