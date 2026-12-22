// Who drives the sim (docs/designs/sim-host.md, "Who is in control"), through a whole gate: the pages are WebSockets
// with a view's cookie, and the slot is a fake that notes what reaches it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { ErrorBody, LiveMessage, PageMessage, Session } from '../src/sim/host/protocol'
import {
  fakeSlot,
  ordered,
  sampleResult,
  settle,
  testGate,
  until,
  type FakeSlot,
  type LiveSocket,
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
  id = (await gate.claim(person, { update: null })).session.id
  await ordered(slot)
})
afterEach(() => gate.stop())

const say = (page: LiveSocket, message: PageMessage): void => page.send(JSON.stringify(message))
const of = <T extends LiveMessage['t']>(page: LiveSocket, t: T) =>
  page.messages.filter((message): message is Extract<LiveMessage, { t: T }> => message.t === t)
const control = (page: LiveSocket) => {
  const last = page.messages.filter((message) => message.t === 'hello' || message.t === 'control').at(-1)
  const { by, you, stopping } = last?.t === 'hello' ? last.control : (last as Extract<LiveMessage, { t: 'control' }>)
  return `${by}${you ? ', you' : ''}${stopping ? ', stopping' : ''}`
}
const marks = (page: LiveSocket): string[] => of(page, 'mark').map(({ mark }) => mark.text)
const inputs = () => slot.got.flatMap((message) => (message.t === 'input' ? [message.input] : []))

async function opened(kind: 'w' | 'p' = 'p'): Promise<{ page: LiveSocket; cookie: string }> {
  const cookie = await gate.enter(person, id, kind)
  const page = gate.page(cookie, id)
  await until(() => of(page, 'hello').length > 0)
  return { page, cookie }
}
const open = async (): Promise<void> => {
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
}
/** A page of a person who drives. */
async function driving(): Promise<{ page: LiveSocket; cookie: string }> {
  const made = await opened()
  say(made.page, { t: 'take' })
  await until(() => control(made.page) === 'person, you')
  return made
}
const down = (x = 0.5, y = 0.5, finger = 0): PageMessage => ({ t: 'touch', phase: 'down', id: finger, x, y })
const move = (x: number, y: number): PageMessage => ({ t: 'touch', phase: 'move', id: 0, x, y })
const up = (x = 0.5, y = 0.5, finger = 0): PageMessage => ({ t: 'touch', phase: 'up', id: finger, x, y })

