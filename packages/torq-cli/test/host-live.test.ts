// The sim's screen on the live connection (docs/designs/sim-host.md, "Video"), through a whole gate, with the pictures
// of a real stream (test/fixtures/sim/turned.scrcpy): what a viewer gets who comes late, who is slow, or who may not.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import {
  BINARY,
  decodePicture,
  decodeSettings,
  encodePicture,
  LIMITS,
  type Picture,
  type StreamSettings,
} from '../src/sim/host/protocol'
import { StreamReader } from '../src/sim/scrcpy/packets'
import {
  fakeSlot,
  ordered,
  PNG,
  sampleResult,
  settle,
  testGate,
  until,
  type FakeSlot,
  type LiveSocket,
  type TestGate,
} from './host-gate-fake'

interface Part {
  settings: StreamSettings
  pictures: Picture[]
}

/** The fixture's two sizes: 24 pictures upright, then 6 turned. */
function parts(): Part[] {
  const found: Part[] = []
  let [width, height] = [0, 0]
  for (const item of new StreamReader().feed(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))) {
    if (item.kind === 'session') [width, height] = [item.width, item.height]
    else if (item.config) found.push({ settings: { width, height, config: item.data }, pictures: [] })
    else found.at(-1)?.pictures.push({ key: item.key, ptsUs: item.ptsUs as number, data: item.data })
  }
  return found
}
const [upright, turned] = parts() as [Part, Part]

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

function play({ settings, pictures }: Part): void {
  slot.settings(settings)
  for (const picture of pictures) slot.picture(picture)
}
const kinds = (page: LiveSocket): string =>
  page.pictures.map((data) => (data[0] === BINARY.settings ? 'S' : decodePicture(data).key ? 'K' : 'p')).join('')
const watching = async (): Promise<string> => gate.enter(person, id, 'w')
const watchers = async (): Promise<number> => (await gate.session(person, id)).watchers

describe('a viewer', () => {
  test('hears a beat within 20 seconds, however still the screen is', async () => {
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    const beats = (): number => page.messages.filter((message) => message.t === 'beat').length
    for (let waited = 0; waited < 20_000; waited += 5000) gate.advance(5000)
    await until(() => beats() > 0)
    expect(beats()).toBe(1)
  })

  test('gets the stream as the slot sent it', async () => {
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    play(upright)
    await until(() => page.pictures.length === 25)
    const [settings, ...pictures] = page.pictures as [Uint8Array, ...Uint8Array[]]
    expect(decodeSettings(settings)).toEqual(upright.settings)
    expect(pictures.map(decodePicture)).toEqual(upright.pictures)
  })

  test('who comes late to a still screen gets the settings and all since the last picture that stands alone', async () => {
    play(upright)
    // The whole stream has arrived once an early viewer has it.
    const early = gate.live(person, id)
    await until(() => early.pictures.length > 0)
    await settle()
    const late = gate.page(await watching(), id)
    await until(() => late.pictures.length > 0)
    await settle()
    const lastKey = upright.pictures.map(({ key }) => key).lastIndexOf(true)
    expect(late.pictures).toHaveLength(1 + upright.pictures.length - lastKey)
    expect(kinds(late)).toStartWith('SK')
    expect(decodePicture(late.pictures.at(-1) as Uint8Array)).toEqual(upright.pictures.at(-1) as Picture)
  })

  test('gets new settings when the screen turns, and one who comes then nothing of before', async () => {
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    play(upright)
    play(turned)
    await until(() => page.pictures.length === 32)
    expect(kinds(page).split('S')).toHaveLength(3)
    const late = gate.page(await watching(), id)
    await until(() => late.pictures.length === 7)
    expect(decodeSettings(late.pictures[0] as Uint8Array).width).toBe(turned.settings.width)
  })

  test('gets nothing they can not show: no picture before one that stands alone', async () => {
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    const [key, delta] = upright.pictures as [Picture, Picture]
    slot.picture(key)
    slot.settings(upright.settings)
    slot.picture(delta)
    slot.picture(key)
    slot.picture(delta)
    await until(() => page.pictures.length === 3)
    await settle()
    expect(kinds(page)).toBe('SKp')
  })

  test('in a browser that can not decode them gets no pictures', async () => {
    const page = gate.page(await watching(), id, '?v=1&pictures=0')
    await until(() => page.messages.length > 0)
    play(upright)
    slot.send({ t: 'opened' })
    await until(() => page.messages.some((message) => message.t === 'session' && message.session.state === 'open'))
    expect(page.pictures).toEqual([])
  })

  test('of the command line that wants no pictures gets none', async () => {
    const socket = new WebSocket(`${gate.url.replace('http', 'ws')}/v1/sessions/${id}/live?pictures=0`, {
      headers: { authorization: `Bearer ${person}` },
    })
    const got: unknown[] = []
    socket.onmessage = ({ data }) => void got.push(data)
    await until(() => got.length > 0)
    play(upright)
    slot.send({ t: 'opened' })
    await until(() => got.some((data) => String(data).includes('"state":"open"')))
    expect(got.every((data) => typeof data === 'string')).toBe(true)
    socket.close()
  })
})

