// @ts-nocheck
// An auxiliary Worker for the console tests that stands in for a v4.1 device Worker: its /v1/health has no `schema`.
// Miniflare loads this file as it is, so it is plain JavaScript, with no type syntax. The `server_outdated` test calls
// `runChecks` with a copy of `env` whose `DEVICE` is a binding to it.
export default {
  fetch() {
    return Response.json({ ok: true, version: '0.4.1' })
  },
}
