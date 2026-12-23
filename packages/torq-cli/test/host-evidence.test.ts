import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openEvidence, rangeOf, writeVideos } from '../src/sim/host/gate/evidence'
import type { ErrorBody, EvidenceFile, LiveMessage, Mark, Session } from '../src/sim/host/protocol'
import {
  fakeSlot,
  hashOf,
  ordered,
  PNG,
  sampleFiles,
  sampleResult,
  settle,
  testGate,
  until,
  type FakeSlot,
  type TestGate,
} from './host-gate-fake'

const DAY = 24 * 3600_000
const open: TestGate[] = []
afterEach(async () => {
  for (const gate of open.splice(0)) await gate.stop()
})

async function start(options: Parameters<typeof testGate>[0] = {}) {
  const gate = await testGate(options)
  open.push(gate)
  const person = await gate.token('person', 'owner')
  return { gate, person, slot: gate.slots[0] as FakeSlot }
}

/** A session whose slot has the order. */
async function running(options: Parameters<typeof testGate>[0] = {}) {
  const started = await start(options)
  const { session } = await started.gate.claim(started.person, { keep: true })
  await ordered(started.slot)
  return { ...started, id: session.id }
}

const filesUrl = (id: string, name = '') => `/v1/sessions/${id}/files${name === '' ? '' : `/${name}`}`

const listed = async (gate: TestGate, token: string, id: string) =>
  ((await (await gate.call(filesUrl(id), token)).json()) as EvidenceFile[]).map((file) => file.name)

const marks = (messages: LiveMessage[]): Mark[] =>
  messages.flatMap((message) => (message.t === 'mark' ? [message.mark] : []))

/** A whole check that stays open. */
async function checked(options: Parameters<typeof testGate>[0] = {}) {
  const session = await running(options)
  session.slot.shot('baseline')
  session.slot.send({ t: 'log', lines: ['the first line', 'the second line'] })
  session.slot.send({ t: 'result', result: sampleResult(), crash: 'a crash' })
  session.slot.send({ t: 'opened' })
  await session.gate.reaches(session.person, session.id, 'open')
  return session
}