/** A viewer over a bare connection, which can stop reading. */
function slowViewer(cookie: string): {
  socket: Socket
  frames: () => Uint8Array[]
  bytes: () => number
  text: () => string
} {
  const { hostname, port } = new URL(gate.url)
  const socket = connect(Number(port), hostname)
  const chunks: Buffer[] = []
  let bytes = 0
  socket.on('data', (data: Buffer) => {
    bytes += data.length
    chunks.push(data)
  })
  socket.write(
    `GET /v1/sessions/${id}/live HTTP/1.1\r\nHost: ${hostname}:${port}\r\nOrigin: ${gate.url}\r\nCookie: ${cookie}\r\n` +
      'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  )
  return {
    socket,
    bytes: () => bytes,
    text: () => Buffer.concat(chunks).toString('latin1'),
    frames() {
      const all = Buffer.concat(chunks)
      const found: Uint8Array[] = []
      let at = all.indexOf('\r\n\r\n') + 4
      if (at === 3) return found
      while (at + 10 < all.length) {
        const short = (all[at + 1] as number) & 127
        const head = short === 126 ? 4 : short === 127 ? 10 : 2
        const length =
          short === 126 ? all.readUInt16BE(at + 2) : short === 127 ? Number(all.readBigUInt64BE(at + 2)) : short
        if (at + head + length > all.length) break
        if (((all[at] as number) & 15) === 2) found.push(new Uint8Array(all.subarray(at + head, at + head + length)))
        at += head + length
      }
      return found
    },
  }
}

/** 40 MB of pictures. Linux itself holds some 10 MB of them for a connection that nobody reads. */
async function flood(): Promise<void> {
  const quick = gate.live(person, id)
  await until(() => quick.messages.length > 0)
  slot.settings(upright.settings)
  for (let count = 1; count <= 200; count++) {
    slot.picture({ key: true, ptsUs: count, data: new Uint8Array(200_000) })
    // So that it is never the slow one itself.
    if (count % 2 === 0) await until(() => quick.pictures.length === count + 1)
  }
  quick.close()
}

/** The answer to a ping, as a browser frames it. */
const PONG = Uint8Array.of(0x8a, 0x80, 0, 0, 0, 0)

describe('a slow viewer', () => {
  test('skips pictures, ends on the newest one, and slows nobody', async () => {
    const slow = slowViewer(await watching())
    await until(() => slow.bytes() > 200)
    const quick = gate.page(await watching(), id)
    await until(() => quick.messages.length > 0)
    slow.socket.pause()
    slot.settings(upright.settings)
    const big = (key: boolean, ptsUs: number): Picture => ({
      key,
      ptsUs,
      data: new Uint8Array(100_000).fill(ptsUs & 255),
    })
    // 40 MB, with a picture that stands alone in every 20.
    for (let count = 0; count < 400; count++) {
      slot.picture(big(count % 20 === 0, count))
      if (count % 4 === 3) await until(() => quick.pictures.length === count + 2)
    }
    slow.socket.resume()
    const last = await until(() => {
      const frame = slow.frames().at(-1)
      return frame !== undefined && frame[0] === BINARY.picture && decodePicture(frame).ptsUs === 399 ? frame : null
    })
    expect(decodePicture(last)).toEqual(big(false, 399))
    expect(slow.bytes()).toBeLessThan(25 * 1024 * 1024)
    // After the gap it starts at a picture that stands alone, with the settings before it.
    const frames = slow.frames()
    const again = frames.map(([kind]) => kind).lastIndexOf(BINARY.settings)
    expect(again).toBeGreaterThan(0)
    expect(decodePicture(frames[again + 1] as Uint8Array).ptsUs).toBe(380)
    slow.socket.destroy()
  })
})

test('a slow viewer is right again as soon as it reads, without waiting for the next tick', async () => {
  await gate.stop()
  slot = fakeSlot()
  gate = await testGate({ slots: [slot], gate: { tickMs: 1e6 } })
  person = await gate.token('person', 'owner')
  id = (await gate.claim(person, { update: null })).session.id
  await ordered(slot)
  slot.settings(upright.settings)
  for (let round = 0; round < 6; round++) {
    const slow = slowViewer(await watching())
    await until(() => slow.bytes() > 200)
    slow.socket.pause()
    const last = round * 200 + 199
    for (let ptsUs = round * 200; ptsUs <= last; ptsUs++)
      slot.picture({ key: ptsUs % 20 === 0, ptsUs, data: new Uint8Array(100_000).fill(ptsUs & 255) })
    await settle()
    slow.socket.resume()
    await until(() => {
      const frame = slow.frames().at(-1)
      return frame?.[0] === BINARY.picture && decodePicture(frame).ptsUs === last
    })
    slow.socket.destroy()
  }
})

test('many who ask for the picture and read nothing cost the gate one picture', async () => {
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
  const png = new Uint8Array(8 * 1024 * 1024)
  crypto.getRandomValues(png.subarray(0, 65_536))
  png.set(PNG)
  slot.screen.png = png
  const answer = await gate.call(`/v1/sessions/${id}/picture`, person)
  expect((await answer.bytes()).length).toBe(png.length)
  Bun.gc(true)
  const before = process.memoryUsage().rss
  const { hostname, port } = new URL(gate.url)
  const sockets = await Promise.all(
    Array.from({ length: 60 }, async () => {
      const socket = connect(Number(port), hostname)
      let answered = false
      socket.once('data', () => {
        answered = true
        socket.pause()
      })
      socket.write(
        `GET /v1/sessions/${id}/picture HTTP/1.1\r\nHost: ${hostname}:${port}\r\nAuthorization: Bearer ${person}\r\n\r\n`,
      )
      await until(() => answered)
      return socket
    }),
  )
  // A copy for each would take 480 MB.
  expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024)
  for (const socket of sockets) socket.destroy()
})

