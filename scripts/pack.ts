/**
 * Builds the three publishable packages and packs them into tarballs, without publishing.
 *
 *   bun scripts/pack.ts [--out <dir>] [--release]
 *
 * The tarballs are what `npm publish` should upload (see RELEASING.md): each package is staged
 * in a temporary folder first, with its `files` copied, the repository LICENSE added, and
 * `devDependencies`, `scripts` and the workspace-only `workspace:*` links removed. torq-protocol
 * is private and bundled into torq-cli's dist/bin.js, so nothing in a tarball depends on it.
 * `--release` also refuses a package.json or README.md that still has the OWNER placeholder in a URL.
 */
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ENGINE } from '../packages/torq-rn-fingerprint/src/options'

const REPO = resolve(import.meta.dir, '..')
const PACKAGES = ['packages/nitro-ui-torq', 'packages/react-native-torq', 'packages/torq-cli'] as const

/** Paths each tarball must contain, and path prefixes it must not. */
const MUST_HAVE: Record<string, string[]> = {
  'nitro-ui-torq': [
    'package/package.json',
    'package/LICENSE',
    'package/README.md',
    'package/nitro.json',
    'package/Package.swift',
    'package/src/index.ts',
    'package/src/Torq.nitro.ts',
    'package/ios/HybridTorq.swift',
    'package/android/src/main/java/com/margelo/nitro/torq/HybridTorq.kt',
    'package/nitrogen/generated/hybrid-classes.json',
    'package/nitrogen/generated/shared/javascript/Torq.cjs',
    'package/nitrogen/generated/android/Torq+autolinking.gradle',
    'package/nitrogen/generated/apple/TorqAutolinking.mm',
  ],
  'react-native-torq': [
    'package/package.json',
    'package/LICENSE',
    'package/README.md',
    'package/nitro.json',
    'package/src/index.ts',
    'package/src/specs/Torq.nitro.ts',
    'package/src/core/launch.ts',
    'package/android/src/main/res/values/torq_restart.xml',
    'package/scripts/torq-binary.mjs',
    'package/scripts/ExpoConfigLoader.js',
    'package/nitrogen/generated/shared/c++/HybridTorqSpec.hpp',
    'package/android/build.gradle',
    'package/android/torq-assets.gradle',
    'package/android/src/notifications/AndroidManifest.xml',
    'package/android/src/notifications/java/com/margelo/nitro/torq/reactnative/TorqMessagingService.kt',
    'package/android/src/notifications/proguard-rules.pro',
    'package/ios/loader/core/TorqNotifications.swift',
    'package/android/src/main/cpp/cpp-adapter.cpp',
    'package/android/src/main/java/com/margelo/nitro/torq/reactnative/ReactNativeTorqPackage.kt',
    'package/android/src/main/java/com/margelo/nitro/torq/reactnative/HybridTorq.kt',
    'package/nitrogen/generated/android/ReactNativeTorq+autolinking.gradle',
    'package/ReactNativeTorq.podspec',
    'package/ReactNativeTorqLoader.podspec',
    'package/ios/HybridTorq.swift',
    'package/ios/loader/core/TorqStore.swift',
    'package/nitrogen/generated/ios/ReactNativeTorq+autolinking.rb',
    'package/app.plugin.js',
    'package/plugin/build/withTorq.js',
  ],
  'torq-cli': [
    'package/package.json',
    'package/LICENSE',
    'package/THIRD_PARTY_NOTICES.md',
    'package/README.md',
    'package/dist/bin.js',
    'package/dist/split-child.js',
    'package/dist/pin-child.js',
    'package/dist/ExpoConfigLoader.js',
    'package/dist/scrcpy-server-v5.1',
    'package/dist/server/worker.js',
    'package/dist/server/console.js',
    'package/dist/server/assets/index.html',
    'package/dist/server/assets/_headers',
    'package/dist/server/migrations/0001_init.sql',
    'package/dist/server/migrations/0004_accounts.sql',
  ],
}
/**
 * What `bunx torq-cli` may make a user download: 0.6.2 was 1.33 MB, and the screen recorder of `torq sim check` may add
 * 2.5 MB (docs/designs/simulators.md, "Pull requests").
 */
const MAX_BYTES: Record<string, number> = { 'torq-cli': 3_830_000 }
const MUST_NOT_HAVE = [
  'package/test/',
  'package/tests/',
  'package/dist/types/',
  'package/node_modules/',
  'package/tsconfig.json',
  'package/build.ts',
]

