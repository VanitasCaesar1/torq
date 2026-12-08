import { describe, expect, test } from 'bun:test'
import { createReload, reloadNow } from '../src/reload'
import { makeState } from './fakes'

const ref = (id: string) => ({ id, frameworkId: 'a'.repeat(64) })

function setup(options: {
  running?: string
  current?: { id: string; confirmed: boolean } | null
  gate?: boolean
  getState?: () => string
}) {
  const state = makeState({
    current: options.current ? { ...ref(options.current.id), ...options.current, attempts: 0 } : null,
  })
  const callbacks: Array<() => void> = []
  let reloads = 0
  const reload = createReload({
    getState: options.getState ?? (() => JSON.stringify(state)),
    runningUpdateId: options.running,
    getGate: () => (options.gate === false ? null : { whenHealthy: (callback) => callbacks.push(callback) }),
    reloadNow: () => reloads++,
  })
  return {
    reload,
    state,
    reloads: () => reloads,
    markHealthy: () => callbacks.splice(0).forEach((cb) => cb()),
    callbacks,
  }
}

describe('Torq.reload', () => {
  test('restarts at once on the embedded bundle', () => {
    const t = setup({})
    t.reload()
    expect(t.reloads()).toBe(1)
    expect(t.callbacks).toHaveLength(0)
  })

  test('restarts at once on an update that is confirmed', () => {
    const t = setup({ running: 'u1', current: { id: 'u1', confirmed: true } })
    t.reload()
    expect(t.reloads()).toBe(1)
  })

  test('on an update that is not confirmed, restarts only after the health mark', () => {
    const t = setup({ running: 'u1', current: { id: 'u1', confirmed: false } })
    t.reload()
    expect(t.reloads()).toBe(0)
    expect(t.callbacks).toHaveLength(1)
    t.markHealthy()
    expect(t.reloads()).toBe(1)
  })

  test('never restarts when the update fails its window: the gate calls nothing back', () => {
    const t = setup({ running: 'u1', current: { id: 'u1', confirmed: false } })
    t.reload()
    expect(t.reloads()).toBe(0)
  })

  test('a current that is not the running update restarts at once', () => {
    // The embedded bundle runs after a rollback, or `current` is an update this runtime did not start.
    const other = setup({ running: 'u1', current: { id: 'u2', confirmed: false } })
    other.reload()
    expect(other.reloads()).toBe(1)
    const none = setup({ running: 'u1', current: null })
    none.reload()
    expect(none.reloads()).toBe(1)
  })

  test('before the provider started there is no gate to wait for, so it restarts at once', () => {
    const t = setup({ running: 'u1', current: { id: 'u1', confirmed: false }, gate: false })
    t.reload()
    expect(t.reloads()).toBe(1)
  })

  test('a second call while one restart is scheduled does nothing', () => {
    const t = setup({ running: 'u1', current: { id: 'u1', confirmed: false } })
    t.reload()
    t.reload()
    expect(t.callbacks).toHaveLength(1)
    t.markHealthy()
    t.reload()
    expect(t.reloads()).toBe(1)
  })

  test('a second call after an immediate restart does nothing', () => {
    const t = setup({})
    t.reload()
    t.reload()
    expect(t.reloads()).toBe(1)
  })

  test('a getState that throws, or is not JSON, restarts at once', () => {
    for (const getState of [
      () => {
        throw new Error('native')
      },
      () => 'not json',
    ]) {
      const t = setup({ running: 'u1', current: { id: 'u1', confirmed: false }, getState })
      t.reload()
      expect(t.reloads()).toBe(1)
    }
  })

  test('a restart that throws can be tried again', () => {
    let calls = 0
    const reload = createReload({
      getState: () => JSON.stringify(makeState()),
      runningUpdateId: undefined,
      getGate: () => null,
      reloadNow: () => {
        if (calls++ === 0) throw new Error('no runtime')
      },
    })
    expect(reload).toThrow()
    reload()
    expect(calls).toBe(2)
  })
})

describe('reloadNow', () => {
  test('is immediate: it asks the renderer to reload the runtime, with no health check', () => {
    const calls: string[] = []
    ;(globalThis as any).NitroModulesProxy = {
      getHybridClass: (key: string) => ({ reloadRuntime: () => calls.push(key) }),
    }
    try {
      reloadNow()
      reloadNow()
      expect(calls).toEqual(['renderer.Application', 'renderer.Application'])
    } finally {
      delete (globalThis as any).NitroModulesProxy
    }
  })
})