describe('taking over', () => {
  test('is refused before the session is open', async () => {
    const { page } = await opened()
    say(page, { t: 'take' })
    say(page, down())
    await until(() => of(page, 'refused').length === 2)
    expect(of(page, 'refused')).toEqual([
      { t: 'refused', what: 'take', why: 'not_open' },
      { t: 'refused', what: 'touch', why: 'not_open' },
    ])
    expect(slot.got).toEqual([])
  })

  test('is refused during a check', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot] })
    person = await gate.token('person', 'owner')
    id = (await gate.claim(person, { keep: true })).session.id
    await ordered(slot)
    const { page } = await opened()
    say(page, { t: 'take' })
    await until(() => of(page, 'refused').length === 1)
    // A slot that says `opened` before its result opens nothing.
    slot.send({ t: 'opened' })
    await settle()
    expect((await gate.session(person, id)).state).toBe('checking')
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    say(page, { t: 'take' })
    await until(() => control(page) === 'person, you')
  })

  test('lets nothing through until the slot has stopped the agent', async () => {
    slot.obeys = false
    await open()
    const { page } = await opened()
    say(page, { t: 'take' })
    await until(() => control(page) === 'person, you, stopping')
    say(page, down())
    say(page, up())
    await until(() => of(page, 'refused').length > 0)
    expect(of(page, 'refused')[0]).toEqual({ t: 'refused', what: 'touch', why: 'stopping' })
    // The answer to another turn does not count.
    slot.send({ t: 'stopped', turn: 7, daemonEnded: false })
    await settle()
    expect(control(page)).toBe('person, you, stopping')
    slot.send({ t: 'stopped', turn: 1, daemonEnded: false })
    await until(() => control(page) === 'person, you')
    expect(inputs()).toEqual([])
    say(page, { t: 'key', key: 'home' })
    await until(() => inputs().length === 1)
    expect(marks(page)).toContain('A person took over')
  })

  test('ends the session when the slot never answers', async () => {
    slot.obeys = false
    await open()
    const { page } = await opened()
    say(page, { t: 'take' })
    await until(() => slot.got.length === 1)
    gate.advance(19_000)
    say(page, { t: 'take' })
    await settle()
    expect((await gate.session(person, id)).state).toBe('open')
    gate.advance(1000)
    expect((await gate.reaches(person, id, 'ended')).endedBy).toBe('slot_died')
  })

  test('is not possible while somebody else drives, and is after they handed back', async () => {
    await open()
    const { page: first } = await driving()
    const { page: second } = await opened()
    expect(control(second)).toBe('person')
    say(second, { t: 'take' })
    say(second, { t: 'give' })
    say(second, down())
    await until(() => of(second, 'refused').length === 3)
    expect(of(second, 'refused').map(({ why }) => why)).toEqual(['someone_drives', 'not_driving', 'not_driving'])
    expect(control(first)).toBe('person, you')
    say(first, { t: 'give' })
    await until(() => control(second) === 'nobody')
    expect(slot.got.at(-1)).toEqual({ t: 'free-agent' })
    say(second, { t: 'take' })
    await until(() => control(second) === 'person, you')
    expect(control(first)).toBe('person')
    expect(slot.got.at(-1)).toEqual({ t: 'stop-agent', turn: 2 })
  })

  test('finishes ending the agent when they hand back at once', async () => {
    slot.obeys = false
    await open()
    const { page } = await opened()
    say(page, { t: 'take' })
    say(page, { t: 'give' })
    await until(() => slot.got.length === 1)
    await settle()
    expect(control(page)).toBe('person, you, stopping')
    slot.send({ t: 'stopped', turn: 1, daemonEnded: true })
    await until(() => control(page) === 'nobody')
    expect(slot.got).toEqual([{ t: 'stop-agent', turn: 1 }, { t: 'free-agent' }])
  })
})

describe('control comes back', () => {
  test('after 2 minutes without input', async () => {
    await open()
    const { page } = await driving()
    // The page answers pings all the time.
    for (let seconds = 0; seconds < 115; seconds += 5) {
      gate.advance(5000)
      await Bun.sleep(12)
    }
    expect(control(page)).toBe('person, you')
    gate.advance(5000)
    await until(() => control(page) === 'nobody')
    expect(marks(page)).toContain('The person did nothing for 2 minutes')
  })

  test('10 to 15 seconds after their page went away in the middle of a drag, with the finger lifted', async () => {
    await open()
    const { page } = await driving()
    const watcher = (await opened('w')).page
    say(page, down(0.2, 0.2))
    say(page, move(0.3, 0.4))
    await until(() => inputs().length === 2)
    page.close()
    await until(() => inputs().length === 3)
    expect(inputs().at(-1)).toEqual({ t: 'touch', phase: 'up', id: 0, x: 0.3, y: 0.4 })
    gate.advance(9000)
    await settle()
    expect(control(watcher)).toBe('person')
    gate.advance(6000)
    await until(() => control(watcher) === 'nobody')
    expect(slot.got.at(-1)).toEqual({ t: 'free-agent' })
  })

  test('not when the page comes back sooner', async () => {
    await open()
    const { page, cookie } = await driving()
    page.close()
    await until(() => page.closed() !== null)
    gate.advance(9000)
    await settle()
    const again = gate.page(cookie, id)
    await until(() => of(again, 'hello').length > 0)
    gate.advance(9000)
    await settle()
    expect(control(again)).toBe('person, you')
    say(again, { t: 'key', key: 'back' })
    await until(() => inputs().length === 1)
  })
})

test('a person who drives hears a beat every 5 seconds: their page takes 12 without a word as a lost connection', async () => {
  await open()
  const { page } = await driving()
  const beats = (): number => of(page, 'beat').length
  gate.advance(5000)
  await until(() => beats() > 0)
  const before = beats()
  gate.advance(4000)
  await settle()
  expect(beats()).toBe(before)
  gate.advance(1000)
  await until(() => beats() === before + 1)
})

