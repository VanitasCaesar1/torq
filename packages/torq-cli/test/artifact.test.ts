import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import { parseBinaryManifest, parseProtoManifest } from '../src/artifact/android-manifest'
import { parsePlist } from '../src/artifact/plist'
import { readArtifact } from '../src/artifact/read'
import { bytesSource, openZip } from '../src/artifact/zip'
import {
  hermesBundle,
  textBundle,
  writeAab,
  writeApk,
  writeApp,
  writeIpa,
  zipOf,
  type ManifestFixture,
} from './fixtures/artifacts/make-fixtures'

const fixtures = join(import.meta.dir, 'fixtures/artifacts')
let dir: string
let counter = 0

/** A folder of its own for each artifact, so the file names (`Example.ipa`) can repeat. */
const fresh = async () => {
  const sub = join(dir, String(counter++))
  await Bun.$`mkdir -p ${sub}`.quiet()
  return sub
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'torq-artifact-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const refused = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a refusal')
    },
    (error: Error) => {
      expect(error.name).toBe('CliError')
      return error.message
    },
  )

async function everyKind(manifest: ManifestFixture = 'release') {
  return {
    ipa: await writeIpa(await fresh()),
    'ipa (binary plist)': await writeIpa(await fresh(), { plist: 'Info.binary.plist' }),
    app: await writeApp(await fresh()),
    apk: await writeApk(await fresh(), { manifest }),
    aab: await writeAab(await fresh(), { manifest }),
  }
}

