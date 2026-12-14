import { describe, expect, test } from 'bun:test'
import { printable } from '../src/printable'
import { formatTable } from '../src/table'

describe('printable', () => {
  test('replaces C0 and C1 control characters, including ESC and BEL', () => {
    expect(printable('a\u001b]52;c;AAAA\u0007b\u001b[2Kc\u009bd\u0000e\u007f')).toBe('a?]52;c;AAAA?b?[2Kc?d?e?')
  })

  test('keeps printable Unicode', () => {
    expect(printable('naïve 日本語 🚀 – ok')).toBe('naïve 日本語 🚀 – ok')
  })

  test('turns line breaks and tabs into ? unless the layout is kept', () => {
    expect(printable('a\nb\r\nc\td')).toBe('a?b??c?d')
    expect(printable('a\nb\tc', true)).toBe('a\nb\tc')
    expect(printable('a\u001b[0m\nb', true)).toBe('a?[0m\nb')
  })
})

describe('formatTable', () => {
  test('keeps every cell on one line and free of control codes', () => {
    const table = formatTable(['REASON'], [['boom\u001b[2K\nfake row']])
    expect(table).toBe('REASON\nboom?[2K?fake row')
  })
})
