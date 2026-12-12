// Builds `scripts/torq-binary.mjs` and `scripts/ExpoConfigLoader.js` from `torq-rn-fingerprint`. The native build
// steps run them (design: react-native.md, section 2).
import { resolve } from 'node:path'

const proc = Bun.spawn(['bun', resolve(import.meta.dir, '../torq-rn-fingerprint/build.ts'), '--out', 'scripts'], {
  cwd: import.meta.dir,
  stdout: 'inherit',
  stderr: 'inherit',
})
process.exit(await proc.exited)
