import { describe, expect, mock, test } from 'bun:test'

// `updateRuntime` imports the native module, which needs the Nitro runtime. A stand-in loads instead.
await mock.module('../src/Torq.nitro', () => ({ Torq: {} }))
const { reloadNow } = await import('../src/updateRuntime')
const g = globalThis as any

describe('reloadNow', () => {
  test('is immediate: it asks the renderer to reload the runtime, with no health check', () => {
    const calls: string[] = []
    g.NitroModulesProxy = {
      getHybridClass: (key: string) => ({ reloadRuntime: () => calls.push(key) }),
    }
    try {
      reloadNow()
      reloadNow()
      expect(calls).toEqual(['renderer.Application', 'renderer.Application'])
    } finally {
      delete g.NitroModulesProxy
    }
  })
})
