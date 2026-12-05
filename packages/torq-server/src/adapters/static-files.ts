// The console's files on Docker (dashboard.md, "Static files"): what Workers Static Assets does on Cloudflare. A file
// is served as it is, a path that is no file gets `index.html` (the console is a single-page app), and the headers in
// the console's `_headers` file go on every answer. Cloudflare reads that file itself; here this code does.
import { readFile, realpath, stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

interface Rule {
  pattern: RegExp
  headers: [string, string][]
}

/**
 * Parses Cloudflare's `_headers` format: an unindented line is a path (with `*` for any text and `:name` for one
 * segment), and the indented `Name: value` lines under it are that path's headers. A header named by two matching rules
 * gets both values, joined with a comma, as Cloudflare does.
 */
export function parseHeadersFile(text: string): Rule[] {
  const rules: Rule[] = []
  let current: Rule | null = null
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue
    if (!/^\s/.test(raw)) {
      const source = raw
        .trim()
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/:[A-Za-z]\w*/g, '[^/]+')
      current = { pattern: new RegExp(`^${source}$`), headers: [] }
      rules.push(current)
      continue
    }
    const colon = raw.indexOf(':')
    if (current && colon > 0) current.headers.push([raw.slice(0, colon).trim(), raw.slice(colon + 1).trim()])
  }
  return rules
}

export function headersFor(rules: Rule[], path: string): Headers {
  const headers = new Headers()
  for (const rule of rules) {
    if (!rule.pattern.test(path)) continue
    for (const [name, value] of rule.headers) headers.append(name, value)
  }
  return headers
}

const PRIVATE_FILES = new Set(['/_headers', '/_redirects'])

export interface StaticOptions {
  /** The folder with `index.html`. */
  root: string
  /** What to send when the folder has no `_headers` file. */
  fallbackHeaders: Record<string, string>
}

export interface StaticFiles {
  fetch(request: Request): Promise<Response>
}

export async function createStaticFiles(options: StaticOptions): Promise<StaticFiles> {
  const root = await realpath(options.root)
  let rules: Rule[]
  try {
    rules = parseHeadersFile(await readFile(resolve(root, '_headers'), 'utf8'))
  } catch {
    rules = [{ pattern: /^.*$/, headers: Object.entries(options.fallbackHeaders) }]
  }

  const notFound = (path: string) =>
    new Response('not found', {
      status: 404,
      headers: withHeaders(path, { 'content-type': 'text/plain; charset=utf-8' }),
    })

  function withHeaders(path: string, base: Record<string, string>): Headers {
    const headers = new Headers(base)
    for (const [name, value] of headersFor(rules, path)) headers.set(name, value)
    return headers
  }

  /** The file a request path names, if there is one under the root. A folder means its `index.html`. */
  async function find(path: string): Promise<string | null> {
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      return null
    }
    if (decoded.includes('\0') || decoded.includes('\\') || PRIVATE_FILES.has(decoded)) return null
    // No dot files, and no `..`: `new URL` has already folded the dot segments, and this catches an encoded one.
    if (decoded.split('/').some((segment) => segment.startsWith('.'))) return null
    let file = resolve(root, `.${decoded}`)
    try {
      file = await realpath(file)
      if (file !== root && !file.startsWith(root + sep)) return null
      const info = await stat(file)
      if (info.isDirectory()) file = resolve(file, 'index.html')
      return (await stat(file)).isFile() ? file : null
    } catch {
      return null
    }
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const path = url.pathname
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('method not allowed', { status: 405, headers: withHeaders(path, { allow: 'GET, HEAD' }) })
      }
      let file = await find(path)
      if (!file) {
        // The single-page fallback: a navigation (a path with no file extension, or a request that asks for HTML) gets
        // the app, which draws its own not-found screen. A missing script or image stays a 404.
        const last = path.split('/').pop() ?? ''
        const wantsHtml = request.headers.get('accept')?.includes('text/html') ?? false
        file = !last.includes('.') || wantsHtml ? await find('/index.html') : null
        if (!file) return notFound(path)
      }
      const info = await stat(file)
      const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`
      const headers = withHeaders(path, {
        'content-type': Bun.file(file).type,
        'cache-control': 'public, max-age=0, must-revalidate',
        etag,
      })
      if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      headers.set('content-length', String(info.size))
      return new Response(request.method === 'HEAD' ? null : Bun.file(file).stream(), { status: 200, headers })
    },
  }
}
