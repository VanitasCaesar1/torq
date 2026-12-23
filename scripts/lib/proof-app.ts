/**
 * The apps `scripts/sim-proof.ts` checks: the React Native 0.89 community template and a NitroUI 0.3 app, each with the
 * packed SDK and CLI and Torq's native setup, as a user would have them. `behavior` in their proof file decides what
 * the code does, so one app gives both the good update and every broken one.
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TorqConfig } from '../../packages/torq-cli/src/config'
import { androidManifestBlock } from '../../packages/torq-cli/src/native-blocks'

export type ProofFramework = 'react-native' | 'nitro-ui'
export type Sh = (label: string, cmd: string[], options?: { cwd?: string }) => Promise<string>

export interface ProofCode {
  behavior: string
  /** The app holds its first screen for the update check, and asks for the notification permission as it starts. */
  asks?: boolean
}

export interface ProofApp {
  root: string
  torq: string
  write: (code: ProofCode) => Promise<void>
  commit: (message: string) => Promise<void>
  /**
   * What is wrong about the place at the end of a check's explanation, or null when it is the line of the app's own code
   * that throws in this behavior. The line is looked up in the file.
   */
  wrongPlace: (behavior: string, explanation: string) => Promise<string | null>
  /**
   * The names of files that only the source and its map have, and text of theirs that runs. NitroUI's bytecode has the
   * names too, but as parts of function names and without the ending.
   */
  onlyInSource: { files: string[]; says: string }
}

const TEMPLATE = '@react-native-community/template@0.89.0'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SERVER = 'https://torq.example.com'

/** Runs as the code loads. */
const ON_LOAD = `if (behavior === 'throw-on-load') throw new Error('proof: throw while loading')
if (behavior === 'block-on-load') {
  for (;;) {}
}
`

// An error in an effect's timer reaches Torq in both frameworks. NitroUI's Torq does not see one that a timer set at the
// top of a module throws (apps/docs/content/docs/limitations.mdx).
const EFFECT = `  useEffect(() => {
    if (behavior === 'throw-late') setTimeout(() => findOrder('1234'), 1500)
    if (behavior !== 'throw-at-3s') return
    setTimeout(() => {
      throw new Error('proof: throw at 3 s')
    }, 3000)
  }, [])
`

/** An error class of the app's own, with a constructor, in a file of its own. */
const errors = (string: string): string => `export class OrderNotFound extends Error {
  constructor(id${string}) {
    super('proof: there is no order ' + id)
    this.name = 'OrderNotFound'
  }
}
`

/** What throws late, in another file than the class and the timer. */
const orders = (string: string): string => `import { OrderNotFound } from './proofErrors'

const known${string === '' ? '' : ': string[]'} = []

export function findOrder(id${string}) {
  if (known.includes(id)) return id
  throw new OrderNotFound(id)
}
`

/** The code that throws in each behavior whose place is looked at. */
const THROWS: Record<string, string> = {
  'throw-on-render': "throw new Error('proof: throw on render')",
  'throw-at-3s': "throw new Error('proof: throw at 3 s')",
  'throw-late': 'throw new OrderNotFound(id)',
}

