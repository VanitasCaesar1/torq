// What `torq sim agent` prints, against agent-device's real daemon: the command line, its MCP server and its JavaScript
// client, through a whole gate and the slot's own agent and proxy. Only `adb` is a script.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createAgentDeviceClient } from 'agent-device'
import { saveHost } from '../src/sim/host/hosts'
import { daemonStarter, SlotAgent } from '../src/sim/host/slot/agent'
import { realClock } from '../src/sim/check'
import { project, torq, world } from './host-cli-helpers'
import { fakeSlot, ordered, testGate, type TestGate } from './host-gate-fake'

const APP = 'com.example.beagle'
const PACKAGE = dirname(Bun.resolveSync('agent-device/package.json', import.meta.dir))
/** agent-device 0.22.8 asks for this Node. Bun can't stand in for it: the daemon is made for Node. */
const NODE = Bun.which('node')
const version = NODE === null ? '' : Bun.spawnSync([NODE, '--version']).stdout.toString().trim().slice(1)
const tooOld = NODE === null || Bun.semver.order(version, '22.12.0') < 0
// CI sets this where it has the right Node, so that these tests can't be skipped everywhere.
if (tooOld && process.env.TORQ_REAL_AGENT === '1')
  throw new Error(`Node 22.12 or later is needed, and here is ${version}`)
const why = tooOld ? `skipped: it needs Node 22.12 or later, and here is ${version || 'none'}` : 'on Node'

const XML = `<?xml version="1.0"?><hierarchy rotation="0"><node index="0" text="Tapped 0" resource-id="" class="android.widget.Button" package="${APP}" content-desc="" clickable="true" enabled="true" bounds="[100,200][500,400]" /></hierarchy>`

/** One pixel. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** Answers what the daemon asks of a sim with one app, whose screen has one button. */
const ADB = `#!/bin/sh
case "$*" in
  *"am instrument"*)
    for line in agentDeviceProtocol=android-snapshot-helper-v1 outputFormat=uiautomator-xml chunkIndex=0 chunkCount=1 \\
      payloadBase64=${Buffer.from(XML).toString('base64')}; do echo "INSTRUMENTATION_STATUS: $line"; done
    echo "INSTRUMENTATION_STATUS_CODE: 1"
    echo "INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1"
    echo "INSTRUMENTATION_RESULT: ok=true"
    echo "INSTRUMENTATION_CODE: -1" ;;
  *screencap*) cat "\${0%/*}/screen.png" ;;
  *devices*) printf 'List of devices attached\\nemulator-5554\\tdevice product:sdk model:sdk device:emu transport_id:1\\n' ;;
  *version*) echo 'Android Debug Bridge version 1.0.41' ;;
  *get-state*) echo device ;;
  *sys.boot_completed*) echo 1 ;;
  *"emu avd name"*) printf 'torq\\nOK\\n' ;;
  *"wm size"*) echo 'Physical size: 1080x2400' ;;
  *"wm density"*) echo 'Physical density: 420' ;;
  *default_input_method*) echo com.android.inputmethod.latin/.LatinIME ;;
  *"pm path"*) echo package:/data/app/x/base.apk ;;
  *"pm list packages"*) echo package:${APP} ;;
  *force-stop*${APP}*) : > "$0.closed" ;;
  *"dumpsys window"*)
    front=${APP}/${APP}.MainActivity
    [ ! -e "$0.closed" ] || front=com.android.launcher3/.Launcher
    echo "  mCurrentFocus=Window{abc u0 $front}" ;;
  *"am start"*) rm -f "$0.closed"; printf 'Status: ok\\nActivity: ${APP}/.MainActivity\\nComplete\\n' ;;
esac
`

interface Access {
  token: string
  baseUrl: string
  session: string
  mcp: { command: string; args: string[]; env: Record<string, string> }
}

