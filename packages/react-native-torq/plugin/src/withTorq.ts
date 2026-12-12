// The Expo config plugin: what `expo prebuild` writes into the native projects so a Release build loads Torq's
// updates (design: react-native.md, sections 2, 4 and 5). The blocks come from the CLI's `native-blocks.ts`, so the
// plugin and `torq deploy` print the same config.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  AndroidConfig,
  CodeGenerator,
  IOSConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withAppDelegate,
  withInfoPlist,
  withMainApplication,
  withXcodeProject,
  type ConfigPlugin,
} from 'expo/config-plugins'
import type { TorqConfig } from '../../../torq-cli/src/config'
import {
  androidManifestBlock,
  infoPlistBlock,
  rnCheckPhaseScript,
  rnGradleLine,
} from '../../../torq-cli/src/native-blocks'

const SUPPORTED = 'Supported: Expo SDK 58 and 59.'
const CHECK_PHASE = 'Torq: check identity resource'
const LOADER_IMPORT = 'import ReactNativeTorqLoader'
const BUNDLE_URL_ANCHOR = 'override func bundleURL() -> URL? {'
const BUNDLE_URL_SOURCE = ['#if !DEBUG', '    if let url = Torq.bundleURL() { return url }', '#endif'].join('\n')
const GRADLE_ANCHOR = 'apply plugin: "com.facebook.react"'
const HOST_ANCHOR = 'getDefaultReactHost('
const BUNDLE_FILE_SOURCE =
  'jsBundleFilePath = com.margelo.nitro.torq.reactnative.Torq.jsBundleFile(applicationContext),'

/** Other update systems. Two of them would both choose the bundle (R16). */
const OTHER_UPDATE_SYSTEMS = [
  'expo-updates',
  'react-native-code-push',
  '@revopush/react-native-code-push',
  '@code-push-next/react-native-code-push',
  '@hot-updater/react-native',
  'react-native-update',
  'react-native-ota-hot-update',
]

const PUBLIC_KEY_LINE = /^[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}$/

