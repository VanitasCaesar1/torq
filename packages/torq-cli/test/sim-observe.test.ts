import { Database } from 'bun:sqlite'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { LaunchEvent } from 'torq-protocol'
import { AdminApi } from '../src/api'
import type { MoveServerConfig, RunningMoveServer } from '../src/commands/move-server'
import { SIM_SERVER } from '../src/sim/build'
import { startLocalServer, type LocalServer } from '../src/sim/local-server'
import {
  askedSince,
  decidingEvent,
  downloaded,
  embeddedJsError,
  firstLaunchAt,
  lastActivityAt,
  type LoggedRequest,
} from '../src/sim/observe'

const SERVER = join(import.meta.dir, '../../torq-server')
const R = '01890000-0000-7000-8000-000000000001'

const launch = (at: number, ...events: Partial<LaunchEvent>[]): LoggedRequest => ({
  at,
  method: 'POST',
  path: '/v1/launch',
  status: 200,
  bytes: 10,
  lastAt: at + 5,
  launch: { events: events as LaunchEvent[] },
})
const bundle = (at: number, sha: string, bytes: number, status = 200): LoggedRequest => ({
  at,
  method: 'GET',
  path: `/v1/bundles/${sha}`,
  status,
  bytes,
  lastAt: at + 50,
})

describe('the request log', () => {
  test('an empty log says nothing', () => {
    expect(firstLaunchAt([])).toBeNull()
    expect(lastActivityAt([])).toBeNull()
    expect(decidingEvent([], R)).toBeNull()
    expect(embeddedJsError([])).toBe(false)
  })

  test('the first contact is a launch, not another request', () => {
    expect(firstLaunchAt([bundle(5, 'aa', 1), launch(9), launch(20)])).toBe(9)
  })

  test('activity ends with the last downloaded byte', () => {
    expect(lastActivityAt([launch(100), bundle(110, 'aa', 4)])).toBe(160)
  })

  test('only a launch counts as asking', () => {
    expect(askedSince([launch(10), bundle(30, 'aa', 1)], 20)).toBe(false)
    expect(askedSince([launch(10), launch(30)], 20)).toBe(true)
  })

  test('a download counts once every byte went out, also in parts', () => {
    expect(downloaded([bundle(1, 'aa', 60)], 'aa', 100)).toBe(false)
    expect(downloaded([bundle(1, 'aa', 60), bundle(2, 'aa', 40, 206)], 'aa', 100)).toBe(true)
    expect(downloaded([bundle(1, 'aa', 100, 404)], 'aa', 100)).toBe(false)
    expect(downloaded([bundle(1, 'bb', 100)], 'aa', 100)).toBe(false)
  })

  test('the first event about the update decides', () => {
    const log = [
      launch(1, { type: 'downloaded', updateId: R }),
      launch(2, { type: 'failed', updateId: 'another', reason: 'js_error' }),
      launch(3, { type: 'failed', updateId: R, reason: 'js_error@App.tsx:3' }),
      // Sent again, because the answer to it was lost.
      launch(4, { type: 'failed', updateId: R, reason: 'js_error@App.tsx:3' }, { type: 'applied', updateId: R }),
    ]
    expect(decidingEvent(log, R)).toEqual({ type: 'failed', reason: 'js_error@App.tsx:3' })
    expect(decidingEvent([launch(1, { type: 'applied', updateId: R })], R)).toEqual({ type: 'applied' })
    expect(decidingEvent([launch(1, { type: 'hook_not_run', updateId: 'embedded' })], R)).toEqual({
      type: 'hook_not_run',
    })
    expect(decidingEvent([launch(1, { type: 'failed', updateId: R })], R)).toEqual({ type: 'failed', reason: '' })
  })

  test('a body that is not what the SDK sends is passed over', () => {
    const odd = { ...launch(1), launch: { events: 'no' as never } }
    const nulls = { ...launch(2), launch: { events: [null, 3] as never } }
    expect(decidingEvent([odd, nulls], R)).toBeNull()
  })

  test('an error of the built-in code is told from one of an update', () => {
    expect(embeddedJsError([launch(1, { type: 'js_error', updateId: R })])).toBe(false)
    expect(embeddedJsError([launch(1, { type: 'js_error', updateId: 'embedded' })])).toBe(true)
  })
})

