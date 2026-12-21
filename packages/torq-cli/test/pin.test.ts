import { expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runCli } from '../src/cli'
import { runInit } from '../src/commands/init'
import {
  collectPinPackages,
  describePin,
  entryImportsPin,
  entryPointsOf,
  pinPath,
  pinState,
  renderPin,
} from '../src/commands/pin'
import { makeApp, makeContext } from './helpers'
import { makeRnApp } from './rn-helpers'

async function installPackage(root: string, name: string, pkg: object): Promise<void> {
  const dir = join(root, 'node_modules', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, ...pkg }))
}

async function installFramework(root: string, reactVersion = '19.3.0'): Promise<void> {
  await installPackage(root, 'react', {
    version: reactVersion,
    exports: {
      '.': { 'react-server': './a.js', default: './index.js' },
      './package.json': './package.json',
      './jsx-runtime': './jsx-runtime.js',
      './jsx-dev-runtime': './jsx-dev-runtime.js',
      './compiler-runtime': './compiler-runtime.js',
    },
  })
  await installPackage(root, 'nitro-ui-core', {
    version: '0.3.0',
    exports: { '.': './src/index.ts', './url': './src/url.ts', './package.json': './package.json' },
  })
  await installPackage(root, 'nitro-ui-renderer', { version: '0.3.0', main: 'src/index.ts' })
}

test('entryPointsOf lists the exports map without package.json and the dev runtime', () => {
  expect(
    entryPointsOf('react', {
      exports: {
        '.': './i.js',
        './package.json': './package.json',
        './jsx-runtime': './j.js',
        './jsx-dev-runtime': './d.js',
      },
    }),
  ).toEqual(['react', 'react/jsx-runtime'])
  expect(entryPointsOf('x', { exports: { './*': './*.js', '.': './i.js' } })).toEqual(['x'])
  expect(entryPointsOf('x', {})).toEqual(['x'])
  expect(entryPointsOf('x', { exports: './i.js' })).toEqual(['x'])
})

test('renderPin imports names for ES modules and a namespace for CommonJS, and never calls them', () => {
  const text = renderPin(
    [
      { name: 'react', version: '19.3.0', specifiers: ['react', 'react/jsx-runtime'] },
      { name: 'nitro-ui-core', version: '0.3.0', specifiers: ['nitro-ui-core'] },
    ],
    { react: [], 'react/jsx-runtime': [], 'nitro-ui-core': ['Platform', 'default', 'not-an-identifier'] },
  )
  expect(text).toContain("import * as m0 from 'react'")
  expect(text).toContain("import * as m1 from 'react/jsx-runtime'")
  expect(text).toContain("import { Platform as m2, default as m3 } from 'nitro-ui-core'")
  expect(text).not.toContain('not-an-identifier')
  expect(text).toContain('// pinned: react@19.3.0 nitro-ui-core@0.3.0')
  expect(text).toContain('= () => [m0, m1, m2, m3]')
})

test('renderPin imports nitro-ui-runtime first, as registerApp does, and keeps the header in package order', () => {
  const text = renderPin(
    [
      { name: 'react', version: '19.3.0', specifiers: ['react'] },
      { name: 'nitro-ui-runtime', version: '0.3.0', specifiers: ['nitro-ui-runtime', 'nitro-ui-runtime/internal'] },
    ],
    { react: [], 'nitro-ui-runtime': [], 'nitro-ui-runtime/internal': ['addConsoleWarningAndErrorListener'] },
  )
  const imports = text.split('\n').filter((line) => line.startsWith('import '))
  expect(imports).toEqual([
    "import * as m0 from 'nitro-ui-runtime'",
    "import { addConsoleWarningAndErrorListener as m1 } from 'nitro-ui-runtime/internal'",
    "import * as m2 from 'react'",
  ])
  expect(text).toContain('// pinned: react@19.3.0 nitro-ui-runtime@0.3.0')
})

test('entryImportsPin finds the import on any line', () => {
  expect(entryImportsPin("import './torq-framework-pin'\nimport x from 'y'\n")).toBe(true)
  expect(entryImportsPin('import "./torq-framework-pin.ts"\n')).toBe(true)
  expect(entryImportsPin("// import './torq-framework-pin'\n")).toBe(false)
  expect(entryImportsPin("import { registerApp } from 'nitro-ui-renderer'\n")).toBe(false)
})

test('collectPinPackages reads installed versions and reports missing packages', async () => {
  const root = await makeApp()
  await installFramework(root)
  const { packages, missing } = await collectPinPackages(root)
  expect(packages.map((p) => `${p.name}@${p.version}`)).toEqual([
    'react@19.3.0',
    'nitro-ui-core@0.3.0',
    'nitro-ui-renderer@0.3.0',
  ])
  expect(packages[0]?.specifiers).toEqual(['react', 'react/jsx-runtime', 'react/compiler-runtime'])
  expect(packages[1]?.specifiers).toEqual(['nitro-ui-core', 'nitro-ui-core/url'])
  expect(missing).toEqual(['nitro-ui-navigation', 'nitro-ui-runtime'])
})

test('pinState and doctor tell missing, not imported, current and stale apart', async () => {
  const root = await makeApp()
  await installFramework(root)
  await writeFile(join(root, 'src/index.tsx'), "import { registerApp } from 'nitro-ui-renderer'\n")
  expect((await pinState(root)).kind).toBe('missing-file')
  expect((await describePin(root))[0]).toContain('MISSING')

  const { packages } = await collectPinPackages(root)
  await writeFile(pinPath(root, 'src/index.tsx'), renderPin(packages, {}))
  expect((await pinState(root)).kind).toBe('not-imported')

  await writeFile(
    join(root, 'src/index.tsx'),
    "import './torq-framework-pin'\nimport { registerApp } from 'nitro-ui-renderer'\n",
  )
  expect((await pinState(root)).kind).toBe('current')
  expect((await describePin(root))[0]).toContain('current')

  await installFramework(root, '19.4.0')
  expect((await pinState(root)).kind).toBe('stale')
  expect((await describePin(root))[0]).toContain('STALE')
})

test('init --no-pin skips the pin; plain init without installed packages notes it and still succeeds', async () => {
  const skipped = await makeApp()
  const a = makeContext(skipped)
  await runInit(a.ctx, { noInstall: true, noPin: true })
  expect(a.lines.join('\n')).toContain('Skipped the framework pin')

  const bare = await makeApp()
  const b = makeContext(bare)
  await runInit(b.ctx, { noInstall: true })
  expect(b.lines.join('\n')).toContain('Framework pin not written')
  expect(await Bun.file(join(bare, 'torq.json')).exists()).toBe(true)
})

test('torq pin refuses a React Native project, saying what it uses instead', async () => {
  const root = await makeRnApp({})
  const { ctx } = makeContext(root)
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await runCli(['pin'], ctx)).toBe(1)
    expect(errors.mock.calls.flat().join('\n')).toContain(
      'the framework pin is for NitroUI; React Native uses a fingerprint (see torq doctor)',
    )
  } finally {
    errors.mockRestore()
  }
  expect(await Bun.file(join(root, 'src/torq-framework-pin.ts')).exists()).toBe(false)
})