const RN_APP = `import React, { useEffect, useState } from 'react'
import { Animated, Image, NativeModules, PermissionsAndroid, Text, TextInput, View } from 'react-native'
import { TorqProvider } from 'react-native-torq'
import { asks, behavior } from './proof'
import { findOrder } from './proofOrders'

if (behavior === 'abort-on-load') NativeModules.CrashNow?.abortNow()
if (behavior === 'kill-on-load') NativeModules.CrashNow?.killNow()
${ON_LOAD}
/** The app's own word for what its text field holds: its length, a sum over all of it, and how it begins. */
function tell(text) {
  let sum = 0
  for (let at = 0; at < text.length; at++) sum = (sum * 31 + text.charCodeAt(at)) | 0
  console.log(['Note', text.length, sum, JSON.stringify(text.slice(0, 1000))].join(' '))
}

function Bar() {
  const x = React.useRef(new Animated.Value(0)).current
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(x, { toValue: 1, duration: 1500, useNativeDriver: false }))
    loop.start()
    return () => loop.stop()
  }, [x])
  const move = x.interpolate({ inputRange: [0, 1], outputRange: [0, 100] })
  return (
    <Animated.View style={{ transform: [{ translateX: move }] }}>
      <Text style={{ fontSize: 30 }}>▲◆●■</Text>
    </Animated.View>
  )
}

function Screen() {
  const [moves, setMoves] = useState(false)
  const [taps, setTaps] = useState(0)
  const [note, setNote] = useState('')
  const write = (text) => {
    tell(text)
    setNote(text)
  }
  if (behavior === 'throw-on-render') throw new Error('proof: throw on render')
${EFFECT}  useEffect(() => {
    if (asks) void PermissionsAndroid.request('android.permission.POST_NOTIFICATIONS').catch(() => {})
  }, [])
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: 'white' }}>
      <Text style={{ fontSize: 24 }}>Torq proof: {behavior}</Text>
      <Text>{String(globalThis.__torqUpdateId ?? 'embedded')}</Text>
      <Image source={require('./proof.png')} style={{ width: 40, height: 40 }} />
      <Text style={{ fontSize: 24, padding: 12 }} onPress={() => setTaps(taps + 1)}>
        Tapped {taps}
      </Text>
      <TextInput placeholder="Type here" autoCorrect={false} style={{ fontSize: 24, width: 240 }} />
      <View style={{ position: 'absolute', top: 60, right: 8, width: 180 }}>
        <Text style={{ padding: 8 }} onPress={() => setMoves(!moves)}>
          Move
        </Text>
        {moves ? <Bar /> : null}
      </View>
      {/* At the top, where Android's keyboard does not cover it, and beside the rest on a screen that lies. */}
      <View style={{ position: 'absolute', top: 60, left: 8, width: 160 }}>
        <Text style={{ fontSize: 18, padding: 8 }} onPress={() => write('')}>
          Empty the note
        </Text>
        <TextInput
          placeholder="Note"
          multiline
          autoCorrect={false}
          value={note}
          onChangeText={write}
          style={{ fontSize: 14, height: 90 }}
        />
      </View>
    </View>
  )
}

export default function App() {
  return (
    <TorqProvider waitOnLaunch={asks ? 10000 : 0}>
      <Screen />
    </TorqProvider>
  )
}
`

const NITRO_APP = `import { useEffect } from 'react'
import { Text, View } from 'nitro-ui-renderer'
import { behavior, native } from './proof'
import { findOrder } from './proofOrders'

native()
${ON_LOAD}
export function App() {
  if (behavior === 'throw-on-render') throw new Error('proof: throw on render')
${EFFECT}  return (
    <View layout={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
      <Text fontSize={24}>{\`Torq proof: \${behavior}\`}</Text>
    </View>
  )
}
`

const NITRO_ROOT = `import { TorqProvider } from 'nitro-ui-torq'
import { asks } from './proof'

function Root() {
  return (
    <TorqProvider waitOnLaunch={asks ? 10000 : 0}>
      <App />
    </TorqProvider>
  )
}
`

/** Ends the app's process from native code: with a crash trace, or with none, as Android does when memory runs out. */
const CRASH_NOW_KT = `package com.helloworld

import android.system.Os
import android.system.OsConstants
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager

class CrashNowModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "CrashNow"

  @ReactMethod
  fun abortNow() {
    Os.kill(Os.getpid(), OsConstants.SIGABRT)
  }

  @ReactMethod
  fun killNow() {
    Os.kill(Os.getpid(), OsConstants.SIGKILL)
  }
}

class CrashNowPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(CrashNowModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
`

/** A text edit that must change the file, so a new template version can't make it a silent no-op. */
export async function edit(path: string, change: (text: string) => string): Promise<void> {
  const before = await readFile(path, 'utf8')
  const after = change(before)
  if (after === before) throw new Error(`the edit changed nothing in ${path}`)
  await writeFile(path, after)
}

async function find(root: string, pattern: string): Promise<string> {
  for await (const hit of new Bun.Glob(pattern).scan(root)) return join(root, hit)
  throw new Error(`${pattern} not found in ${root}`)
}

