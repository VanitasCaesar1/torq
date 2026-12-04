import { describe, expect, test } from 'bun:test'
import { lintCss, lintTs } from './lint-css'

const css = (text: string, file = 'x.css') => lintCss(file, text).map((p) => p.message)

describe('lintCss', () => {
  test('rejects colour literals outside tokens.css and allows them inside it', () => {
    expect(css('a { color: #123456 }')).toHaveLength(1)
    expect(css('a { background: rgb(1 2 3) }')).toHaveLength(1)
    expect(css('a { color: white }')).toHaveLength(1)
    expect(css(':root { --x: #123456 }', 'tokens.css')).toHaveLength(0)
    expect(css('a { color: var(--foreground) }')).toHaveLength(0)
  })

  test('rejects durations and curves that are not tokens', () => {
    expect(css('a { transition: transform 180ms }')).toHaveLength(1)
    expect(css('a { transition: transform var(--dur-base) ease }')).toHaveLength(1)
    expect(css('a { transition: transform var(--dur-base) var(--ease-bounce) }')).toHaveLength(1)
    expect(css('a { transition: transform var(--dur-base) var(--ease-enter) }')).toHaveLength(0)
    expect(css('a { animation: spin var(--dur-spin) linear infinite }')).toHaveLength(0)
  })

  test('lets only transform and opacity animate', () => {
    expect(css('a { transition: width var(--dur-base) var(--ease-enter) }')).toHaveLength(1)
    expect(css('a { transition: opacity var(--dur-base) var(--ease-fade) }')).toHaveLength(0)
    expect(css('@keyframes k { from { height: 0 } to { height: 1px } }', 'tokens.css').length).toBeGreaterThan(0)
    expect(css('@keyframes k { from { opacity: 0 } to { opacity: 1 } }', 'tokens.css')).toHaveLength(0)
  })

  test('allows font weights 400, 500 and 600 only', () => {
    expect(css('a { font-weight: 700 }')).toHaveLength(1)
    expect(css('a { font-weight: 600 }')).toHaveLength(0)
  })
})

describe('lintTs', () => {
  const ts = (text: string, file = 'x.tsx') => lintTs(file, text).map((p) => p.message)

  test('rejects numeric timings and colour classes', () => {
    expect(ts('setTimeout(done, 300)')).toHaveLength(1)
    expect(ts('setTimeout(done, motion.durBase)')).toHaveLength(0)
    expect(ts('const x = <p className="bg-[#fff]" />').length).toBeGreaterThan(0)
    expect(ts('const x = "uppercase"')).toHaveLength(1)
    expect(ts('const x = "rounded-full"')).toHaveLength(1)
  })

  test('ignores comments and the generated motion file', () => {
    expect(ts('// a 180ms delay\nconst x = 1')).toHaveLength(0)
    expect(ts('export const durBase = 180ms', 'src/motion.generated.ts')).toHaveLength(0)
  })
})