test('a long log in the first message does not count as falling behind', async () => {
  const early = gate.live(person, id, '?pictures=0')
  await until(() => early.messages.length > 0)
  const lines = (): number => early.messages.reduce((sum, one) => sum + (one.t === 'log' ? one.lines.length : 0), 0)
  for (let count = 10; count <= 400; count += 10) {
    slot.send({ t: 'log', lines: Array.from({ length: 10 }, () => '死'.repeat(4000)) })
    await until(() => lines() === count)
  }
  const slow = slowViewer(await gate.enter(person, id, 'p'))
  slow.socket.pause()
  await settle()
  const said = (text: string): number => slow.text().split(text).length - 1
  slot.send({ t: 'log', lines: ['the line after'] })
  await until(() => lines() === 401)
  slow.socket.resume()
  await until(() => said('the line after') === 1)
  await settle()
  expect(said('"t":"hello"')).toBe(1)
  slow.socket.destroy()
})

test('one that reads nothing is gone at once when its token is revoked', async () => {
  const slow = slowViewer(await gate.enter(await gate.token('person', 'other'), id, 'w'))
  await until(async () => (await watchers()) === 1)
  slow.socket.pause()
  await flood()
  let refused = false
  slow.socket.on('error', () => (refused = true))
  await gate.command(['--revoke', 'other'])
  await until(async () => (await watchers()) === 0)
  // It never reads why. A connection that was only closed would stay, with all that waits for it.
  await until(() => {
    slow.socket.write('x')
    return refused
  })
  slow.socket.destroy()
})

test('a viewer that reads nothing for 45 seconds is let go, whatever it answers', async () => {
  const slow = slowViewer(await watching())
  await until(() => slow.bytes() > 200)
  slow.socket.on('error', () => undefined)
  slow.socket.pause()
  await flood()
  let waited = 0
  // Linux takes a little more for it now and then, and the 45 seconds begin again.
  while ((await watchers()) === 1 && waited < 240_000) {
    slow.socket.write(PONG)
    for (let count = 0; count < 20; count++)
      slot.picture({ key: true, ptsUs: 1000 + waited + count, data: new Uint8Array(200_000) })
    await settle()
    gate.advance(5000)
    waited += 5000
    await settle()
  }
  expect(await watchers()).toBe(0)
  expect(waited).toBeGreaterThanOrEqual(45_000)
  slow.socket.destroy()
}, 15_000)

