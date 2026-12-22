import { CliError } from './errors'

export interface Context {
  /** Directory the command was started in. */
  cwd: string
  env: Record<string, string | undefined>
  out: (line: string) => void
  /** One line for standard error: errors, warnings and progress that must stay out of piped output. */
  err: (line: string) => void
  /**
   * Prints one value on standard output without masking it. Only the commands that exist to show a token call it, and
   * a test holds the list of them.
   */
  outSecret?: (value: string) => void
  fetch: typeof fetch
  /** True when standard output is a terminal. `torq credentials export` refuses to print there. */
  stdoutIsTerminal?: boolean
  /** Tells the output masker about a secret value this run read, so nothing Torq prints repeats it. */
  registerSecret?: (value: string) => void
  /** Replaces every secret this run read in `text` with `***`. For text that goes somewhere other than `out` and `err`. */
  mask?: (text: string) => string
  /** Everything piped to the command's standard input. Refuses when standard input is a terminal. */
  readStdin: () => Promise<string>
  /**
   * Asks a person at the keyboard for a secret, without showing what they type. Refuses when standard input is a pipe,
   * and `instead` says what to do then.
   */
  readSecret: (prompt: string, instead: string) => Promise<string>
  /** Asks a person at the keyboard a yes or no question. Refuses when standard input is a pipe. */
  confirm?: (question: string) => Promise<boolean>
}

/** What a command that takes a secret reads it with. A person at a keyboard is told to pipe it, not left waiting. */
async function readPipedStdin(): Promise<string> {
  if (process.stdin.isTTY)
    throw new CliError('standard input is a terminal. Pipe the value in, for example: pbpaste | torq console email')
  return Bun.stdin.text()
}

/**
 * Reads one line from the terminal with echo off. The prompt goes to standard error, so a command whose output is piped
 * still shows it. Enter ends the line, Backspace edits it, Ctrl-C and Ctrl-D (on an empty line) cancel, and escape
 * sequences such as the arrow keys are skipped.
 */
async function promptHidden(prompt: string, instead: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new CliError(`standard input is not a terminal. ${instead}`)
  }
  return new Promise((resolve, reject) => {
    let value = ''
    let escape = false
    process.stderr.write(prompt)
    stdin.setEncoding('utf8')
    stdin.setRawMode(true)
    stdin.resume()
    const finish = (settle: () => void): void => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write('\n')
      settle()
    }
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (escape) {
          // An escape sequence ends at its first letter or `~`.
          if (/[A-Za-z~]/.test(char)) escape = false
        } else if (char === '\u001b') {
          escape = true
        } else if (char === '\r' || char === '\n') {
          return finish(() => resolve(value))
        } else if (char === '\u0003' || (char === '\u0004' && value === '')) {
          return finish(() => reject(new CliError('cancelled')))
        } else if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1)
        } else if (char >= ' ') {
          value += char
        }
      }
    }
    stdin.on('data', onData)
  })
}

/** Asks a yes or no question on the terminal. Only `y` or `yes` is a yes. */
async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY)
    throw new CliError('standard input is not a terminal, so there is no one to ask. Pass --yes to go on')
  const { createInterface } = await import('node:readline/promises')
  const lines = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await lines.question(`${question} [y/N] `)).trim())
  } finally {
    lines.close()
  }
}

export function defaultContext(): Context {
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    fetch: globalThis.fetch,
    stdoutIsTerminal: process.stdout.isTTY === true,
    readStdin: readPipedStdin,
    readSecret: promptHidden,
    confirm: askYesNo,
  }
}
