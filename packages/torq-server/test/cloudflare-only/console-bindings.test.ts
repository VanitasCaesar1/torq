// What only the Workers runtime provides: a service binding, a cron trigger and the outbound hook the tests record
// through. On Bun the image has no `DEVICE` binding, runs the checks from a timer, and the tests replace the global
// `fetch` (see `target.bun.ts`).
import { describe, expect, it } from 'vitest'
import worker from '../../src/console'
import { env } from '../target'

describe('the console Worker on Cloudflare', () => {
  it('reaches the device Worker through the DEVICE binding', async () => {
    const response = await env.DEVICE.fetch('https://device/v1/health')
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true)
  })

  it('has a cron trigger only on the console Worker', () => {
    expect(typeof worker.scheduled).toBe('function')
  })

  it('answers the outbound fetch of a Worker through the sink Worker', async () => {
    const sent = await fetch('https://hooks.example/test', { method: 'POST', body: '{"hello":"sink"}' })
    expect(await sent.text()).toBe('ok')
    const recorded = (await (await env.SINK.fetch('http://sink/requests')).json()) as {
      url: string
      method: string
      body: string
    }[]
    expect(recorded).toEqual([
      expect.objectContaining({ url: 'https://hooks.example/test', method: 'POST', body: '{"hello":"sink"}' }),
    ])
    expect(await (await env.SINK.fetch('http://sink/requests')).json()).toEqual([])
  })
})
