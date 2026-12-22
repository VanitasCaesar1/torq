import { describe, expect, test } from 'bun:test'
import {
  decodeShot,
  encodeShot,
  filesOf,
  LIMITS,
  parseGateMessage,
  parseSlotMessage,
  parseStartOrder,
  ProtocolError,
  type PackageOrder,
  type StartOrder,
} from '../src/sim/host/protocol'
import type { SimResult } from '../src/sim/types'

const hash = (digit: string): string => digit.repeat(64)

const update: PackageOrder = {
  releaseId: '0193f000-0000-7000-8000-000000000001',
  manifest: '{}',
  signature: 'c2ln',
  bundle: hash('1'),
  assets: [{ path: 'images/a.png', sha256: hash('2'), size: 10, from: 'update' }],
  frameworkId: hash('f'),
  codeSha256: hash('3'),
  assetsSha256: hash('4'),
}

const order: StartOrder = {
  v: 1,
  app: { name: 'Beagle', framework: 'NitroUI 0.7' },
  build: {
    v: 1,
    appId: 'beagle',
    applicationId: 'com.example.beagle',
    framework: 'nitro-ui',
    frameworkId: hash('f'),
    abi: 'x86_64',
    apkSha256: hash('a'),
    commit: null,
    dirty: false,
    codeSha256: hash('5'),
    versionName: '1.0',
    versionCode: 1,
    publicKey: 'key:abc',
    madeAt: '2026-12-22T00:00:00.000Z',
    torqVersion: '0.6.2',
    apk: hash('a'),
  },
  update,
  broken: null,
  git: { commit: null, subject: null, dirty: false },
  nativeCode: 'unknown',
  also: [],
  video: true,
  keep: false,
}

const result: SimResult = {
  v: 1,
  id: 'x',
  appId: 'beagle',
  result: 'healthy',
  exitCode: 0,
  reason: null,
  explanation: 'The update works.',
  nativeCode: 'unknown',
  attempts: [{ result: 'healthy', reason: null }],
  update: { commit: null, dirty: false, codeSha256: hash('3'), assetsSha256: null, frameworkId: hash('f') },
  build: {
    commit: null,
    codeSha256: hash('5'),
    frameworkId: hash('f'),
    abi: 'x86_64',
    apkSha256: hash('a'),
    versionName: '1.0',
    versionCode: 1,
  },
  sim: { kind: 'emulator', api: 35, abi: 'x86_64', image: 'plain', emulator: '37.3.10' },
  timings: { bootMs: null, firstContactMs: 1100.5, downloadMs: 1, healthyMs: 6349 },
  steps: [{ at: 1, what: 'Installed the sim build', detail: null }],
  extras: [],
  then: null,
  files: ['video.mp4'],
  session: null,
  startedAt: '2026-12-22T00:00:00.000Z',
  finishedAt: '2026-12-22T00:01:00.000Z',
}