describe.skipIf(tooOld)(`agent-device's real daemon (${why})`, () => {
  let dir: string
  let gate: TestGate
  let agent: SlotAgent
  let lines: string
  let access: Access

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'torq-agent-real-'))
    writeFileSync(join(dir, 'adb'), ADB, { mode: 0o755 })
    writeFileSync(join(dir, 'screen.png'), Buffer.from(PNG, 'base64'))
    const slot = fakeSlot()
    agent = new SlotAgent({
      startDaemon: daemonStarter({
        dir,
        clock: realClock,
        program: [NODE as string, join(PACKAGE, 'dist/src/internal/daemon.js')],
        env: { PATH: [dir, '/usr/bin', '/bin'].join(delimiter), HOME: dir, TMPDIR: dir },
      }),
      adb: {
        run: async () => ({ code: 0, stdout: new Uint8Array(), stderr: '' }),
        background: () => ({ kill: () => undefined, exited: Promise.resolve() }),
      },
      clock: realClock,
      lift: () => undefined,
      send: (message) => slot.send(message),
      log: () => undefined,
    })
    slot.agent = agent
    gate = await testGate({ slots: [slot] })
    const person = await gate.token('person', 'owner')
    const id = (await gate.claim(person, { update: null })).session.id
    await ordered(slot)
    slot.send({ t: 'opened' })
    await gate.reaches(person, id, 'open')
    const p = await project(gate)
    await saveHost(p.root, 'vps', { url: gate.url, token: person, tokenName: 'owner' })
    lines = (await torq(p.root, ['sim', 'agent', id], world())).out
    access = JSON.parse((await torq(p.root, ['sim', 'agent', id, '--json'], world())).out) as Access
  }, 30_000)

  afterAll(async () => {
    await agent.close()
    await gate.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  /** A machine of an agent's own, with these variables. */
  const machine = (name: string, more: Record<string, string>): Record<string, string> => ({
    PATH: [dirname(NODE as string), '/usr/bin', '/bin'].join(delimiter),
    HOME: join(dir, name),
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: '1',
    ...more,
  })
  const cli = [NODE as string, join(PACKAGE, 'bin/agent-device.mjs')]

  async function run(env: Record<string, string>, args: string[]): Promise<{ code: number; out: string }> {
    const child = Bun.spawn([...cli, ...args], { env, cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, out: out + err }
  }

  /** The variables and the commands of the printed text. */
  const printed = () => ({
    env: Object.fromEntries([...lines.matchAll(/^ {2}export (\w+)=(\S+)$/gm)].map((found) => [found[1], found[2]])),
    steps: [...lines.matchAll(/^ {2}npx agent-device@[\d.]+ (.+)$/gm)].map((found) => (found[1] as string).split(' ')),
  })

  test('the printed steps of the command line, then what a failed command and a second agent are told', async () => {
    const { env, steps } = printed()
    expect(steps.map((step) => step[0])).toEqual(['connect', 'open', 'snapshot'])
    const first = machine('first', env as Record<string, string>)
    let last = ''
    for (const step of steps) {
      const ran = await run(first, step)
      expect([step[0], ran.code, ran.out]).toEqual([step[0], 0, expect.anything()])
      last = ran.out
    }
    expect(last).toContain('Tapped 0')

    // The command line fetches the file that the daemon left, and names its tenant to get it.
    const shot = await run(first, ['screenshot', 'shot.png'])
    expect([shot.code, shot.out]).toEqual([0, expect.stringContaining('shot.png')])
    expect(readFileSync(join(dir, 'shot.png')).subarray(1, 4).toString()).toBe('PNG')

    const failed = await run(first, ['press', '@e99'])
    expect(failed.code).toBe(1)
    // The daemon's record of the request came through the gate.
    expect(failed.out).toContain('remote-diagnostics')
    expect(failed.out).not.toContain('HTTP 409')

    const second = machine('second', env as Record<string, string>)
    await run(second, steps[0] as string[])
    const refused = await run(second, steps[1] as string[])
    expect(refused.out).toContain('DEVICE_IN_USE')
    expect(refused.out).toContain('another agent holds this sim')
    expect((await run(first, ['close'])).code).toBe(0)
  }, 60_000)

  test('the printed MCP entry', async () => {
    const { args, env } = access.mcp
    const server = Bun.spawn([...cli, ...args.slice(1)], {
      env: machine('mcp', env),
      cwd: dir,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const said = server.stdout.getReader()
    let buffered = ''
    const write = (message: object): void => {
      void server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      void server.stdin.flush()
    }
    /** The server's answer to this request. */
    const answer = async (id: number): Promise<{ isError?: boolean; content?: { text: string }[] }> => {
      for (;;) {
        for (const line of buffered.split('\n').slice(0, -1)) {
          const message = JSON.parse(line) as { id?: number; result?: object }
          if (message.id === id) return message.result ?? {}
        }
        const { value, done } = await said.read()
        if (done) throw new Error('the MCP server ended')
        buffered += Buffer.from(value).toString()
      }
    }
    try {
      const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
      write({ id: 1, method: 'initialize', params })
      await answer(1)
      write({ method: 'notifications/initialized' })
      let id = 1
      for (const [name, given] of [
        ['open', { app: APP, platform: 'android' }],
        ['snapshot', { interactiveOnly: true }],
        ['home', {}],
        ['close', {}],
      ] as const) {
        write({ id: ++id, method: 'tools/call', params: { name, arguments: given } })
        const result = await answer(id)
        expect([name, result.isError ?? false, result.content?.[0]?.text]).toEqual([name, false, expect.anything()])
      }
    } finally {
      server.kill()
    }
  }, 60_000)

  test('the JavaScript client', async () => {
    const device = createAgentDeviceClient({
      daemonBaseUrl: access.baseUrl,
      daemonAuthToken: access.token,
      session: access.session,
      stateDir: join(dir, 'js'),
    })
    await device.apps.open({ app: APP, platform: 'android' })
    const { nodes } = await device.capture.snapshot({ interactiveOnly: true })
    expect(nodes.map((node) => node.label)).toContain('Tapped 0')
    await device.command.home()
    await device.sessions.close()
  }, 60_000)
})
