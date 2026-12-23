// The shapes of `torq sim check` (docs/designs/simulators.md, "Results" and "Evidence").
import type { CollectedAssets } from '../assets/collect'

export type SimResultName =
  'healthy' | 'rolled_back' | 'refused' | 'broken_before_update' | 'needs_store_build' | 'inconclusive'

export type SimExitCode = 0 | 2 | 3 | 4 | 5 | 10

export interface SimExtra {
  name: string
  passed: boolean
  detail: string | null
}

/** What `--json` prints and `result.json` holds. `v` grows when a field changes its meaning. */
export interface SimResult {
  v: 1
  id: string
  appId: string
  result: SimResultName
  exitCode: SimExitCode
  /** Torq's failure reason, or the cause of an inconclusive result. Null when healthy. */
  reason: string | null
  /** One plain sentence. */
  explanation: string
  /** Whether the native code is the store build's: `unknown` when `--build` was not given. */
  nativeCode: 'same' | 'changed' | 'unknown'
  /** One, and up to three when one run was not enough to go by. Empty when no sim was started. */
  attempts: { result: SimResultName; reason: string | null }[]
  update: {
    commit: string | null
    dirty: boolean
    codeSha256: string
    assetsSha256: string | null
    frameworkId: string
  }
  build: {
    commit: string | null
    codeSha256: string
    frameworkId: string
    abi: string
    apkSha256: string
    versionName: string
    versionCode: number
  }
  sim: { kind: 'emulator' | 'phone'; api: number; abi: string; image: string | null; emulator: string | null } | null
  timings: {
    bootMs: number | null
    firstContactMs: number | null
    downloadMs: number | null
    healthyMs: number | null
  }
  steps: { at: number; what: string; detail: string | null }[]
  extras: SimExtra[]
  /** `exitCode` is null while the command runs, so the result it reads is not yet one that says "go on". */
  then: { command: string; exitCode: number | null } | null
  files: string[]
  session: { host: string; id: string; watchUrl: string | null } | null
  startedAt: string
  finishedAt: string
}

/** The update under test, built and signed for one sim build before the sim starts. */
export interface SignedPackage {
  platform: 'android'
  releaseId: string
  /** The manifest's canonical text. */
  manifest: string
  signature: string
  bytecode: Uint8Array<ArrayBuffer>
  bundleSha256: string
  assets: CollectedAssets | null
  frameworkId: string
  codeSha256: string
  assetsSha256: string | null
  /** For the places an error names, gzip bytes. It stays on this machine. */
  sourceMap?: Uint8Array<ArrayBuffer>
}

/** What `--json` prints when the check itself failed. */
export interface SimError {
  v: 1
  error: { message: string }
}

const EXIT_CODES: Record<SimResultName, SimExitCode> = {
  healthy: 0,
  rolled_back: 2,
  refused: 2,
  inconclusive: 3,
  broken_before_update: 4,
  needs_store_build: 10,
}

/** Only 0 means "go on". A healthy update with a failed extra or `--then` is 5; a usage or tool error is 1. */
export function exitCodeOf(
  result: SimResultName,
  extras: SimExtra[] = [],
  then: SimResult['then'] = null,
): SimExitCode {
  if (result !== 'healthy') return EXIT_CODES[result]
  return extras.some((extra) => !extra.passed) || (then !== null && then.exitCode !== 0) ? 5 : 0
}
