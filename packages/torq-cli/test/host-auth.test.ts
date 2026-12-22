import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { openDatabase } from '../src/sim/host/gate/db'
import type { ErrorBody, HostInfo } from '../src/sim/host/protocol'
import { fakeSlot, hashOf, ordered, settle, testGate, until, type TestGate } from './host-gate-fake'

let gate: TestGate
let person: string
let agent: string
/** A session of the person's, open to the slot. */
let id: string

const bytes = new TextEncoder().encode('one file')
const hash = hashOf(bytes)

beforeEach(async () => {
  gate = await testGate()
  person = await gate.token('person', 'owner')
  agent = await gate.token('agent', 'ci')
  id = (await gate.claim(person)).session.id
  await ordered(gate.slots[0] ?? fakeSlot())
})
afterEach(async () => {
  await gate.stop()
})

const status = async (path: string, token: string | null, method = 'GET', headers: Record<string, string> = {}) =>
  (await gate.call(path, token, { method, headers, body: method === 'PUT' ? bytes : undefined })).status

/** A request with any `Host`, which `fetch` would not send. */
const asked = (path: string, headers: Record<string, string>): Promise<number> =>
  new Promise((done, fail) => {
    const { hostname, port } = new URL(gate.url)
    request({ hostname, port, path, headers }, (answer) => {
      answer.resume()
      done(answer.statusCode as number)
    })
      .on('error', fail)
      .end()
  })

/** Every route: method, path, and what a person and an agent with no session get. */
const routes = (): [string, string, number, number][] => [
  ['GET', '/v1/health', 200, 200],
  ['GET', '/v1/host', 200, 200],
  ['PUT', `/v1/files/${hash}`, 204, 204],
  ['HEAD', `/v1/files/${hash}`, 204, 404],
  ['GET', '/v1/sessions', 200, 200],
  ['POST', '/v1/sessions', 400, 400],
  ['GET', `/v1/sessions/${id}`, 200, 404],
  ['GET', `/v1/sessions/${id}/files`, 200, 404],
  ['GET', `/v1/sessions/${id}/files/session.json`, 200, 404],
  // Not a WebSocket request.
  ['GET', `/v1/sessions/${id}/live`, 400, 404],
  ['DELETE', `/v1/sessions/${id}`, 200, 404],
]

describe('every route', () => {
  test('with a person token', async () => {
    for (const [method, path, expected] of routes())
      expect([method, path, await status(path, person, method)]).toEqual([method, path, expected])
  })

  test('with an agent token, which is told 404 for another’s session', async () => {
    await status(`/v1/files/${hash}`, person, 'PUT')
    for (const [method, path, , expected] of routes()) {
      // Before the agent stores it: a file of another token is not there.
      if (method === 'PUT') continue
      expect([method, path, await status(path, agent, method)]).toEqual([method, path, expected])
    }
    expect(await status(`/v1/files/${hash}`, agent, 'PUT')).toBe(204)
    expect(await status(`/v1/files/${hash}`, agent, 'HEAD')).toBe(204)
    expect(await status(`/v1/sessions/${id}?evidence=1&force=1`, agent, 'DELETE')).toBe(404)
  })

  test('with an agent’s own session, but no evidence deleted', async () => {
    await status(`/v1/sessions/${id}`, person, 'DELETE')
    gate.slots[0]?.restart()
    const own = (await gate.claim(agent)).session.id
    expect(await status(`/v1/sessions/${own}`, agent)).toBe(200)
    expect(await status(`/v1/sessions/${own}?evidence=1`, agent, 'DELETE')).toBe(403)
    expect((await gate.session(agent, own)).state).not.toBe('ended')
    expect(await status(`/v1/sessions/${own}`, agent, 'DELETE')).toBe(200)
    expect(await status(`/v1/sessions/${own}?evidence=1`, person, 'DELETE')).toBe(200)
    expect(await status(`/v1/sessions/${own}`, agent)).toBe(404)
  })

  test('refuses no token, an unknown one, a revoked and an expired one, and a cookie', async () => {
    const { out } = await gate.command(['--kind', 'person', '--name', 'old', '--expires', '1'])
    const expired = (out as { token: string }).token
    await gate.command(['--revoke', 'ci'])
    gate.advance(Date.now() + 2 * 24 * 3600_000 - gate.now())
    for (const [method, path] of routes()) {
      if (path === '/v1/health') continue
      for (const token of [null, `torq_sim_${'a'.repeat(43)}`, agent, expired])
        expect([method, path, await status(path, token, method)]).toEqual([method, path, 401])
      const cookie = { cookie: `torq-sim-${id}=${person}` }
      expect(await status(path, null, method, cookie)).toBe(401)
    }
  })

  test('refuses a session token outside agent-device’s routes', async () => {
    const secret = `torq_sim_${'s'.repeat(43)}`
    const db = openDatabase(gate.dataDir)
    db.query(
      `INSERT INTO tokens (name, kind, hash, session, parent, created_at)
       VALUES ('s', 'session', ?, ?, (SELECT id FROM tokens WHERE kind = 'person' LIMIT 1), 0)`,
    ).run(Buffer.from(hashOf(new TextEncoder().encode(secret)), 'hex'), id)
    db.close()
    for (const [method, path] of routes())
      if (path !== '/v1/health') expect(await status(path, secret, method)).toBe(403)
  })
})

