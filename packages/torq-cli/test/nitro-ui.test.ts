// Runs only when NITRO_UI_EXAMPLE points at a NitroUI app (read only; outputs go to a temp directory).
// Builds for Android and iOS with Torq's pipeline and checks that the framework id is the one
// NitroUI's own `bundleStaticFramework` bakes into its bytecode for the same app and working directory.
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBundle, buildCwd, realBuildDeps } from '../src/bundle/build'
import { HERMESC_FLAGS } from '../src/bundle/hermes'
import { findPackageDir } from '../src/bundle/resolve'
import { readAppJson } from '../src/config'

const example = process.env.NITRO_UI_EXAMPLE

/** Offset of the first differing byte, or the shorter length when one is a prefix of the other; -1 when equal. */
export function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i
  return a.length === b.length ? -1 : n
}

test('firstDifference names the first differing offset', () => {
  expect(firstDifference(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(-1)
  expect(firstDifference(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3]))).toBe(1)
  expect(firstDifference(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(2)
})

// The tiny scaffold app compiles to the same bytes with or without -O, so the byte comparison below cannot
// catch that drift. Compare the flag list with NitroUI's own source instead.
test.skipIf(!example)("hermesc flags match NitroUI's compilerFlags", async () => {
  const root = await realpath(example as string)
  const cliDir = findPackageDir('nitro-ui-cli', root)
  const bundlerDir = cliDir && findPackageDir('nitro-ui-bundler', cliDir)
  if (!bundlerDir) throw new Error('NitroUI is not installed in NITRO_UI_EXAMPLE')
  const source = await Bun.file(join(bundlerDir, 'src/release.ts')).text()
  const match = /compilerFlags\s*=\s*\[([^\]]*)\]/.exec(source)
  if (!match) throw new Error("compilerFlags not found in NitroUI's src/release.ts")
  const theirs = [...(match[1] as string).matchAll(/'([^']+)'/g)].map((m) => m[1])
  expect([...HERMESC_FLAGS].filter((f) => f !== '-emit-binary') as string[]).toEqual(theirs as string[])
})

test.skipIf(!example)(
  "framework id matches NitroUI's own bundleStaticFramework",
  async () => {
    const root = await realpath(example as string)
    const app = await readAppJson(root)
    const cliDir = findPackageDir('nitro-ui-cli', root)
    const bundlerDir = cliDir && findPackageDir('nitro-ui-bundler', cliDir)
    const hermesDir = bundlerDir && findPackageDir('nitro-hermes', bundlerDir)
    if (!cliDir || !bundlerDir || !hermesDir) throw new Error('NitroUI is not installed in NITRO_UI_EXAMPLE')
    const nitro = { cliDir, bundlerDir, hermesDir, cliVersion: 'unchecked' }

    const work = await mkdtemp(join(tmpdir(), 'torq-real-'))
    try {
      const reference = join(work, 'reference.ts')
      await Bun.write(
        reference,
        `import { join } from "node:path";
       const { bundleStaticFramework } = await import(join(process.argv[2], "src/release.ts"));
       const [, , , entry, out, platform, compiler] = process.argv;
       await bundleStaticFramework(entry, join(out, "main.hbc"), join(out, "framework.c"), join(out, "assets"), platform, compiler === "true");`,
      )
      for (const platform of ['android', 'ios'] as const) {
        const out = join(work, platform)
        const cwd = buildCwd(root, app, platform)
        const ours = await buildBundle(
          { root, app, platform, nitro, releaseId: '00000000-0000-7000-8000-000000000000' },
          realBuildDeps,
        )
        const child = Bun.spawn(
          [process.execPath, reference, bundlerDir, join(root, app.entry), out, platform, String(app.reactCompiler)],
          { cwd, stdout: 'pipe', stderr: 'pipe' },
        )
        const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited])
        expect(exit, stderr).toBe(0)
        const hbc = (await readFile(join(out, 'main.hbc'))).toString('latin1')
        expect(hbc.includes(ours.frameworkId)).toBe(true)

        // Byte parity (design Phase 3 item 22): without the __torqUpdateId line, Torq's compile is
        // byte-identical to NitroUI's own output, so the hermesc flags have not drifted.
        const bare = await buildBundle(
          { root, app, platform, nitro, releaseId: '00000000-0000-7000-8000-000000000000', banner: false },
          realBuildDeps,
        )
        const referenceBytes = new Uint8Array(await readFile(join(out, 'main.hbc')))
        const offset = firstDifference(bare.bytecode, referenceBytes)
        expect(
          offset,
          `${platform}: Torq's main.hbc (${bare.bytecode.length} bytes) differs from NitroUI's (${referenceBytes.length} bytes) at first differing offset ${offset}`,
        ).toBe(-1)
        // The banner is the only difference in what Torq publishes.
        expect(ours.bytecode.byteLength).toBeGreaterThan(bare.bytecode.byteLength)
        expect(ours.bytecode.byteLength).toBeGreaterThan(8)
        expect(Buffer.from(ours.bytecode.subarray(0, 8)).toString('hex')).toBe('c61fbc03c103191f')
      }
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  },
  600_000,
)
