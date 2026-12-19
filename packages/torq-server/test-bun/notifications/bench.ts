// Launch latency during a big send (notifications.md, PR 4 and Goal 12). Not part of `bun run test`: run it inside the
// container the goal names, from `packages/torq-server`:
//
//   docker run --cpus 2 --memory 4g -v "$PWD/../..":/repo -w /repo/packages/torq-server oven/bun:1.4.5 \
//     bun test-bun/notifications/bench.ts
//
// It starts the server with the fake APNs, writes 10,000 recipients' runs, and sends launches at 50 a second: 30
// seconds of warm-up, then 10,000 timed ones while the engine works through the send. It prints the launch p95. Both
// numbers are starting values until the spike has measured them against the real providers.
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from 'torq-protocol'
import { toBase64Url } from '../../src/encoding'
import { createFakeApns } from './fake-apns'

// The environment variables shrink a run to a smoke test.
const RECIPIENTS = Number(process.env.BENCH_RECIPIENTS ?? 10_000)
const WARM_UP_MS = Number(process.env.BENCH_WARM_UP_MS ?? 30_000)
const TIMED_LAUNCHES = Number(process.env.BENCH_LAUNCHES ?? 10_000)
const RATE = 50
const CERT = readFileSync(new URL('./fixtures/cert.pem', import.meta.url), 'utf8')
const ADMIN = 'bench-admin-token'

// `build.ts` replaces this name in a build, and the test preload sets it; a script sets it itself.
Object.assign(globalThis, { __TORQ_VERSION__: 'bench' })
const { start } = await import('../../src/bun')

const dir = mkdtempSync(join(tmpdir(), 'torq-bench-'))
const apns = await createFakeApns({ firstLimit: 1, laterLimit: 100 })
const server = await start({
  publicUrl: 'https://torq.test',
  adminToken: ADMIN,
  authSecret: 'bench-auth-secret',
  secretsKey: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
  dataDir: dir,
  port: 0,
  trustProxy: false,
  dev: false,
  migrationsDir: new URL('../../migrations', import.meta.url).pathname,
  consoleDir: new URL('../../test/assets', import.meta.url).pathname,
  timer: true,
  log: () => {},
  notify: { apnsOrigin: apns.origin, ca: CERT, fetch },
})

try {
  const base = `http://127.0.0.1:${server.port}`
  const call = (path: string, body: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(body),
    })
  await server.env.DB.prepare('INSERT OR IGNORE INTO project_settings (app_id) VALUES (?)').bind('bench').run()
  const { privatePem } = await generateKeyPair()
  const credential = await fetch(`${base}/v1/notify/apps/bench/credentials/apns`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify({ keyP8: privatePem, keyId: 'ABC123DEFG', teamId: 'TEAM123456', topic: 'com.example.bench' }),
  })
  if (!credential.ok) throw new Error(`the credential upload answered ${credential.status}`)

  // The send: 10,000 installs and one run each, written together, due at once.
  const db = new Database(join(dir, 'torq.db'))
  db.exec('PRAGMA busy_timeout = 5000')
  const at = new Date().toISOString()
  db.transaction(() => {
    db.query(
      `INSERT INTO notify_triggers (id, app_id, workflow_key, version, data, status, actor, created_at)
       VALUES ('trigger', 'bench', '_test', 0, '{"title":"Bench","body":"Hello"}', 'ready', 'bench', ?)`,
    ).run(at)
    for (let n = 0; n < RECIPIENTS; n++) {
      const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
      db.query(
        `INSERT INTO notify_installs (install_id, app_id, platform, framework, sdk_version, provider, device_token,
           token_kind, apns_environment, secret_hash, permission, created_at, updated_at, token_at)
         VALUES (?1, 'bench', 'ios', 'nitro-ui', '0.7.0', 'apns', ?2, 'token', 'sandbox', 'x', 'granted', ?3, ?3, ?3)`,
      ).run(id, `token-${n}`, at)
      db.query(
        `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, installs, state, step, wake_at,
           created_at, updated_at)
         VALUES (?1, 'trigger', 'bench', '_test', 0, ?2, ?3, 'waiting', 0, ?4, ?4, ?4)`,
      ).run(`run-${n}`, `i:${id}`, JSON.stringify([id]), at)
    }
  })()
  // The rows went in behind the engine's back, so one test push (a route that wakes it) starts the send.
  await call('/v1/notify/apps/bench/test', { installId: '00000000-0000-4000-8000-000000000000' })
  console.log(`send queued for ${RECIPIENTS} recipients`)

  const launch = async (): Promise<number> => {
    const started = performance.now()
    const response = await call('/v1/launch', {
      appId: 'bench',
      platform: 'ios',
      channel: 'production',
      installId: crypto.randomUUID(),
      binaryVersion: '1.0.0',
      frameworkId: 'a'.repeat(64),
      currentUpdateId: null,
      failedUpdateIds: [],
      events: [],
    })
    await response.arrayBuffer()
    return performance.now() - started
  }

  const timings: number[] = []
  const begin = performance.now()
  const pending: Promise<void>[] = []
  let issued = 0
  for (let n = 0; issued < TIMED_LAUNCHES; n++) {
    const wait = begin + (n * 1000) / RATE - performance.now()
    if (wait > 0) await Bun.sleep(wait)
    const timed = performance.now() - begin >= WARM_UP_MS
    if (timed) issued++
    pending.push(launch().then((ms) => void (timed && timings.push(ms))))
  }
  await Promise.all(pending)
  timings.sort((a, b) => a - b)
  const p = (q: number) => timings[Math.min(timings.length - 1, Math.floor(q * timings.length))] as number
  const sent = db.query("SELECT COUNT(*) AS n FROM notify_deliveries WHERE status = 'sent'").get() as { n: number }

  console.log(
    `launches timed: ${timings.length}, p50 ${p(0.5).toFixed(1)} ms, p95 ${p(0.95).toFixed(1)} ms, max ${p(1).toFixed(1)} ms; ` +
      `pushes sent so far: ${sent.n} of ${RECIPIENTS}`,
  )
  db.close()
} finally {
  await server.stop()
  await apns.close()
  rmSync(dir, { recursive: true, force: true })
}
