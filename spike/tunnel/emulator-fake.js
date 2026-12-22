#!/usr/local/bin/bun
// A stand-in for the emulator and for adb, by the name it is called with. The emulator listens on its two ports and
// writes to its disk every second. `adb emu kill` asks it on its console port.
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
if (process.argv[1].endsWith('/emulator')) {
  const port = Number(args[args.indexOf('-port') + 1])
  const socket = { data: (_, text) => String(text).startsWith('kill') && process.exit(0) }
  for (const one of [port, port + 1]) Bun.listen({ hostname: '127.0.0.1', port: one, socket })
  setInterval(() => appendFileSync(`${process.env.ANDROID_AVD_HOME}/torq.avd/userdata-qemu.img.qcow2`, '.'), 1000)
} else {
  if (args.includes('getprop')) console.log('1')
  if (args.includes('path')) console.log('package:/system/framework/framework-res.apk')
  if (args.includes('kill')) {
    const socket = { open: (one) => one.write('kill\n'), data() {}, connectError: () => process.exit(1) }
    await Bun.connect({ hostname: '127.0.0.1', port: Number(args[1].slice(9)), socket })
    await Bun.sleep(300)
  }
  process.exit(0)
}
