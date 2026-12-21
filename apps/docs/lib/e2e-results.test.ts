import { describe, expect, test } from 'bun:test'
import { loadE2eTotals, parseDockerE2eTotals, parseE2eTotals } from './e2e-results'

describe('parseE2eTotals', () => {
  test('reads the first Checks line', () => {
    expect(parseE2eTotals('# Torq end-to-end results\n\n## Checks: 310 of 310 passed\n\n| pass | x |\n')).toEqual({
      passed: 310,
      total: 310,
    })
  })

  test('leaves out the Docker target section', () => {
    const text = '## Checks: 298 of 300 passed\n\n# Docker target\n\n## Checks: 308 of 308 passed\n'
    expect(parseE2eTotals(text)).toEqual({ passed: 298, total: 300 })
  })

  test('is undefined without a Checks line for the Workers target', () => {
    expect(parseE2eTotals('# Torq end-to-end results\n\n# Docker target\n\n## Checks: 8 of 8 passed\n')).toBeUndefined()
  })

  test('the repository file has totals', () => {
    const totals = loadE2eTotals()
    expect(totals.total).toBeGreaterThan(0)
    expect(totals.passed).toBeLessThanOrEqual(totals.total)
  })
})

describe('parseDockerE2eTotals', () => {
  test('reads the Docker section only, up to the next top-level heading', () => {
    const text = '## Checks: 310 of 310 passed\n\n# Docker target\n\n## Checks: 308 of 308 passed\n'
    expect(parseDockerE2eTotals(text)).toEqual({ passed: 308, total: 308 })
    const later =
      '## Checks: 310 of 310 passed\n\n# Docker target\n\n## Results\n\n# Another target\n\n## Checks: 5 of 6 passed\n'
    expect(parseDockerE2eTotals(later)).toBeUndefined()
  })
})
