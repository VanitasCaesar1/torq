// Links and the views they make (docs/designs/sim-host.md, "Links and views" and "Every request"), over real HTTP.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { ErrorBody, Link, LiveMessage, Session } from '../src/sim/host/protocol'
import { fakeSlot, ordered, PNG, settle, testGate, until, type FakeSlot, type TestGate } from './host-gate-fake'

let gate: TestGate
let slot: FakeSlot
let person: string
let agent: string
/** A session of the agent's, which is open. */
let id: string

beforeEach(async () => {
  slot = fakeSlot()
  gate = await testGate({ slots: [slot] })
  person = await gate.token('person', 'owner')
  agent = await gate.token('agent', 'ci')
  id = (await gate.claim(agent, { update: null })).session.id
  await ordered(slot)
  slot.send({ t: 'log', lines: ['a line of the app'] })
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
})
afterEach(() => gate.stop())

const HOUR = 3600_000
const code = async (answer: Response): Promise<string> => ((await answer.json()) as ErrorBody).error.code

/** Makes a link and returns its secret, as the page finds it after the `#`. */
async function linked(body: unknown, token = person): Promise<{ secret: string; link: Link }> {
  const answer = await gate.call(`/v1/sessions/${id}/links`, token, { method: 'POST', body: JSON.stringify(body) })
  const link = (await answer.json()) as Link
  return { secret: new URL(link.url).hash.slice(1), link }
}
const enter = (secret: string, headers: Record<string, string> = {}, session = id): Promise<Response> =>
  gate.call('/v1/enter', null, {
    method: 'POST',
    body: JSON.stringify({ session, secret }),
    headers: { origin: gate.url, ...headers },
  })
/** What a browser sends with a view's cookie. */
const browse = (cookie: string, path: string, method = 'GET', body?: string): Promise<Response> =>
  gate.call(path, null, { method, body, headers: { cookie, ...(method === 'GET' ? {} : { origin: gate.url }) } })
const end = (): Promise<Response> => gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })

describe('a link', () => {
  test('has its secret after the #, where no server sees it, and only its hash is stored', async () => {
    const { secret, link } = await linked({ kind: 'w' })
    expect(link.url).toStartWith(`${gate.url}/s/${id}#w.`)
    const db = new Database(join(gate.dataDir, 'gate.db'), { readonly: true })
    const rows = JSON.stringify(db.query('SELECT * FROM links').all())
    db.close()
    expect(rows).not.toContain(secret.slice(2))
  })

  test('that opens the sim works once, also for two browsers at the same moment', async () => {
    const { secret } = await linked({ kind: 'p' })
    const answers = await Promise.all([enter(secret), enter(secret), enter(secret)])
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 401, 401])
    expect(await code(await enter(secret))).toBe('bad_link')
  })

  test('that opens the sim lasts 10 minutes, and one that watches as long as it says', async () => {
    const opens = await linked({ kind: 'p' })
    const watches = await linked({ kind: 'w', for: 30 })
    gate.advance(600_000)
    expect((await enter(opens.secret)).status).toBe(401)
    const cookie = (await enter(watches.secret)).headers.get('set-cookie')?.split(';')[0] as string
    expect((await browse(cookie, `/v1/sessions/${id}`)).status).toBe(200)
    const page = gate.page(cookie, id)
    await until(() => page.messages.length > 0)
    gate.advance(1200_000)
    expect((await enter(watches.secret)).status).toBe(401)
    expect((await browse(cookie, `/v1/sessions/${id}`)).status).toBe(401)
    await until(() => page.closed() === 4401)
  })

  test('is one kind and of one session: the letter in front can not be changed', async () => {
    const { secret } = await linked({ kind: 'w' })
    expect((await enter(`p${secret.slice(1)}`)).status).toBe(401)
    expect((await enter(secret, {}, 'aaaa')).status).toBe(401)
    expect((await enter(`w.${'a'.repeat(43)}`)).status).toBe(401)
    for (const body of [
      '{',
      '{}',
      JSON.stringify({ session: '../a', secret }),
      JSON.stringify({ session: id, secret: 1 }),
    ])
      expect((await gate.call('/v1/enter', null, { method: 'POST', body })).status).toBe(400)
  })

  test('is not made for longer than a day, nor for a session that has ended', async () => {
    const make = (body: unknown) =>
      gate.call(`/v1/sessions/${id}/links`, person, { method: 'POST', body: JSON.stringify(body) })
    for (const body of [{ kind: 'x' }, { kind: 'w', for: 0 }, { kind: 'w', for: 1441 }, { kind: 'p', for: 5 }, {}])
      expect((await make(body)).status).toBe(400)
    const { secret } = await linked({ kind: 'w' })
    await end()
    expect(await code(await make({ kind: 'w' }))).toBe('ended')
    expect((await enter(secret)).status).toBe(401)
  })

  test('ends with the token it was made with, and closes its pages', async () => {
    const watcher = await gate.enter(agent, id, 'w')
    const { secret } = await linked({ kind: 'w' }, agent)
    const page = gate.page(watcher, id)
    await until(() => page.messages.length > 0)
    await gate.command(['--revoke', 'ci'])
    expect((await enter(secret)).status).toBe(401)
    expect((await browse(watcher, `/v1/sessions/${id}`)).status).toBe(401)
    await until(() => page.closed() !== null)
  })

  test('that watches does not turn a person into a watcher when they try it themselves', async () => {
    const cookie = await gate.enter(person, id, 'p')
    const { secret } = await linked({ kind: 'w' })
    const answer = await enter(secret, { cookie })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('set-cookie')).toBeNull()
  })
})

