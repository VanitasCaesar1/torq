// The live page's files, as the gate serves them (docs/designs/sim-host.md, "The live page").
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testGate, type TestGate } from './host-gate-fake'

let gate: TestGate
let folder: string

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'torq-page-'))
  const page = join(folder, 'page')
  mkdirSync(join(page, 'assets'), { recursive: true })
  writeFileSync(join(folder, 'secret.js'), 'a file beside the page')
  writeFileSync(join(page, 'index.html'), '<!doctype html><title>Sim</title>')
  writeFileSync(join(page, 'assets/index-1a2b.js'), 'console.log("the page")')
  writeFileSync(join(page, 'assets/index-1a2b.js.map'), '{}')
  gate = await testGate({ gate: { pageDir: page } })
})
afterEach(async () => {
  await gate.stop()
  rmSync(folder, { recursive: true })
})

test('the page and its files need no token, and run only what is the gate’s own', async () => {
  const page = await gate.call('/s/7f3k')
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('<title>Sim</title>')
  expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
  expect(page.headers.get('cache-control')).toBe('no-store')
  expect(page.headers.get('referrer-policy')).toBe('no-referrer')
  expect(page.headers.get('x-content-type-options')).toBe('nosniff')
  const policy = page.headers.get('content-security-policy') as string
  expect(policy).toStartWith("default-src 'none'; script-src 'self'; style-src 'self';")
  expect(policy).toContain("frame-ancestors 'none'")
  expect(policy).not.toContain('unsafe')

  const script = await gate.call('/assets/index-1a2b.js')
  expect(await script.text()).toBe('console.log("the page")')
  expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect(script.headers.get('content-encoding')).toBe('gzip')
  expect(script.headers.get('cache-control')).toContain('immutable')
  const plain = await gate.call('/assets/index-1a2b.js', null, { headers: { 'accept-encoding': 'identity' } })
  expect(plain.headers.get('content-encoding')).toBeNull()
  expect(await plain.text()).toBe('console.log("the page")')
})

test('nothing else is a file of the page', async () => {
  for (const path of [
    ...['/', '/index.html', '/s/', '/s/7f3k/', '/s/7F3K', '/assets/', '/assets/index-1a2b.js.map', '/assets/none.js'],
    ...['/assets/../../secret.js', '/assets/..%2f..%2fsecret.js', '/assets/%2e%2e/index.html'],
  ])
    expect((await gate.call(path)).status, path).toBe(401)
  expect((await gate.call('/s/7f3k', null, { method: 'POST' })).status).toBe(401)
  // A page under another name could be one that somebody else made.
  expect((await gate.call('/s/7f3k', null, { headers: { host: 'evil.example' } })).status).toBe(421)
})

test('a gate without a page says so once, and does the rest', async () => {
  const without = await testGate()
  try {
    expect(without.logs.filter((line) => line.includes('no live page'))).toHaveLength(1)
    expect((await without.call('/s/7f3k')).status).toBe(401)
    expect((await without.call('/v1/health')).status).toBe(200)
  } finally {
    await without.stop()
  }
})
