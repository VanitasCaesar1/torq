import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { createStaticFiles, headersFor, parseHeadersFile } from '../src/adapters/static-files'
import { tempDir } from './helpers'

const FALLBACK = { 'x-fallback': '1' }

async function site(files: Record<string, string>) {
  const root = tempDir()
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), content)
  }
  return { root, files: await createStaticFiles({ root, fallbackHeaders: FALLBACK }) }
}

const get = (files: { fetch(request: Request): Promise<Response> }, path: string, init: RequestInit = {}) =>
  files.fetch(new Request(`https://torq.test${path}`, init))

describe('parseHeadersFile', () => {
  const rules = parseHeadersFile(`
# a comment
/*
  X-Frame-Options: DENY
  Cache-Control: no-store
/assets/*
  Cache-Control: public, max-age=31536000
/users/:name/card
  X-Card: yes
`)

  test('applies * to any text and :name to one segment', () => {
    expect(headersFor(rules, '/index.html').get('x-frame-options')).toBe('DENY')
    expect(headersFor(rules, '/users/ada/card').get('x-card')).toBe('yes')
    expect(headersFor(rules, '/users/ada/b/card').has('x-card')).toBe(false)
  })

  test('joins a header that two rules name, as Cloudflare does', () => {
    expect(headersFor(rules, '/assets/app.js').get('cache-control')).toBe('no-store, public, max-age=31536000')
  })
})

describe('static files', () => {
  test('serves a file with its type, a validator and the _headers values', async () => {
    const { files } = await site({
      'index.html': '<h1>home</h1>',
      'app.js': 'console.log(1)',
      _headers: '/*\n  X-Frame-Options: DENY\n',
    })
    const response = await get(files, '/app.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('javascript')
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('content-length')).toBe('14')
    expect(await response.text()).toBe('console.log(1)')
  })

  test('answers a repeat request that sends the ETag with 304', async () => {
    const { files } = await site({ 'index.html': 'x' })
    const first = await get(files, '/index.html')
    const etag = first.headers.get('etag') as string
    const second = await get(files, '/index.html', { headers: { 'if-none-match': etag } })
    expect(second.status).toBe(304)
    expect(await second.text()).toBe('')
  })

  test('HEAD has the headers and no body', async () => {
    const { files } = await site({ 'index.html': 'hello' })
    const response = await get(files, '/', { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('5')
    expect(await response.text()).toBe('')
  })

  test('a path that is no file gets index.html, but a missing script stays a 404', async () => {
    const { files } = await site({ 'index.html': '<app>' })
    expect(await (await get(files, '/members/ada')).text()).toBe('<app>')
    expect(await (await get(files, '/missing.js')).status).toBe(404)
    // A navigation to a path with a dot still gets the app when the browser asks for HTML.
    const withDot = await get(files, '/releases/1.2', { headers: { accept: 'text/html' } })
    expect(await withDot.text()).toBe('<app>')
  })

  test('refuses other methods with Allow', async () => {
    const { files } = await site({ 'index.html': 'x' })
    const response = await get(files, '/', { method: 'POST' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
  })

  test('never serves _headers, _redirects or a dot file', async () => {
    const { files } = await site({
      'index.html': '<app>',
      _headers: '/*\n  X-A: 1\n',
      _redirects: '/a /b',
      '.env': 'SECRET=1',
    })
    for (const path of ['/_headers', '/_redirects', '/.env', '/%2eenv', '/.git/config']) {
      const response = await get(files, path, { headers: { accept: 'application/octet-stream' } })
      const body = await response.text()
      expect(body).not.toContain('SECRET')
      expect(body).not.toContain('X-A')
    }
    expect((await get(files, '/.env', { headers: { accept: 'text/plain' } })).status).toBe(404)
  })

  test('does not leave the folder through .., an encoded .. or a symlink', async () => {
    const { root, files } = await site({ 'index.html': '<app>' })
    const outside = tempDir()
    writeFileSync(join(outside, 'secret.txt'), 'outside the root')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/link.txt', '/%00']) {
      const response = await get(files, path, { headers: { accept: 'text/plain' } })
      expect(await response.text()).not.toContain('outside the root')
    }
    expect((await get(files, '/link.txt', { headers: { accept: 'text/plain' } })).status).toBe(404)
  })

  test('uses the fallback headers when the folder has no _headers file', async () => {
    const { files } = await site({ 'index.html': 'x' })
    expect((await get(files, '/index.html')).headers.get('x-fallback')).toBe('1')
    expect((await get(files, '/nothing.png')).headers.get('x-fallback')).toBe('1')
  })
})
