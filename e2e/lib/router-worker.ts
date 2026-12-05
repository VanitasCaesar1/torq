// A test-only Worker that stands in for the one origin a custom domain gives a real deployment.
//
// `wrangler dev` serves only the first config of a multi-config run over HTTP. The e2e harness makes this Worker that
// first config, so one `http://127.0.0.1:<port>` reaches both the device Worker and the console Worker, the way the
// docs' `--domain` setup reaches them at two host names.
//
// It forwards `/v1/dash/*`, `/v1/auth/*` and every path outside `/v1/` to the console Worker, and everything else to
// the device Worker. A request with `x-torq-worker: console` goes to the console Worker whatever its path, so a test can
// reach the console's own `/v1/health`.

interface Service {
  fetch(request: Request): Promise<Response>
}

interface RouterEnv {
  DEVICE: Service
  CONSOLE: Service
}

function forConsole(request: Request): boolean {
  if (request.headers.get('x-torq-worker') === 'console') return true
  const path = new URL(request.url).pathname
  return path.startsWith('/v1/dash/') || path.startsWith('/v1/auth/') || !path.startsWith('/v1/')
}

export default {
  fetch(request: Request, env: RouterEnv): Promise<Response> {
    return (forConsole(request) ? env.CONSOLE : env.DEVICE).fetch(request)
  },
}