describe('readArtifact', () => {
  test('each kind reads the same facts', async () => {
    const bundle = await hermesBundle()
    const sha = await sha256Hex(bundle)
    for (const [label, path] of Object.entries(await everyKind())) {
      const info = await readArtifact(path)
      const ios = !label.startsWith('apk') && !label.startsWith('aab')
      expect(info, label).toMatchObject({
        platform: ios ? 'ios' : 'android',
        bundleId: 'dev.example.app',
        binaryVersion: '2.4.0/45',
        config: { appId: 'dev.example.app', channel: 'production', signedAnswers: true },
        versionCodeMajor: 0,
        bundleSha256: sha,
        bytecodeVersion: 100,
      })
      expect(info.bundle, label).toEqual(bundle)
    }
  })

  test('the kind is told by the name', async () => {
    const kinds = await Promise.all(
      Object.values(await everyKind()).map(async (path) => (await readArtifact(path)).kind),
    )
    expect(kinds).toEqual(['ipa', 'ipa', 'app', 'apk', 'aab'])
  })

  test('refuses a file that is not one of the four kinds, and one that is missing', async () => {
    const other = join(await fresh(), 'build.zip')
    await writeFile(other, 'x')
    expect(await refused(readArtifact(other))).toContain('not a store build')
    expect(await refused(readArtifact(join(dir, 'nothing.ipa')))).toContain('does not exist')
  })

  test('refuses a name that does not match what is on disk', async () => {
    const folderNamedApk = join(await fresh(), 'x.apk')
    await Bun.$`mkdir ${folderNamedApk}`.quiet()
    expect(await refused(readArtifact(folderNamedApk))).toContain('should be a file')
  })

  test('refuses a zip that does not open', async () => {
    const path = join(await fresh(), 'Example.ipa')
    await writeFile(path, 'not a zip at all, but long enough to hold an end record'.repeat(3))
    expect(await refused(readArtifact(path))).toContain('not a readable zip')
  })

  test('refuses an ipa with no .app or with two', async () => {
    const none = await writeIpa(await fresh(), { apps: [] })
    expect(await refused(readArtifact(none))).toContain('no .app')
    const two = await writeIpa(await fresh(), { apps: ['One.app', 'Two.app'] })
    expect(await refused(readArtifact(two))).toContain('2 .app folders')
  })

  test('refuses a build with no embedded bundle', async () => {
    for (const [label, path] of Object.entries({
      ipa: await writeIpa(await fresh(), { bundle: null }),
      app: await writeApp(await fresh(), { bundle: null }),
      apk: await writeApk(await fresh(), { bundle: null }),
      aab: await writeAab(await fresh(), { bundle: null }),
    })) {
      expect(await refused(readArtifact(path)), label).toContain('no embedded bundle')
    }
  })

  test('refuses a Debug build, whose bundle is text', async () => {
    for (const [label, path] of Object.entries({
      ipa: await writeIpa(await fresh(), { bundle: textBundle() }),
      app: await writeApp(await fresh(), { bundle: textBundle() }),
      apk: await writeApk(await fresh(), { bundle: textBundle() }),
      aab: await writeAab(await fresh(), { bundle: textBundle() }),
    })) {
      const message = await refused(readArtifact(path))
      expect(message, label).toContain('Debug build')
      expect(message, label).toContain('register the Release build')
    }
  })

  test('refuses a Torq block without Server', async () => {
    for (const [label, path] of Object.entries({
      ipa: await writeIpa(await fresh(), { plist: 'Info-no-server.plist' }),
      app: await writeApp(await fresh(), { plist: 'Info-no-server.plist' }),
      apk: await writeApk(await fresh(), { manifest: 'no-server' }),
      aab: await writeAab(await fresh(), { manifest: 'no-server' }),
    })) {
      expect(await refused(readArtifact(path)), label).toContain('no complete Torq config block')
    }
  })

  test('refuses a build with no Torq block at all', async () => {
    const plain = new TextEncoder().encode(
      '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.example.app</string></dict></plist>',
    )
    expect(await refused(readArtifact(await writeApp(await fresh(), { plist: plain })))).toContain(
      'no complete Torq config block',
    )
  })

  test('refuses an Android value that is a resource reference', async () => {
    for (const path of [
      await writeApk(await fresh(), { manifest: 'app-id-reference' }),
      await writeAab(await fresh(), { manifest: 'app-id-reference' }),
    ]) {
      const message = await refused(readArtifact(path))
      expect(message).toContain('dev.torq.APP_ID')
      expect(message).toContain('resource reference')
    }
  })

  test('refuses an Android value that is a float', async () => {
    for (const path of [
      await writeApk(await fresh(), { manifest: 'float-value' }),
      await writeAab(await fresh(), { manifest: 'float-value' }),
    ]) {
      expect(await refused(readArtifact(path))).toContain('dev.torq.MIN_STATEMENT_SEQ')
    }
  })

  test('reads typed values as the device does: true, and a channel named 2024', async () => {
    for (const path of [
      await writeApk(await fresh(), { manifest: 'typed-values' }),
      await writeAab(await fresh(), { manifest: 'typed-values' }),
    ]) {
      const info = await readArtifact(path)
      expect(info.config).toEqual({
        appId: 'dev.example.app',
        channel: '2024',
        signedAnswers: true,
        sim: false,
        server: 'https://torq.example.com',
        publicKeys: [],
      })
    }
  })

  test('reads what marks a sim build: the SIM entry, its server and its key', async () => {
    for (const path of [
      await writeApk(await fresh(), { manifest: 'sim' }),
      await writeAab(await fresh(), { manifest: 'sim' }),
    ]) {
      const info = await readArtifact(path)
      expect(info.config).toEqual({
        appId: 'dev.example.app',
        channel: 'torq-sim',
        signedAnswers: false,
        sim: true,
        server: 'http://127.0.0.1:47187',
        publicKeys: ['0123abcd:c2ltLWtleQ=='],
      })
    }
    for (const path of Object.values(await everyKind())) expect((await readArtifact(path)).config.sim).toBe(false)
  })

  test('binary versions are the ones a device computes', async () => {
    for (const write of [writeApk, writeAab]) {
      expect((await readArtifact(await write(await fresh(), { manifest: 'release' }))).binaryVersion).toBe('2.4.0/45')
      // versionCodeMajor 1 and versionCode 5 make a longVersionCode of 2^32 + 5. Devices below API 28 report `1.2/5`,
      // so only devices on API 28 or later match the registered row.
      const major = await readArtifact(await write(await fresh(), { manifest: 'version-code-major' }))
      expect(major.binaryVersion).toBe('1.2/4294967301')
      expect(major.versionCodeMajor).toBe(1)
      // Kotlin's `take(64)`: the version name is long enough that the code is cut off.
      const long = await readArtifact(await write(await fresh(), { manifest: 'long-version-name' }))
      expect(long.binaryVersion).toHaveLength(64)
      expect(long.binaryVersion).toBe(
        '2.4.0-beta.1+build.0123456789012345678901234567890123456789012345/45'.slice(0, 64),
      )
    }
  })

  test('an iOS binary version is cut at 64 characters, and a non-text version reads as empty', async () => {
    const template = await readFile(join(fixtures, 'Info.xml.plist'), 'utf8')
    const longName = '1.0.0-' + 'a'.repeat(80)
    const long = template.replace('<string>2.4.0</string>', `<string>${longName}</string>`)
    const cut = await readArtifact(await writeApp(await fresh(), { plist: new TextEncoder().encode(long) }))
    expect(cut.binaryVersion).toBe(`${longName}/45`.slice(0, 64))
    expect(cut.binaryVersion).toHaveLength(64)

    // `as? String` is nil for a number, so the device reports an empty part.
    const number = template.replace('<string>45</string>', '<integer>45</integer>')
    const read = await readArtifact(await writeApp(await fresh(), { plist: new TextEncoder().encode(number) }))
    expect(read.binaryVersion).toBe('2.4.0/')
  })
})

