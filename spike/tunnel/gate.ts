// The server's side of the spike. `slots` is the test suite's stand-in for sims, `gate` the real gate on 127.0.0.1,
// `token` the real `torq-sim token`, `claim` starts sessions through the gate.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fakeSlot, sampleFiles, sampleOrder, hashOf } from '../../packages/torq-cli/test/host-gate-fake'
import { runToken, startGate } from '../../packages/torq-cli/src/sim/host/gate/main'
import type { SlotSpec } from '../../packages/torq-cli/src/sim/host/gate/slots'

const DIR = '/srv/sim'
const [word, ...args] = process.argv.slice(2)
if (word === 'slots') {
  const slots = ['sim-1', 'sim-2', 'sim-3', 'sim-4'].map((name) => fakeSlot(name))
  writeFileSync(`${DIR}/slots.json`, JSON.stringify(slots.map(({ name, url, secret }) => ({ name, url, secret }))))
  const seen = slots.map(() => ({ order: null as unknown, ends: 0 }))
  setInterval(() => {
    slots.forEach((slot, index) => {
      const at = seen[index]!
      if (slot.ends() !== at.ends) {
        at.ends = slot.ends()
        at.order = null
        slot.restart()
      } else if (slot.order() !== null && slot.order() !== at.order) {
        at.order = slot.order()
        slot.send({ t: 'log', lines: ['a line of the app'] })
        slot.send({ t: 'opened' })
      }
    })
  }, 50)
} else if (word === 'gate') {
  while (!existsSync(`${DIR}/slots.json`)) await Bun.sleep(50)
  mkdirSync(`${DIR}/gate`, { recursive: true })
  const gate = await startGate({
    ...{ dataDir: `${DIR}/gate`, name: 'vps', origin: null, pageDir: `${DIR}/no-page` },
    slots: JSON.parse(readFileSync(`${DIR}/slots.json`, 'utf8')) as SlotSpec[],
    ...{ hostname: '127.0.0.1', port: 7788, idleMinutes: 60, maxMinutes: 120, keepDays: 7, keepBytes: 1024 ** 3 },
    ...{ version: 'spike', emulator: '0', log: (line: string) => console.error(line) },
  })
  process.once('SIGTERM', () => void gate.stop().then(() => process.exit(0)))
} else if (word === 'token') {
  process.exitCode = await runToken(args, (line) => console.log(line), `${DIR}/gate`)
} else if (word === 'claim') {
  // The token comes on standard input and is not printed.
  const authorization = `Bearer ${(await Bun.stdin.text()).trim()}`
  const at = 'http://127.0.0.1:7788/v1'
  const files = sampleFiles()
  for (const bytes of [files.apk, files.bundle, files.asset])
    await fetch(`${at}/files/${hashOf(bytes)}`, { method: 'PUT', headers: { authorization }, body: bytes })
  const body = JSON.stringify(sampleOrder(files, { update: null }))
  const ask = () => fetch(`${at}/sessions`, { method: 'POST', headers: { authorization }, body })
  let made = await ask()
  // A sim that just ended a session is not ready yet.
  for (let tries = 0; made.status !== 201 && tries < 40; tries++) {
    await Bun.sleep(250)
    made = await ask()
  }
  if (made.status !== 201) throw new Error(`refused: ${made.status} ${await made.text()}`)
  const { session } = (await made.json()) as { session: { id: string } }
  for (let tries = 0; tries < 200; tries++) {
    const now = (await (await fetch(`${at}/sessions/${session.id}`, { headers: { authorization } })).json()) as {
      state: string
    }
    if (now.state === 'open') break
    if (tries === 199) throw new Error(`the session is ${now.state}`)
    await Bun.sleep(50)
  }
  console.log(session.id)
}
