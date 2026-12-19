import { CliError } from './errors'

/** The Workers runtime version both Workers run on. */
export const COMPATIBILITY_DATE = '2026-11-01'

export interface WranglerConfigInput {
  /** Names the device Worker. The console Worker is `<workerName>-console`. */
  workerName: string
  databaseName: string
  databaseId: string
  bucketName: string
  /** A custom domain for the device Worker. The console Worker gets `console.<domain>`. */
  domain?: string
  /** Moving mode (move-to-docker.md, MD5): adds the Worker variable `TORQ_MOVING=1`, which the Workers read at each request. */
  moving?: boolean
}

export function consoleWorkerName(workerName: string): string {
  return `${workerName}-console`
}

export function consoleDomain(domain: string): string {
  return `console.${domain}`
}

/** Accepts a bare host name such as `torq.example.com`, and refuses a URL, a path or a port. */
export function parseDomain(value: string): string {
  const domain = value.trim().toLowerCase()
  const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  if (!new RegExp(`^(${label}\\.)+[a-z]{2,63}$`).test(domain) || domain.length > 200) {
    throw new CliError(
      `--domain must be a host name such as torq.example.com, without https:// or a path (got "${value}")`,
    )
  }
  return domain
}

/**
 * 30 requests per 60 seconds per IP and route on `/v1/auth/*`. The namespace ids are fixed numbers: 1001 is this one,
 * and the device Worker's feedback limits take the next three.
 */
export const AUTH_LIMIT = { name: 'AUTH_LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } }

/**
 * The device Worker's limits on the feedback routes: 5 reports per 60 seconds per install id, 10 per 60 seconds per IP,
 * and 30 reads of replies per 60 seconds per IP. The per-day limits live in the database, not here.
 */
export const FEEDBACK_INSTALL_LIMIT = {
  name: 'FEEDBACK_INSTALL_LIMIT',
  namespace_id: '1002',
  simple: { limit: 5, period: 60 },
}
export const FEEDBACK_IP_LIMIT = { name: 'FEEDBACK_IP_LIMIT', namespace_id: '1003', simple: { limit: 10, period: 60 } }
export const REPLIES_LIMIT = { name: 'REPLIES_LIMIT', namespace_id: '1004', simple: { limit: 30, period: 60 } }
/** 20 launch requests that carry error frames per 60 seconds per IP (IPv6: per /64), error-reports.md "Limits". */
export const ERRORS_IP_LIMIT = { name: 'ERRORS_IP_LIMIT', namespace_id: '1005', simple: { limit: 20, period: 60 } }

/**
 * The checks' cron trigger: every 15 minutes, 96 runs a day, one of the account's five free cron triggers. Only the
 * console Worker has it: a launch must never wait for the checks.
 */
export const CHECKS_CRON = '*/15 * * * *'

function movingVars(moving: boolean | undefined): object {
  return moving === true ? { vars: { TORQ_MOVING: '1' } } : {}
}

function routes(domain: string | undefined, host: (domain: string) => string): object {
  return domain === undefined ? {} : { routes: [{ pattern: host(domain), custom_domain: true }] }
}

/**
 * The device Worker: the code every app launch runs. It serves the launch, bundle, admin and feedback routes, and its
 * `ratelimits` bindings limit the feedback routes and the launches that carry error frames.
 */
export function deviceConfig(input: WranglerConfigInput): Record<string, unknown> {
  return {
    name: input.workerName,
    main: 'worker.js',
    compatibility_date: COMPATIBILITY_DATE,
    d1_databases: [
      {
        binding: 'DB',
        database_name: input.databaseName,
        database_id: input.databaseId,
        migrations_dir: 'migrations',
      },
    ],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: input.bucketName }],
    ratelimits: [FEEDBACK_INSTALL_LIMIT, FEEDBACK_IP_LIMIT, REPLIES_LIMIT, ERRORS_IP_LIMIT],
    ...movingVars(input.moving),
    ...routes(input.domain, (domain) => domain),
  }
}

/**
 * The console Worker: the console's files, sign-in, API and checks. It shares the database and bucket, reaches the
 * device Worker through the `DEVICE` service binding (a Worker cannot fetch another Worker on its own zone by URL),
 * and always asks for Node compatibility, which the device Worker never does. Only `/v1/*` runs code first; every other
 * path is a file, or the single-page fallback. `AUTH_LIMIT` rate-limits `/v1/auth/*`, and the cron trigger runs the
 * background checks. It never sets `TORQ_DEV`: that variable is for local test servers.
 */
export function consoleConfig(input: WranglerConfigInput): Record<string, unknown> {
  return {
    name: consoleWorkerName(input.workerName),
    main: 'console.js',
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: input.databaseName, database_id: input.databaseId }],
    r2_buckets: [{ binding: 'BUNDLES', bucket_name: input.bucketName }],
    services: [{ binding: 'DEVICE', service: input.workerName }],
    ratelimits: [AUTH_LIMIT],
    triggers: { crons: [CHECKS_CRON] },
    assets: {
      directory: 'assets',
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/v1/*'],
    },
    ...movingVars(input.moving),
    ...routes(input.domain, consoleDomain),
  }
}