describe('zip limits', () => {
  const limits = { budget: 1024 * 1024, entryCap: 512 * 1024, maxEntries: 100 }

  test('a zip bomb is refused before it is inflated in full', async () => {
    // 64 MiB of zeros deflates to about 64 KiB, and the entry says so truthfully: the declared size is the cap's problem.
    const zeros = new Uint8Array(64 * 1024 * 1024)
    const zip = await openZip(bytesSource(zipOf([{ name: 'big', data: zeros }])), limits)
    const started = performance.now()
    expect(await refused(zip.read(zip.find('big')!))).toContain('above the 524288 limit')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test('an entry that holds more than it declares is refused within the budget', async () => {
    const zeros = new Uint8Array(64 * 1024 * 1024)
    const zip = await openZip(bytesSource(zipOf([{ name: 'liar', data: zeros, declaredSize: 100 }])), limits)
    const started = performance.now()
    expect(await refused(zip.read(zip.find('liar')!))).toContain('more than the 100 bytes it declares')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test('an entry that holds less than it declares is refused', async () => {
    const zip = await openZip(bytesSource(zipOf([{ name: 'short', data: 'abc', declaredSize: 50 }])), limits)
    expect(await refused(zip.read(zip.find('short')!))).toContain('not the 50 it declares')
  })

  test('many entries together are held to the budget', async () => {
    const chunk = new Uint8Array(400 * 1024)
    const files = ['a', 'b', 'c'].map((name) => ({ name, data: chunk }))
    const zip = await openZip(bytesSource(zipOf(files)), limits)
    await zip.read(zip.find('a')!)
    await zip.read(zip.find('b')!)
    expect(await refused(zip.read(zip.find('c')!))).toContain('would inflate to more than 1048576 bytes')
  })

  test('a zip that lists too many entries is refused', async () => {
    const files = Array.from({ length: 101 }, (_, i) => ({ name: `f${i}`, data: 'x', method: 0 as const }))
    expect(await refused(openZip(bytesSource(zipOf(files)), limits))).toContain('101 entries')
  })

  test('a truncated zip is refused', async () => {
    const whole = zipOf([
      { name: 'a', data: 'hello hello hello hello hello' },
      { name: 'b', data: 'x'.repeat(5000) },
    ])
    for (const length of [whole.length - 1, whole.length - 30, Math.floor(whole.length / 2), 10]) {
      const message = await refused(openZip(bytesSource(whole.subarray(0, length)), limits))
      expect(message).toContain('not a readable zip')
    }
  })

  test('a truncated .ipa on disk is refused by readArtifact', async () => {
    const path = await writeIpa(await fresh())
    const bytes = new Uint8Array(await readFile(path))
    await writeFile(path, bytes.subarray(0, bytes.length - 40))
    expect(await refused(readArtifact(path))).toContain('not a readable zip')
  })

  test('stored and deflate entries both read back, and a duplicate name is refused', async () => {
    const zip = await openZip(
      bytesSource(
        zipOf([
          { name: 'stored', data: 'plain', method: 0 },
          { name: 'packed', data: 'compressed '.repeat(100) },
        ]),
      ),
    )
    expect(new TextDecoder().decode(await zip.read(zip.find('stored')!))).toBe('plain')
    expect(new TextDecoder().decode(await zip.read(zip.find('packed')!))).toBe('compressed '.repeat(100))
    const twice = zipOf([
      { name: 'x', data: '1' },
      { name: 'x', data: '2' },
    ])
    expect(await refused(openZip(bytesSource(twice)))).toContain('twice')
  })
})

describe('parsePlist', () => {
  test('the XML and binary forms read the same, with entities decoded', async () => {
    const xml = parsePlist(new Uint8Array(await readFile(join(fixtures, 'Info.xml.plist'))))
    const binary = parsePlist(new Uint8Array(await readFile(join(fixtures, 'Info.binary.plist'))))
    // plutil writes the keys in another order; the values are what has to match.
    expect(JSON.parse(JSON.stringify(binary))).toEqual(JSON.parse(JSON.stringify(xml)))
    expect(xml['CFBundleName']).toBe('Café & Co')
    expect(xml['UIRequiredDeviceCapabilities']).toEqual(['arm64'])
    expect((xml['Torq'] as Record<string, unknown>)['SignedAnswers']).toBe(true)
  })

  test('reads every XML value type', () => {
    const text = `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>i</key><integer>-7</integer><key>r</key><real>1.5</real><key>t</key><true/><key>f</key><false/>
      <key>d</key><data>AAEC</data><key>when</key><date>2020-01-02T03:04:05Z</date><key>e</key><string/>
      <key>a</key><array><integer>1</integer><dict/></array><key>c</key><string><![CDATA[<x>]]></string>
    </dict></plist>`
    const value = parsePlist(new TextEncoder().encode(text))
    expect(value['i']).toBe(-7)
    expect(value['r']).toBe(1.5)
    expect([value['t'], value['f'], value['e']]).toEqual([true, false, ''])
    expect(value['d']).toEqual(new Uint8Array([0, 1, 2]))
    expect((value['when'] as Date).toISOString()).toBe('2020-01-02T03:04:05.000Z')
    expect(value['c']).toBe('<x>')
    expect((value['a'] as unknown[])[0]).toBe(1)
  })

  test('refuses what is not a property list, and a binary list that is cut short', async () => {
    expect(() => parsePlist(new TextEncoder().encode('<html></html>'))).toThrow('not a property list')
    expect(() => parsePlist(new TextEncoder().encode('<plist><dict><key>a</key>'))).toThrow('ends early')
    const binary = new Uint8Array(await readFile(join(fixtures, 'Info.binary.plist')))
    expect(() => parsePlist(binary.subarray(0, binary.length - 40))).toThrow('the property list cannot be read')
  })
})

describe('android manifests', () => {
  test('the binary and protobuf forms give the same manifest', async () => {
    for (const name of ['release', 'version-code-major', 'typed-values', 'app-id-reference', 'float-value']) {
      const axml = parseBinaryManifest(new Uint8Array(await readFile(join(fixtures, 'manifests', `${name}.axml`))))
      const proto = parseProtoManifest(new Uint8Array(await readFile(join(fixtures, 'manifests', `${name}.pb`))))
      expect(proto, name).toEqual(axml)
    }
  })

  test('reads the version fields and each <meta-data> entry as its typed value or a reference', async () => {
    const read = async (name: string) =>
      parseBinaryManifest(new Uint8Array(await readFile(join(fixtures, 'manifests', `${name}.axml`))))
    const release = await read('release')
    expect(release).toMatchObject({
      package: 'dev.example.app',
      versionName: '2.4.0',
      versionCode: 45,
      versionCodeMajor: null,
    })
    expect(release.metaData['dev.torq.SERVER']).toEqual({ type: 'string', value: 'https://torq.example.com' })
    expect(release.debuggable).toBe(false)
    expect((await read('debuggable')).debuggable).toBe(true)
    expect((await read('debuggable-reference')).debuggable).toBeNull()
    expect((await read('version-code-major')).versionCodeMajor).toBe(1)
    const typed = await read('typed-values')
    expect(typed.metaData['dev.torq.SIGNED_ANSWERS']).toEqual({ type: 'boolean', value: true })
    expect(typed.metaData['dev.torq.CHANNEL']).toEqual({ type: 'integer', value: 2024 })
    expect((await read('app-id-reference')).metaData['dev.torq.APP_ID']).toEqual({ type: 'reference' })
    expect((await read('float-value')).metaData['dev.torq.MIN_STATEMENT_SEQ']).toEqual({ type: 'other', kind: 'float' })
  })

  test('refuses bytes that are not a manifest', () => {
    expect(() => parseBinaryManifest(new Uint8Array(40))).toThrow('not binary XML')
    expect(() => parseProtoManifest(new Uint8Array([0x0a, 0x7f]))).toThrow('AndroidManifest.xml cannot be read')
  })
})