describe('Host and Origin', () => {
  test('a name the gate is not known by is 421, before anything else', async () => {
    for (const host of ['localhost:1', '127.0.0.1', '[::1]:7788', 'LOCALHOST'])
      expect([host, await asked('/v1/health', { host })]).toEqual([host, 200])
    for (const host of ['evil.example', 'localhost.evil.example', 'sims.example.com', '127.0.0.1@evil.example'])
      expect([host, await asked('/v1/host', { host })]).toEqual([host, 421])
  })

  test('the host of SIM_ORIGIN is let in', async () => {
    await gate.stop()
    gate = await testGate({ gate: { origin: 'https://sims.example.com' } })
    expect(await asked('/v1/health', { host: 'sims.example.com' })).toBe(200)
    expect(await asked('/v1/health', { host: 'sims.example.com:443' })).toBe(200)
    expect(await asked('/v1/health', { host: 'sims.example.com:8443' })).toBe(421)
    expect(await asked('/v1/health', { host: 'sims.example.com', origin: 'https://sims.example.com' })).toBe(200)
    expect(await asked('/v1/health', { host: 'sims.example.com', origin: 'https://other.example.com' })).toBe(403)
  })

  test('an Origin, when there is one, is that of Host, and is looked at before who', async () => {
    const host = new URL(gate.url).host
    expect(await asked('/v1/health', { host, origin: gate.url })).toBe(200)
    for (const origin of ['http://evil.example', 'http://localhost:1', 'null', 'http://127.0.0.1'])
      expect([origin, await asked('/v1/host', { host, origin })]).toEqual([origin, 403])
    expect(await asked('/v1/host', { host: 'evil.example', origin: 'http://evil.example' })).toBe(421)
  })
})

test('health needs no token and says the protocol and the version', async () => {
  expect(await (await gate.call('/v1/health')).json()).toEqual({ protocol: 1, version: '0.6.2' })
})

test('the host says its slots, its disk and its emulator', async () => {
  const info = (await (await gate.call('/v1/host', person)).json()) as HostInfo
  expect(info).toMatchObject({
    protocol: 1,
    name: 'vps',
    origin: null,
    diskFreeBytes: 100 * 1024 ** 3,
    emulator: '37.3.10',
    slots: [{ name: 'sim-1', state: 'busy', reason: null, android: '15', lines: ['a line of sim-1'] }],
  })
  expect(info.cpus).toBeGreaterThan(0)
})

