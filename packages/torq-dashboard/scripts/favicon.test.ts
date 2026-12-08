import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FILES, alertSvg, critical, outputs } from './favicon'

const source = readFileSync(join(import.meta.dir, '../../../apps/docs/app/icon.svg'), 'utf8')

describe('the console favicons', () => {
  test('the plain one is the docs site’s favicon, byte for byte', () => {
    expect(readFileSync(FILES.calm, 'utf8')).toBe(source)
  })

  test('the alert one is the same wheel with one critical dot added, and nothing else changed', () => {
    const alert = alertSvg(source, '#dc3c3d')
    // Every path of the wheel is still there, unedited: only the title and the dot differ.
    const body = (svg: string) => svg.replace(/<title>[^<]*<\/title>/, '').replace(/\s*<circle[^>]*\/>/, '')
    expect(body(alert).trim()).toBe(body(source).trim())
    expect(alert.match(/<circle /g)).toHaveLength(1)
    expect(alert).toContain('fill="#dc3c3d"')
    expect(alert.trimEnd().endsWith('</svg>')).toBe(true)
  })

  test('the dot sits inside the tile’s top right corner and takes the console’s critical colour', () => {
    const dot =
      /<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="(#\w+)" stroke="(#\w+)" stroke-width="([\d.]+)"/.exec(
        alertSvg(source),
      )!
    const [cx, cy, r, , , ring] = dot.slice(1, 7).map(Number) as [number, number, number, never, never, number]
    expect(cx! + r! + ring! / 2).toBeLessThanOrEqual(64)
    expect(cy! - r! - ring! / 2).toBeGreaterThanOrEqual(0)
    expect(cx).toBeGreaterThan(32)
    expect(cy).toBeLessThan(32)
    expect(dot[4]).toBe(critical())
  })

  test('the files in public/ are what the script makes', () => {
    for (const [path, text] of outputs()) expect(readFileSync(path, 'utf8')).toBe(text)
  })
})