const { values } = parseArgs({ options: { out: { type: 'string' }, release: { type: 'boolean' } } })
const out = resolve(values.out ?? join(REPO, 'dist/packs'))

async function sh(cmd: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'inherit' })
  const text = await new Response(proc.stdout).text()
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(' ')} failed in ${cwd}`)
  return text
}

// A copy of the shared device code that differs from torq-native-core would ship code nobody reviewed.
const synced = Bun.spawn(['bun', 'scripts/sync-core.ts', '--check'], {
  cwd: REPO,
  stdout: 'inherit',
  stderr: 'inherit',
})
if ((await synced.exited) !== 0) throw new Error('sync-core --check failed: run `bun run sync-core`')

console.log('building torq-server and torq-cli')
await sh(['bun', 'run', '--cwd', 'packages/torq-server', 'build'], REPO)
await sh(['bun', 'run', '--cwd', 'packages/torq-cli', 'build'], REPO)
// The identity-resource writer and the Expo config loader, built from torq-rn-fingerprint into the package's `scripts`.
console.log('building react-native-torq')
await sh(['bun', 'run', '--cwd', 'packages/react-native-torq', 'build'], REPO)

// Only this script's own tarballs are removed from --out (any version), never the folder itself.
await mkdir(out, { recursive: true })
for (const file of await readdir(out)) {
  if (/^(nitro-ui-torq|react-native-torq|torq-cli)-.+\.tgz$/.test(file)) await rm(join(out, file), { force: true })
}
const scratch = await mkdtemp(join(tmpdir(), 'torq-pack-'))

try {
  for (const dir of PACKAGES) {
    const source = join(REPO, dir)
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as Record<string, unknown>
    const name = manifest.name as string
    const files = manifest.files as string[]
    if (!Array.isArray(files) || files.length === 0) throw new Error(`${name}: package.json has no "files"`)

    const json = JSON.stringify(manifest)
    const readme = await readFile(join(source, 'README.md'), 'utf8')
    if (values.release && (json.includes('OWNER') || readme.includes('github.com/OWNER/'))) {
      throw new Error(`${name}: package.json or README.md still has the OWNER placeholder in a URL (see RELEASING.md)`)
    }

    if (name === 'react-native-torq') {
      // The device's `torq-binary.json` and the CLI's fingerprint must come from one engine, or every id differs.
      const engine = (manifest.torq as { fingerprintEngine?: string } | undefined)?.fingerprintEngine
      if (engine !== ENGINE)
        throw new Error(`${name}: torq.fingerprintEngine is ${engine}, torq-rn-fingerprint's is ${ENGINE}`)
    }

    const stage = join(scratch, name)
    await mkdir(stage, { recursive: true })
    for (const entry of files) {
      await mkdir(join(stage, entry, '..'), { recursive: true })
      await cp(join(source, entry), join(stage, entry), { recursive: true })
    }
    await cp(join(REPO, 'LICENSE'), join(stage, 'LICENSE'))
    await cp(join(source, 'README.md'), join(stage, 'README.md'))

    const { devDependencies: _dev, scripts: _scripts, ...published } = manifest
    await writeFile(join(stage, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)
    if (JSON.stringify(published).includes('workspace:'))
      throw new Error(`${name}: a workspace: dependency would reach consumers`)

    await sh(['npm', 'pack', '--pack-destination', out, '--ignore-scripts'], stage)
    const tarball = join(out, `${name}-${manifest.version}.tgz`)
    const listing = (await sh(['tar', '-tzf', tarball], REPO)).split('\n').filter(Boolean)
    const missing = MUST_HAVE[name].filter((path) => !listing.includes(path))
    const extra = listing.filter((path) => MUST_NOT_HAVE.some((bad) => path.startsWith(bad)))
    if (missing.length || extra.length)
      throw new Error(`${name}: tarball is missing ${JSON.stringify(missing)} or has unwanted ${JSON.stringify(extra)}`)
    const { size } = await stat(tarball)
    const limit = MAX_BYTES[name]
    if (limit !== undefined && size > limit)
      throw new Error(`${name}: the tarball is ${size} bytes, more than its limit of ${limit}`)
    console.log(`packed ${tarball} (${listing.length} files, ${(size / 1e6).toFixed(2)} MB)`)
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
