import { existsSync } from 'node:fs'
import { readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { CLI_BIN, LOGS } from './paths'
import { must, run } from './util'

interface Ids {
  ios: string
  android: string
  requires: Record<'ios' | 'android', string>
}

async function doctor(root: string): Promise<Ids> {
  const out = (await must(['bun', CLI_BIN, 'doctor'], { cwd: root })).stdout
  const result = { requires: {} } as Ids
  for (const platform of ['ios', 'android'] as const) {
    const block = out.split(new RegExp(`^${platform}:$`, 'm'))[1]?.split(/^\w+:$/m)[0] ?? ''
    const id = /framework id: ([0-9a-f]{64})/.exec(block)?.[1]
    if (!id) throw new Error(`doctor printed no framework id for ${platform}:\n${out}`)
    result[platform] = id
    result.requires[platform] = /requires: (.*)/.exec(block)?.[1] ?? ''
  }
  return result
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(path)))
    else out.push(path)
  }
  return out
}

const read = (root: string, file: string) => readFile(join(root, file), 'utf8')
const write = async (root: string, file: string, text: string) => {
  await mkdir(dirname(join(root, file)), { recursive: true })
  await writeFile(join(root, file), text)
}
async function replace(root: string, file: string, from: string, to: string): Promise<void> {
  const text = await read(root, file)
  if (!text.includes(from)) throw new Error(`${file} does not contain ${JSON.stringify(from)}`)
  await write(root, file, text.replace(from, to))
}

interface Change {
  name: string
  kind: string
  apply(root: string): Promise<void>
  dependency?: string
}

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#0a84ff"/></svg>\n'

