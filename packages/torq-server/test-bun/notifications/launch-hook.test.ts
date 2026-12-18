import { describe, expect, test } from 'bun:test'
import { rawDb, row, send, startNotify, startPush, register, newInstallId, seedApp } from './helpers'
import type { RunningServer } from '../../src/bun'

const FRAMEWORK = 'a'.repeat(64)
const UPDATE = crypto.randomUUID()

const launchBody = (installId: string, overrides: Record<string, unknown> = {}) => ({
  appId: 'shop',
  platform: 'ios',
  channel: 'production',
  installId,
  binaryVersion: '1.0.0',
  frameworkId: FRAMEWORK,
  currentUpdateId: null,
  failedUpdateIds: [],
  events: [],
  ...overrides,
})

const launch = (server: RunningServer, body: unknown) =>
  send(server, '/v1/launch', { method: 'POST', body: body as Record<string, unknown> })

const installOf = (server: RunningServer, installId: string) =>
  row<{
    channel: string
    binary_version: string
    binary_key: string
    update_id: string | null
    last_launch_day: string | null
  }>(
    server,
    'SELECT channel, binary_version, binary_key, update_id, last_launch_day FROM notify_installs WHERE install_id = ?',
    installId,
  )

const changes = (server: RunningServer) =>
  row<{ n: number }>(server, 'SELECT total_changes() AS n').then((found) => found?.n as number)

describe('the launch hook', () => {
  test('a launch writes nothing; the next slice writes a changed install and not an unchanged one', async () => {
    const { server, engine } = await startPush()
    const changed = newInstallId()
    const same = newInstallId()
    await register(server, changed, { binaryVersion: '1.0.0', channel: 'production' })
    await register(server, same, { binaryVersion: '1.0.0', channel: 'production' })
    // Both have launched today already, so only a changed value is left to write for either.
    await launch(server, launchBody(changed))
    await launch(server, launchBody(same))
    await engine.slice()
    const before = await installOf(server, same)

    expect(
      (
        await launch(
          server,
          launchBody(changed, { binaryVersion: '2.4.0/45', currentUpdateId: UPDATE, channel: 'beta' }),
        )
      ).status,
    ).toBe(200)
    await launch(server, launchBody(same))
    // The launches wrote nothing to the notification tables.
    expect((await installOf(server, changed))?.binary_version).toBe('1.0.0')
    const afterLaunches = await changes(server)

    await engine.slice()
    expect(await installOf(server, changed)).toMatchObject({
      channel: 'beta',
      binary_version: '2.4.0/45',
      binary_key: '000002.000004.000000.000045',
      update_id: UPDATE,
    })
    expect(await installOf(server, same)).toEqual(before)
    // One row changed in the slice, and the unchanged install cost no write.
    expect((await changes(server)) - afterLaunches).toBe(1)
  })

  test('last_launch_day is written once a day, and a launch of an unregistered install is ignored', async () => {
    const { server, engine } = await startPush()
    const installId = newInstallId()
    await register(server, installId)
    await launch(server, launchBody(installId))
    await launch(server, launchBody(newInstallId()))
    await engine.slice(new Date('2026-12-18T10:00:00Z'))
    expect((await installOf(server, installId))?.last_launch_day).toBe('2026-12-18')
    await launch(server, launchBody(installId))
    const first = await changes(server)
    await engine.slice(new Date('2026-12-18T23:00:00Z'))
    expect(await changes(server)).toBe(first)
    await launch(server, launchBody(installId))
    await engine.slice(new Date('2026-12-19T00:30:00Z'))
    expect((await installOf(server, installId))?.last_launch_day).toBe('2026-12-19')
  })

  test('the updates a launch reported as failed are kept, at most 20 per install', async () => {
    const { server, engine } = await startPush()
    const installId = newInstallId()
    await register(server, installId)
    const failed = Array.from({ length: 20 }, () => crypto.randomUUID())
    const newest = crypto.randomUUID()
    await launch(server, launchBody(installId, { failedUpdateIds: failed }))
    await engine.slice(new Date('2026-12-18T10:00:00Z'))
    await launch(server, launchBody(installId, { failedUpdateIds: [newest] }))
    await engine.slice(new Date('2026-12-18T10:05:00Z'))
    const kept = (
      await server.env.DB.prepare('SELECT update_id FROM notify_install_failures WHERE install_id = ?')
        .bind(installId)
        .all<{ update_id: string }>()
    ).results
    expect(kept).toHaveLength(20)
    expect(kept.map((entry) => entry.update_id)).toContain(newest)
  })

  test('the launch answer is the same with and without the hook', async () => {
    const withHook = await startNotify()
    const without = await startNotify({ secretsKey: undefined })
    await seedApp(withHook.server)
    await seedApp(without.server)
    const installId = newInstallId()
    const body = launchBody(installId)
    const a = await launch(withHook.server, body)
    const b = await launch(without.server, body)
    expect(a.status).toBe(200)
    expect(a.status).toBe(b.status)
    expect(await a.text()).toBe(await b.text())
  })

  test('stop writes the launches still in memory', async () => {
    const run = await startPush()
    const installId = newInstallId()
    await register(run.server, installId)
    await launch(run.server, launchBody(installId, { binaryVersion: '3.1.0' }))
    await run.server.stop()
    const found = rawDb(run.config)
      .query('SELECT binary_version FROM notify_installs WHERE install_id = ?')
      .get(installId)
    expect(found).toEqual({ binary_version: '3.1.0' })
  })
})
