import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appLine, jsErrorOf, maskCrash, openAppLog, readUid } from '../src/sim/logs'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'torq-logs-'))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

test('appLine keeps the lines of one uid, and drops the uid', () => {
  expect(appLine('12-21 23:19:45.288 10157  5485  5490 I ReactNativeJS: hello: world', 10157)).toBe(
    '12-21 23:19:45.288 5485 5490 I ReactNativeJS: hello: world',
  )
  // With a colon after the uid, as some Android versions print it.
  expect(appLine('12-21 23:19:45.288 10157:12345 12345 E Tag: x', 10157)).toBe(
    '12-21 23:19:45.288 12345 12345 E Tag: x',
  )
  expect(appLine('12-21 23:19:45.288  1000   537   567 V WindowManager: x', 10157)).toBeNull()
  expect(appLine('12-21 23:19:45.288  root   537   567 V init: x', 10157)).toBeNull()
  expect(appLine('--------- beginning of main', 10157)).toBeNull()
})

test('readUid takes the package asked for, not one whose name starts the same', () => {
  const answer = 'package:com.example.app.other uid:10160\npackage:com.example.app uid:10157\n'
  expect(readUid(answer, 'com.example.app')).toBe(10157)
  expect(readUid(answer, 'com.example')).toBeNull()
})

describe('openAppLog', () => {
  const line = (uid: number, text: string) => `12-21 23:19:45.288 ${uid}  5485  5490 I ReactNativeJS: ${text}\n`

  test('masks before it writes, whatever the pieces', async () => {
    const file = join(folder, 'app.log')
    const log = openAppLog(file, ['hunter2-secret'])
    const text =
      line(10157, 'key hunter2-secret') + line(1000, 'not ours') + line(10157, 'Authorization: Bearer abcdefgh1234')
    for (const piece of text.match(/[\s\S]{1,17}/g) ?? []) log.feed(piece, 10157)
    await log.close()
    const written = await readFile(file, 'utf8')
    expect(written.split('\n')).toEqual([
      '12-21 23:19:45.288 5485 5490 I ReactNativeJS: key ***',
      '12-21 23:19:45.288 5485 5490 I ReactNativeJS: Authorization: Bearer ***',
      '',
    ])
    expect(log.tail).toHaveLength(2)
  })

  test('a file that can not be written ends the log, not the check', async () => {
    const log = openAppLog(join(folder, 'missing', 'app.log'))
    log.feed(line(10157, 'x'), 10157)
    await Bun.sleep(20)
    log.feed(line(10157, 'y'), 10157)
    await log.close()
  })
})

test('maskCrash masks a token in an exception', () => {
  expect(maskCrash('java.lang.Error: 401 for torq_svc_abcdef123')).toBe('java.lang.Error: 401 for ***')
})

describe('jsErrorOf', () => {
  const line = (tag: string, text: string) => `12-22 04:00:09.000 2791 2812 E ${tag}: ${text}`

  test.each([
    ['ReactNativeJS', '{ [Error: proof: throw on render]', 'Error: proof: throw on render'],
    ['unknown:ReactNative', 'Error: proof: throw on render', 'Error: proof: throw on render'],
    ['NitroUI ', 'NitroUI Renderer Caught Error: Error: proof: throw', 'Error: proof: throw'],
    ['ReactNativeJS', "TypeError: Cannot read property 'x' of null", "TypeError: Cannot read property 'x' of null"],
  ])('%s: %s', (tag, text, error) => {
    expect(jsErrorOf(line(tag, text))).toEqual({ pid: 2791, text: error })
  })

  test('other lines are none, and a long one is cut', () => {
    expect(jsErrorOf(line('ReactNativeJS', '  isComponentError: true }'))).toBeNull()
    expect(jsErrorOf(line('OtherLibrary', 'Error: x'))).toBeNull()
    expect(jsErrorOf(line('ReactNativeJS', `Error: ${'x'.repeat(5_000)}`))?.text).toHaveLength(201)
  })
})
