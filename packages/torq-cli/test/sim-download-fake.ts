// A download host on this machine in place of dl.google.com, with small zips in place of the packages, and the pins that
// match them. No test downloads anything from Google.
import { PINS, type Package, type Pins } from '../src/sim/sdk/pins'
import { zipOf } from './fixtures/artifacts/make-fixtures'

export const LICENCE = 'Terms and Conditions\n\n1. You agree to "these" terms & no others.'

const LICENCE_XML = `<?xml version='1.0' encoding='utf-8'?>
<sdk:sdk-repository>
  <license id="android-sdk-preview-license" type="text">Not this one.</license>
  <license id="android-sdk-license" type="text">Terms and Conditions

1. You agree to &quot;these&quot; terms &amp; no others.
</license>
</sdk:sdk-repository>`

const digest = (kind: 'sha1' | 'sha256', bytes: Uint8Array): string =>
  new Bun.CryptoHasher(kind).update(bytes).digest('hex')

export interface Host {
  url: string
  pins: Pins
  /** The paths asked for, in order. */
  requests: string[]
  /** What the host serves at a path. A function answers instead of bytes. */
  files: Map<string, Uint8Array | (() => Response)>
  stop(): void
}

/** The pin of `pin` for these bytes on the host. */
export function pinOf<P extends Package>(host: string, pin: P, path: string, bytes: Uint8Array): P {
  return {
    ...pin,
    url: `${host}${path}`,
    size: bytes.length,
    sha1: digest('sha1', bytes),
    sha256: digest('sha256', bytes),
  }
}

export function startHost(): Host {
  const requests: string[] = []
  const files = new Map<string, Uint8Array | (() => Response)>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const path = new URL(request.url).pathname
      requests.push(path)
      const file = files.get(path)
      if (file === undefined) return new Response('not here', { status: 404 })
      return typeof file === 'function' ? file() : new Response(file)
    },
  })
  const url = `http://127.0.0.1:${server.port}`
  const serve = <P extends Package>(pin: P, path: string, name: string): P => {
    const bytes = zipOf([{ name: `${pin.root}/${name}`, data: `${pin.title}\n` }])
    files.set(path, bytes)
    return pinOf(url, pin, path, bytes)
  }
  files.set('/repository.xml', new TextEncoder().encode(LICENCE_XML))
  const pins: Pins = {
    emulator: serve(PINS.emulator, '/emulator.zip', 'emulator'),
    platformTools: serve(PINS.platformTools, '/tools.zip', 'adb'),
    images: {
      google_apis: serve(PINS.images.google_apis, '/google_apis.zip', 'system.img'),
      plain: serve(PINS.images.plain, '/plain.zip', 'system.img'),
    },
    licence: { url: `${url}/repository.xml`, id: PINS.licence.id },
  }
  return { url, pins, requests, files, stop: () => void server.stop(true) }
}
