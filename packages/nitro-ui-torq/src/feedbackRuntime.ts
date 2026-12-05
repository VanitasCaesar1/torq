import { flushFeedback, sendFeedback, type FeedbackDeps, type FeedbackInput, type FeedbackResult } from './feedback'
import { Torq as native } from './Torq.nitro'

/** What feedback runs on in the app: the native module and the runtime's `fetch`. */
export function feedbackDeps(): FeedbackDeps {
  return { native, fetch: (url, init) => fetch(url, init) }
}

/** `Torq.sendFeedback`: see `sendFeedback`. */
export function sendTorqFeedback(input: FeedbackInput): Promise<FeedbackResult> {
  return sendFeedback(feedbackDeps(), input)
}

/** At launch, after the update check: sends reports that were waiting. Never rejects. */
export function flushFeedbackAtLaunch(): Promise<unknown> {
  return flushFeedback(feedbackDeps())
}