describe('the files of a session', () => {
  test('are listed with their sizes, and served as what the gate says, never as a page', async () => {
    const { gate, person, id } = await checked()
    expect(await listed(gate, person, id)).toEqual([
      'session.json',
      'tape.jsonl',
      'app.log',
      'crash.txt',
      'check/result.json',
      'check/report.html',
      'check/summary.md',
      'check/shots/baseline.png',
    ])
    for (const [name, type] of [
      ['session.json', 'application/json'],
      ['app.log', 'text/plain; charset=utf-8'],
      ['check/report.html', 'text/html; charset=utf-8'],
      ['check/shots/baseline.png', 'image/png'],
    ]) {
      const answer = await gate.call(filesUrl(id, name), person)
      expect([name, answer.status, answer.headers.get('content-type')]).toEqual([name, 200, type])
      expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
      expect(answer.headers.get('content-security-policy')).toBe('sandbox')
    }
    const shot = await gate.call(filesUrl(id, 'check/shots/baseline.png'), person)
    expect(new Uint8Array(await shot.arrayBuffer())).toEqual(PNG)
  })

  test('are served in parts for a Range', async () => {
    const { gate, person, id } = await checked()
    const whole = 'the first line\nthe second line\n'
    const part = async (range: string) => {
      const answer = await gate.call(filesUrl(id, 'app.log'), person, { headers: { range } })
      return [answer.status, answer.headers.get('content-range'), await answer.text()]
    }
    expect(await part('bytes=0-2')).toEqual([206, `bytes 0-2/${whole.length}`, 'the'])
    expect(await part('bytes=4-')).toEqual([206, `bytes 4-${whole.length - 1}/${whole.length}`, whole.slice(4)])
    expect(await part('bytes=-5')).toEqual([206, `bytes ${whole.length - 5}-30/${whole.length}`, whole.slice(-5)])
    expect(await part(`bytes=${whole.length}-`)).toEqual([416, `bytes */${whole.length}`, ''])
    expect(await part('bytes=0-1,3-4')).toEqual([200, null, whole])
    expect(rangeOf('bytes=5-2', 10)).toBe('whole')
    expect(rangeOf('bytes=-0', 10)).toBeNull()
    expect(rangeOf('bytes=0-99', 10)).toEqual({ start: 0, end: 9 })
  })

  test('are only the listed names, so no path leaves the folder', async () => {
    const { gate, person, id } = await checked()
    for (const name of [
      '../gate.db',
      '..%2F..%2Fgate.db',
      '%2e%2e/%2e%2e/gate.db',
      'check/../../../gate.db',
      'check/shots/../result.json%00',
      'check/shots/other.png',
      'check',
      'check/result.json/',
      'CHECK/result.json',
      '',
    ]) {
      const answer = await gate.call(`/v1/sessions/${id}/files/${name}`, person)
      expect([name, answer.status]).toEqual([name, 404])
    }
  })

  test('are made by the gate: what a result names is thrown away, and text is masked again', async () => {
    const { gate, person, slot, id } = await running()
    slot.shot('../../gate')
    slot.sendRaw(new Uint8Array([3, 8, ...new TextEncoder().encode('baseline'), 1, 2, 3]))
    slot.send({ t: 'log', lines: [`Authorization: Bearer abcdefghijklmnop and ${slot.secret}`] })
    slot.send({
      t: 'result',
      result: sampleResult({ files: ['../../gate.db', '/etc/passwd'], explanation: `got ${slot.secret}` }),
      crash: `crash with ${slot.secret}`,
    })
    slot.send({ t: 'opened' })
    const session = await gate.reaches(person, id, 'open')
    expect(session.result?.files).toEqual(['app.log', 'result.json', 'report.html', 'summary.md', 'crash.txt'])
    expect(session.result?.explanation).toBe('got ***')
    for (const name of await listed(gate, person, id))
      expect(await (await gate.call(filesUrl(id, name), person)).text()).not.toContain(slot.secret)
    expect(await (await gate.call(filesUrl(id, 'app.log'), person)).text()).toBe('Authorization: Bearer *** and ***\n')
    expect(readdirSync(join(gate.dataDir, 'evidence', id, 'check', 'shots'))).toEqual([])
    expect(gate.logs.filter((line) => line.includes('dropped a message'))).toHaveLength(2)
  })

  test('hold no more than the limits of steps and of the log, whatever a slot sends', async () => {
    const { gate, person, slot, id } = await running()
    for (let step = 0; step < 520; step++) slot.send({ t: 'step', at: step, what: `step ${step}`, detail: null })
    const lines = Array.from({ length: 100 }, () => 'x'.repeat(4000))
    for (let message = 0; message < 60; message++) slot.send({ t: 'log', lines })
    for (let junk = 0; junk < 50; junk++) slot.sendRaw('{"t":"nothing"}')
    slot.send({ t: 'result', result: sampleResult({ result: 'rolled_back', exitCode: 2 }), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    const folder = join(gate.dataDir, 'evidence', id)
    expect(statSync(join(folder, 'app.log')).size).toBeLessThanOrEqual(20 * 1024 * 1024)
    const tape = (await Bun.file(join(folder, 'tape.jsonl')).text()).trim().split('\n')
    expect(tape).toHaveLength(501)
    expect(JSON.parse(tape.at(-1) as string)).toMatchObject({ n: 501, text: 'Rolled back', tone: 'bad' })
    expect(gate.logs.filter((line) => line.includes('dropped a message'))).toHaveLength(5)
  })

  test('are not written by a slot that no session has given a file', async () => {
    const { gate, person, slot } = await start({ slots: [fakeSlot('sim-1', 'booting')] })
    const { session } = await gate.claim(person)
    await until(() => slot.connected())
    slot.send({ t: 'log', lines: ['early'] })
    slot.shot('baseline')
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    slot.send({ t: 'failed', message: 'early' })
    await settle()
    expect((await gate.session(person, session.id)).state).toBe('starting')
    expect(await listed(gate, person, session.id)).toEqual(['session.json'])
  })
})

describe('videos and reports', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** A session with two finished videos, one that is being written and both reports. */
  function recorded() {
    const dir = mkdtempSync(join(tmpdir(), 'torq-evidence-'))
    dirs.push(dir)
    const evidence = openEvidence(dir)
    evidence.create('abcd')
    const folder = evidence.folder('abcd')
    const names = ['check/video.mp4', 'check/video-2.mp4', 'session/video-1.mp4']
    for (const name of [...names, 'check/report.html', 'session/report.html', 'app.log', 'videos.json.new'])
      writeFileSync(join(folder, name), 'content')
    writeVideos(folder, [
      { name: 'check/video.mp4', startedAt: 1, offsetMs: 400.4, seconds: 60 },
      { name: 'check/video-2.mp4', startedAt: 2 },
      { name: 'session/video-1.mp4', startedAt: 3, offsetMs: 90_000, seconds: 5 },
    ])
    return evidence
  }

  const status = (answer: () => Response): number => {
    try {
      return answer().status
    } catch (error) {
      return (error as { status: number }).status
    }
  }

  test('a finished video is listed with its moment and length, and served as a video, in parts too', async () => {
    const evidence = recorded()
    expect(evidence.list('abcd')).toEqual([
      { name: 'app.log', size: 7 },
      { name: 'check/report.html', size: 7 },
      { name: 'session/report.html', size: 7 },
      { name: 'check/video.mp4', size: 7, startedAt: '1970-01-01T00:00:00.001Z', offsetMs: 400, seconds: 60 },
      { name: 'session/video-1.mp4', size: 7, startedAt: '1970-01-01T00:00:00.003Z', offsetMs: 90_000, seconds: 5 },
    ])
    const part = evidence.serve('abcd', 'session/video-1.mp4', 'bytes=0-2')
    expect([part.status, part.headers.get('content-type'), await part.text()]).toEqual([206, 'video/mp4', 'con'])
    expect(part.headers.get('content-security-policy')).toBe('sandbox')
    expect(part.headers.get('referrer-policy')).toBe('no-referrer')
    expect(part.headers.get('cache-control')).toBe('no-store')
    for (const name of [
      'check/video-2.mp4',
      'check/video-1.mp4',
      'session/video-1000.mp4',
      'session/video.mp4',
      'videos.json',
      'videos.json.new',
      'session/../check/video.mp4',
    ])
      expect([name, status(() => evidence.serve('abcd', name, null))]).toEqual([name, 404])
  })

  test('the report’s address serves the reports and videos only, where their script may run', async () => {
    const evidence = recorded()
    for (const name of ['session/report.html', 'check/report.html', 'check/video.mp4']) {
      const answer = evidence.page('abcd', name, null)
      expect(answer.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
      expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
      expect(answer.headers.get('referrer-policy')).toBe('no-referrer')
      expect(answer.headers.get('cache-control')).toBe('no-store')
    }
    expect(evidence.page('abcd', 'check/video.mp4', 'bytes=1-').status).toBe(206)
    for (const name of ['app.log', 'session.json', 'check/video-2.mp4', 'videos.json', '../abcd/app.log'])
      expect([name, status(() => evidence.page('abcd', name, null))]).toEqual([name, 404])
  })

  test('a picture that is no file goes out as evidence does', async () => {
    const answer = recorded().picture(new Blob([PNG]))
    expect(answer.headers.get('content-type')).toBe('image/png')
    expect(answer.headers.get('content-security-policy')).toBe('sandbox')
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(PNG)
  })
})

describe('the live connection', () => {
  test('sends the session, the marks and the log, and a late viewer gets them in hello', async () => {
    const { gate, person, slot, id } = await running()
    const early = gate.live(person, id)
    await until(() => early.messages.length > 0)
    slot.send({ t: 'step', at: 1, what: 'Opened the app', detail: null })
    slot.shot('baseline')
    slot.send({ t: 'log', lines: ['a line'] })
    slot.send({ t: 'result', result: sampleResult(), crash: null })
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    await until(() => early.messages.some((message) => message.t === 'session' && message.session.state === 'open'))
    expect(marks(early.messages).map(({ n, kind, text, tone }) => [n, kind, text, tone])).toEqual([
      [1, 'step', 'Opened the app', null],
      [2, 'shot', 'As built', null],
      [3, 'step', 'Healthy', 'good'],
    ])
    expect(early.messages.find((message) => message.t === 'log')).toEqual({ t: 'log', lines: ['a line'] })

    const late = gate.live(person, id)
    const [hello] = await until(() => (late.messages.length > 0 ? late.messages : null))
    expect(hello).toMatchObject({ t: 'hello', shots: ['baseline'], log: ['a line'] })
    expect(hello?.t === 'hello' && hello.marks).toHaveLength(3)

    await gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })
    expect(await until(() => early.closed())).toBe(1000)
    expect(early.messages.at(-1)).toMatchObject({ t: 'session', session: { state: 'ended' } })
    const after = gate.live(person, id)
    expect(await until(() => after.closed())).toBe(1000)
    expect(after.messages).toMatchObject([{ t: 'hello', session: { state: 'ended' }, log: ['a line'] }])
  })

  test('sends a viewer that does not read nothing more, and hello again when it has caught up', async () => {
    const { gate, person, slot, id } = await running()
    const { hostname, port } = new URL(gate.url)
    const socket = connect(Number(port), hostname)
    let received = 0
    let text = ''
    socket.on('data', (data) => {
      received += data.length
      text = (text + data.toString('latin1')).slice(-200_000)
    })
    socket.write(
      `GET /v1/sessions/${id}/live HTTP/1.1\r\nHost: ${hostname}:${port}\r\nAuthorization: Bearer ${person}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    await until(() => text.includes('"t":"hello"'))
    socket.pause()
    const lines = Array.from({ length: 100 }, () => 'y'.repeat(4000))
    for (let message = 0; message < 50; message++) slot.send({ t: 'log', lines })
    slot.send({ t: 'log', lines: ['the last line'] })
    const folder = join(gate.dataDir, 'evidence', id)
    // A new `Bun.file` each time: one keeps what it first saw of the file.
    await until(async () => {
      const log = Bun.file(join(folder, 'app.log'))
      return (await log.exists()) && (await log.text()).endsWith('the last line\n')
    })
    socket.resume()
    await until(() => text.includes('the last line'))
    // 20 MB were published, and only what was waiting and one `hello` came.
    expect(received).toBeLessThan(15 * 1024 * 1024)
    socket.destroy()
  })
})

describe('an upload', () => {
  const apk = sampleFiles().apk
  const stored = (gate: TestGate): string[] =>
    readdirSync(join(gate.dataDir, 'files'), { recursive: true, encoding: 'utf8' }).filter((name) =>
      statSync(join(gate.dataDir, 'files', name)).isFile(),
    )

  test('is stored under its hash, and a wrong hash leaves nothing', async () => {
    const { gate, person } = await start()
    const wrong = await gate.call(`/v1/files/${'0'.repeat(64)}`, person, { method: 'PUT', body: apk })
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toMatchObject({ error: { code: 'wrong_hash' } })
    expect(stored(gate)).toEqual([])
    expect((await gate.upload(person, apk)).status).toBe(204)
    expect(stored(gate)).toEqual([join('1', hashOf(apk))])
  })

  test('that breaks off leaves nothing', async () => {
    const { gate, person } = await start()
    const { hostname, port } = new URL(gate.url)
    const socket = connect(Number(port), hostname)
    socket.write(
      `PUT /v1/files/${hashOf(apk)} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nAuthorization: Bearer ${person}\r\n` +
        'Content-Length: 1000000\r\n\r\nthe start of it',
    )
    await until(() => stored(gate).length === 1)
    socket.destroy()
    await until(() => stored(gate).length === 0)
  })

  test('of one hash twice at once is safe', async () => {
    const { gate, person } = await start()
    const big = new Uint8Array(4 * 1024 * 1024).fill(7)
    const answers = await Promise.all([gate.upload(person, big), gate.upload(person, big), gate.upload(person, big)])
    expect(answers.map((answer) => answer.status)).toEqual([204, 204, 204])
    expect(stored(gate)).toEqual([join('1', hashOf(big))])
  })

  test('is refused past the size of an APK, and past what a token may store', async () => {
    const { gate, person } = await start({ gate: { limits: { apkBytes: 100, storedBytesPerToken: 150 } } })
    const agent = await gate.token('agent')
    const of = (size: number, fill: number) => new Uint8Array(size).fill(fill)
    expect((await gate.upload(person, of(101, 1))).status).toBe(413)
    expect((await gate.upload(person, of(100, 1))).status).toBe(204)
    expect((await gate.upload(person, of(51, 2))).status).toBe(413)
    // Sending a stored file again takes no more room, and another token has room of its own.
    expect((await gate.upload(person, of(100, 1))).status).toBe(204)
    expect((await gate.upload(agent, of(100, 2))).status).toBe(204)
    expect((await gate.upload(person, of(50, 3))).status).toBe(204)
    expect(stored(gate)).toHaveLength(3)
  })

  const temporary = (gate: TestGate): number[] =>
    stored(gate).flatMap((name) => (name.startsWith('tmp') ? [statSync(join(gate.dataDir, 'files', name)).size] : []))

  /** An upload that sends one byte, and the rest when `rest` is called. */
  function held(gate: TestGate, token: string, bytes: Uint8Array<ArrayBuffer>) {
    let rest = (): void => undefined
    const wait = new Promise<void>((done) => (rest = done))
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(bytes.slice(0, 1))
        await wait
        controller.enqueue(bytes.slice(1))
        controller.close()
      },
    })
    return { answer: gate.call(`/v1/files/${hashOf(bytes)}`, token, { method: 'PUT', body }), rest: () => rest() }
  }

  test('counts what other uploads of the token have stored since it began', async () => {
    const { gate, person } = await start({ gate: { limits: { apkBytes: 100, storedBytesPerToken: 150 } } })
    const uploads = [1, 2, 3].map((fill) => held(gate, person, new Uint8Array(100).fill(fill)))
    await until(() => temporary(gate).filter((size) => size === 1).length === 3)
    const statuses: number[] = []
    for (const upload of uploads) {
      upload.rest()
      statuses.push((await upload.answer).status)
    }
    expect(statuses).toEqual([204, 413, 413])
    expect(stored(gate)).toHaveLength(1)
  })

  test('is broken off when the disk fills while its bytes arrive', async () => {
    const { gate, person } = await start()
    const upload = held(gate, person, new Uint8Array(9 * 1024 * 1024).fill(9))
    await until(() => temporary(gate).includes(1))
    gate.freeBytes(1024)
    upload.rest()
    const answer = await upload.answer
    expect([answer.status, ((await answer.json()) as ErrorBody).error.code]).toEqual([507, 'disk_full'])
    expect(stored(gate)).toEqual([])
  })

  test('is refused past the number of files a token may store, until the sweep makes room', async () => {
    const { gate, person } = await start({ gate: { limits: { storedFilesPerToken: 2 } } })
    const agent = await gate.token('agent')
    const of = (size: number) => new Uint8Array(size).fill(1)
    expect((await gate.upload(person, of(0))).status).toBe(204)
    expect((await gate.upload(person, of(1))).status).toBe(204)
    expect((await gate.upload(person, of(2))).status).toBe(413)
    // A stored file may be sent again, and another token has room of its own.
    expect((await gate.upload(person, of(1))).status).toBe(204)
    expect((await gate.upload(agent, of(2))).status).toBe(204)
    // A gate that starts counts what is on the disk.
    await gate.restart()
    expect((await gate.upload(person, of(2))).status).toBe(413)
    gate.advance(DAY + 10 * 60_000)
    await until(() => stored(gate).length === 0)
    expect((await gate.upload(person, of(2))).status).toBe(204)
  })

  test('may be quiet for longer than the 10 seconds Bun allows unless told', async () => {
    const { gate, person } = await start()
    const upload = held(gate, person, apk)
    await Bun.sleep(16_000)
    upload.rest()
    expect((await upload.answer).status).toBe(204)
  }, 30_000)

  test('is deleted a day after its last use, unless an unfinished session needs it', async () => {
    const { gate, person, slot } = await start({ gate: { maxMinutes: 100_000 } })
    const other = new TextEncoder().encode('not in any order')
    await gate.upload(person, other)
    const { session } = await gate.claim(person)
    await ordered(slot)
    await gate.reaches(person, session.id, 'checking')
    gate.advance(DAY - 1000)
    // Asking for it is a use.
    expect((await gate.call(`/v1/files/${hashOf(other)}`, person, { method: 'HEAD' })).status).toBe(204)
    gate.advance(DAY - 1000)
    await settle()
    expect(stored(gate)).toHaveLength(4)
    gate.advance(10 * 60_000)
    await until(() => stored(gate).length === 3)
    expect(stored(gate)).not.toContain(join('1', hashOf(other)))
  })
})

describe('evidence that is kept', () => {
  const ids = async (gate: TestGate, token: string) =>
    ((await (await gate.call('/v1/sessions', token)).json()) as Session[]).map((session) => session.id)

  async function ended(gate: TestGate, person: string, slot: FakeSlot): Promise<string> {
    const { session } = await gate.claim(person)
    await ordered(slot)
    await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
    slot.restart()
    gate.advance(1000)
    return session.id
  }

  test('goes after 7 days', async () => {
    const { gate, person, slot } = await start()
    const id = await ended(gate, person, slot)
    expect((await gate.session(person, id)).evidenceUntil).toBe(new Date(gate.now() - 1000 + 7 * DAY).toISOString())
    gate.advance(7 * DAY - 2000)
    await settle()
    expect(await ids(gate, person)).toEqual([id])
    gate.advance(11 * 60_000)
    await until(async () => (await ids(gate, person)).length === 0)
    expect(existsSync(join(gate.dataDir, 'evidence', id))).toBe(false)
    expect((await gate.call(`/v1/sessions/${id}`, person)).status).toBe(404)
  })

  test('goes oldest first past the size, and never that of a session that has not ended', async () => {
    const { gate, person, slot } = await start({ gate: { keepBytes: 1 } })
    const first = await ended(gate, person, slot)
    await until(async () => (await ids(gate, person)).length === 0)
    expect(existsSync(join(gate.dataDir, 'evidence', first))).toBe(false)
    const { session } = await gate.claim(person)
    await ordered(slot)
    gate.advance(11 * 60_000)
    await settle()
    expect(await ids(gate, person)).toEqual([session.id])
    expect(existsSync(join(gate.dataDir, 'evidence', session.id, 'session.json'))).toBe(true)
  })
})
