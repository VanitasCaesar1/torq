import { describe, expect, test } from 'bun:test'
import { Suspense } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { LazyBoundary, resetFailedLazies, retryableLazy } from '@/components/lazy-boundary'

async function render(node: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(<Suspense fallback={<i>wait</i>}>{node}</Suspense>, {
    onError: () => undefined,
  })
  await stream.allReady
  return await new Response(stream).text()
}

describe('retryableLazy', () => {
  test('loads again after a failed load, and not before it is reset', async () => {
    let calls = 0
    const Section = retryableLazy(() => {
      calls++
      return calls === 1
        ? Promise.reject(new Error('chunk failed'))
        : Promise.resolve({ default: ({ name }: { name: string }) => <p>loaded {name}</p> })
    })
    await render(<Section name="a" />)
    expect(calls).toBe(1)
    // A second render without a reset reuses the remembered failure.
    await render(<Section name="a" />)
    expect(calls).toBe(1)
    resetFailedLazies()
    expect(await render(<Section name="b" />)).toMatch(/loaded.*b<\/p>/)
    expect(calls).toBe(2)
  })

  test('leaves a loaded component alone on reset', async () => {
    let calls = 0
    const Section = retryableLazy(() => {
      calls++
      return Promise.resolve({ default: () => <p>ok</p> })
    })
    await render(<Section />)
    resetFailedLazies()
    await render(<Section />)
    expect(calls).toBe(1)
  })
})

describe('LazyBoundary', () => {
  test('shows its children while nothing has failed', () => {
    const html = renderToStaticMarkup(
      <LazyBoundary fallback={() => <p>failed</p>}>
        <p>fine</p>
      </LazyBoundary>,
    )
    expect(html).toBe('<p>fine</p>')
  })

  test('turns a thrown error into its fallback', () => {
    expect(LazyBoundary.getDerivedStateFromError()).toEqual({ failed: true })
    const boundary = new LazyBoundary({ children: null, fallback: () => <p>failed</p> })
    boundary.state = { failed: true }
    expect(boundary.render()).toEqual(<p>failed</p>)
  })
})

describe('every lazy render site', () => {
  const files = [
    'components/release-actions/index.tsx',
    'components/experiment-actions.tsx',
    'routes/release.tsx',
    'routes/inbox-detail.tsx',
  ]
  test('sits under a LazyBoundary', async () => {
    for (const file of files) {
      const source = await Bun.file(new URL(`../${file}`, import.meta.url)).text()
      const names = [...source.matchAll(/^const (\w+) = retryableLazy\(/gm)].map((m) => m[1]!)
      expect(names.length).toBeGreaterThan(0)
      const depthAt = (index: number) =>
        [...source.slice(0, index).matchAll(/<LazyBoundary\b|<\/LazyBoundary>/g)].reduce(
          (depth, m) => depth + (m[0].startsWith('</') ? -1 : 1),
          0,
        )
      // The release dialogs are built in a map of functions, and drawn through `dialogs[...]` inside a boundary.
      const mapStart = source.indexOf('const dialogs')
      const mapEnd = mapStart < 0 ? -1 : source.indexOf('\n  }\n', mapStart)
      const sites = names.flatMap((name) => [...source.matchAll(new RegExp(`<${name}\\b`, 'g'))].map((m) => m.index!))
      if (mapStart >= 0) sites.push(source.indexOf('dialogs[current.kind]'))
      for (const index of sites) {
        const inMap = mapStart >= 0 && index > mapStart && index < mapEnd
        if (!inMap) expect([file, index, depthAt(index) > 0]).toEqual([file, index, true])
      }
    }
  })
})