test('those who watch can not shut a person out', async () => {
  const watch = (await linked({ kind: 'w' })).secret
  for (let round = 0; round < 10; round++) await Promise.all(Array.from({ length: 50 }, () => enter(watch)))
  expect(await code(await enter(watch))).toBe('busy')
  expect((await enter((await linked({ kind: 'p' })).secret)).status).toBe(200)
})

test('a link that was used up does not keep others out of a new one', async () => {
  const spent = (await linked({ kind: 'w' })).secret
  for (let round = 0; round < 10; round++) await Promise.all(Array.from({ length: 50 }, () => enter(spent)))
  expect(await code(await enter(spent))).toBe('busy')
  expect((await enter((await linked({ kind: 'w' })).secret)).status).toBe(200)
})

describe('the cookie', () => {
  test('is for one session, for no script and for no other site', async () => {
    const { secret } = await linked({ kind: 'p' })
    const cookie = (await enter(secret)).headers.get('set-cookie') as string
    expect(cookie).toStartWith(`torq-sim-${id}=`)
    for (const part of ['Path=/', 'HttpOnly', 'SameSite=Strict']) expect(cookie).toContain(part)
    expect(cookie).not.toContain('Domain')
    expect(cookie).not.toContain('Secure')
  })

  test('is bound to the host over HTTPS', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot], gate: { origin: 'https://sims.example.com' } })
    person = await gate.token('person')
    id = (await gate.claim(person, { update: null })).session.id
    const { secret, link } = await linked({ kind: 'p' })
    expect(link.url).toStartWith('https://sims.example.com/s/')
    const cookie = await enter(secret, { host: 'sims.example.com', origin: 'https://sims.example.com' })
    expect(cookie.headers.get('set-cookie')).toMatch(
      new RegExp(`^__Host-torq-sim-${id}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Strict; Secure$`),
    )
  })

  test('does nothing for a page of another site, and nothing without an Origin', async () => {
    const cookie = await gate.enter(person, id, 'p')
    for (const origin of ['https://evil.example', 'http://127.0.0.1:1', 'null']) {
      const headers = { cookie, origin }
      expect((await gate.call(`/v1/sessions/${id}`, null, { method: 'DELETE', headers })).status).toBe(403)
    }
    for (const [method, path] of [
      ['DELETE', ''],
      ['POST', '/links'],
      ['DELETE', '/links'],
      ['POST', '/report'],
      ['GET', '/live'],
    ])
      expect(await code(await gate.call(`/v1/sessions/${id}${path}`, null, { method, headers: { cookie } }))).toBe(
        'wrong_origin',
      )
    expect((await gate.session(person, id)).state).toBe('open')
  })

  test('does nothing for a page of the same name over plain HTTP', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot], gate: { origin: 'https://sims.example.com' } })
    person = await gate.token('person')
    id = (await gate.claim(person, { update: null })).session.id
    const { secret } = await linked({ kind: 'p' })
    const host = 'sims.example.com'
    for (const origin of ['http://sims.example.com', 'http://sims.example.com:443', 'https://sims.example.com:8443'])
      expect(await code(await enter(secret, { host, origin }))).toBe('wrong_origin')
    expect((await enter(secret, { host, origin: 'https://sims.example.com' })).status).toBe(200)
  })

  test('does not help a token that is no good', async () => {
    const cookie = await gate.enter(person, id, 'p')
    const headers = { cookie, origin: gate.url }
    expect((await gate.call(`/v1/sessions/${id}`, `torq_sim_${'a'.repeat(43)}`, { headers })).status).toBe(401)
    expect((await gate.call(`/v1/sessions/${id}/live`, `torq_sim_${'a'.repeat(43)}`, { headers })).status).toBe(401)
  })
})

