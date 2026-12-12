// Generated from packages/torq-native-core/js/report.ts. Edit it there.
import type { ErrorSink } from './errors'

let sink: ErrorSink | null = null

/** `TorqProvider` installs this once capture is running in a Release build. */
export function setReportSink(next: ErrorSink | null): void {
  sink = next
}

/**
 * For the app's own error boundaries: counts the error like an uncaught one. Does nothing outside Release
 * builds and before `TorqProvider` has started capture.
 */
export function reportError(error: unknown): void {
  sink?.(error)
}