test('only the person who drives is told that text did not reach the sim', async () => {
  await open()
  const { page } = await driving()
  const watcher = (await opened('w')).page
  const other = (await opened()).page
  slot.send({ t: 'dropped', why: 'too_much' })
  await until(() => of(page, 'refused').length === 1)
  expect(of(page, 'refused')).toEqual([{ t: 'refused', what: 'text', why: 'too_much' }])
  say(page, { t: 'give' })
  await until(() => control(page) === 'nobody')
  // Of the one who has just handed back: the next one who drives did not type it.
  slot.send({ t: 'dropped', why: 'lost' })
  await settle()
  for (const one of [page, watcher, other]) expect(of(one, 'refused').length).toBe(one === page ? 1 : 0)
})

test('a clock that is set back neither keeps control nor holds back what a finger does', async () => {
  await open()
  const { page } = await driving()
  say(page, down())
  for (let count = 0; count < 300; count++) say(page, move(0.5, count / 300))
  say(page, up())
  await until(() => inputs().some((input) => input.t === 'touch' && input.phase === 'up'))
  const before = inputs().length
  expect(before).toBeLessThan(302)
  gate.advance(-3_600_000)
  await until(() => control(page) === 'nobody')
  say(page, { t: 'take' })
  await until(() => control(page) === 'person, you')
  say(page, down())
  for (let count = 0; count < 5; count++) say(page, move(0.5, count / 5))
  say(page, up())
  await until(() => inputs().length === before + 7)
})

describe('input', () => {
  test('of a watcher and of a token is dropped, and 20 in a minute close the connection', async () => {
    await open()
    const { page } = await opened('w')
    const token = gate.live(person, id)
    await until(() => token.messages.length > 0)
    for (const one of [page, token]) {
      for (let count = 0; count < 19; count++) say(one, { t: 'take' })
      await settle()
      expect(one.closed()).toBeNull()
      say(one, down())
      await until(() => one.closed() === 1008)
    }
    expect(slot.got).toEqual([])
  })

  test('that is no message of a page’s is dropped, and closes the connection in the end', async () => {
    await open()
    const { page } = await driving()
    const wrong = [
      '{',
      '{"t":"end"}',
      '{"t":"input","input":{"t":"key","key":"back"}}',
      '{"t":"touch","phase":"down","id":0,"x":1.1,"y":0}',
      '{"t":"touch","phase":"down","id":10,"x":1,"y":0}',
      '{"t":"touch","phase":"down","id":0,"x":1,"y":0,"z":1}',
      '{"t":"scroll","x":0,"y":0,"dx":0,"dy":17}',
      '{"t":"key","key":"power"}',
      '{"t":"setting","name":"airplane","value":"1"}',
      '{"t":"setting","name":"night","value":"offline"}',
      '{"t":"setting","name":"constructor","value":"on"}',
      JSON.stringify({ t: 'text', text: 'a'.repeat(301) }),
    ]
    for (const message of wrong) page.send(message)
    await settle()
    expect(page.closed()).toBeNull()
    expect(inputs()).toEqual([])
    for (const message of wrong.slice(0, 8)) page.send(message)
    await until(() => page.closed() === 1008)
  })

  test('leaves out moves past 240 messages a second, and never a finger’s up', async () => {
    await open()
    const { page } = await driving()
    // A new second, so what came before does not count.
    gate.advance(1000)
    say(page, down())
    for (let count = 0; count < 300; count++) say(page, move(0.5, count / 300))
    say(page, up())
    await until(() => inputs().some((input) => input.t === 'touch' && input.phase === 'up'))
    expect(inputs().length).toBe(241)
  })

  test('has no move or up for a finger that is not down', async () => {
    await open()
    const { page } = await driving()
    say(page, move(0.1, 0.1))
    say(page, up())
    say(page, down(0.1, 0.1, 1))
    await until(() => inputs().length === 1)
    expect(inputs()).toEqual([{ t: 'touch', phase: 'down', id: 1, x: 0.1, y: 0.1 }])
  })

  test('of the same view’s old connection is lifted when a new one opens', async () => {
    await open()
    const { page, cookie } = await driving()
    say(page, down(0.7, 0.7))
    await until(() => inputs().length === 1)
    const second = gate.page(cookie, id)
    await until(() => of(second, 'hello').length > 0)
    expect(inputs().at(-1)).toEqual({ t: 'touch', phase: 'up', id: 0, x: 0.7, y: 0.7 })
  })

  test('is told to everyone as a ring, a setting and a mark, and what was typed is not', async () => {
    await open()
    const { page } = await driving()
    const { page: watcher } = await opened('w')
    say(page, down(0.25, 0.75))
    say(page, up(0.25, 0.75))
    say(page, down(0.1, 0.1))
    say(page, up(0.1, 0.5))
    for (const letter of 'hunter2') say(page, { t: 'text', text: letter })
    say(page, { t: 'setting', name: 'night', value: 'on' })
    say(page, { t: 'key', key: 'back' })
    say(page, { t: 'give' })
    await until(() => control(watcher) === 'nobody')
    expect(marks(watcher)).toEqual([
      'Tapped',
      'Swiped',
      'Typed 7 characters',
      'Turned dark mode on',
      'Pressed Back',
      'The person handed back',
    ])
    expect(of(watcher, 'touch')[0]).toEqual({ t: 'touch', x: 0.25, y: 0.75, by: 'person' })
    expect(of(watcher, 'setting')).toEqual([{ t: 'setting', name: 'night', value: 'on' }])
    expect(JSON.stringify(watcher.messages)).not.toContain('hunter')
    const { page: late } = await opened('w')
    expect(of(late, 'hello')[0]?.settings).toEqual({
      night: 'on',
      text: 'default',
      rotate: 'portrait',
      network: 'normal',
    })
  })

  test('that never ends fills the tape only up to its limit', async () => {
    await open()
    const { page } = await driving()
    for (let round = 0; round < 1000; round++) {
      gate.advance(10)
      for (const key of ['up', 'down', 'left', 'right', 'tab'] as const) say(page, { t: 'key', key })
    }
    const ended = await gate.reaches(person, id, 'ended')
    expect(ended.endedBy).toBe('too_long')
  })
})

