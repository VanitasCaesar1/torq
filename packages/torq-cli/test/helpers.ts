import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '../src/context'

export const FRAMEWORK_ID = 'a'.repeat(63) + '1'

/** What NitroUI's split writes around the app: the framework id check at the top. */
export function sampleAppCode(extra = ''): string {
  return `var NitroExample = (function () {
  const framework = globalThis.__nitroUIFramework
  if (framework?.id !== "${FRAMEWORK_ID}") throw new Error('Rebuild the app and its bytecode with the same native framework.')
  return framework.start({"./app.js": function(require, module, exports) {
${extra}
}}, "./app.js")
})()
`
}

export async function makeApp(appJson: object = { name: 'MyApp' }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'torq-cli-test-'))
  await writeFile(join(root, 'app.json'), JSON.stringify(appJson))
  await mkdir(join(root, 'src'), { recursive: true })
  return root
}

export function makeContext(
  cwd: string,
  env: Record<string, string | undefined> = {},
  stdin?: string,
  /** What a person types at a hidden prompt: one answer for every prompt, or a list used one prompt at a time. */
  secret?: string | string[],
  /** What a person answers when asked to confirm. Without it, a command that asks fails. */
  confirmation?: boolean,
  /** Each question asked, in order. */
  questions: string[] = [],
  /** Each hidden prompt shown, in order. */
  prompts: string[] = [],
): { ctx: Context; lines: string[] } {
  const lines: string[] = []
  const readStdin = () =>
    stdin === undefined ? Promise.reject(new Error('no stdin expected')) : Promise.resolve(stdin)
  const answers = Array.isArray(secret) ? [...secret] : null
  const readSecret = (prompt: string, instead: string) => {
    prompts.push(prompt)
    if (secret === undefined) return Promise.reject(new Error('no prompt expected'))
    if (answers === null) return Promise.resolve(secret as string)
    const next = answers.shift()
    return next === undefined
      ? Promise.reject(new Error(`more prompts than answers: ${prompt}${instead}`))
      : Promise.resolve(next)
  }
  return {
    ctx: {
      cwd,
      env,
      out: (line) => lines.push(line),
      err: (line) => console.error(line),
      fetch: globalThis.fetch,
      readStdin,
      readSecret,
      confirm: (question) => {
        questions.push(question)
        return confirmation === undefined
          ? Promise.reject(new Error('no question expected'))
          : Promise.resolve(confirmation)
      },
    },
    lines,
  }
}
