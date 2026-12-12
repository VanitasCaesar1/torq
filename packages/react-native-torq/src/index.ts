/// <reference path="./globals.d.ts" />
import { createTorqCore } from './core/core'
import { readInstallReport } from './core/installReport'
import type { InstallReport } from './core/types'
import { native } from './native'
import { createRuntime } from './runtime'

// Importing this module installs error capture and `__torqClient`, so import it first in `index.js`.
const runtime = createRuntime({
  native,
  errorUtils: globalThis.ErrorUtils,
  hermes: globalThis.HermesInternal,
  dev: __DEV__,
})
const core = createTorqCore(runtime)

export const TorqProvider = core.TorqProvider
export const useTorq = core.useTorq
export type { TorqProviderProps } from './core/provider'
export type { TorqInfo } from './core/useTorq'
export type { CheckResult, PendingUpdate, TorqStatus } from './core/updateStore'
export type { Announcement, InstallErrorCode, InstallReport } from './core/types'

/** `Torq.getLastInstallReport()`: what happened to the last update the server offered, or null. */
function getLastInstallReport(): InstallReport | null {
  return readInstallReport(native)
}

export const Torq = {
  reload: core.reload,
  reportError: core.reportError,
  checkForUpdate: core.checkForUpdate,
  applyUpdate: core.applyUpdate,
  getLastInstallReport,
}