function changes(): Change[] {
  return [
    {
      name: 'Change a visible text string',
      kind: 'text',
      apply: (r) => replace(r, 'src/App.tsx', 'Edit src/App.tsx to get started.', 'Your first OTA update.'),
    },
    {
      name: 'Change styling values (font size, colour, layout)',
      kind: 'style',
      apply: async (r) => {
        await replace(r, 'src/App.tsx', 'fontSize={28}', 'fontSize={34}')
        await replace(r, 'src/App.tsx', 'marginTop: 8', 'marginTop: 20')
      },
    },
    {
      name: 'Add a new screen and a third tab',
      kind: 'new screen',
      apply: async (r) => {
        await replace(
          r,
          'src/App.tsx',
          'export function App()',
          `function SettingsScreen() {\n  return (\n    <View layout={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>\n      <Text>Settings</Text>\n    </View>\n  )\n}\n\nexport function App()`,
        )
        await replace(
          r,
          'src/App.tsx',
          '</Tab.Navigator>',
          `  <Tab.Screen name="Settings" component={SettingsScreen} options={{ tabBarIcon: { sfSymbol: 'gear' } }} />\n      </Tab.Navigator>`,
        )
      },
    },
    {
      name: 'Add a custom hook in its own file that uses useState and useEffect',
      kind: 'new hook (new APIs)',
      apply: async (r) => {
        await write(
          r,
          'src/useCounter.ts',
          "import { useEffect, useState } from 'react'\n\nexport function useCounter(step: number) {\n  const [count, setCount] = useState(0)\n  useEffect(() => {\n    const id = setInterval(() => setCount((c) => c + step), 1000)\n    return () => clearInterval(id)\n  }, [step])\n  return count\n}\n",
        )
        await replace(
          r,
          'src/App.tsx',
          "import { useMemo } from 'react'",
          "import { useMemo } from 'react'\nimport { useCounter } from './useCounter'",
        )
        await replace(
          r,
          'src/App.tsx',
          'function HomeScreen() {\n',
          'function HomeScreen() {\n  const ticks = useCounter(1)\n',
        )
        await replace(r, 'src/App.tsx', '<Text fontSize={28}', '<Text>{ticks}</Text>\n      <Text fontSize={28}')
      },
    },
    {
      name: 'Add a custom hook built only from useMemo (a React API the app already imports)',
      kind: 'new hook (known API)',
      apply: async (r) => {
        await write(
          r,
          'src/useLabel.ts',
          "import { useMemo } from 'react'\n\nexport function useLabel(name: string) {\n  return useMemo(() => `Hello, ${name}`, [name])\n}\n",
        )
        await replace(
          r,
          'src/App.tsx',
          "import { useMemo } from 'react'",
          "import { useMemo } from 'react'\nimport { useLabel } from './useLabel'",
        )
        await replace(
          r,
          'src/App.tsx',
          'function HomeScreen() {\n',
          "function HomeScreen() {\n  const label = useLabel('Torq')\n",
        )
        await replace(r, 'src/App.tsx', '<Text fontSize={28}', '<Text>{label}</Text>\n      <Text fontSize={28}')
      },
    },
    {
      name: 'Import useState, a React API the app did not import before',
      kind: 'new React API',
      apply: async (r) => {
        await replace(r, 'src/App.tsx', "import { useMemo } from 'react'", "import { useMemo, useState } from 'react'")
        await replace(
          r,
          'src/App.tsx',
          'function HomeScreen() {\n',
          "function HomeScreen() {\n  const [shown] = useState('hi')\n",
        )
        await replace(r, 'src/App.tsx', '<Text fontSize={28}', '<Text>{shown}</Text>\n      <Text fontSize={28}')
      },
    },
    {
      name: 'Add React context and a reducer (pure JS state)',
      kind: 'new state',
      apply: async (r) => {
        await write(
          r,
          'src/store.tsx',
          "import { createContext, useContext, useReducer, type ReactNode } from 'react'\n\nconst Ctx = createContext<{ n: number; inc: () => void }>({ n: 0, inc: () => {} })\nexport const useStore = () => useContext(Ctx)\nexport function StoreProvider({ children }: { children: ReactNode }) {\n  const [n, inc] = useReducer((x: number) => x + 1, 0)\n  return <Ctx.Provider value={{ n, inc }}>{children}</Ctx.Provider>\n}\n",
        )
        await replace(
          r,
          'src/App.tsx',
          "import { useMemo } from 'react'",
          "import { useMemo } from 'react'\nimport { StoreProvider, useStore } from './store'",
        )
        await replace(
          r,
          'src/App.tsx',
          'function HomeScreen() {\n',
          'function HomeScreen() {\n  const { n } = useStore()\n',
        )
        await replace(r, 'src/App.tsx', '<Text fontSize={28}', '<Text>{n}</Text>\n      <Text fontSize={28}')
        await replace(r, 'src/App.tsx', '<NavigationContainer>', '<StoreProvider>\n    <NavigationContainer>')
        await replace(r, 'src/App.tsx', '</NavigationContainer>', '</NavigationContainer>\n    </StoreProvider>')
      },
    },
    {
      name: 'Add a pure-JavaScript dependency (dayjs)',
      kind: 'new dependency',
      dependency: 'dayjs',
      apply: async (r) => {
        await must(['bun', 'add', 'dayjs@1.11.13'], { cwd: r, log: join(LOGS, 'stability-bun-add-dayjs.log') })
        await replace(
          r,
          'src/App.tsx',
          "import { useMemo } from 'react'",
          "import { useMemo } from 'react'\nimport dayjs from 'dayjs'",
        )
        await replace(
          r,
          'src/App.tsx',
          'Edit src/App.tsx to get started.',
          "{dayjs('2026-12-04').format('MMM D, YYYY')}",
        )
      },
    },
    {
      name: 'Add a larger pure-JavaScript dependency (zod)',
      kind: 'new dependency',
      dependency: 'zod',
      apply: async (r) => {
        await must(['bun', 'add', 'zod@4.6.7'], { cwd: r, log: join(LOGS, 'stability-bun-add-zod.log') })
        await replace(
          r,
          'src/App.tsx',
          "import { useMemo } from 'react'",
          "import { useMemo } from 'react'\nimport { z } from 'zod'\n\nconst Item = z.object({ id: z.number(), title: z.string() })",
        )
        await replace(
          r,
          'src/App.tsx',
          'Edit src/App.tsx to get started.',
          "{Item.parse({ id: 1, title: 'ok' }).title}",
        )
      },
    },
    {
      name: 'Add a new SVG image asset and use it',
      kind: 'new asset',
      apply: async (r) => {
        await write(r, 'src/assets/icons/dot.svg', ICON_SVG)
        await replace(
          r,
          'src/App.tsx',
          "import logo from './assets/logo.svg'",
          "import logo from './assets/logo.svg'\nimport dot from './assets/icons/dot.svg'",
        )
        await replace(
          r,
          'src/App.tsx',
          '<Text fontSize={28}',
          '<Image image={dot} layout={{ width: 24, height: 24 }} />\n      <Text fontSize={28}',
        )
      },
    },
    {
      name: 'Use a framework component the app did not use before (TextInput)',
      kind: 'other framework API',
      apply: async (r) => {
        await replace(
          r,
          'src/App.tsx',
          'import { Image, TapGestureRecognizer,',
          'import { Image, TextInput, TapGestureRecognizer,',
        )
        await replace(
          r,
          'src/App.tsx',
          '<Text fontSize={28}',
          '<TextInput placeholder="Name" layout={{ width: 200, height: 40 }} />\n      <Text fontSize={28}',
        )
      },
    },
    {
      name: 'Add logging and a timer effect',
      kind: 'side effect',
      apply: async (r) => {
        await replace(r, 'src/App.tsx', "import { useMemo } from 'react'", "import { useEffect, useMemo } from 'react'")
        await replace(
          r,
          'src/App.tsx',
          'function HomeScreen() {\n',
          "function HomeScreen() {\n  useEffect(() => {\n    console.log('home mounted')\n    const t = setTimeout(() => console.log('tick'), 1000)\n    return () => clearTimeout(t)\n  }, [])\n",
        )
      },
    },
    {
      name: 'Rename a component and reorder imports (no behaviour change)',
      kind: 'refactor',
      apply: async (r) => {
        await replace(r, 'src/App.tsx', /function HomeScreen/.source, 'function StartScreen')
        await replace(r, 'src/App.tsx', 'component={HomeScreen}', 'component={StartScreen}')
      },
    },
    {
      name: 'Turn the React Compiler off in app.json',
      kind: 'build setting',
      apply: async (r) => {
        const app = JSON.parse(await read(r, 'app.json')) as Record<string, unknown>
        await write(r, 'app.json', JSON.stringify({ ...app, reactCompiler: false }, null, 2))
      },
    },
  ]
}

