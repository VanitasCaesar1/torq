/// <reference path="./globals.d.ts" />
import { reload } from './reload'
import { reportError } from './report'

export { TorqProvider } from './TorqProvider'
export { useTorq, type TorqInfo } from './useTorq'

export const Torq = { reload, reportError }
