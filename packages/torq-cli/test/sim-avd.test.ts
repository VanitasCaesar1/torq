import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { avdConfig, avdIni, writeAvd } from '../src/sim/sdk/avd'
import { PINS } from '../src/sim/sdk/pins'

describe('the device files', () => {
  test("torq.ini names the device's folder and Android version", () => {
    expect(avdIni('/run/avd', PINS.images.plain)).toBe(
      'avd.ini.encoding=UTF-8\npath=/run/avd/torq.avd\npath.rel=avd/torq.avd\ntarget=android-35\n',
    )
  })

  test.each([
    ['google_apis', 'google_apis'],
    ['plain', 'default'],
  ] as const)('config.ini points at the %s image', (image, tag) => {
    const lines = avdConfig(PINS.images[image]).split('\n')

    expect(lines).toContain(`image.sysdir.1=system-images/android-35/${tag}/x86_64/`)
    expect(lines).toContain(`tag.id=${tag}`)
    expect(lines).toContain('hw.ramSize=4096')
    expect(lines).toContain('disk.dataPartition.size=6G')
    expect(lines).toContain('PlayStore.enabled=false')
    expect(lines.filter((line) => line.startsWith('hw.lcd.vsync'))).toEqual([])
    expect(lines.at(-1)).toBe('')
  })

  test('writeAvd makes both in the folder it returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'torq-sim-avd-'))

    const home = await writeAvd(dir, PINS.images.plain)

    expect(home).toBe(join(dir, 'avd'))
    expect(readFileSync(join(home, 'torq.ini'), 'utf8')).toBe(avdIni(home, PINS.images.plain))
    expect(readFileSync(join(home, 'torq.avd', 'config.ini'), 'utf8')).toBe(avdConfig(PINS.images.plain))
  })
})
