// A session whose gate is in trouble as it runs or ends (docs/designs/sim-host.md, "A session"): a disk that takes no
// write, a gate that is killed or restarted. A folder where a file should go stands in for the full disk.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readTape } from '../src/sim/host/gate/tape'
import type { LiveMessage } from '../src/sim/host/protocol'
import { StreamReader } from '../src/sim/scrcpy/packets'
import {
  fakeSlot,
  ordered,
  sampleResult,
  settle,
  testGate,
  until,
  type FakeSlot,
  type TestGate,
} from './host-gate-fake'

let gate: TestGate
let slot: FakeSlot
let person: string
let id: string

beforeEach(async () => {
  slot = fakeSlot()
  gate = await testGate({ slots: [slot] })
  person = await gate.token('person', 'owner')
})
afterEach(() => gate.stop())

const path = (...names: string[]): string => join(gate.dataDir, 'evidence', id, ...names)
const stop = (query = ''): Promise<Response> => gate.call(`/v1/sessions/${id}${query}`, person, { method: 'DELETE' })
const report = (): string => readFileSync(path('session', 'report.html'), 'utf8')

async function begin(update: 'check' | 'open' = 'open'): Promise<void> {
  id = (await gate.claim(person, update === 'open' ? { update: null } : { keep: true })).session.id
  await ordered(slot)
}
async function opened(): Promise<void> {
  await begin()
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
}
function play(): void {
  let size = { width: 0, height: 0 }
  for (const item of new StreamReader().feed(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))) {
    if (item.kind === 'session') size = { width: item.width, height: item.height }
    else if (item.config) slot.settings({ ...size, config: item.data })
    else slot.picture({ key: item.key, ptsUs: item.ptsUs as number, data: item.data })
  }
}
const row = () => {
  const db = new Database(join(gate.dataDir, 'gate.db'), { readonly: true })
  const found = db.query('SELECT state, ended_at, ended_by FROM sessions WHERE id = ?').get(id)
  db.close()
  return found as { state: string; ended_at: number | null; ended_by: string | null }
}

