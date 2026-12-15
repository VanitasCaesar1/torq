import { closeSync, openSync, readSync, writeSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { E2E, LOGS, WORK } from './paths'
import { must } from './util'

export type DeviceKind = 'swift' | 'kotlin'

/** The command that starts the device program of each kind. Built once by `buildDevices`. */
export function deviceCommand(kind: DeviceKind): string[] {
  return kind === 'swift'
    ? [join(E2E, 'device/swift/.build/debug/torq-device')]
    : [join(E2E, 'device/kotlin/build/install/torq-device/bin/torq-device')]
}

export async function buildDevices(kinds: DeviceKind[]): Promise<void> {
  if (kinds.includes('swift')) {
    await must(['swift', 'build', '--package-path', join(E2E, 'device/swift')], {
      log: join(LOGS, 'build-swift-device.log'),
    })
  }
  if (kinds.includes('kotlin')) {
    await must(
      [
        join(E2E, '../packages/torq-native-core/tests/kotlin/gradlew'),
        '-p',
        join(E2E, 'device/kotlin'),
        'installDist',
        '--no-daemon',
        '-q',
      ],
      { log: join(LOGS, 'build-kotlin-device.log') },
    )
  }
}

let counter = 0

/**
 * A real TorqStore (Swift or Kotlin) in a child process. Requests and answers are JSON lines over two
 * named pipes, read and written synchronously because the JavaScript launch code calls the native
 * module synchronously.
 */
export class NativeBridge {
  private request = -1
  private response = -1
  private pending = ''
  private child: ReturnType<typeof Bun.spawn> | null = null
  /** Fields added to every request: the harness's clock and download hooks (`nowMs`, `tamper`, `notFound`). */
  context: () => Record<string, unknown> = () => ({})

  constructor(readonly kind: DeviceKind) {}

  start(): void {
    const dir = join(WORK, 'pipes')
    mkdirSync(dir, { recursive: true })
    const id = `${process.pid}-${counter++}`
    const request = join(dir, `${id}.req`)
    const response = join(dir, `${id}.resp`)
    for (const fifo of [request, response]) spawnSync('mkfifo', [fifo])
    this.child = Bun.spawn([...deviceCommand(this.kind), request, response], {
      stdin: 'ignore',
      stdout: Bun.file(join(LOGS, `device-${this.kind}.out.log`)),
      stderr: Bun.file(join(LOGS, `device-${this.kind}.err.log`)),
    })
    // The child opens the request pipe for reading, then the response pipe for writing.
    this.request = openSync(request, 'w')
    this.response = openSync(response, 'r')
  }

  call(op: string, args: Record<string, unknown> = {}): any {
    writeSync(this.request, `${JSON.stringify({ ...this.context(), op, ...args })}\n`)
    const buffer = Buffer.alloc(65536)
    for (;;) {
      const newline = this.pending.indexOf('\n')
      if (newline >= 0) {
        const line = this.pending.slice(0, newline)
        this.pending = this.pending.slice(newline + 1)
        const answer = JSON.parse(line) as { ok: boolean; result?: unknown; error?: string }
        if (!answer.ok) throw new Error(`${this.kind} device ${op}: ${answer.error}`)
        return answer.result
      }
      const n = readSync(this.response, buffer, 0, buffer.length, null)
      if (n === 0) throw new Error(`${this.kind} device closed the pipe during ${op}`)
      this.pending += buffer.subarray(0, n).toString('utf8')
    }
  }

  /**
   * `beginLaunch(counted)`: the update file to load, relative to the device directory, or null for the embedded bundle.
   * A React Native load that shows no screen passes `counted = false` (R9).
   */
  beginLaunch(counted = true): string | null {
    return this.call('beginLaunch', { counted }) as string | null
  }

  /** A screen appeared in a load that began uncounted. Returns true when this call made the load counted. */
  countLaunch(): boolean {
    return this.call('countLaunch') as boolean
  }

  stop(): void {
    try {
      this.call('quit')
    } catch {}
    for (const fd of [this.request, this.response]) {
      try {
        closeSync(fd)
      } catch {}
    }
    this.child?.kill()
  }
}