describe('a start order', () => {
  test('comes back as it was sent', () => {
    expect(parseStartOrder(JSON.parse(JSON.stringify(order)))).toEqual(order)
    expect(parseStartOrder({ ...order, update: null }).update).toBeNull()
  })

  test.each<[string, unknown]>([
    ['nothing', null],
    ['a list', []],
    ['a field nobody knows', { ...order, extra: 1 }],
    ['a field that is missing', { ...order, keep: undefined }],
    ['the private key', { ...order, build: { ...order.build, privateKey: 'secret' } }],
    ['another hash than the APK had', { ...order, build: { ...order.build, apk: hash('b') } }],
    ['a name that is a path', { ...order, update: { ...update, bundle: '../../etc/passwd' } }],
    ['an application id with a command in it', { ...order, build: { ...order.build, applicationId: 'a.b; reboot' } }],
    ['a sim build for a phone', { ...order, build: { ...order.build, abi: 'arm64-v8a' } }],
    ['an update for other native code', { ...order, update: { ...update, frameworkId: hash('e') } }],
    ['a broken update nobody asked for', { ...order, broken: update }],
    ['safety-net without its broken update', { ...order, also: ['safety-net'] }],
    ['an extra twice', { ...order, also: ['looks', 'looks'] }],
    ['extras without an update', { ...order, update: null, also: ['looks'] }],
    [
      'a size below zero',
      { ...order, update: { ...update, assets: [{ path: 'a', sha256: hash('2'), size: -1, from: 'update' }] } },
    ],
  ])('is refused with %s', (_name, value) => {
    expect(() => parseStartOrder(value)).toThrow(ProtocolError)
  })

  test('names each file once', () => {
    const both = { ...order, also: ['safety-net' as const], broken: { ...update, bundle: hash('9') } }
    expect(filesOf(both)).toEqual([
      { sha256: hash('a'), size: null },
      { sha256: hash('1'), size: null },
      { sha256: hash('2'), size: 10 },
      { sha256: hash('9'), size: null },
    ])
  })
})

describe('a message', () => {
  test.each([
    { t: 'hello', protocol: 1, version: '1', boot: 'abcdefghijklmnop', android: '15', state: 'ready', lines: ['up'] },
    { t: 'step', at: 12, what: 'Healthy', detail: null },
    { t: 'log', lines: ['a line'] },
    { t: 'result', result, crash: null },
    { t: 'opened' },
    { t: 'failed', message: 'no screen' },
  ])('$t of a slot comes back as it was sent', (value) => {
    expect(parseSlotMessage(JSON.stringify(value))).toEqual(value as never)
  })

  test.each<[string, string]>([
    ['is not JSON', '{'],
    ['has no t', '{}'],
    ['is null', 'null'],
    ['has a t of the prototype', '{"t":"constructor"}'],
    ['has a t nobody knows', '{"t":"reboot"}'],
    ['has a field nobody knows', '{"t":"opened","more":1}'],
    ['has too many lines', JSON.stringify({ t: 'log', lines: Array(101).fill('') })],
    ['has a time that is no number', '{"t":"step","at":"1","what":"x","detail":null}'],
    ['holds a result with a command', JSON.stringify({ t: 'result', result: { ...result, then: {} }, crash: null })],
    ['holds a session of its own', JSON.stringify({ t: 'result', result: { ...result, session: {} }, crash: null })],
    ['is too long', ' '.repeat(LIMITS.messageBytes + 1)],
  ])('is refused when it %s', (_name, raw) => {
    expect(() => parseSlotMessage(raw)).toThrow(ProtocolError)
  })

  test('says which field is wrong, and never its value', () => {
    expect(() => parseSlotMessage('{"t":"step","at":-1,"what":"x","detail":null,"torq_sim_secret":1}')).toThrow(
      'the message must be without unknown fields',
    )
    expect(() => parseSlotMessage('{"t":"failed","message":7}')).toThrow('message must be a text')
  })

  test('of the gate is only end', () => {
    expect(parseGateMessage('{"t":"end"}')).toEqual({ t: 'end' })
    expect(() => parseGateMessage('{"t":"opened"}')).toThrow(ProtocolError)
  })
})

describe('a screenshot', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

  test('comes back as it was sent', () => {
    expect(decodeShot(encodeShot('after-update', png))).toEqual({ name: 'after-update', png })
  })

  test.each<[string, Uint8Array]>([
    ['nothing', new Uint8Array()],
    ['another kind', new Uint8Array([1, 0])],
    ['a name that is a path', encodeShot('../result', png)],
    ['a page instead of a picture', encodeShot('baseline', new TextEncoder().encode('<script>'))],
    ['a name that is cut', new Uint8Array([3, 200, 1])],
  ])('is refused with %s', (_name, data) => {
    expect(() => decodeShot(data)).toThrow(ProtocolError)
  })
})