describe('a slot that sends too much', () => {
  test('of pictures without one that stands alone fills no memory: a late viewer waits for the next', async () => {
    slot.settings(upright.settings)
    // Without pictures, so that it is never behind and sees the log at once.
    const early = gate.live(person, id, '?pictures=0')
    await until(() => early.messages.length > 0)
    slot.picture({ key: true, ptsUs: 0, data: new Uint8Array(3 * 1024 * 1024) })
    for (let ptsUs = 1; ptsUs < 3; ptsUs++) slot.picture({ key: false, ptsUs, data: new Uint8Array(3 * 1024 * 1024) })
    // Messages keep their order, so the gate has the pictures when it has this.
    slot.send({ t: 'log', lines: ['after the pictures'] })
    await until(() => early.messages.some(({ t }) => t === 'log'))
    const late = gate.page(await watching(), id)
    await until(() => late.messages.length > 0)
    slot.picture({ key: false, ptsUs: 4, data: new Uint8Array(10) })
    await settle()
    expect(late.pictures).toEqual([])
    slot.picture({ key: true, ptsUs: 5, data: new Uint8Array(10) })
    await until(() => late.pictures.length === 2)
  })

  test('of tiny pictures fills no memory either', async () => {
    const early = gate.live(person, id, '?pictures=0')
    await until(() => early.messages.length > 0)
    slot.settings(upright.settings)
    slot.picture({ key: true, ptsUs: 0, data: new Uint8Array(1) })
    for (let ptsUs = 1; ptsUs < 8192 + 1; ptsUs++) {
      slot.picture({ key: false, ptsUs, data: new Uint8Array(1) })
      // Slower than what makes the gate drop the slot.
      if (ptsUs % 4000 === 0) await Bun.sleep(1000)
    }
    slot.send({ t: 'log', lines: ['after the pictures'] })
    await until(() => early.messages.some(({ t }) => t === 'log'))
    const late = gate.page(await watching(), id)
    await until(() => late.messages.length > 0)
    await settle()
    expect(late.pictures).toEqual([])
  })

  test('or something else is not listened to', async () => {
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    const [key] = upright.pictures as [Picture]
    const header = encodePicture(key)
    const wrongFlags = header.slice()
    wrongFlags[1] = 2
    for (const data of [
      Uint8Array.of(BINARY.settings, 0, 0, 0, 0, 1, 2, 3),
      Uint8Array.of(BINARY.settings),
      Uint8Array.of(BINARY.picture, 1),
      Uint8Array.of(9, 1, 2, 3),
      wrongFlags,
      new Uint8Array(LIMITS.pictureBytes + 1).fill(BINARY.picture, 0, 1),
    ])
      slot.sendRaw(data)
    play({ settings: upright.settings, pictures: [key] })
    await until(() => page.pictures.length === 2)
    expect(kinds(page)).toBe('SK')
    expect(gate.logs.filter((line) => line.includes('dropped a message'))).toHaveLength(5)
  })

  test('ends the session at the limit of its evidence', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot], gate: { limits: { evidenceBytes: 100_000 } } })
    person = await gate.token('person')
    id = (await gate.claim(person, { update: null })).session.id
    await ordered(slot)
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    for (let round = 0; round < 40; round++) play(upright)
    expect((await gate.reaches(person, id, 'ended')).endedBy).toBe('too_long')
  })
})

