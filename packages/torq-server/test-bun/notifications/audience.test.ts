import { describe, expect, test } from 'bun:test'
import {
  addUserKey,
  backend,
  pushableInstall,
  pushWorkflow,
  rawDb,
  row,
  rows,
  runsOf,
  settle,
  signIn,
  startPush,
  trigger,
  triggerWorkflow,
  uploadApns,
  workflowOf,
} from './helpers'
import { tempDir } from '../helpers'

const push = { type: 'push', title: 'Hello', body: 'There' }

async function ready(options: Parameters<typeof startPush>[0] = {}) {
  const run = await startPush(options)
  await uploadApns(run.server)
  await pushWorkflow(run.server, workflowOf([push]))
  return run
}

const count = async (server: Awaited<ReturnType<typeof ready>>['server'], audience: Record<string, unknown>) =>
  (await (await backend(server, '/audience/count', { method: 'POST', body: { audience } })).json()) as {
    recipients: number
    installs: number
  }

const statusOf = async (server: Awaited<ReturnType<typeof ready>>['server'], id: string) =>
  (await (await backend(server, `/triggers/${id}`)).json()) as {
    status: string
    counts: Record<string, number> | null
    reason?: string
  }

describe('audiences', () => {
  test('rolledBack: U selects only installs that reported U as failed', async () => {
    const { server, config, engine } = await ready()
    const hit = await pushableInstall(server)
    const alsoHit = await pushableInstall(server)
    const missed = await pushableInstall(server)
    const other = await pushableInstall(server)
    const db = rawDb(config)
    for (const id of [hit.installId, alsoHit.installId])
      db.query('INSERT INTO notify_install_failures (install_id, update_id, reported_at) VALUES (?, ?, ?)').run(
        id,
        'U',
        'x',
      )
    db.query('INSERT INTO notify_install_failures (install_id, update_id, reported_at) VALUES (?, ?, ?)').run(
      other.installId,
      'V',
      'x',
    )
    expect(await count(server, { rolledBack: 'U' })).toEqual({ recipients: 2, installs: 2 })

    const { triggerId } = await trigger(server, 'order-shipped', { audience: { rolledBack: 'U' }, data: {} })
    expect(await statusOf(server, triggerId)).toEqual({ status: 'resolving', counts: null })
    await settle(engine)
    expect(await statusOf(server, triggerId)).toEqual({
      status: 'ready',
      counts: { recipients: 2, installs: 2, unknownUsers: 0, noInstalls: 0 },
    })
    expect((await runsOf(server)).map((r) => r.recipient).sort()).toEqual(
      [`i:${hit.installId}`, `i:${alsoHit.installId}`].sort(),
    )
    expect((await runsOf(server)).some((r) => r.recipient === `i:${missed.installId}`)).toBe(false)
  })

  test('a binary range excludes installs outside it', async () => {
    const { server } = await ready()
    for (const binaryVersion of ['1.3.0/10', '1.4.0/1', '1.10.0/5', '2.4.0/45'])
      await pushableInstall(server, { binaryVersion })
    await pushableInstall(server, { binaryVersion: undefined })
    expect(await count(server, { binary: '>=1.4.0' })).toEqual({ recipients: 3, installs: 3 })
    expect(await count(server, { binary: '>1.4.0' })).toEqual({ recipients: 2, installs: 2 })
    expect(await count(server, { binary: '<1.4.0' })).toEqual({ recipients: 1, installs: 1 })
    expect(await count(server, { binary: '<=1.4.0' })).toEqual({ recipients: 2, installs: 2 })
    expect(await count(server, { binary: '1.4.0' })).toEqual({ recipients: 1, installs: 1 })
    expect(await count(server, { binary: '>=1.4.0/2' })).toEqual({ recipients: 2, installs: 2 })
    expect(await count(server, { binary: '>=1.4.0', platform: 'android' })).toEqual({ recipients: 0, installs: 0 })
    expect((await triggerWorkflow(server, 'order-shipped', { audience: { binary: 'newer' } })).status).toBe(400)
  })

  test('a user with two matched phones gets one run, and only the matched phone is in it', async () => {
    const { server, engine, apns } = await ready()
    const userKey = await addUserKey(server)
    const ios1 = await pushableInstall(server, { channel: 'production' })
    const ios2 = await pushableInstall(server, { channel: 'production' })
    const beta = await pushableInstall(server, { channel: 'beta' })
    const lone = await pushableInstall(server, { channel: 'production' })
    await signIn(server, ios1, 'u1', userKey)
    await signIn(server, ios2, 'u1', userKey)
    await signIn(server, beta, 'u2', userKey)
    expect(await count(server, { channel: 'production' })).toEqual({ recipients: 2, installs: 3 })
    expect(await count(server, { users: 'identified' })).toEqual({ recipients: 2, installs: 3 })
    expect(await count(server, { users: 'anonymous' })).toEqual({ recipients: 1, installs: 1 })

    await trigger(server, 'order-shipped', { audience: { channel: 'production' }, data: {} })
    await settle(engine)
    const runs = await runsOf(server)
    expect(runs.map((r) => r.recipient).sort()).toEqual(['u:u1', `i:${lone.installId}`].sort())
    const user = runs.find((r) => r.recipient === 'u:u1')
    expect((JSON.parse(user?.installs ?? '[]') as string[]).sort()).toEqual([ios1.installId, ios2.installId].sort())
    expect(apns.requests).toHaveLength(3)
    expect(apns.requests.some((r) => r.path.includes(beta.token))).toBe(false)

    // One phone of a user matches: that user's run holds that phone only.
    apns.requests.length = 0
    await pushableInstall(server, { channel: 'beta' }).then((install) => signIn(server, install, 'u1', userKey))
    await trigger(server, 'order-shipped', { audience: { channel: 'beta' }, data: {} })
    await settle(engine)
    expect(apns.requests).toHaveLength(2)
  })

  test('a count over 1,000 with no confirm, or one that grew by more than 10%, ends refused', async () => {
    const { server, config, engine } = await ready()
    const db = rawDb(config)
    const at = new Date().toISOString()
    const insert = db.query(
      `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, device_token, secret_hash,
         permission, created_at, updated_at) VALUES (?, 'shop', 'ios', 'nitro-ui', '0.6.0', 'apns', ?, 'h', 'granted', ?, ?)`,
    )
    db.transaction(() => {
      for (let n = 0; n < 1200; n++) insert.run(`bulk-${String(n).padStart(5, '0')}`, `tok-${n}`, at, at)
    })()
    expect(await count(server, { platform: 'ios' })).toEqual({ recipients: 1200, installs: 1200 })

    const missing = await trigger(server, 'order-shipped', { audience: { platform: 'ios' }, data: {} })
    const grew = await trigger(server, 'order-shipped', { audience: { platform: 'ios' }, data: {}, confirm: 1000 })
    const fine = await trigger(server, 'order-shipped', { audience: { platform: 'ios' }, data: {}, confirm: 1100 })
    for (let n = 0; n < 10; n++) await engine.slice()
    for (const id of [missing.triggerId, grew.triggerId]) {
      expect(await statusOf(server, id)).toMatchObject({ status: 'refused', reason: 'audience_grew' })
      expect(await row(server, 'SELECT COUNT(*) AS n FROM notify_runs WHERE trigger_id = ?', id)).toEqual({ n: 0 })
    }
    expect(await statusOf(server, fine.triggerId)).toMatchObject({ status: 'ready' })
    expect(await row(server, 'SELECT COUNT(*) AS n FROM notify_runs WHERE trigger_id = ?', fine.triggerId)).toEqual({
      n: 1200,
    })
    // At most 1,000 recipients need no confirm at all.
    const small = await trigger(server, 'order-shipped', { audience: { platform: 'android' }, data: {} })
    await engine.slice()
    expect((await statusOf(server, small.triggerId)).status).toBe('ready')
    // A finished trigger keeps no install id: its cursor is cleared whether it was refused, empty or written.
    const empty = await trigger(server, 'order-shipped', { audience: { channel: 'nobody' }, data: {} })
    await engine.slice()
    for (const id of [missing.triggerId, grew.triggerId, fine.triggerId, small.triggerId, empty.triggerId]) {
      expect(await row(server, 'SELECT resolve_cursor FROM notify_triggers WHERE id = ?', id)).toEqual({
        resolve_cursor: null,
      })
    }
  })

  test('a restart in the middle of resolution continues from the cursor', async () => {
    const dataDir = tempDir()
    const first = await ready({ dataDir, engine: { audienceChunk: 2 } })
    const userKey = await addUserKey(first.server)
    const installs = []
    for (let n = 0; n < 7; n++) installs.push(await pushableInstall(first.server))
    await signIn(first.server, installs[0] as (typeof installs)[number], 'u1', userKey)
    await signIn(first.server, installs[6] as (typeof installs)[number], 'u1', userKey)
    const { triggerId } = await trigger(first.server, 'order-shipped', { audience: { platform: 'ios' }, data: {} })

    // The first pass counts 2 installs per slice. Stop after two slices: 4 of 7 are counted.
    await first.engine.slice()
    await first.engine.slice()
    const midway = await row<{ resolve_phase: string; resolve_cursor: string | null; status: string }>(
      first.server,
      'SELECT resolve_phase, resolve_cursor, status FROM notify_triggers WHERE id = ?',
      triggerId,
    )
    expect(midway).toMatchObject({ resolve_phase: 'count', status: 'resolving' })
    expect(midway?.resolve_cursor).not.toBeNull()

    const second = await startPush({ dataDir, secretsKey: first.config.secretsKey, engine: { audienceChunk: 2 } })
    for (let n = 0; n < 12; n++) await second.engine.slice()
    expect(await statusOf(second.server, triggerId)).toEqual({
      status: 'ready',
      counts: { recipients: 6, installs: 7, unknownUsers: 0, noInstalls: 0 },
    })
    const runs = await runsOf(second.server)
    expect(runs).toHaveLength(6)
    expect(new Set(runs.map((r) => r.recipient)).size).toBe(6)
    expect(await rows(second.server, "SELECT id FROM notify_runs WHERE state != 'done'")).toHaveLength(0)
  })
})
