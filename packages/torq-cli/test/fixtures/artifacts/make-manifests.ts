// Builds the binary and protobuf manifests the tests read from the XML sources in `manifests/`. Run it by hand after a
// source changes; CI never runs it, and the outputs (`*.axml`, `*.pb`) are committed beside the sources.
//
//   bun packages/torq-cli/test/fixtures/artifacts/make-manifests.ts
//
// Last run with Android build-tools 37.0.0 (aapt2 from that folder) and platform android-34 (`android.jar`), from the
// SDK in ANDROID_HOME, or ~/Library/Android/sdk when it is not set. For each source it runs `aapt2 link` and takes
// `AndroidManifest.xml` from the output (binary XML, an .apk's form), then `aapt2 convert --output-format proto` and
// takes it from that output (protobuf `XmlNode`, an .aab's form).

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const BUILD_TOOLS = '37.0.0'
const PLATFORM = 'android-34'

const sdk = process.env['ANDROID_HOME'] ?? join(homedir(), 'Library/Android/sdk')
const aapt2 = join(sdk, 'build-tools', BUILD_TOOLS, 'aapt2')
const androidJar = join(sdk, 'platforms', PLATFORM, 'android.jar')
const here = import.meta.dir
const sources = join(here, 'manifests')

function run(args: string[]): void {
  const result = spawnSync(aapt2, args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`aapt2 ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`)
}

/** One file out of a zip, by name, through `unzip -p` (this script is run by hand, on a Mac or Linux box). */
function fromZip(zip: string, name: string): Buffer {
  const result = spawnSync('unzip', ['-p', zip, name], { maxBuffer: 16 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`could not read ${name} from ${zip}`)
  return result.stdout
}

const work = mkdtempSync(join(tmpdir(), 'torq-manifests-'))
try {
  const compiled = join(work, 'compiled')
  mkdirSync(compiled)
  run(['compile', join(sources, 'res/values/strings.xml'), '-o', compiled])
  const resources = readdirSync(compiled).map((name) => join(compiled, name))

  for (const file of readdirSync(sources).filter((name) => name.endsWith('.xml'))) {
    const name = file.slice(0, -'.xml'.length)
    const apk = join(work, `${name}.apk`)
    const proto = join(work, `${name}.proto.apk`)
    run([
      'link',
      '-o',
      apk,
      '-I',
      androidJar,
      '--manifest',
      join(sources, file),
      '--min-sdk-version',
      '24',
      '--target-sdk-version',
      '34',
      ...resources,
    ])
    run(['convert', '--output-format', 'proto', '-o', proto, apk])
    writeFileSync(join(sources, `${name}.axml`), fromZip(apk, 'AndroidManifest.xml'))
    writeFileSync(join(sources, `${name}.pb`), fromZip(proto, 'AndroidManifest.xml'))
    console.log(
      `${name}: ${readFileSync(join(sources, `${name}.axml`)).length} and ${readFileSync(join(sources, `${name}.pb`)).length} bytes`,
    )
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
