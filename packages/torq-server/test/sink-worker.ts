// @ts-nocheck
// An auxiliary Worker that receives every outbound `fetch` of the console project (its `outboundService`) and records it,
// so a test can read what Slack, Discord, a webhook or Resend would have been sent. A test reads and clears the record
// through the `SINK` service binding: `GET http://sink/requests`. Plain JavaScript, loaded by Miniflare as it is.
const requests = []

export default {
  async fetch(request) {
    const url = new URL(request.url)
    if (url.hostname === 'sink' && url.pathname === '/requests') {
      const taken = requests.splice(0, requests.length)
      return Response.json(taken)
    }
    requests.push({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
    })
    return new Response('ok')
  },
}
