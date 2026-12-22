// The live page's own files (docs/designs/sim-host.md, "The live page"). They are read once, when the gate starts, so
// an address can only name a file that was there. The page and its files need no token: they hold nothing of a session.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { gzipSync } from 'node:zlib'

export interface Page {
  /** The page or one of its files, or null when the path is neither. */
  serve: (pathname: string, request: Request) => Response | null
}

const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}

const POLICY = [
  ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self' blob: data:"],
  ["media-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"],
]
  .flat()
  .join('; ')

interface Asset {
  type: string
  body: Uint8Array<ArrayBuffer>
  /** Null for what is packed already. */
  packed: Uint8Array<ArrayBuffer> | null
}

function asset(file: string, type: string): Asset {
  const body = new Uint8Array(readFileSync(file))
  return { type, body, packed: type.startsWith('font/') ? null : new Uint8Array(gzipSync(body, { level: 9 })) }
}

/** `folder` holds `index.html` and `assets/`. Null when this gate has no page: it was not built. */
export function openPage(folder: string): Page | null {
  const index = join(folder, 'index.html')
  if (!existsSync(index)) return null
  const html = asset(index, 'text/html; charset=utf-8')
  const assets = new Map<string, Asset>()
  for (const name of readdirSync(join(folder, 'assets'))) {
    const type = TYPES[extname(name)]
    if (type !== undefined) assets.set(`/assets/${name}`, asset(join(folder, 'assets', name), type))
  }
  return {
    serve(pathname, request) {
      const isPage = /^\/s\/[0-9a-z]{4}$/.test(pathname)
      const found = isPage ? html : assets.get(pathname)
      if (found === undefined) return null
      const packed = /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '') ? found.packed : null
      return new Response(packed ?? found.body, {
        headers: {
          'content-type': found.type,
          ...(packed === null ? {} : { 'content-encoding': 'gzip' }),
          vary: 'accept-encoding',
          // The names of the files hold a hash of what is in them. The page's own does not.
          'cache-control': isPage ? 'no-store' : 'public, max-age=31536000, immutable',
          'content-security-policy': POLICY,
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        },
      })
    },
  }
}
