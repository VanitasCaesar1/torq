/**
 * Sends one silent push to the APNs sandbox, for the device check of "NitroUI iOS counts only launches that show a screen"
 * (docs/designs/notifications.md, section 8). A silent push can start a terminated app in the background.
 *
 *   bun scripts/send-apns.ts --token <device token> [--key <AuthKey.p8>] [--key-id <id>] [--team-id <id>]
 *                            [--bundle-id <id>] [--payload <file>]
 *
 * The key path, key id, team id and bundle id come from the flags, else from `.torq/apns.json` in the current folder
 * (`{ "key": "AuthKey_ABC123.p8", "keyId": "ABC123", "teamId": "TEAM123456", "bundleId": "com.example.app" }`). A key id
 * missing from both is read from an `AuthKey_<id>.p8` file name. The payload defaults to `scripts/fixtures/silent-push.apns`.
 * It prints the answer's status and the APNs id, never the key or the token.
 */
import { createPrivateKey, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:http2'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    token: { type: 'string' },
    key: { type: 'string' },
    'key-id': { type: 'string' },
    'team-id': { type: 'string' },
    'bundle-id': { type: 'string' },
    payload: { type: 'string' },
  },
})

const configPath = join(process.cwd(), '.torq/apns.json')
const config: Record<string, string | undefined> = existsSync(configPath)
  ? JSON.parse(await readFile(configPath, 'utf8'))
  : {}

function need(value: string | undefined, name: string): string {
  if (value === undefined || value === '')
    throw new Error(`${name} is missing: pass --${name} or set it in .torq/apns.json`)
  return value
}

const token = need(values.token, 'token')
const keyFile = resolve(need(values.key ?? config.key, 'key'))
const keyId = values['key-id'] ?? config.keyId ?? /^AuthKey_(\w+)\.p8$/.exec(basename(keyFile))?.[1]
const teamId = need(values['team-id'] ?? config.teamId, 'team-id')
const bundleId = need(values['bundle-id'] ?? config.bundleId, 'bundle-id')
const payload = await readFile(values.payload ?? join(import.meta.dir, 'fixtures/silent-push.apns'), 'utf8')
JSON.parse(payload)

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const signed = `${encode({ alg: 'ES256', kid: need(keyId, 'key-id') })}.${encode({ iss: teamId, iat: Math.floor(Date.now() / 1000) })}`
const privateKey = createPrivateKey(await readFile(keyFile, 'utf8'))
const jwt = `${signed}.${sign('sha256', Buffer.from(signed), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`

const session = connect('https://api.sandbox.push.apple.com')
const answer = await new Promise<{ status: number; apnsId: string; body: string }>((done, fail) => {
  session.on('error', fail)
  const request = session.request({
    ':method': 'POST',
    ':path': `/3/device/${token}`,
    authorization: `bearer ${jwt}`,
    'apns-topic': bundleId,
    // A silent push: no alert, and Apple throttles it, so priority 5 is the only one it accepts.
    'apns-push-type': 'background',
    'apns-priority': '5',
  })
  let status = 0
  let apnsId = ''
  let body = ''
  request.setEncoding('utf8')
  request.on('response', (headers) => {
    status = Number(headers[':status'])
    apnsId = String(headers['apns-id'] ?? '')
  })
  request.on('data', (chunk: string) => (body += chunk))
  request.on('end', () => done({ status, apnsId, body }))
  request.on('error', fail)
  request.end(payload)
}).finally(() => session.close())

const reason = answer.body === '' ? '' : ` ${JSON.parse(answer.body).reason ?? ''}`
console.log(`APNs sandbox: ${answer.status}${reason} (apns-id ${answer.apnsId})`)
if (answer.status !== 200) process.exit(1)
