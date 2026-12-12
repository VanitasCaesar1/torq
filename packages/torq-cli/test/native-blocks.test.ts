import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rnCheckPhaseScript, rnMainApplicationEdit, rnSceneDelegateEdit } from '../src/native-blocks'

function run(env: Record<string, string>) {
  const proc = Bun.spawnSync(['sh', '-c', rnCheckPhaseScript()], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: proc.exitCode, out: proc.stdout.toString() }
}

test('the check phase passes a Debug build, and a product with the file in either place', () => {
  const product = mkdtempSync(join(tmpdir(), 'torq-check-'))
  try {
    const base = {
      TARGET_BUILD_DIR: product,
      UNLOCALIZED_RESOURCES_FOLDER_PATH: 'App.app',
      FRAMEWORKS_FOLDER_PATH: 'App.app/Frameworks',
      SWIFT_ACTIVE_COMPILATION_CONDITIONS: '',
      GCC_PREPROCESSOR_DEFINITIONS: '',
    }
    expect(run({ ...base, SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'DEBUG' }).code).toBe(0)
    expect(run({ ...base, GCC_PREPROCESSOR_DEFINITIONS: 'COCOAPODS=1 DEBUG=1' }).code).toBe(0)
    const missing = run(base)
    expect(missing.code).toBe(1)
    expect(missing.out).toContain('error: Torq: torq-binary.json is not in the app')

    const plain = join(product, 'App.app/ReactNativeTorq.bundle')
    mkdirSync(plain, { recursive: true })
    writeFileSync(join(plain, 'torq-binary.json'), '{}')
    expect(run(base).code).toBe(0)
    rmSync(join(product, 'App.app'), { recursive: true })

    const framework = join(product, 'App.app/Frameworks/ReactNativeTorq.framework/ReactNativeTorq.bundle')
    mkdirSync(framework, { recursive: true })
    writeFileSync(join(framework, 'torq-binary.json'), '{}')
    expect(run(base).code).toBe(0)
  } finally {
    rmSync(product, { recursive: true, force: true })
  }
})

test('the bare-app edits hold the lines the Expo plugin writes', async () => {
  const plugin = await Bun.file(join(import.meta.dir, '../../react-native-torq/plugin/src/withTorq.ts')).text()
  const scene = rnSceneDelegateEdit()
  expect(scene).toContain('import ReactNativeTorqLoader')
  expect(scene).toContain('override func bundleURL() -> URL? {')
  expect(scene).toContain('#if !DEBUG\n    if let url = Torq.bundleURL() { return url }\n#endif')
  expect(plugin).toContain("'    if let url = Torq.bundleURL() { return url }'")
  const application = rnMainApplicationEdit()
  expect(application).toContain('import com.margelo.nitro.torq.reactnative.Torq')
  expect(application).toContain('jsBundleFilePath = Torq.jsBundleFile(applicationContext),')
  expect(application).toContain('exceptionHandler = Torq::handleInstanceException,')
  expect(plugin).toContain('Torq.jsBundleFile(applicationContext),')
})
