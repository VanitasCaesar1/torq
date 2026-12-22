// How long a sim takes to be online again after airplane mode, and what brings it back when it does not come.
import { startEmulator } from '../src/sim/emulator'
import { spawnAdb } from '../src/sim/adb'
const [kind = 'plain', minutes = '9'] = process.argv.slice(2)
const emulator = await startEmulator({ env: process.env, image: 'google_apis', log: console.log })
const adb = spawnAdb(emulator.adb, emulator.env)
const sh = async (command: string, ms = 20_000): Promise<string> => {
  const { code, stdout, stderr } = await adb(['-s', emulator.serial, 'shell', command], ms)
  return `${new TextDecoder().decode(stdout)}${code === 0 ? '' : ` [${code}] ${stderr}`}`.trim()
}
const online = async (): Promise<boolean> =>
  (await sh(`(printf 'GET / HTTP/1.0\\r\\n\\r\\n'; sleep 2) | timeout 5 toybox nc -w 3 1.1.1.1 80 2>/dev/null | grep -c HTTP`)) .startsWith('1')
const comes = async (max: number): Promise<number | null> => {
  const at = Date.now()
  while (Date.now() - at < max) if (await online()) return Date.now() - at
  return null
}
const state = async (): Promise<string> =>
  [
    await sh('cmd wifi status | head -12'),
    await sh('settings get global airplane_mode_on; settings get global wifi_on; settings get global mobile_data'),
    await sh("dumpsys connectivity | grep -A4 'Active default network'"),
    await sh("dumpsys telephony.registry | grep -m3 'mServiceState\\|mDataConnectionState'"),
  ].join('\n').slice(0, 2500)
/** Crashes of Android's own Bluetooth app, and whether a window about one is up. */
const bluetooth = async (): Promise<string> =>
  `bluetooth ${await sh('settings get global bluetooth_on')}, crashed ${await sh("logcat -d -b crash | grep -c 'Process: com.android.bluetooth\|name: .*bluetooth\|>>> com.android.bluetooth'")} times, window: ${await sh("dumpsys window windows | grep -c 'Application Error'")}`
if (kind === 'off') console.log('bluetooth off:', await sh('svc bluetooth disable'))
console.log('at first', await comes(60_000), await state())
const until = Date.now() + Number(minutes) * 60_000
let round = 0
const took: (number | null)[] = []
while (Date.now() < until) {
  round++
  // From half a second, which is a person who presses both, to a few seconds.
  const gap = kind === 'long' ? 15_000 : [300, 800, 1500, 3000][round % 4]!
  if (kind === 'all') await sh('settings put system font_scale 1.5; settings put system user_rotation 1')
  await sh('cmd connectivity airplane-mode enable')
  await Bun.sleep(gap)
  await sh('cmd connectivity airplane-mode disable')
  if (kind === 'all') await sh('settings put system font_scale 1.0; settings put system user_rotation 0')
  if (kind === 'kick') await sh('svc wifi enable; svc data enable; cmd wifi start-scan')
  const ms = await comes(60_000)
  took.push(ms)
  if (round % 5 === 0) console.log(await bluetooth())
  console.log(`round ${round}, offline for ${gap} ms: ${ms === null ? 'NOT ONLINE after 60 s' : `online after ${ms} ms`}`)
  if (ms !== null && ms < 20_000) continue
  console.log(await state())
  if (ms !== null) continue
  for (const fix of ['cmd wifi start-scan', 'svc data disable; svc data enable', 'svc wifi disable; sleep 1; svc wifi enable', 'cmd connectivity airplane-mode enable; sleep 3; cmd connectivity airplane-mode disable']) {
    await sh(fix)
    const after = await comes(20_000)
    console.log(`  \`${fix}\`: ${after === null ? 'no' : `online after ${after} ms`}`)
    if (after !== null) break
  }
}
console.log(await bluetooth())
console.log((await sh('logcat -d -b crash | head -60')).slice(0, 6000))
const good = took.filter((ms) => ms !== null).toSorted((a, b) => a - b)
console.log(`${kind}: ${took.length} rounds, ${took.length - good.length} never, middle ${good[good.length >> 1]} ms, worst ${good.at(-1)} ms`)
await emulator.stop()
process.exit(0)