describe('a person who drives', () => {
  const stop = async (token: string, query = ''): Promise<string> => {
    const answer = await gate.call(`/v1/sessions/${id}${query}`, token, { method: 'DELETE' })
    return answer.ok ? ((await answer.json()) as Session).state : ((await answer.json()) as ErrorBody).error.code
  }

  test('is not ended by the agent that started the session, not by a new check, a stop or a revoked link', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot] })
    person = await gate.token('person', 'owner')
    const agent = await gate.token('agent', 'ci')
    id = (await gate.claim(agent, { update: null })).session.id
    await ordered(slot)
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    const { page } = await driving()
    const next = await gate.order(agent)
    expect(next.status).toBe(409)
    expect(((await next.json()) as ErrorBody).error.code).toBe('busy')
    expect(await stop(agent)).toBe('person_in_control')
    expect(await stop(agent, '?force=1')).toBe('person_in_control')
    expect(await stop(person)).toBe('person_in_control')
    expect((await gate.call(`/v1/sessions/${id}/links`, agent, { method: 'DELETE' })).status).toBe(204)
    await settle()
    expect(page.closed()).toBeNull()
    expect(control(page)).toBe('person, you')
    expect(await stop(person, '?force=1')).toBe('ended')
  })

  test('may end the session, and another person may not', async () => {
    await open()
    const { cookie } = await driving()
    const other = await gate.enter(person, id, 'p')
    const end = (from: string) =>
      gate.call(`/v1/sessions/${id}`, null, { method: 'DELETE', headers: { cookie: from, origin: gate.url } })
    expect((await end(other)).status).toBe(409)
    expect((await end(cookie)).status).toBe(200)
    expect((await gate.session(person, id)).endedBy).toBe('stopped')
  })
})
