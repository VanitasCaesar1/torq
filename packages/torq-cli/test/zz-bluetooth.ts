// What an emulator without its Bluetooth helper does, as in a slot, where the firewall keeps it from it.
import { spawnAdb } from '../src/sim/adb'
import { realEmulatorDeps, startEmulator } from '../src/sim/emulator'
const variants: { name: string; extra: string[]; early?: string; late?: string }[] = [
  { name: 'nothing', extra: [] },
  { name: 'features off', extra: ['-feature', '-BluetoothEmulation,-WiFiPacketStream'] },
  { name: 'features off, package off early', extra: ['-feature', '-BluetoothEmulation,-WiFiPacketStream'], early: 'for p in com.google.android.bluetooth com.android.bluetooth; do pm disable-user --user 0 $p; done' },
  { name: 'package off early', extra: [], early: 'for p in com.google.android.bluetooth com.android.bluetooth; do pm disable-user --user 0 $p; done' },
  { name: 'package off after the start', extra: [], late: 'for p in com.google.android.bluetooth com.android.bluetooth; do pm disable-user --user 0 $p; done' },
  { name: 'svc off after the start', extra: [], late: 'svc bluetooth disable' },
]
for (const image of ['google_apis'] as const)
  for (const one of [...variants, ...variants]) {
    let done = false
    const run = async (adb: ReturnType<typeof spawnAdb>, serial: string, command: string): Promise<string> => {
      const { stdout, stderr } = await adb(['-s', serial, 'shell', command], 15_000)
      return (new TextDecoder().decode(stdout) + stderr).trim()
    }
    const began = Date.now()
    let early = ''
    const emulator = await startEmulator({ env: process.env, image }, {
      ...realEmulatorDeps,
      spawn: (argv, options) => {
        const child = realEmulatorDeps.spawn([...argv, ...one.extra], options)
        if (one.early)
          void (async () => {
            const adb = spawnAdb(`${process.env.HOME}/.torq/sim/sdk/platform-tools/adb`, options.env)
            while (!done) {
              const said = await run(adb, `emulator-${argv[4]}`, `pm path android >/dev/null && { ${one.early}; }`).catch(() => '')
              if (said.includes('new state')) {
                early = `${Math.round((Date.now() - began) / 1000)} s: ${said.replaceAll('\n', ' ').slice(0, 160)}`
                return
              }
              await Bun.sleep(300)
            }
          })()
        return child
      },
    })
    const booted = Math.round((Date.now() - began) / 1000)
    const adb = spawnAdb(emulator.adb, emulator.env)
    const sh = (command: string) => run(adb, emulator.serial, command).catch((error) => String(error))
    const late = one.late ? await sh(one.late) : ''
    let window = 0
    for (let look = 0; look < 20; look++) {
      await Bun.sleep(1500)
      if (/Application Error|keeps stopping|Not Responding/.test(await sh('dumpsys window windows | grep -E "Window #|mCurrentFocus"'))) window++
    }
    const count = async () => (await sh("logcat -d -b crash | grep -c 'Fatal signal'")).split('\n')[0]
    const dialogs = async () => (await sh("logcat -d | grep -c 'Showing crash dialog'")).split('\n')[0]
    const [crashes, asked] = [await count(), await dialogs()]
    await sh('cmd connectivity airplane-mode enable; sleep 3; cmd connectivity airplane-mode disable')
    await Bun.sleep(20_000)
    const online = await sh("(printf 'GET / HTTP/1.0\\r\\n\\r\\n'; sleep 2) | timeout 5 toybox nc -w 3 1.1.1.1 80 | grep -c HTTP")
    done = true
    console.log(
      `ROW ${one.name}: up after ${booted} s, crashes ${crashes}, dialogs ${asked}, window seen ${window}/20; after airplane mode: crashes ${await count()}, dialogs ${await dialogs()}, online ${online}; early "${early}" late "${late.slice(0, 80)}"; features ${await sh('pm list features | grep -c bluetooth')}`,
    )
    console.log((await Bun.file(emulator.logFile).text()).split('\n').filter((line) => /netsim|bluetooth|packet stream|feature/i.test(line)).slice(0, 6).join('\n'))
    await emulator.stop()
  }
process.exit(0)