/** Makes the app in `<work>/app`. `tarball` gives a packed package by its name. */
export async function createProofApp(options: {
  framework: ProofFramework
  work: string
  sh: Sh
  tarball: (name: string) => string
}): Promise<ProofApp> {
  const { framework, work, sh, tarball } = options
  const nitro = framework === 'nitro-ui'
  const root = join(work, 'app')
  const inApp = { cwd: root }
  const [folder, script, type] = nitro ? ['src/', 'ts', ': string'] : ['', 'js', '']
  const ordersFile = `${folder}proofOrders.${script}`
  await rm(root, { recursive: true, force: true })
  const app: ProofApp = {
    root,
    torq: join(root, 'node_modules/.bin/torq'),
    write: ({ behavior, asks = false }) => {
      const type = (name: string) => (nitro ? `: ${name}` : '')
      const lines = [
        `export const behavior${type('string')} = '${behavior}'`,
        `export const asks${type('boolean')} = ${asks}`,
      ]
      // Torq reads the native classes an update needs from calls like this one in its code. This one only looks like it.
      if (nitro && behavior === 'missing-class')
        lines.push(
          'const looks = { getHybridClass: (name: string): string => name }',
          "export const native = (): string => looks.getHybridClass('proof.Missing')",
        )
      else if (nitro) lines.push("export const native = (): string => ''")
      return writeFile(join(root, nitro ? 'src/proof.ts' : 'proof.js'), `${lines.join('\n')}\n`)
    },
    commit: async (message) => {
      const git = ['git', '-c', 'user.name=torq', '-c', 'user.email=torq@example.com']
      if (!existsSync(join(root, '.git'))) await sh('git init', [...git, 'init', '-q', '-b', 'main'], inApp)
      await sh('git add', [...git, 'add', '-A'], inApp)
      await sh('git commit', [...git, 'commit', '-q', '--allow-empty', '-m', message], inApp)
    },
    wrongPlace: async (behavior, explanation) => {
      const file = behavior === 'throw-late' ? ordersFile : nitro ? 'src/App.tsx' : 'App.js'
      const lines = (await readFile(join(root, file), 'utf8')).split('\n')
      const throwing = THROWS[behavior]
      const at = lines.flatMap((line, n) => (throwing !== undefined && line.includes(throwing) ? [n] : []))
      if (at.length !== 1) throw new Error(`${file} has ${at.length} lines that throw in ${behavior}`)
      const [n] = at as [number]
      const [, place, column] = / The error came from (\S+:\d+):(\d+)\.$/.exec(explanation) ?? []
      if (place === `${file}:${n + 1}` && Number(column) <= (lines[n] as string).length) return null
      return `it should end with the place ${file}:${n + 1}, and it says "${explanation}"`
    },
    onlyInSource: { files: [`proofOrders.${script}`, `proofErrors.${script}`], says: 'proof: there is no order' },
  }
  if (nitro) await createNitro(app, work, sh, tarball)
  else await createReactNative(app, work, sh, tarball)
  await writeFile(join(root, ordersFile), orders(type))
  await writeFile(join(root, `${folder}proofErrors.${script}`), errors(type))
  await app.write({ behavior: 'embedded' })
  await sh('torq init', [app.torq, 'init', '--no-install'], inApp)

  // What a released app has: a production server, signed answers and its own keys. A sim build must replace all three.
  const configFile = join(root, 'torq.json')
  const config: TorqConfig = {
    ...(JSON.parse(await readFile(configFile, 'utf8')) as TorqConfig),
    server: SERVER,
    console: SERVER,
  }
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`)
  const keys = (await readFile(join(root, '.torq/public-key.txt'), 'utf8')).split('\n').filter((line) => line.trim())
  await edit(join(root, 'android/app/src/main/AndroidManifest.xml'), (text) =>
    text
      .replace(
        /(<application[^>]*>)/,
        `$1\n${androidManifestBlock({ ...config, signedAnswers: true, minStatementSeq: 7 }, SERVER, keys)}`,
      )
      .replace(
        '<application',
        '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n    <application',
      ),
  )
  if (nitro) await sh('nitro-ui prepare', ['bun', 'run', 'nitro-ui', 'prepare'], inApp)
  await app.commit('The proof app')
  return app
}

async function createNitro({ root }: ProofApp, work: string, sh: Sh, tarball: (name: string) => string): Promise<void> {
  const inApp = { cwd: root }
  await sh('scaffold the app', ['bunx', 'create-nitro-ui@0.3.0', 'app'], { cwd: work })
  await sh('add the SDK', ['bun', 'add', tarball('nitro-ui-torq')], inApp)
  await sh('add the CLI', ['bun', 'add', '-d', tarball('torq-cli')], inApp)
  await writeFile(join(root, 'src/App.tsx'), NITRO_APP)
  await edit(join(root, 'src/index.tsx'), (text) =>
    text
      .replace('registerApp(App)', 'registerApp(Root)')
      .replace("import { App } from './App'\n", (line) => `${line}${NITRO_ROOT}`),
  )
  await edit(await find(root, 'android/app/src/main/java/**/MainActivity.kt'), (text) =>
    text
      .replace('import com.margelo.nitroui.runtime.NitroActivity', 'import com.margelo.nitro.torq.TorqActivity')
      .replace(': NitroActivity()', ': TorqActivity()'),
  )
}

async function createReactNative(
  { root }: ProofApp,
  work: string,
  sh: Sh,
  tarball: (name: string) => string,
): Promise<void> {
  const inApp = { cwd: root }
  const template = join(work, 'template')
  await rm(template, { recursive: true, force: true })
  await mkdir(template, { recursive: true })
  await sh('fetch the template', ['npm', 'pack', TEMPLATE, '--pack-destination', template], { cwd: work })
  const archive = (await readdir(template)).find((name) => name.endsWith('.tgz')) as string
  await sh('unpack the template', ['tar', '-xzf', join(template, archive), '-C', template], { cwd: work })
  await cp(join(template, 'package/template'), root, { recursive: true })
  await rename(join(root, '_gitignore'), join(root, '.gitignore')) // npm does not pack dot files.

  const npm = ['npm', 'install', '--no-audit', '--no-fund']
  await sh('npm install', npm, inApp)
  await sh('add the SDK', [...npm, tarball('react-native-torq'), 'react-native-nitro-modules@0.37.2'], inApp)
  await sh('add the CLI', [...npm, '--save-dev', tarball('torq-cli')], inApp)
  await rm(join(root, 'App.tsx'))
  await writeFile(join(root, 'App.js'), RN_APP)
  await writeFile(join(root, 'proof.png'), Buffer.from(PNG, 'base64'))
  await edit(join(root, 'index.js'), (text) => `import 'react-native-torq';\n${text}`)

  const application = await find(root, 'android/app/src/main/java/**/MainApplication.kt')
  await writeFile(join(application, '../CrashNow.kt'), CRASH_NOW_KT)
  const replaced = (text: string, from: string | RegExp, to: string): string => {
    const after = text.replace(from, to)
    if (after === text) throw new Error(`MainApplication.kt has no ${from}`)
    return after
  }
  await edit(application, (text) => {
    const imported = replaced(
      text,
      'import android.app.Application\n',
      'import android.app.Application\nimport com.margelo.nitro.torq.reactnative.Torq\n',
    )
    const hooked = replaced(
      imported,
      /( *)context = applicationContext,\n/,
      '$1context = applicationContext,\n$1jsBundleFilePath = Torq.jsBundleFile(applicationContext),\n$1exceptionHandler = Torq::handleInstanceException,\n',
    )
    return replaced(hooked, '// add(MyReactNativePackage())', 'add(CrashNowPackage())')
  })
  await edit(join(root, 'android/app/build.gradle'), (text) =>
    text.replace(
      'apply plugin: "com.facebook.react"\n',
      'apply plugin: "com.facebook.react"\napply from: new File(["node", "--print", "require.resolve(\'react-native-torq/package.json\')"].execute(null, rootDir).text.trim(), "../android/torq-assets.gradle")\n',
    ),
  )
}
