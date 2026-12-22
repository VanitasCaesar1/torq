// The Torq server a check starts for itself (docs/designs/simulators.md, "The local server"): the Docker server the CLI
// ships, on a temporary database, with keys and a token made for this check. Everything listens on 127.0.0.1.
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LaunchRequest } from 'torq-protocol'
import { realStartServer, type StartServer } from '../commands/move-server'
import { CliError } from '../errors'
import { makeServerKey } from '../keys'
import { SIM_SERVER } from './build'
import type { LoggedRequest } from './observe'

export interface LocalServer {
  /** Where the app's requests go in, through `adb reverse`. */
  port: number
  /**
   * The server's own address and token, for the upload of the update. It is a real socket: a `Request` passed to
   * `handle()` has no content-length, and the asset routes refuse that. The app's log does not hold these requests.
   */
  admin: { url: string; token: string }
  log: readonly LoggedRequest[]
  /** What the server printed, for the message when something in it fails. */
  lines: readonly string[]
  stop(): Promise<void>
}

export interface LocalServerFiles {
  bunFile: string
  migrationsDir: string
  assetsDir: string
}

export async function startLocalServer(
  files: LocalServerFiles,
  startServer: StartServer = realStartServer,
  now: () => number = Date.now,
): Promise<LocalServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'torq-sim-server-'))
  const log: LoggedRequest[] = []
  const lines: string[] = []
  const token = randomBytes(32).toString('base64url')
  try {
    const running = await startServer(files.bunFile, {
      publicUrl: SIM_SERVER,
      adminToken: token,
      authSecret: randomBytes(32).toString('base64url'),
      dataDir,
      port: 0,
      hostname: '127.0.0.1',
      trustProxy: false,
      dev: false,
      serverKeyA: (await makeServerKey()).secret,
      serverKeyCurrent: 'A',
      migrationsDir: files.migrationsDir,
      consoleDir: files.assetsDir,
      timer: false,
      log: (line) => void lines.push(line),
    })
    const front = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 60,
      fetch: (request) => logged(request, log, now, (inner) => running.handle(inner, '127.0.0.1')),
      error: (error) => {
        lines.push(`the request log failed: ${error.message}`)
        return new Response(null, { status: 500 })
      },
    })
    return {
      port: front.port as number,
      admin: { url: `http://127.0.0.1:${running.port}`, token },
      log,
      lines,
      stop: async () => {
        await front.stop(true)
        await running.stop()
        await rm(dataDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(dataDir, { recursive: true, force: true })
    throw new CliError(
      `the local Torq server could not start: ${error instanceof Error ? error.message : String(error)}${lines.length > 0 ? `\n${lines.join('\n')}` : ''}`,
    )
  }
}

/** Passes one request on and writes it down: a launch body when it arrives, and the answer's bytes as they go out. */
async function logged(
  request: Request,
  log: LoggedRequest[],
  now: () => number,
  handle: (request: Request) => Promise<Response>,
): Promise<Response> {
  const path = new URL(request.url).pathname
  const at = now()
  const entry: LoggedRequest = { at, method: request.method, path, status: 0, bytes: 0, lastAt: at }
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
  if (path === '/v1/launch' && body !== undefined) {
    const launch = json(body)
    if (launch !== null) entry.launch = launch
  }
  log.push(entry)
  const response = await handle(new Request(request.url, { method: request.method, headers: request.headers, body }))
  entry.status = response.status
  entry.lastAt = now()
  if (response.body === null) return response
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        entry.bytes += chunk.byteLength
        entry.lastAt = now()
        controller.enqueue(chunk)
      },
    }),
  )
  return new Response(counted, { status: response.status, headers: response.headers })
}

function json(body: ArrayBuffer): Partial<LaunchRequest> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body))
    return value !== null && typeof value === 'object' ? (value as Partial<LaunchRequest>) : null
  } catch {
    return null
  }
}
