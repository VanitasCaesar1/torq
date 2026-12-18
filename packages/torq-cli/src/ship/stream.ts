// Runs a long build tool (Gradle, Expo, `nitro-ui`) and hands each line of its output to the caller as it arrives, so the
// person sees progress. Every such process goes through a `StreamRunner`, which a test replaces.
import { CliError } from '../errors'

export interface StreamOptions {
  cwd: string
  /** Exactly the child's environment. */
  env: Record<string, string>
  onLine: (line: string) => void
}

/** Runs `argv` and returns its exit code. Standard output and error both go to `onLine`. */
export type StreamRunner = (argv: string[], options: StreamOptions) => Promise<number>

async function pump(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true })
    const lines = rest.split('\n')
    rest = lines.pop() ?? ''
    for (const line of lines) onLine(line.replace(/\r$/, ''))
  }
  rest += decoder.decode()
  if (rest !== '') onLine(rest)
}

export const spawnStream: StreamRunner = async (argv, { cwd, env, onLine }) => {
  let child: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>
  try {
    child = Bun.spawn(argv, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  } catch {
    throw new CliError(`${argv[0]} was not found or could not start. Install it, or check that the file is executable`)
  }
  const [code] = await Promise.all([child.exited, pump(child.stdout, onLine), pump(child.stderr, onLine)])
  return code
}
