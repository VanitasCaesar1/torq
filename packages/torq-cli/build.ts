import { cp, mkdir, rm } from 'node:fs/promises'
import { buildExpoConfigLoader } from 'torq-rn-fingerprint/build-loader'

const pkg = (await Bun.file(new URL('./package.json', import.meta.url)).json()) as { version: string }

// The CLI copies both server Workers and the Docker entry, so the server must be built first.
for (const file of ['worker.js', 'console.js', 'bun.js']) {
  if (!(await Bun.file(`../torq-server/dist/${file}`).exists())) {
    console.error(`packages/torq-server/dist/${file} is missing. Run the torq-server build first.`)
    process.exit(1)
  }
}

await rm('dist/server', { recursive: true, force: true })

// bin.js carries torq-protocol and the React Native fingerprint, with `@expo/fingerprint` bundled, so the published CLI
// has no runtime dependencies. The library runs its config loader as `node ExpoConfigLoader.js` beside bin.js, which is
// built below. split-child.js and pin-child.js run in separate `bun` processes.
const result = await Bun.build({
  entrypoints: ['src/bin.ts', 'src/bundle/split-child.ts', 'src/bundle/pin-child.ts'],
  outdir: 'dist',
  naming: '[name].js',
  target: 'bun',
  format: 'esm',
  define: { __TORQ_CLI_VERSION__: JSON.stringify(pkg.version) },
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

await buildExpoConfigLoader('dist')

// The program of a sim host's image (docker/sim). The npm package's `files` leaves it out.
const host = await Bun.build({
  entrypoints: ['src/sim/host/main.ts'],
  outdir: 'dist',
  naming: 'sim-host.js',
  target: 'bun',
  format: 'esm',
  define: { __TORQ_CLI_VERSION__: JSON.stringify(pkg.version) },
})
if (!host.success) {
  for (const log of host.logs) console.error(log)
  process.exit(1)
}

// The live page that the gate serves, for the image too. Its files have other names in every build.
await rm('dist/sim-page', { recursive: true, force: true })
await cp('../torq-dashboard/dist-sim', 'dist/sim-page', { recursive: true })

// `torq notify workflows check` prints the path of this schema for editors.
await cp('../torq-protocol/src/workflow.schema.json', 'dist/workflow.schema.json')

await mkdir('dist/server', { recursive: true })
await cp('../torq-server/dist/worker.js', 'dist/server/worker.js')
await cp('../torq-server/dist/console.js', 'dist/server/console.js')
// `torq move` starts the Docker entry in its own process, on the database it builds.
await cp('../torq-server/dist/bun.js', 'dist/server/bun.js')
await cp('../torq-server/assets', 'dist/server/assets', { recursive: true })
await cp('../torq-server/migrations', 'dist/server/migrations', { recursive: true })

// `torq sim check` puts it on the sim to record the screen. Its licence is in THIRD_PARTY_NOTICES.md.
await cp('vendor/scrcpy-server-v5.1', 'dist/scrcpy-server-v5.1')

const bin = Bun.file('dist/bin.js')
const text = await bin.text()
if (!text.startsWith('#!')) await Bun.write('dist/bin.js', `#!/usr/bin/env bun\n${text}`)
await Bun.$`chmod +x dist/bin.js`
console.log(
  'built dist/bin.js, dist/split-child.js, dist/pin-child.js, dist/ExpoConfigLoader.js, dist/sim-host.js, dist/server/',
)
