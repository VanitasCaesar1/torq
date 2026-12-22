// Reads what an Android 15 emulator printed in a spike run: an app that threw in Java, and then one that aborted.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { crashesOf, crashSummary, listDevices, readExits, readFront } from '../src/sim/adb'

const fixture = (name: string): string => readFileSync(join(import.meta.dir, 'fixtures/sim', name), 'utf8')

test('a serial may hold a space, as on wireless debugging', async () => {
  const text = `List of devices attached
adb-1414-ugL (2)._adb-tls-connect._tcp\tdevice
emulator-5554\toffline

`
  const run = async () => ({ code: 0, stdout: new TextEncoder().encode(text), stderr: '' })
  expect(await listDevices(run)).toEqual([
    { serial: 'adb-1414-ugL (2)._adb-tls-connect._tcp', state: 'device' },
    { serial: 'emulator-5554', state: 'offline' },
  ])
})

describe('crashesOf', () => {
  const buffer = fixture('crash-android15.txt')

  test('finds the Java crash and the native one, and the line that says what happened', () => {
    const crashes = crashesOf(buffer, 'com.helloworld')
    expect(crashes.map(crashSummary)).toEqual([
      "java.lang.NullPointerException: Attempt to invoke virtual method 'java.lang.Class java.lang.Object.getClass()' on a null object reference",
      'signal 6 (SIGABRT)',
    ])
    expect(crashes[1]).toContain('#00 pc 0000000000081f56')
  })

  test('takes only the app asked for', () => {
    expect(crashesOf(buffer, 'com.hello')).toEqual([])
    expect(crashesOf(buffer, 'com.helloworld.other')).toEqual([])
    expect(crashesOf('', 'com.helloworld')).toEqual([])
  })

  test("a NitroUI bundle that throws while it loads names JavaScript's error", () => {
    const lines = [
      'FATAL EXCEPTION: main',
      'Process: com.example.app, PID: 3638',
      'com.facebook.jni.CppException: proof: throw while loading',
      '',
      'Error: proof: throw while loading',
    ].map((line) => `12-21 23:18:30.815  3638  3638 E AndroidRuntime: ${line}`)
    expect(crashesOf(lines.join('\n'), 'com.example.app').map(crashSummary)).toEqual([
      'com.facebook.jni.CppException: proof: throw while loading',
    ])
  })
})

test('readExits reads why each process ended, newest first', () => {
  const exits = readExits(fixture('exits-android15.txt'))
  expect(exits.map((exit) => `${exit.pid} ${exit.reason}: ${exit.description}`)).toEqual([
    '5485 APP CRASH(NATIVE): crash',
    '5360 USER REQUESTED: stop com.helloworld due to from pid 5474',
    '5284 APP CRASH(EXCEPTION): crash',
    '5220 USER REQUESTED: stop com.helloworld due to from pid 5274',
  ])
  expect(exits[0]!.at).toBe('2026-12-21 23:21:27.309')
  expect(readExits('ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)\n')).toEqual([])
})

describe('readFront', () => {
  const dump = (resumed: string, { locked = false, awake = true } = {}): string =>
    `  topResumedActivity=ActivityRecord{${resumed}}\n  ResumedActivity: ActivityRecord{${resumed}}\n  KeyguardShowing=${locked}\n  mWakefulness=${awake ? 'Awake' : 'Asleep'}\n`

  test('the app, as Android 15 names it', () => {
    expect(readFront(dump('c009d03 u0 com.helloworld/.MainActivity t8'), 'com.helloworld').yes).toBe(true)
  })

  test('names what is in front instead: a permission question, another app, the lock screen, a dark screen', () => {
    const ask = 'aef9b4b u0 com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity t19'
    expect(readFront(dump(ask), 'com.helloworld')).toEqual({
      yes: false,
      locked: false,
      what: 'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity',
    })
    const app = 'c009d03 u0 com.helloworld/.MainActivity t8'
    expect(readFront(dump(app, { locked: true }), 'com.helloworld')).toMatchObject({ yes: false, locked: true })
    expect(readFront(dump(app, { awake: false }), 'com.helloworld').what).toBe('the display is off')
    expect(readFront(dump(app), 'com.hello').yes).toBe(false)
    expect(readFront('  mWakefulness=Awake\n', 'com.helloworld').what).toBe('nothing')
  })
})