describe('the local server', () => {
  const files = { bunFile: 'unused', migrationsDir: join(SERVER, 'migrations'), assetsDir: SERVER }
  let config: MoveServerConfig | undefined
  let startFromSource: (file: string, config: MoveServerConfig) => Promise<RunningMoveServer>
  let server: LocalServer | undefined

  beforeAll(async () => {
    Object.assign(globalThis, { __TORQ_VERSION__: 'test', __TORQ_SCHEMA__: 0 })
    const entry = await import('../../torq-server/src/bun')
    startFromSource = (_file, given) => {
      config = given
      return entry.start(given as never) as Promise<RunningMoveServer>
    }
  })
  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  test('logs what the app asks and leaves the upload out', async () => {
    server = await startLocalServer(files, startFromSource)
    const origin = `http://127.0.0.1:${server.port}`
    const answer = await fetch(`${origin}/v1/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, events: [{ type: 'hook_not_run', updateId: 'embedded' }] }),
    })
    const text = await answer.text()
    expect(server.log).toHaveLength(1)
    expect(server.log[0]).toMatchObject({
      method: 'POST',
      path: '/v1/launch',
      status: answer.status,
      bytes: new TextEncoder().encode(text).length,
    })
    expect(decidingEvent(server.log, R)).toEqual({ type: 'hook_not_run' })

    const health = await fetch(`${origin}/v1/health`)
    expect(await health.json()).toMatchObject({ ok: true })
    const seen = server.log.length
    const admin = new AdminApi(server.admin.url, server.admin.token, fetch)
    expect(await admin.listReleases({ appId: 'com.example.app', platform: 'android', channel: 'torq-sim' })).toEqual([])
    expect(server.log).toHaveLength(seen)
  })

  test('the log also takes a body that is not JSON', async () => {
    server = await startLocalServer(files, startFromSource)
    const answer = await fetch(`http://127.0.0.1:${server.port}/v1/launch`, { method: 'POST', body: '{' })
    expect(answer.status).toBe(400)
    expect(server.log[0]?.launch).toBeUndefined()
  })

  test('listens on this machine only, with secrets of its own, and leaves nothing behind', async () => {
    server = await startLocalServer(files, startFromSource)
    const given = config as MoveServerConfig
    expect(given).toMatchObject({ publicUrl: SIM_SERVER, hostname: '127.0.0.1', port: 0, timer: false, dev: false })
    expect(given.adminToken).toHaveLength(43)
    expect(given.authSecret).not.toBe(given.adminToken)
    const outside = Object.values(networkInterfaces())
      .flat()
      .find((address) => address?.family === 'IPv4' && !address.internal)?.address
    if (outside !== undefined) {
      const ports = [server.port, Number(new URL(server.admin.url).port)]
      for (const port of ports) {
        const reached = await fetch(`http://${outside}:${port}/v1/health`, { signal: AbortSignal.timeout(1_000) }).then(
          () => true,
          () => false,
        )
        expect(reached).toBe(false)
      }
    }
    expect(new Database(join(given.dataDir, 'torq.db'), { readonly: true })).toBeTruthy()
    await server.stop()
    server = undefined
    expect(existsSync(given.dataDir)).toBe(false)
  })

  test('says what went wrong when it cannot start', async () => {
    const start = startLocalServer(files, async (_file, given) => {
      config = given
      given.log('migrations are missing')
      throw new Error('no database')
    })
    await expect(start).rejects.toThrow('the local Torq server could not start: no database\nmigrations are missing')
    expect(existsSync((config as MoveServerConfig).dataDir)).toBe(false)
  })
})
