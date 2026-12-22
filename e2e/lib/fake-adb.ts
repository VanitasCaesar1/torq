// The `adb` of the `sim` scenario: a real program on the check's PATH. It passes its arguments to the harness, which
// plays Android (lib/sim.ts), and answers with what comes back. The variable's name must not start with `TORQ_`, because
// the CLI removes those from the environment of every program it starts.
export interface FakeAdbAnswer {
  code: number
  /** Base64: a screenshot is bytes. */
  stdout: string
  stderr: string
}

const url = process.env.E2E_ADB_URL
if (!url) throw new Error('E2E_ADB_URL is not set: only the e2e harness runs this')

const response = await fetch(url, { method: 'POST', body: JSON.stringify(process.argv.slice(2)) })
const { code, stdout, stderr } = (await response.json()) as FakeAdbAnswer
process.stdout.write(Buffer.from(stdout, 'base64'))
process.stderr.write(stderr)
process.exitCode = code