function fail(message: string): never {
  throw new Error(`react-native-torq: ${message}`)
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function keyLines(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** `torq.json` `publicKeys` first; else the primary and backup key files of a local prebuild. */
function readPublicKeys(root: string, raw: Record<string, unknown>): string[] {
  const declared = raw.publicKeys
  if (Array.isArray(declared) && declared.length > 0) {
    for (const line of declared) {
      if (typeof line !== 'string' || !PUBLIC_KEY_LINE.test(line)) {
        fail(`torq.json: publicKeys line ${JSON.stringify(line)} is not "<keyId>:<base64 SPKI DER>".`)
      }
    }
    return declared as string[]
  }
  const keys = [...keyLines(join(root, '.torq/public-key.txt'))]
  for (const line of keyLines(join(root, '.torq/backup-public-key.txt'))) if (!keys.includes(line)) keys.push(line)
  if (keys.length === 0) {
    fail(
      'no public keys. Commit torq.json with "publicKeys" (torq init writes it), or prebuild where .torq/public-key.txt exists.',
    )
  }
  return keys
}

interface Blocks {
  info: Record<string, unknown>
  /** `[name, value]` of each `dev.torq.*` meta-data, in the order the CLI prints them. */
  meta: Array<[string, string]>
}

/** Checks the project and builds what goes into `Info.plist` and `AndroidManifest.xml`. */
function readBlocks(root: string): Blocks {
  const pkg = readJson(join(root, 'package.json'))
  for (const name of OTHER_UPDATE_SYSTEMS) {
    const found = ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => {
      const group = pkg?.[field]
      return group !== null && typeof group === 'object' && name in (group as Record<string, unknown>)
    })
    if (found) fail(`this project uses ${name}. Remove it first: two update systems would both choose the bundle.`)
  }
  if (!existsSync(join(root, 'torq.json'))) fail('torq.json not found. Run "torq init" first.')
  const raw = readJson(join(root, 'torq.json'))
  if (raw === null) fail('torq.json is not a JSON object. Run "torq init" first.')
  if (typeof raw.server !== 'string' || raw.server === '') fail('torq.json has no server yet. Run "torq deploy" first.')
  if (typeof raw.appId !== 'string' || typeof raw.channel !== 'string') {
    fail('torq.json has no appId or channel. Run "torq init" first.')
  }
  const server = raw.server.replace(/\/+$/, '')
  const keys = readPublicKeys(root, raw)
  const config = {
    appId: raw.appId,
    channel: raw.channel,
    ...(typeof raw.signedAnswers === 'boolean' ? { signedAnswers: raw.signedAnswers } : {}),
    ...(typeof raw.minStatementSeq === 'number' ? { minStatementSeq: raw.minStatementSeq } : {}),
  } as TorqConfig
  return {
    info: parsePlistDict(infoPlistBlock(config, server, keys)).Torq as Record<string, unknown>,
    meta: androidManifestBlock(config, server, keys)
      .split('\n')
      .map((line): [string, string] => {
        const match = /android:name="([^"]*)" android:value="([^"]*)"/.exec(line)
        if (match === null) fail(`cannot read the manifest line ${line}`)
        return [match[1] as string, match[2] as string]
      }),
  }
}

/** Reads the plist fragment `infoPlistBlock` prints (`<key>`, `<string>`, `<integer>`, `<true/>`, `<array>`, `<dict>`). */
function parsePlistDict(block: string): Record<string, unknown> {
  const lines = block.split('\n').map((line) => line.trim())
  let at = 0
  const value = (): unknown => {
    const line = lines[at++] as string
    if (line === '<true/>') return true
    if (line === '<false/>') return false
    if (line === '<dict>') {
      const out: Record<string, unknown> = {}
      while (lines[at] !== '</dict>') out[/^<key>(.*)<\/key>$/.exec(lines[at++] as string)?.[1] as string] = value()
      at++
      return out
    }
    if (line === '<array>') {
      const out: unknown[] = []
      while (lines[at] !== '</array>') out.push(value())
      at++
      return out
    }
    const text = /^<(string|integer)>(.*)<\/\1>$/.exec(line)
    if (text === null) fail(`cannot read the Info.plist line ${line}`)
    return text[1] === 'integer' ? Number(text[2]) : (text[2] as string)
  }
  const out: Record<string, unknown> = {}
  while (at < lines.length) out[/^<key>(.*)<\/key>$/.exec(lines[at++] as string)?.[1] as string] = value()
  return out
}

function escapeRegExp(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

/** `mergeContents` with the plugin's own refusal when the anchor is not in the file. */
function merge(
  src: string,
  file: string,
  options: { tag: string; newSrc: string; anchor: string; offset: number; comment: string; pattern?: RegExp },
): string {
  try {
    return CodeGenerator.mergeContents({
      src,
      newSrc: options.newSrc,
      tag: options.tag,
      anchor: options.pattern ?? escapeRegExp(options.anchor),
      offset: options.offset,
      comment: options.comment,
    }).contents
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_NO_MATCH') {
      fail(`cannot find "${options.anchor}" in ${basename(file)}. ${SUPPORTED}`)
    }
    throw error
  }
}

/** The pbxproj spelling of a shell script: quoted, with the quote, the backslash and the line break escaped. */
function pbxString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`
}

/** The same uuid every prebuild, so two prebuilds of one project give one `project.pbxproj`. */
function phaseUuid(targetUuid: string): string {
  return createHash('sha1')
    .update(`react-native-torq:${CHECK_PHASE}:${targetUuid}`)
    .digest('hex')
    .slice(0, 24)
    .toUpperCase()
}

const withTorq: ConfigPlugin = (config) => {
  const root = config._internal?.projectRoot ?? process.cwd()
  const blocks = readBlocks(root)

  config = withInfoPlist(config, (c) => {
    c.modResults.Torq = blocks.info as never
    return c
  })

  config = withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults)
    const own = (item: { $: { 'android:name': string } }) => item.$['android:name'].startsWith('dev.torq.')
    app['meta-data'] = [
      ...(app['meta-data'] ?? []).filter((item) => !own(item)),
      ...blocks.meta.map(([name, value]) => ({ $: { 'android:name': name, 'android:value': value } })),
    ]
    return c
  })

  config = withAppDelegate(config, (c) => {
    const { path, language } = c.modResults
    if (language !== 'swift') fail(`${basename(path)} is not Swift. ${SUPPORTED}`)
    let contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-import',
      newSrc: LOADER_IMPORT,
      anchor: 'import React',
      pattern: /^import React$/,
      offset: 1,
      comment: '//',
    })
    contents = merge(contents, path, {
      tag: 'react-native-torq-bundle-url',
      newSrc: BUNDLE_URL_SOURCE,
      anchor: BUNDLE_URL_ANCHOR,
      offset: 1,
      comment: '//',
    })
    c.modResults.contents = contents
    return c
  })

  config = withMainApplication(config, (c) => {
    const { path, language } = c.modResults
    if (language !== 'kt') fail(`${basename(path)} is not Kotlin. ${SUPPORTED}`)
    c.modResults.contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-bundle-file',
      newSrc: BUNDLE_FILE_SOURCE,
      anchor: HOST_ANCHOR,
      offset: 1,
      comment: '//',
    })
    return c
  })

  config = withAppBuildGradle(config, (c) => {
    const { path, language } = c.modResults
    if (language !== 'groovy') fail(`${basename(path)} is not Groovy. ${SUPPORTED}`)
    c.modResults.contents = merge(c.modResults.contents, path, {
      tag: 'react-native-torq-assets',
      newSrc: rnGradleLine(),
      anchor: GRADLE_ANCHOR,
      offset: 1,
      comment: '//',
    })
    return c
  })

  config = withXcodeProject(config, (c) => {
    const project = c.modResults
    const target = IOSConfig.XcodeUtils.getApplicationNativeTarget({
      project,
      projectName: c.modRequest.projectName as string,
    })
    const objects = project.hash.project.objects
    const phases = (objects.PBXShellScriptBuildPhase ??= {})
    const script = pbxString(rnCheckPhaseScript())
    const name = `"${CHECK_PHASE}"`
    const existing = Object.entries(phases).find(
      ([key, phase]) =>
        !key.endsWith('_comment') && ((phase as { name?: string }).name ?? '').replace(/"/g, '') === CHECK_PHASE,
    )
    if (existing !== undefined) {
      ;(existing[1] as { shellScript: string }).shellScript = script
      return c
    }
    const uuid = phaseUuid(target.uuid)
    phases[uuid] = {
      isa: 'PBXShellScriptBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      inputPaths: [],
      name,
      outputPaths: [],
      runOnlyForDeploymentPostprocessing: 0,
      shellPath: '/bin/sh',
      shellScript: script,
    }
    phases[`${uuid}_comment`] = CHECK_PHASE
    target.target.buildPhases.push({ value: uuid, comment: CHECK_PHASE })
    return c
  })

  return config
}

export default withTorq
