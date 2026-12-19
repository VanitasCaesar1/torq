import { expect, test } from 'bun:test'
import { consoleConfig, consoleDomain, consoleWorkerName, deviceConfig, parseDomain } from '../src/wrangler-config'

const input = {
  workerName: 'torq',
  databaseName: 'torq',
  databaseId: 'db-1',
  bucketName: 'torq-bundles',
}

test('the device Worker has the database, the bucket, its feedback and error limits and no Node compatibility, assets or service binding', () => {
  expect(deviceConfig(input)).toEqual({
    name: 'torq',
    main: 'worker.js',
    compatibility_date: '2026-11-01',
    d1_databases: [{ binding: 'DB', database_name: 'torq', database_id: 'db-1', migrations_dir: 'migrations' }],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: 'torq-bundles' }],
    ratelimits: [
      { name: 'FEEDBACK_INSTALL_LIMIT', namespace_id: '1002', simple: { limit: 5, period: 60 } },
      { name: 'FEEDBACK_IP_LIMIT', namespace_id: '1003', simple: { limit: 10, period: 60 } },
      { name: 'REPLIES_LIMIT', namespace_id: '1004', simple: { limit: 30, period: 60 } },
      { name: 'ERRORS_IP_LIMIT', namespace_id: '1005', simple: { limit: 20, period: 60 } },
    ],
  })
})

test('the console Worker shares the database and bucket, binds the device Worker and serves assets', () => {
  expect(consoleConfig(input)).toEqual({
    name: 'torq-console',
    main: 'console.js',
    compatibility_date: '2026-11-01',
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'torq', database_id: 'db-1' }],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: 'torq-bundles' }],
    services: [{ binding: 'DEVICE', service: 'torq' }],
    ratelimits: [{ name: 'AUTH_LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } }],
    triggers: { crons: ['*/15 * * * *'] },
    assets: {
      directory: 'assets',
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/v1/*'],
    },
  })
})

test('both Workers use the same database and bucket, and only the console asks for Node compatibility', () => {
  const device = deviceConfig(input) as Record<string, any>
  const console_ = consoleConfig(input) as Record<string, any>
  expect(console_.d1_databases[0].database_id).toBe(device.d1_databases[0].database_id)
  expect(console_.r2_buckets).toEqual(device.r2_buckets)
  expect(device.compatibility_date).toBe(console_.compatibility_date)
  expect(device).not.toHaveProperty('compatibility_flags')
  expect(console_.compatibility_flags).toEqual(['nodejs_compat'])
})

test('only the console Worker rate-limits sign-in, 30 a minute, in namespace 1001', () => {
  expect((consoleConfig(input) as { ratelimits: unknown }).ratelimits).toEqual([
    { name: 'AUTH_LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } },
  ])
  const device = (deviceConfig(input) as { ratelimits: { name: string }[] }).ratelimits
  expect(device.map((limit) => limit.name)).not.toContain('AUTH_LIMIT')
})

test('the five limits have their own namespace ids', () => {
  const all = [
    ...(consoleConfig(input) as { ratelimits: { namespace_id: string }[] }).ratelimits,
    ...(deviceConfig(input) as { ratelimits: { namespace_id: string }[] }).ratelimits,
  ]
  expect(all.map((limit) => limit.namespace_id)).toEqual(['1001', '1002', '1003', '1004', '1005'])
})

test('the console Worker is named after the device Worker', () => {
  expect(consoleWorkerName('my-app-ota')).toBe('my-app-ota-console')
  const custom = { ...input, workerName: 'my-app-ota' }
  expect((consoleConfig(custom) as { name: string }).name).toBe('my-app-ota-console')
  expect((consoleConfig(custom) as { services: unknown[] }).services).toEqual([
    { binding: 'DEVICE', service: 'my-app-ota' },
  ])
})

test('a custom domain adds one custom_domain route per Worker, and none without it', () => {
  expect(deviceConfig(input)).not.toHaveProperty('routes')
  expect(consoleConfig(input)).not.toHaveProperty('routes')
  const withDomain = { ...input, domain: 'torq.example.com' }
  expect((deviceConfig(withDomain) as { routes: unknown }).routes).toEqual([
    { pattern: 'torq.example.com', custom_domain: true },
  ])
  expect((consoleConfig(withDomain) as { routes: unknown }).routes).toEqual([
    { pattern: 'console.torq.example.com', custom_domain: true },
  ])
  expect(consoleDomain('torq.example.com')).toBe('console.torq.example.com')
})

test('neither config ever sets TORQ_DEV or carries a secret', () => {
  for (const config of [
    deviceConfig({ ...input, domain: 'torq.example.com' }),
    consoleConfig({ ...input, domain: 'torq.example.com' }),
  ]) {
    const text = JSON.stringify(config)
    expect(text).not.toContain('TORQ_DEV')
    expect(text).not.toContain('TORQ_ADMIN_TOKEN')
    expect(text).not.toContain('TORQ_AUTH_SECRET')
    expect(config).not.toHaveProperty('vars')
  }
})

test('parseDomain keeps a bare host name, lower-cased', () => {
  expect(parseDomain('torq.example.com')).toBe('torq.example.com')
  expect(parseDomain(' Torq.Example.COM ')).toBe('torq.example.com')
  expect(parseDomain('ota.my-app.co.uk')).toBe('ota.my-app.co.uk')
})

test('parseDomain refuses a URL, a path, a port, a wildcard and a bare word', () => {
  for (const bad of [
    'https://torq.example.com',
    'torq.example.com/path',
    'torq.example.com:8787',
    '*.example.com',
    'localhost',
    '-torq.example.com',
    'torq..example.com',
    'torq example.com',
    '',
  ]) {
    expect(() => parseDomain(bad)).toThrow(/--domain must be a host name/)
  }
})

test('only the console Worker has the checks cron, every 15 minutes', () => {
  expect(deviceConfig(input)).not.toHaveProperty('triggers')
  expect((consoleConfig(input) as { triggers: unknown }).triggers).toEqual({ crons: ['*/15 * * * *'] })
  expect(consoleConfig({ ...input, domain: 'torq.example.com' })).toHaveProperty('triggers')
})

test('moving mode adds TORQ_MOVING=1 to both Workers and nothing else', () => {
  const moving = { ...input, moving: true }
  expect((deviceConfig(moving) as { vars?: unknown }).vars).toEqual({ TORQ_MOVING: '1' })
  expect((consoleConfig(moving) as { vars?: unknown }).vars).toEqual({ TORQ_MOVING: '1' })
  const { vars: _device, ...deviceRest } = deviceConfig(moving) as Record<string, unknown>
  const { vars: _console, ...consoleRest } = consoleConfig(moving) as Record<string, unknown>
  expect(deviceRest).toEqual(deviceConfig(input) as Record<string, unknown>)
  expect(consoleRest).toEqual(consoleConfig(input) as Record<string, unknown>)
  // Without it, or with it false, no variable is written, so a redeploy removes the mode.
  expect('vars' in (deviceConfig(input) as object)).toBe(false)
  expect('vars' in (deviceConfig({ ...input, moving: false }) as object)).toBe(false)
  expect('vars' in (consoleConfig({ ...input, moving: false }) as object)).toBe(false)
})