describe('every route', () => {
  /** Method, path, and what a watcher and a person who came through a link get. */
  const routes = (): [string, string, number, number][] => [
    ['GET', '/v1/host', 401, 401],
    ['GET', '/v1/sessions', 401, 401],
    ['POST', '/v1/sessions', 401, 401],
    ['PUT', `/v1/files/${'a'.repeat(64)}`, 401, 401],
    ['GET', `/v1/sessions/${id}`, 200, 200],
    ['GET', `/v1/sessions/${id}/files`, 403, 403],
    ['GET', `/v1/sessions/${id}/files/app.log`, 403, 403],
    ['GET', `/v1/sessions/${id}/shots/baseline`, 404, 404],
    ['GET', `/v1/sessions/${id}/shots/..%2f..%2fapp.log`, 401, 401],
    ['GET', `/v1/sessions/${id}/picture`, 200, 200],
    ['POST', `/v1/sessions/${id}/report`, 403, 409],
    ['POST', `/v1/sessions/${id}/links`, 403, 200],
    ['PUT', `/v1/sessions/${id}/picture`, 404, 404],
    ['DELETE', `/v1/sessions/${id}?evidence=1`, 403, 403],
    ['DELETE', `/v1/sessions/${id}/links`, 403, 204],
  ]

  test('with a watcher’s view and a person’s', async () => {
    const watcher = await gate.enter(person, id, 'w')
    const opens = await gate.enter(person, id, 'p')
    for (const [method, path, ...expected] of routes())
      for (const [index, cookie] of [watcher, opens].entries()) {
        const body = method === 'POST' ? JSON.stringify({ kind: 'w' }) : undefined
        const got = (await browse(cookie, path, method, body)).status
        expect([method, path, index, got]).toEqual([method, path, index, expected[index] as number])
      }
  })

  test('of another session is not found with this one’s cookie', async () => {
    const cookie = await gate.enter(person, id, 'p')
    const value = cookie.split('=')[1]
    await end()
    slot.restart()
    const other = (await gate.claim(person, { update: null })).session.id
    expect((await browse(cookie, `/v1/sessions/${other}`)).status).toBe(401)
    expect((await browse(`torq-sim-${other}=${value}`, `/v1/sessions/${other}`)).status).toBe(401)
  })

  test('a link that opens the sim is made with a person’s token only', async () => {
    const opens = await gate.enter(person, id, 'p')
    const body = JSON.stringify({ kind: 'p' })
    expect((await gate.call(`/v1/sessions/${id}/links`, agent, { method: 'POST', body })).status).toBe(403)
    expect((await browse(opens, `/v1/sessions/${id}/links`, 'POST', body)).status).toBe(403)
    expect((await gate.call(`/v1/sessions/${id}/links`, person, { method: 'POST', body })).status).toBe(200)
  })

  test('the log is not for a watcher', async () => {
    const watcher = gate.page(await gate.enter(person, id, 'w'), id)
    const opens = gate.page(await gate.enter(person, id, 'p'), id)
    await until(() => watcher.messages.length > 0 && opens.messages.length > 0)
    type Hello = Extract<LiveMessage, { t: 'hello' }>
    expect((watcher.messages[0] as Hello).log).toBeNull()
    expect((watcher.messages[0] as Hello).you.may).toBe('watch')
    expect((opens.messages[0] as Hello).log).toEqual(['a line of the app'])
    expect((opens.messages[0] as Hello).you.may).toBe('control')
    slot.send({ t: 'log', lines: ['a secret of the app'] })
    await until(() => opens.messages.some(({ t }) => t === 'log'))
    await settle()
    expect(JSON.stringify(watcher.messages)).not.toContain('of the app')
  })
})

