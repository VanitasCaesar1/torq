import { Component, useEffect, type ReactNode } from 'react'
import { installErrorCapture } from './errors'
import { createHealthGate, type HealthGate } from './launch'
import { Torq as native } from './Torq.nitro'
import { reloadNow } from './reload'
import { flushFeedbackAtLaunch } from './feedbackRuntime'
import { frameworkId, isRelease, updateStore } from './updateRuntime'
import { feedbackRepliesStore } from './useTorqFeedbackReplies'
import { setReportSink } from './report'

/** After the update check: reports that were waiting go out, and replies to open reports are read. Apart from updates. */
async function feedbackAtLaunch(): Promise<void> {
  try {
    await flushFeedbackAtLaunch()
    await feedbackRepliesStore().refreshDue()
  } catch {
    // Feedback is optional.
  }
}

let started = false
let checked = false
let gate: HealthGate | null = null

/** Once per JavaScript runtime: error capture, the health window and the update check. */
function start(): HealthGate {
  gate = createHealthGate({
    native,
    runningUpdateId: globalThis.__torqUpdateId,
    frameworkId: frameworkId(),
    // The gate restarts at once: it knows the running update just failed. App code goes through `Torq.reload()`.
    reload: reloadNow,
    schedule: (callback, ms) => setTimeout(callback, ms),
  })
  updateStore().setStarted(gate)
  installErrorCapture((error) => gate?.onError(error))
  setReportSink((error) => gate?.onError(error))
  return gate
}

class ErrorCatcher extends Component<{ children: ReactNode; onError: (error: unknown) => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    this.props.onError(error)
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

export function TorqProvider({ children }: { children: ReactNode }) {
  const release = isRelease()
  if (release && !started) {
    started = true
    start()
  }

  useEffect(() => {
    // Once per JavaScript runtime, even if the provider mounts again.
    if (!release || gate === null || checked) return
    checked = true
    gate.onCommit()
    void updateStore().check().then(feedbackAtLaunch)
  }, [release])

  if (!release) return <>{children}</>
  return <ErrorCatcher onError={(error) => gate?.onError(error)}>{children}</ErrorCatcher>
}
