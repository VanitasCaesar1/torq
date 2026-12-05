import { Component, useEffect, type ReactNode } from 'react'
import { installErrorCapture } from './errors'
import { checkForUpdate, createHealthGate, type HealthGate } from './launch'
import { Torq as native } from './Torq.nitro'
import { nitroProxy } from './proxy'
import { reload } from './reload'
import { announcementStore } from './useTorqAnnouncements'
import { setReportSink } from './report'

let started = false
let checked = false
let gate: HealthGate | null = null

function isRelease(): boolean {
  return (globalThis as any).NitroModulesProxy?.buildType === 'release'
}

function frameworkId(): string {
  return globalThis.__nitroUIFramework?.id ?? ''
}

/** Once per JavaScript runtime: error capture, the health window and the update check. */
function start(): HealthGate {
  gate = createHealthGate({
    native,
    runningUpdateId: globalThis.__torqUpdateId,
    frameworkId: frameworkId(),
    reload,
    schedule: (callback, ms) => setTimeout(callback, ms),
  })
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
    void checkForUpdate({
      native,
      fetch: (url, init) => fetch(url, init),
      frameworkId: frameworkId(),
      hasHybridClass: (key) => nitroProxy().hasHybridClass(key),
      hasImage: (name) => nitroProxy().getHybridClass('renderer.ImageFactory').hasResource(name),
      onAnnouncements: () => announcementStore().refresh(),
    })
  }, [release])

  if (!release) return <>{children}</>
  return <ErrorCatcher onError={(error) => gate?.onError(error)}>{children}</ErrorCatcher>
}
