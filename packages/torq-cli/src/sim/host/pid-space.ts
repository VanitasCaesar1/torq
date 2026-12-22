// Which processes this one can see. On Linux a container, and a sandbox such as an agent's, has pids of its own, but may
// share the checkout and `/tmp` with the machine. A pid that a file names says nothing there: the process looks gone.
import { readlinkSync } from 'node:fs'

/** The machine's own pids. The kernel gives this namespace the same number at every start. */
const MACHINE = 'pid:[4026531836]'

/**
 * How long what another pid space left stays. Whether its processes run can not be asked from here, but one that keeps
 * a tunnel touches its folders every minute, and no command runs for days.
 */
export const LEFT_MS = 3 * 24 * 3600_000

export const PID_SPACE = /^pid-(\d+|unknown)$/

/** Empty on the machine itself, else a name such as `pid-4026532201`. */
export function pidSpace(platform = process.platform, read = () => readlinkSync('/proc/self/ns/pid')): string {
  if (platform !== 'linux') return ''
  try {
    const link = read()
    return link === MACHINE ? '' : `pid-${/\d+/.exec(link)?.[0] ?? 'unknown'}`
  } catch {
    return 'pid-unknown'
  }
}
