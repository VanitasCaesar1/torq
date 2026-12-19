import { flushFeedback, sendFeedback, type FeedbackDeps, type FeedbackInput, type FeedbackResult } from './feedback'
import { Torq as native } from './Torq.nitro'

let firstRunWindow: () => Promise<void> = () => Promise.resolve()

/**
 * `updateRuntime` hands over its update store's wait here, once the core exists. It imports this module, so this one
 * cannot import it back.
 */
export function setFeedbackWait(wait: () => Promise<void>): void {
  firstRunWindow = wait
}

/** What feedback runs on in the app: the native module, the runtime's `fetch` and the health window's end. */
export function feedbackDeps(): FeedbackDeps {
  return { native, fetch: (url, init) => fetch(url, init), afterFirstRunWindow: () => firstRunWindow() }
}

/** `Torq.sendFeedback`: see `sendFeedback`. */
export function sendTorqFeedback(input: FeedbackInput): Promise<FeedbackResult> {
  return sendFeedback(feedbackDeps(), input)
}

/** At launch, after the update check: sends reports that were waiting. Never rejects. */
export function flushFeedbackAtLaunch(): Promise<unknown> {
  return flushFeedback(feedbackDeps())
}
