// The minimum Xcode for each framework (docs/designs/ship.md, D14). Constants: a store that refuses an older toolchain
// has its own message, which Torq passes through.
import type { Framework } from 'torq-protocol'
import { CliError } from '../errors'
import { childEnv } from './env'
import type { Runner } from './certs'

type Env = Record<string, string | undefined>

/** NitroUI 0.3 needs Swift tools 6.4 (Xcode 27). React Native builds with the Xcode its smoke test uses, with no floor of its own. */
export const MIN_XCODE: Record<Framework, number | null> = { 'nitro-ui': 27, 'react-native': null }

/** The major version in `xcodebuild -version`'s first line (`Xcode 26.1`), or null. */
export function xcodeMajor(text: string): number | null {
  const match = /^Xcode (\d+)/m.exec(text)
  return match === null ? null : Number(match[1])
}

/** Refuses when Xcode is missing or older than `framework` needs. Returns the version line. */
export async function checkXcode(framework: Framework, env: Env, tool: Runner): Promise<string> {
  let text = ''
  try {
    const result = await tool(['xcodebuild', '-version'], childEnv(env))
    if (result.code === 0) text = result.stdout
  } catch {
    // Not found: the message below says what to do.
  }
  const major = xcodeMajor(text)
  if (major === null)
    throw new CliError('Xcode was not found. Install Xcode and select it with `xcode-select`, then build again')
  const minimum = MIN_XCODE[framework]
  if (minimum !== null && major < minimum)
    throw new CliError(
      `${framework === 'nitro-ui' ? 'NitroUI' : 'This framework'} iOS builds need Xcode ${minimum} or later, and this is ${text.split('\n')[0]?.trim()}. Install a newer Xcode and select it with \`xcode-select\``,
    )
  return text.split('\n')[0]?.trim() ?? ''
}