describe('who watches', () => {
  test('is counted by browser, ten at most, and a person always gets in', async () => {
    const cookies = await Promise.all(Array.from({ length: 10 }, watching))
    const pages = cookies.map((cookie) => gate.page(cookie, id))
    await until(async () => (await watchers()) === 10)
    // A second tab of one of them.
    const second = gate.page(cookies[0] as string, id)
    await until(() => second.messages.length > 0)
    expect(await watchers()).toBe(10)
    const eleventh = gate.page(await watching(), id)
    expect(await until(() => eleventh.closed())).toBe(4408)
    const opens = gate.page(await gate.enter(person, id, 'p'), id)
    await until(() => opens.messages.length > 0)
    expect(await watchers()).toBe(10)
    ;(pages[9] as LiveSocket).close()
    await until(async () => (await watchers()) === 9)
    await until(() => opens.messages.some((message) => message.t === 'session' && message.session.watchers === 9))
    const next = gate.page(await watching(), id)
    await until(() => next.messages.length > 0)
  })

  test('has three connections at most, and the oldest goes', async () => {
    const cookie = await watching()
    const pages: LiveSocket[] = []
    for (let count = 0; count < 4; count++) {
      const page = gate.page(cookie, id)
      pages.push(page)
      await until(() => page.messages.length > 0)
    }
    expect(await until(() => (pages[0] as LiveSocket).closed())).toBe(4408)
    await settle()
    expect(pages.slice(1).map((page) => page.closed())).toEqual([null, null, null])
  })

  test('learns that the session was deleted', async () => {
    const cookie = await gate.enter(person, id, 'p')
    await gate.call(`/v1/sessions/${id}?evidence=1`, person, { method: 'DELETE' })
    const page = gate.page(cookie, id)
    expect(await until(() => page.closed())).toBe(4404)
    const stranger = gate.page(null, id)
    expect(await until(() => stranger.closed())).toBe(4401)
  })

  test('and learns how it ended, however long the report takes', async () => {
    await gate.stop()
    slot = fakeSlot()
    gate = await testGate({ slots: [slot] })
    person = await gate.token('person')
    id = (await gate.claim(person, { keep: true })).session.id
    await ordered(slot)
    const png = new Uint8Array(6 * 1024 * 1024)
    png.set(PNG)
    for (const name of ['baseline', 'after-update', 'final']) slot.shot(name, png)
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    const page = gate.page(await watching(), id)
    await until(() => page.messages.length > 0)
    await gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })
    expect(await until(() => page.closed())).toBe(1000)
    expect(page.messages.at(-1)).toMatchObject({ t: 'session', session: { state: 'ended' } })
  })

  test('is told by a code why the connection closed', async () => {
    const cookie = await watching()
    const without = gate.page(null, id)
    expect(await until(() => without.closed())).toBe(4401)
    const unknown = gate.page(cookie, 'aaaa')
    expect(await until(() => unknown.closed())).toBe(4401)
    const old = gate.page(cookie, id, '?v=0')
    expect(await until(() => old.closed())).toBe(4409)
    const page = gate.page(cookie, id, '?v=1')
    await until(() => page.messages.length > 0)
    expect((await gate.call(`/v1/sessions/${id}/links`, person, { method: 'DELETE' })).status).toBe(204)
    expect(await until(() => page.closed())).toBe(4401)
  })
})

test('a check is recorded for its result, and the rest for the session', async () => {
  await gate.stop()
  slot = fakeSlot()
  gate = await testGate({ slots: [slot] })
  person = await gate.token('person')
  id = (await gate.claim(person, { keep: true })).session.id
  await ordered(slot)
  slot.send({ t: 'step', at: 0, what: 'Installed the sim build', detail: null })
  await until(async () => (await gate.session(person, id)).state === 'checking')
  gate.advance(2000)
  const viewer = gate.live(person, id)
  await until(() => viewer.messages.length > 0)
  play(upright)
  await until(() => viewer.pictures.length > 0)
  slot.send({ t: 'result', result: sampleResult({ files: ['../../etc/passwd'] }), crash: null })
  play(turned)
  slot.send({ t: 'opened' })
  const { result } = await gate.reaches(person, id, 'open')
  expect(result?.files).toContain('video.mp4')
  expect(result?.files.join()).not.toContain('passwd')
  gate.advance(5000)
  await gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })
  const files = (await (await gate.call(`/v1/sessions/${id}/files`, person)).json()) as {
    name: string
    offsetMs?: number
  }[]
  const videos = files.filter(({ name }) => name.endsWith('.mp4'))
  expect(videos.map(({ name, offsetMs }) => [name, offsetMs])).toEqual([
    ['check/video.mp4', 2000],
    ['session/video-1.mp4', 2000],
  ])
  const report = await (await gate.call(`/v1/sessions/${id}/files/session/report.html`, person)).text()
  expect(report).toContain('../check/video.mp4')
  expect(report).toContain('video-1.mp4')
})