describe('a live socket', () => {
  test('closes when its token is revoked', async () => {
    const own = gate.live(person, id)
    await until(() => own.messages.length > 0)
    await gate.command(['--revoke', 'owner'])
    expect(await until(() => own.closed())).toBe(4401)
  })

  test('is told hello first, and is closed for sending 20 messages in a minute', async () => {
    const socket = gate.live(person, id)
    const [first] = await until(() => (socket.messages.length > 0 ? socket.messages : null))
    expect(first).toMatchObject({ t: 'hello', session: { id }, marks: [], shots: [], log: [], now: gate.now() })
    for (let sent = 0; sent < 19; sent++) socket.send('{"t":"key","key":"home"}')
    await settle()
    expect(socket.closed()).toBeNull()
    gate.advance(61_000)
    for (let sent = 0; sent < 20; sent++) socket.send('{"t":"take"}')
    expect(await until(() => socket.closed())).toBe(1008)
  })

  test('is not opened for another’s session', async () => {
    const socket = gate.live(agent, id)
    await until(() => socket.closed())
    expect(socket.messages).toEqual([])
  })
})

describe('torq-sim token', () => {
  test('names a token by its kind and adds a number to a name that is taken', async () => {
    const names = []
    for (const args of [
      ['--kind', 'person'],
      ['--kind', 'person'],
      ['--kind', 'agent', '--name', 'ci'],
      ['--kind', 'agent', '--name', 'ci'],
    ])
      names.push((await gate.command(args)).out)
    expect(names).toMatchObject([
      { name: 'person-1', kind: 'person' },
      { name: 'person-2', kind: 'person' },
      { name: 'ci-2', kind: 'agent' },
      { name: 'ci-3', kind: 'agent' },
    ])
    expect((names[0] as { token: string }).token).toMatch(/^torq_sim_[A-Za-z0-9_-]{43}$/)
  })

  test('makes a token that works for 90 days unless told otherwise', async () => {
    const before = Date.now()
    const { out } = await gate.command(['--kind', 'agent'])
    const lasts = Date.parse((out as { expiresAt: string }).expiresAt) - before
    expect(Math.round(lasts / (24 * 3600_000))).toBe(90)
  })

  test('stores only the hash, lists without it, and revokes by name', async () => {
    await gate.command(['--kind', 'agent', '--name', 'short', '--expires', '2'])
    const db = new Database(join(gate.dataDir, 'gate.db'), { readonly: true })
    expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    db.close()
    for (const name of readdirSync(gate.dataDir)) {
      const file = join(gate.dataDir, name)
      if (statSync(file).isFile()) expect(readFileSync(file).includes(person)).toBe(false)
    }
    const listed = (await gate.command(['--list'])).out as { tokens: Record<string, string | null>[] }
    expect(listed.tokens.map((token) => token.name)).toEqual(['owner', 'ci', 'short'])
    expect(Object.keys(listed.tokens[0] ?? {})).toEqual([
      'name',
      'kind',
      'createdAt',
      'expiresAt',
      'lastUsedAt',
      'revokedAt',
    ])
    expect(listed.tokens[0]?.lastUsedAt).not.toBeNull()
    expect(Date.parse(listed.tokens[2]?.expiresAt as string) - Date.parse(listed.tokens[2]?.createdAt as string)).toBe(
      2 * 24 * 3600_000,
    )
    expect(await gate.command(['--revoke', 'ci'])).toEqual({ code: 0, out: { revoked: 'ci' } })
    expect((await gate.call('/v1/sessions', agent)).status).toBe(401)
  })

  test('says what is wrong in one line of JSON, with exit code 1', async () => {
    for (const args of [
      [],
      ['--kind', 'session'],
      ['--kind', 'person', '--expires', '0'],
      ['--kind', 'person', '--name', 'two words'],
      ['--revoke', 'nobody'],
      ['--unknown'],
    ]) {
      const { code, out } = await gate.command(args)
      expect([args, code, typeof (out as { error?: string }).error]).toEqual([args, 1, 'string'])
    }
  })
})

test('a refusal is JSON with a code and a message', async () => {
  const answer = await gate.call('/v1/nothing', person)
  expect(answer.status).toBe(404)
  expect(((await answer.json()) as ErrorBody).error.code).toBe('not_found')
})
