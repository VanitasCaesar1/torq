import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildExpoConfigLoader } from './src/build-loader'

const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist' } } })
const outdir = resolve(values.out as string)

// `torq-binary.json` names its writer. The pack step of react-native-torq builds the version in; until that package
// exists the version of this one stands in.
const own = (await Bun.file(new URL('./package.json', import.meta.url)).json()) as { version: string }
const sibling = new URL('../react-native-torq/package.json', import.meta.url)
const version = existsSync(sibling.pathname)
  ? ((await Bun.file(sibling).json()) as { version: string }).version
  : own.version

await mkdir(outdir, { recursive: true })
const result = await Bun.build({
  entrypoints: [join(import.meta.dir, 'src/binary-main.ts')],
  outdir,
  naming: 'torq-binary.mjs',
  target: 'node',
  format: 'esm',
  minify: true,
  define: { __TORQ_WRITER__: JSON.stringify(`react-native-torq@${version}`) },
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
await buildExpoConfigLoader(outdir)
console.log(`built ${join(values.out as string, 'torq-binary.mjs')} and ExpoConfigLoader.js`)
