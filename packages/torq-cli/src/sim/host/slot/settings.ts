// The four settings of a sim that a person changes on the page (docs/designs/sim-host.md, "The live connection").
import type { Adb, SettingName } from '../../adb'
import type { SettingInput, Settings } from '../protocol'

/** What each value of each setting is on the sim. */
const ON_SIM: { [N in keyof Settings]: Record<Settings[N], [SettingName, string][]> } = {
  night: { off: [['night', 'no']], on: [['night', 'yes']] },
  text: { default: [['fontScale', '1.0']], large: [['fontScale', '1.5']], largest: [['fontScale', '2.0']] },
  rotate: {
    portrait: [
      ['autoRotate', '0'],
      ['rotation', '0'],
    ],
    landscape: [
      ['autoRotate', '0'],
      ['rotation', '1'],
    ],
  },
  network: { normal: [['airplane', '0']], offline: [['airplane', '1']] },
}

/** Takes the settings one at a time, in the order they come. One that fails goes to the log and stops nothing. */
export function settingsQueue(adb: Adb, log: (line: string) => void): (input: SettingInput) => Promise<void> {
  let queue = Promise.resolve()
  return ({ name, value }) => {
    queue = queue.then(async () => {
      try {
        for (const [setting, onSim] of (ON_SIM[name] as Record<string, [SettingName, string][]>)[value] ?? [])
          await adb.setSetting(setting, onSim)
      } catch (error) {
        log(`Could not set ${name} to ${value}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return queue
  }
}