describe('a disk that takes no write', () => {
  test('does not keep a session from ending, which is written once it can be', async () => {
    await opened()
    const viewer = gate.live(person, id)
    await until(() => viewer.messages.length > 0)
    mkdirSync(path('session.json.new'))
    expect(await (await stop()).json()).toMatchObject({ state: 'ended', endedBy: 'stopped' })
    expect(await until(() => viewer.closed())).toBe(1000)
    expect(viewer.messages.at(-1)).toMatchObject({ t: 'session', session: { state: 'ended' } })
    expect(row().ended_at).toBeNull()
    await settle()
    expect(gate.logs.filter((line) => line.includes('could not be saved'))).toHaveLength(1)
    rmdirSync(path('session.json.new'))
    await until(() => row().ended_at !== null)
    expect(row()).toMatchObject({ state: 'ended', ended_by: 'stopped' })
    await gate.restart()
    expect(await gate.session(person, id)).toMatchObject({ state: 'ended', endedBy: 'stopped' })
  })

  test('loses no mark and no message to those who watch', async () => {
    await opened()
    const page = gate.page(await gate.enter(person, id, 'p'), id)
    await until(() => page.messages.length > 0)
    if (existsSync(path('tape.jsonl'))) renameSync(path('tape.jsonl'), path('before.jsonl'))
    mkdirSync(path('tape.jsonl'))
    page.send(JSON.stringify({ t: 'take' }))
    page.send(JSON.stringify({ t: 'give' }))
    const control = () => page.messages.filter((one) => one.t === 'control') as Extract<LiveMessage, { t: 'control' }>[]
    await until(() => control().at(-1)?.by === 'nobody')
    await until(() => page.messages.some((one) => one.t === 'mark' && one.mark.text === 'The person handed back'))
    rmdirSync(path('tape.jsonl'))
    page.send(JSON.stringify({ t: 'take' }))
    const texts = ['A person took over', 'The person handed back', 'A person took over']
    await until(() => existsSync(path('tape.jsonl')) && readTape(path('tape.jsonl')).length === 3)
    expect(readTape(path('tape.jsonl')).map((mark) => mark.text)).toEqual(texts)
    expect(gate.logs.filter((line) => line.includes('tape could not be written'))).toHaveLength(1)
  })

  test('still opens a session after its check', async () => {
    await begin('check')
    const viewer = gate.live(person, id)
    await until(() => viewer.messages.length > 0)
    mkdirSync(path('session.json.new'))
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await until(() => viewer.messages.some((one) => one.t === 'session' && one.session.state === 'open'))
    rmdirSync(path('session.json.new'))
    await until(() => row().state === 'open')
  })

  test('and the end of a session loses neither its last mark nor its report', async () => {
    await opened()
    const page = gate.page(await gate.enter(person, id, 'p'), id)
    await until(() => page.messages.length > 0)
    if (existsSync(path('tape.jsonl'))) renameSync(path('tape.jsonl'), path('before.jsonl'))
    // What is written while the session ends: the tape, its report and what it is.
    for (const name of ['tape.jsonl', 'session/report.html', 'session.json.new'])
      mkdirSync(path(name), { recursive: true })
    page.send(JSON.stringify({ t: 'take' }))
    await until(() => page.messages.some((one) => one.t === 'mark' && one.mark.text === 'A person took over'))
    await stop('?force=1')
    await settle()
    expect(row().ended_at).toBeNull()
    for (const name of ['tape.jsonl', 'session.json.new', 'session/report.html']) rmdirSync(path(name))
    await until(() => row().ended_at !== null)
    await until(() => existsSync(path('session', 'report.html')))
    expect(report()).toContain('A person took over')
    expect(readTape(path('tape.jsonl')).map((mark) => mark.text)).toContain('A person took over')
  })

  test('deletes the evidence of a session that it could not save', async () => {
    await opened()
    mkdirSync(path('session.json.new'))
    await stop()
    expect(row().ended_at).toBeNull()
    expect((await stop('?evidence=1')).status).toBe(200)
    expect(existsSync(path())).toBe(false)
    expect(row()).toMatchObject({ state: 'ended', ended_by: 'stopped', ended_at: gate.now() })
    await settle()
    expect((await gate.call(`/v1/sessions/${id}`, person)).status).toBe(404)
    await gate.restart()
    expect((await gate.call(`/v1/sessions/${id}`, person)).status).toBe(404)
  })

  test('that is almost full ends the sessions while there is room to say so', async () => {
    await opened()
    gate.freeBytes(400 * 1024 ** 2)
    expect(await gate.reaches(person, id, 'ended')).toMatchObject({
      endedBy: 'failed',
      message: 'The disk of the host is full',
    })
  })
})