describe('the end of a session', () => {
  test('ends a watcher’s view at once and a person’s a day later', async () => {
    const watcher = await gate.enter(person, id, 'w')
    const opens = await gate.enter(person, id, 'p')
    await end()
    expect((await browse(watcher, `/v1/sessions/${id}`)).status).toBe(401)
    expect(((await (await browse(opens, `/v1/sessions/${id}`)).json()) as Session).state).toBe('ended')
    gate.advance(24 * HOUR - 1000)
    expect((await browse(opens, `/v1/sessions/${id}`)).status).toBe(200)
    gate.advance(2000)
    expect((await browse(opens, `/v1/sessions/${id}`)).status).toBe(401)
  })

  test('ends the report’s address with the token that asked for it', async () => {
    await end()
    const answer = await gate.call(`/v1/sessions/${id}/report`, agent, { method: 'POST' })
    const path = ((await answer.json()) as { url: string }).url.slice(gate.url.length)
    expect((await gate.call(path)).status).toBe(200)
    await gate.command(['--revoke', 'ci'])
    expect((await gate.call(path)).status).toBe(404)
  })

  test('gives the report an address that nobody can guess, for an hour', async () => {
    const opens = await gate.enter(person, id, 'p')
    await end()
    const answer = await browse(opens, `/v1/sessions/${id}/report`, 'POST')
    const { url } = (await answer.json()) as { url: string }
    expect(url).toMatch(new RegExp(`^${gate.url}/e/[A-Za-z0-9_-]{43}/session/report\\.html$`))
    const path = url.slice(gate.url.length)
    const page = await gate.call(path)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
    expect(await page.text()).toContain('No check in this session')
    const root = path.replace('session/report.html', '')
    for (const other of ['app.log', 'session.json', 'tape.jsonl', 'session/../../gate.db', '../gate.db', ''])
      expect((await gate.call(`${root}${other}`)).status).not.toBe(200)
    gate.advance(HOUR)
    expect((await gate.call(path)).status).toBe(404)
  })
})

describe('the picture', () => {
  test('is asked of the slot once a second for everyone', async () => {
    const cookie = await gate.enter(person, id, 'w')
    const answers = await Promise.all([1, 2, 3].map(() => browse(cookie, `/v1/sessions/${id}/picture`)))
    for (const answer of answers) {
      expect(answer.headers.get('content-type')).toBe('image/png')
      expect(await answer.bytes()).toEqual(PNG)
    }
    expect(slot.screen.asked).toBe(1)
    gate.advance(1000)
    expect((await browse(cookie, `/v1/sessions/${id}/picture`)).status).toBe(200)
    expect(slot.screen.asked).toBe(2)
  })

  test('is not what a slot says it is', async () => {
    slot.screen.png = new TextEncoder().encode('<script>alert(1)</script>')
    expect((await gate.call(`/v1/sessions/${id}/picture`, person)).status).toBe(503)
  })

  test('during a check is the newest of its own screenshots', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot] })
    person = await gate.token('person')
    id = (await gate.claim(person)).session.id
    await ordered(slot)
    expect((await gate.call(`/v1/sessions/${id}/picture`, person)).status).toBe(404)
    slot.shot('baseline')
    const second = Uint8Array.from([...PNG, 9])
    slot.shot('after-update', second)
    await until(async () => (await gate.call(`/v1/sessions/${id}/shots/after-update`, person)).ok)
    expect(await (await gate.call(`/v1/sessions/${id}/picture`, person)).bytes()).toEqual(second)
    expect(slot.screen.asked).toBe(0)
  })
})
