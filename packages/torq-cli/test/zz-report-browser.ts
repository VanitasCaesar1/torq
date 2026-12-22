// Opens a session's report in a browser, as the gate serves it: do its videos play, and does its script run?
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as pw from '../../torq-dashboard/node_modules/@playwright/test'
import { encodePicture, encodeSettings } from '../src/sim/host/protocol'
import { StreamReader } from '../src/sim/scrcpy/packets'
import { ordered, sampleResult, testGate } from './host-gate-fake'
const gate = await testGate()
const slot = gate.slots[0]!
const person = await gate.token('person', 'owner')
const { session } = await gate.claim(person, { keep: true })
await ordered(slot)
slot.shot('baseline')
const play = async () => {
  let size = [0, 0]
  for (const item of new StreamReader().feed(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))) {
    if (item.kind === 'session') size = [item.width, item.height]
    else if (item.config) slot.sendRaw(encodeSettings({ width: size[0]!, height: size[1]!, config: item.data }))
    else slot.sendRaw(encodePicture({ key: item.key, ptsUs: item.ptsUs as number, data: item.data }))
  }
}
await play()
slot.send({ t: 'step', at: 1, what: 'Opened the app', detail: null })
slot.send({ t: 'result', result: sampleResult(), crash: null })
slot.send({ t: 'opened' })
await gate.reaches(person, session.id, 'open')
await play()
await gate.call(`/v1/sessions/${session.id}`, person, { method: 'DELETE' })
await Bun.sleep(1500)
const made = await (await gate.call(`/v1/sessions/${session.id}/report`, person, { method: 'POST' })).json()
const url = String(made.url).replace(/^https?:\/\/[^/]+/, gate.url)
for (const name of process.argv.slice(2)) {
  const browser = await (pw as any)[name].launch()
  const page = await browser.newPage()
  page.on('console', (m: any) => console.log(name, 'console:', m.text()))
  await page.goto(url)
  const see = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('video')].map((v: any) => ({
        src: v.getAttribute('src').slice(0, 30),
        ready: v.readyState,
        d: v.duration,
        hidden: v.hidden,
        at: v.currentTime,
        err: v.error?.message ?? null,
        poster: v.poster.slice(0, 20),
      })),
    )
  await page.waitForTimeout(1500)
  console.log(name, JSON.stringify(await see()))
  await page.locator('button.step').last().click()
  await page.waitForTimeout(800)
  console.log(name, 'after click', JSON.stringify(await see()))
  await page.screenshot({ path: `${process.env.SHOT ?? '/tmp'}/report-${name}.png` })
  const check = url.replace('session/report', 'check/report')
  await page.goto(check)
  await page.waitForTimeout(800)
  console.log(name, 'check', JSON.stringify(await see()))
  await browser.close()
}
await gate.stop()
process.exit(0)
