// Builds what the native build steps and Expo run: `scripts/torq-binary.mjs` and `scripts/ExpoConfigLoader.js` from
// `torq-rn-fingerprint` (design: react-native.md, section 2), and the Expo config plugin `plugin/build/withTorq.js`.
// The plugin bundles the CLI's `native-blocks.ts`, so it prints what `torq deploy` prints; only
// `expo/config-plugins` stays external, and Expo provides it. The package has no `"type": "module"`, so Node reads
// `app.plugin.js` and `plugin/build/withTorq.js` as CommonJS, which is how Expo loads a plugin.
import { join, resolve } from 'node:path'

const proc = Bun.spawn(['bun', resolve(import.meta.dir, '../torq-rn-fingerprint/build.ts'), '--out', 'scripts'], {
  cwd: import.meta.dir,
  stdout: 'inherit',
  stderr: 'inherit',
})
const code = await proc.exited
if (code !== 0) process.exit(code)

const outdir = join(import.meta.dir, 'plugin/build')
const result = await Bun.build({
  entrypoints: [join(import.meta.dir, 'plugin/src/withTorq.ts')],
  outdir,
  naming: 'withTorq.js',
  target: 'node',
  format: 'cjs',
  external: ['expo/config-plugins'],
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
console.log('built plugin/build/withTorq.js')
