/**
 * A pass-through in front of the server that counts each `GET /v1/bundles/<sha256>`. The native store downloads files
 * on its own connection, so this is how the harness sees how many downloads a release made, by object.
 *
 * It can also play a missing object: hashes set with `missing` get a 404 from the proxy, after being counted, so the
 * harness sees every attempt the store makes for them.
 *
 * It runs in its own process: the harness calls the native store synchronously and blocks its event loop while it
 * waits, so a proxy in the same process could not answer the store's downloads.
 */
const CONTROL = '/__counts'
const MISSING = '/__missing'

export class CountingProxy {
  private constructor(
    private readonly child: ReturnType<typeof Bun.spawn>,
    readonly url: string,
  ) {}

  /** Starts the proxy in a child process; resolves once it listens. */
  static async start(target: string): Promise<CountingProxy> {
    const child = Bun.spawn(['bun', import.meta.path, target], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error('the counting proxy ended before it listened')
      text += new TextDecoder().decode(value)
      const port = /listening (\d+)\n/.exec(text)?.[1]
      if (port) {
        reader.releaseLock()
        return new CountingProxy(child, `http://127.0.0.1:${port}`)
      }
    }
  }

  /** Every object downloaded since the last `reset`, as `hash -> count`. */
  async all(): Promise<Record<string, number>> {
    return (await (await fetch(`${this.url}${CONTROL}`)).json()) as Record<string, number>
  }

  /** How many times `sha256` was downloaded since the last `reset`. */
  async count(sha256: string): Promise<number> {
    return (await this.all())[sha256] ?? 0
  }

  /** Makes the proxy answer 404 for these objects (still counting each request); an empty list ends it. */
  async missing(hashes: string[]): Promise<void> {
    await fetch(`${this.url}${MISSING}`, { method: 'PUT', body: JSON.stringify(hashes) })
  }

  /** Clears the counts. The missing objects stay missing until `missing([])`. */
  async reset(): Promise<void> {
    await fetch(`${this.url}${CONTROL}`, { method: 'DELETE' })
  }

  stop(): void {
    this.child.kill()
  }
}

if (import.meta.main) {
  const target = process.argv[2] as string
  const counts = new Map<string, number>()
  let missing = new Set<string>()
  const listener = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === CONTROL) {
        if (request.method === 'DELETE') counts.clear()
        return Response.json(Object.fromEntries(counts))
      }
      if (url.pathname === MISSING) {
        missing = new Set((await request.json()) as string[])
        return new Response(null, { status: 204 })
      }
      const hash = request.method === 'GET' ? /^\/v1\/bundles\/([0-9a-f]{64})$/.exec(url.pathname)?.[1] : undefined
      if (hash) counts.set(hash, (counts.get(hash) ?? 0) + 1)
      if (hash && missing.has(hash)) return new Response('not found', { status: 404 })
      const headers = new Headers(request.headers)
      // Hop-by-hop headers belong to this connection, not the next one; Bun decodes the body itself.
      for (const name of ['host', 'connection', 'keep-alive', 'te', 'upgrade', 'proxy-connection', 'accept-encoding'])
        headers.delete(name)
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
      const upstream = await fetch(`${target}${url.pathname}${url.search}`, { method: request.method, headers, body })
      const reply = new Headers(upstream.headers)
      for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) reply.delete(name)
      return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: reply })
    },
  })
  console.log(`listening ${listener.port}`)
}