interface PassRow {
  change: Change
  ids: Ids | null
  note: string
}

interface Pass {
  baseline: Ids
  rows: PassRow[]
  failures: string[]
}

/** Applies each change to the app on its own, runs `torq doctor`, and puts the app back. */
async function runPass(root: string, label: string): Promise<Pass> {
  const watched = [
    'package.json',
    'bun.lock',
    'app.json',
    ...(await walk(join(root, 'src'))).map((f) => relative(root, f)),
  ]
  const snapshot = new Map<string, string>()
  for (const file of watched) snapshot.set(file, await read(root, file))
  const restore = async (): Promise<void> => {
    for (const file of await walk(join(root, 'src'))) {
      const rel = relative(root, file)
      if (!snapshot.has(rel)) await rm(file)
    }
    for (const [file, text] of snapshot) await write(root, file, text)
  }

  console.log(`\n== framework id stability, ${label} (${changes().length} app-only changes)`)
  const baseline = await doctor(root)
  const rows: PassRow[] = []
  const failures: string[] = []
  for (const change of changes()) {
    let note = ''
    let ids: Ids | null = null
    try {
      await change.apply(root)
      ids = await doctor(root)
    } catch (error) {
      note = `error: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`
      failures.push(`${label}, ${change.name}: ${note}`)
    }
    await restore()
    if (change.dependency) {
      await run(['rm', '-rf', join(root, 'node_modules', change.dependency)])
      await must(['bun', 'install'], { cwd: root, log: join(LOGS, 'stability-bun-install.log') })
    }
    const back = await doctor(root)
    if (back.ios !== baseline.ios || back.android !== baseline.android)
      failures.push(`${label}, ${change.name}: baseline did not return after restoring`)
    rows.push({ change, ids, note })
    if (ids) {
      const same = ids.ios === baseline.ios && ids.android === baseline.android
      console.log(`  ${same ? 'kept   ' : 'CHANGED'}  ${change.name}`)
    } else console.log(`  ERROR    ${change.name}  ${note}`)
  }
  return { baseline, rows, failures }
}

