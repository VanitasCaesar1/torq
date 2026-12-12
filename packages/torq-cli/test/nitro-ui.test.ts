// Runs only when NITRO_UI_EXAMPLE points at a NitroUI app (read only; outputs go to a temp directory).
// Builds for Android and iOS with Torq's pipeline and checks that the framework id is the one
// NitroUI's own `bundleStaticFramework` bakes into its bytecode for the same app and working directory.
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBundle, buildCwd, realBuildDeps } from '../src/bundle/build'
import { firstDifference } from '../src/bundle/compare'
import { HERMESC_FLAGS } from '../src/bundle/hermes'
import { findPackageDir } from '../src/bundle/resolve'
import { readAppJson } from '../src/config'
import { proveArtifact } from '../src/commands/binaries'

const example = process.env.NITRO_UI_EXAMPLE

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

        // `torq binaries register` proves a build the same way: an .app holding NitroUI's own main.hbc proves the
        // framework id that `buildBundle` gives. (The .app is iOS's; Android is covered by `smoke:pack`.)
        if (platform === 'ios') {
          const appFolder = join(work, 'Proof.app')
          await mkdir(appFolder, { recursive: true })
          await writeFile(join(appFolder, 'main.hbc'), referenceBytes)
          await writeFile(
            join(appFolder, 'Info.plist'),
            `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.torq.test</string>
<key>CFBundleShortVersionString</key><string>9.0.0</string>
<key>CFBundleVersion</key><string>90</string>
<key>Torq</key><dict>
<key>Server</key><string>https://torq.example.com</string>
<key>AppId</key><string>torq-proof-app</string>
<key>Channel</key><string>production</string>
</dict></dict></plist>`,
          )
          const proof = await proveArtifact(
            { root, artifact: appFolder, appId: 'torq-proof-app', nitro },
            realBuildDeps,
          )
          expect(proof.frameworkId).toBe(ours.frameworkId)
          expect(proof.info.binaryVersion).toBe('9.0.0/90')
        }
      }
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  },
  600_000,
)