describe('a gate that is killed or restarted', () => {
  test('after the session had ended, but before the database knew, leaves it as it ended', async () => {
    await opened()
    await stop()
    const before = await gate.session(person, id)
    const db = new Database(join(gate.dataDir, 'gate.db'))
    db.query("UPDATE sessions SET state = 'open', ended_at = NULL, ended_by = NULL, start_order = '{}'").run()
    db.close()
    await gate.restart()
    expect(await gate.session(person, id)).toEqual(before)
    expect(row()).toMatchObject({ state: 'ended', ended_by: 'stopped', ended_at: Date.parse(before.endedAt as string) })
  })

  test('puts the last of the app’s log into the report', async () => {
    await opened()
    slot.send({ t: 'log', lines: ['what the app said'] })
    await until(() => existsSync(path('app.log')))
    await gate.restart()
    expect(await gate.session(person, id)).toMatchObject({ endedBy: 'gate_restarted' })
    expect(report()).toContain('what the app said')
  })

  test('keeps what a person just typed on the tape', async () => {
    await opened()
    const page = gate.page(await gate.enter(person, id, 'p'), id)
    await until(() => page.messages.length > 0)
    page.send(JSON.stringify({ t: 'take' }))
    await until(() => page.messages.some((one) => one.t === 'control' && one.you && !one.stopping))
    page.send(JSON.stringify({ t: 'text', text: 'hi' }))
    await until(() => slot.got.some((one) => one.t === 'input'))
    await gate.restart()
    expect(readTape(path('tape.jsonl')).filter((mark) => mark.kind === 'person')).toHaveLength(1)
  })

  test('leaves nothing of a session that nobody can read any more', async () => {
    await opened()
    writeFileSync(path('session.json'), '{')
    const db = new Database(join(gate.dataDir, 'gate.db'))
    await gate.stop()
    db.query("UPDATE sessions SET state = 'open', ended_at = NULL, ended_by = NULL").run()
    db.close()
    writeFileSync(path('session.json'), '{')
    await gate.restart()
    expect(existsSync(path())).toBe(false)
    expect((await gate.call(`/v1/sessions/${id}`, person)).status).toBe(404)
  })

  test('in the middle of a check with more steps than a result can have still tells what it had', async () => {
    await begin('check')
    slot.send({ t: 'step', at: 0, what: 'Installed the sim build', detail: null })
    await gate.reaches(person, id, 'checking')
    const mark = readTape(path('tape.jsonl')).at(-1)
    const more = Array.from({ length: 510 }, (_, index) => JSON.stringify({ ...mark, n: index + 2 }))
    appendFileSync(path('tape.jsonl'), `${more.join('\n')}\n`)
    await gate.restart()
    expect((await gate.session(person, id)).result?.steps).toHaveLength(500)
  })

  test('in the middle of a check keeps its steps and its video on one clock', async () => {
    await begin('check')
    gate.advance(90_000)
    slot.send({ t: 'step', at: 0, what: 'Installed the sim build', detail: null })
    await gate.reaches(person, id, 'checking')
    gate.advance(5000)
    play()
    slot.send({ t: 'step', at: 5000, what: 'Opened the app', detail: null })
    await until(() => readTape(path('tape.jsonl')).length === 2)
    await gate.restart()
    const ended = await gate.session(person, id)
    expect(ended.result?.steps.map(({ at }) => at)).toEqual([0, 5000])
    const files = (await (await gate.call(`/v1/sessions/${id}/files`, person)).json()) as { offsetMs?: number }[]
    expect(files.find((file) => file.offsetMs !== undefined)?.offsetMs).toBe(5000)
  })
})

test('a mark that was written twice, once in half, is read once', async () => {
  await opened()
  const mark = (n: number) => JSON.stringify({ n, at: n, kind: 'step', text: `${n}`, tone: null })
  writeFileSync(path('tape.jsonl'), [1, 2, 3, 2, 3, 4].map(mark).join('\n'))
  expect(readTape(path('tape.jsonl')).map(({ n }) => n)).toEqual([1, 2, 3, 4])
})

test('a session ends once, also when its last mark is one too many', async () => {
  await opened()
  const page = gate.page(await gate.enter(person, id, 'p'), id)
  await until(() => page.messages.length > 0)
  const marks = () => page.messages.filter((one) => one.t === 'mark').length
  const key = (name: string): void => page.send(JSON.stringify({ t: 'key', key: name }))
  page.send(JSON.stringify({ t: 'take' }))
  await until(() => page.messages.some((one) => one.t === 'control' && one.you && !one.stopping))
  // A key is a mark of its own once another one follows it. The last one waits.
  let keys = 0
  while (marks() < 4999) {
    const wanted = Math.min(marks() + 200, 4999)
    for (let more = wanted - marks() + (keys === 0 ? 1 : 0); more > 0; more--) key(keys++ % 2 === 0 ? 'up' : 'down')
    await until(() => marks() >= wanted)
  }
  const ended = await (await stop('?force=1')).json()
  expect(ended).toMatchObject({ endedBy: 'stopped' })
  await until(() => page.closed())
  const told = page.messages.filter((one) => one.t === 'session' && one.session.state === 'ended')
  expect(told).toMatchObject([{ session: { endedBy: 'stopped' } }])
})