const PIN_IMPORT = /^import '\.\/torq-framework-pin'\n/m

/** Removes the pin (file and import) from an app that `torq init` pinned. Returns whether it was pinned. */
async function unpin(root: string): Promise<boolean> {
  const pin = join(root, 'src/torq-framework-pin.ts')
  const entry = await read(root, 'src/index.tsx')
  const pinned = existsSync(pin) || PIN_IMPORT.test(entry)
  await rm(pin, { force: true })
  await write(root, 'src/index.tsx', entry.replace(PIN_IMPORT, ''))
  return pinned
}

/**
 * Measures each of the app-only changes twice, on the app without the framework pin and with it
 * (`torq pin`), and puts the app back as it found it. Returns Markdown.
 */
export async function measureFrameworkStability(root: string, how: string): Promise<string> {
  const wasPinned = await unpin(root)
  const plain = await runPass(root, 'without the pin')
  await must(['bun', CLI_BIN, 'pin'], { cwd: root })
  const pinned = await runPass(root, 'with the pin')
  if (!wasPinned) await unpin(root)

  const cell = (row: PassRow, base: Ids, p: 'ios' | 'android'): string => {
    if (!row.ids) return row.note
    const kept = row.ids[p] === base[p]
    const req = row.ids.requires[p] === base.requires[p] ? '' : ` (requires now: ${row.ids.requires[p]})`
    return `${kept ? 'kept' : '**changed**'}${req}`
  }
  const rows = plain.rows.map((row, i) => {
    const other = pinned.rows[i] as PassRow
    return `| ${row.change.name} | ${row.change.kind} | ${cell(row, plain.baseline, 'ios')} | ${cell(row, plain.baseline, 'android')} | ${cell(other, pinned.baseline, 'ios')} | ${cell(other, pinned.baseline, 'android')} |`
  })
  const count = (pass: Pass) =>
    pass.rows.filter((r) => r.ids && r.ids.ios === pass.baseline.ios && r.ids.android === pass.baseline.android).length
  const total = plain.rows.length
  const failures = [...plain.failures, ...pinned.failures]
  const text = [
    '## Framework-id stability',
    '',
    `App: ${how}. Baseline framework ids (from \`torq doctor\`):`,
    '',
    `- without the pin: ios \`${plain.baseline.ios}\`, requires ${plain.baseline.requires.ios}; android \`${plain.baseline.android}\`, requires ${plain.baseline.requires.android}`,
    `- with the pin (\`torq pin\`): ios \`${pinned.baseline.ios}\`, requires ${pinned.baseline.requires.ios}; android \`${pinned.baseline.android}\`, requires ${pinned.baseline.requires.android}`,
    '',
    'Each change below was applied to the baseline app on its own, \`torq doctor\` was run, and the app was restored (the baseline ids came back every time unless a failure is listed under the table). Each "with the pin" cell compares with the pinned baseline.',
    '',
    '| Change | Kind | iOS, no pin | Android, no pin | iOS, with pin | Android, with pin |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `Without the pin ${count(plain)} of ${total} changes kept the framework id on both platforms; with the pin ${count(pinned)} of ${total} did.`,
    '',
    'Reading the table: NitroUI builds the framework chunk from the framework packages and whatever of them the app imports, so a change moves the id when it changes that chunk. Without the pin that is every change that makes the app import a React or NitroUI export it had not imported before, and turning the React Compiler off (the compiled code imports `react/compiler-runtime`). The pin imports every entry point of the framework packages, so the chunk no longer depends on what the app imports. Edits to text, styles, screens, hooks built from APIs already imported, assets and pure-JavaScript dependencies keep it either way.',
    ...(failures.length ? ['', 'Problems:', ...failures.map((f) => `- ${f}`)] : []),
    '',
  ].join('\n')
  if (failures.length > 0) console.log(`  problems:\n    ${failures.join('\n    ')}`)
  await writeFile(join(LOGS, 'stability.md'), text)
  return text
}
