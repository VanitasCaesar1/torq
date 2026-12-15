import { closeSync, constants, mkdirSync, openSync, readSync, writeSync } from 'node:fs'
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
 * How long the device program may take to take a request or answer it (the first `init` compiles nothing, so this is
 * generous).
 */
const CALL_DEADLINE_MS = 60_000

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** True while the process exists and has not died (a zombie is dead). */
function alive(pid: number): boolean {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)])
  const stat = stdout.toString().trim()
  return stat !== '' && !stat.startsWith('Z')
}

const isCode = (error: unknown, code: string) => (error as { code?: string }).code === code

/**
 * A real TorqStore (Swift or Kotlin) in a child process. Requests and answers are JSON lines over two
 * named pipes, read and written synchronously because the JavaScript launch code calls the native
 * module synchronously.
 *
 * Both pipes are non-blocking and every wait has a deadline and a liveness check, because this thread is the only one
 * and a blocked call would freeze the whole run. A failed transport (child gone, stuck, or out of step) marks the
 * bridge dead: the answers can no longer be matched to requests, so every later call fails at once.
 */
export class NativeBridge {
  private request = -1
  private response = -1
  private pending = ''
  /** True once the child has written to the response pipe: from then on end of file means it closed its end. */
  private answered = false
  /** Set when the transport failed: the reason, which every later call throws. */
  private dead: string | null = null
  private deadlineMs = CALL_DEADLINE_MS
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
    // The child opens the request pipe for reading, then the response pipe for writing. No open here may block: a
    // child that dies before it opens its pipes would hang the run. Read-write opens the request pipe at once (the
    // parent is then a reader too, so a dead child gives no EPIPE: `write` finds that out by its deadline and
    // liveness check), and a non-blocking read opens the response pipe at once.
    this.request = openSync(request, constants.O_RDWR | constants.O_NONBLOCK)
    this.response = openSync(response, constants.O_RDONLY | constants.O_NONBLOCK)
  }

  /** Marks the bridge dead, closes the pipes and kills the child, then throws the reason. */
  private fail(message: string): never {
    this.dead = message
    this.pending = ''
    this.close()
    this.child?.kill()
    throw new Error(message)
  }

  private close(): void {
    for (const fd of [this.request, this.response]) {
      try {
        if (fd >= 0) closeSync(fd)
      } catch {}
    }
    this.request = this.response = -1
  }

  /**
   * Returns a function to call after each fruitless try of a pipe. It waits a little, a few microseconds at first and
   * up to 5 ms, and fails the bridge when the child is gone or the deadline has passed.
   */
  private waiter(op: string, what: string): () => void {
    const deadline = Date.now() + this.deadlineMs
    let nextLifeCheck = Date.now() + 1000
    let tries = 0
    return () => {
      const now = Date.now()
      const pid = this.child?.pid
      if (pid !== undefined && now >= nextLifeCheck) {
        nextLifeCheck = now + 1000
        if (!alive(pid)) this.fail(`${this.kind} device exited during ${op} (see ${LOGS}/device-${this.kind}.err.log)`)
      }
      if (now > deadline) this.fail(`${this.kind} device ${what} ${op} within ${this.deadlineMs} ms`)
      tries++
      pause(tries < 20 ? 0.1 : tries < 60 ? 1 : 5)
    }
  }

  /** Writes the whole line, however big, waiting while the pipe is full. */
  private write(op: string, line: string): void {
    const bytes = Buffer.from(line, 'utf8')
    const wait = this.waiter(op, 'did not take')
    let at = 0
    while (at < bytes.length) {
      try {
        at += writeSync(this.request, bytes, at, bytes.length - at)
        continue
      } catch (error) {
        if (!isCode(error, 'EAGAIN')) this.fail(`${this.kind} device: cannot send ${op}: ${(error as Error).message}`)
      }
      wait()
    }
  }

  /** Waits for the child's answer bytes: fails when the child is gone or no answer comes in time. */
  private read(op: string, buffer: Buffer): number {
    const wait = this.waiter(op, 'gave no answer to')
    for (;;) {
      let n = -1
      try {
        n = readSync(this.response, buffer, 0, buffer.length, null)
      } catch (error) {
        if (!isCode(error, 'EAGAIN')) this.fail(`${this.kind} device: cannot read ${op}: ${(error as Error).message}`)
      }
      if (n > 0) {
        this.answered = true
        return n
      }
      // End of file also shows before the child has opened its end of the pipe, so only a dead child makes it final.
      if (n === 0 && this.answered) this.fail(`${this.kind} device closed the pipe during ${op}`)
      wait()
    }
  }

  call(op: string, args: Record<string, unknown> = {}): any {
    if (this.dead !== null) throw new Error(`${this.kind} device is gone, an earlier call failed: ${this.dead}`)
    this.write(op, `${JSON.stringify({ ...this.context(), op, ...args })}\n`)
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
      const n = this.read(op, buffer)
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
    if (this.child === null) return
    this.deadlineMs = 5000
    try {
      this.call('quit')
    } catch {}
    this.close()
    this.child.kill()
    this.child = null
  }
}
