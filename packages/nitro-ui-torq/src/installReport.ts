// Generated from packages/torq-native-core/js/installReport.ts. Edit it there.
import type { InstallErrorCode, InstallReport, TorqLaunchNative, TorqState } from './types'

type Install = InstallReport['install']
type Step = 'download' | 'verify' | 'stage'

/** What an install's ending says, before JavaScript adds the time. */
export interface InstallEnding {
  releaseId: string | null
  label: number | null
  install: Install
}

/** The reasons native `stageUpdate` gives that are also the codes the device sends to the server. */
const VERIFY_CODES: readonly InstallErrorCode[] = [
  'invalid',
  'incompatible',
  'signature',
  'hash',
  'bytecode',
  'failed_before',
]

export function failedInstall(step: Step, code: InstallErrorCode): Install {
  return { outcome: 'failed', step, code }
}

/** Native `stageUpdate`'s reason (not the empty string) as the step and code of a report. */
export function installForStageReason(reason: string): Install {
  if (reason === 'write_failed') return failedInstall('stage', 'storage')
  const code = VERIFY_CODES.find((known) => known === reason)
  // `threw` is `stage()` in launch.ts catching a throw. A reason nobody knows is not a verification result.
  return code === undefined ? failedInstall('stage', 'unknown') : failedInstall('verify', code)
}

/** A throw that left the offer path, from the step that was running. Only the download turns into `network`. */
export function installForThrow(step: Step, networkFailure: boolean): Install {
  return failedInstall(step, step === 'download' && networkFailure ? 'network' : 'unknown')
}

/** Whether the native half can keep the report. A binary built before this SDK has neither method. */
function hasInstallReport(native: TorqLaunchNative): boolean {
  try {
    return typeof native.setInstallReport === 'function' && typeof native.getInstallReport === 'function'
  } catch {
    return false
  }
}

// On a binary without the native methods the report lives here, for this runtime only.
let memory: string | null = null

/** Forgets the in-memory report. For tests: a real runtime starts empty. */
export function resetInstallReportMemory(): void {
  memory = null
}

/**
 * Keeps the report of an install that ended. It never throws: a report that cannot be kept must not change what the
 * update check does. `launch` is not stored; it is read from the device's state when the report is read.
 */
export function writeInstallReport(native: TorqLaunchNative, ending: InstallEnding, at: number): void {
  try {
    const text = JSON.stringify({ ...ending, at, launch: null } satisfies InstallReport)
    if (hasInstallReport(native)) native.setInstallReport!(text)
    else memory = text
  } catch {
    // The report is optional.
  }
}

function isInstall(value: any): value is Install {
  if (typeof value !== 'object' || value === null) return false
  if (value.outcome === 'staged') return true
  return (
    value.outcome === 'failed' && ['download', 'verify', 'stage'].includes(value.step) && typeof value.code === 'string'
  )
}

/** The report as stored, or null when there is none or the text is not a report. */
function parse(text: string | null | undefined): InstallReport | null {
  if (text === null || text === undefined || text === '') return null
  try {
    const value = JSON.parse(text)
    if (typeof value !== 'object' || value === null) return null
    const { releaseId, label, at, install } = value
    if ((releaseId !== null && typeof releaseId !== 'string') || typeof at !== 'number' || !isInstall(install))
      return null
    return { releaseId, label: typeof label === 'number' ? label : null, at, install, launch: null }
  } catch {
    return null
  }
}

/** Healthy when the release is the confirmed current one, failed when its id is in `failed`, else not known. */
function launchOf(native: TorqLaunchNative, report: InstallReport): InstallReport['launch'] {
  if (report.install.outcome !== 'staged' || report.releaseId === null) return null
  try {
    const state = JSON.parse(native.getState()) as TorqState
    if (state.current?.id === report.releaseId && state.current.confirmed) return { outcome: 'healthy' }
    if (state.failed.includes(report.releaseId)) return { outcome: 'failed' }
  } catch {
    // Not known.
  }
  return null
}

/** `Torq.getLastInstallReport()`. Never throws. */
export function readInstallReport(native: TorqLaunchNative): InstallReport | null {
  try {
    if (!hasInstallReport(native)) {
      // Staged in this runtime, so it has not run: `launch` stays null.
      return parse(memory)
    }
    const report = parse(native.getInstallReport!())
    return report === null ? null : { ...report, launch: launchOf(native, report) }
  } catch {
    return null
  }
}
