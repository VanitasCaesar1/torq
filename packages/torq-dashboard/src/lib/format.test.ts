import { describe, expect, test } from 'bun:test'
import { idWithLabel, labelText, releaseName } from '@/lib/format'

const ID = '01JG8Q2M3K5N7P9R2T4V6X8Z0B'

describe('release labels', () => {
  test('a label reads v13, and a missing one reads as nothing', () => {
    expect(labelText(13)).toBe('v13')
    expect(labelText(null)).toBeNull()
    // A server older than 0.4 sends no label at all.
    expect(labelText(undefined)).toBeNull()
  })

  test('a release is named by its label, or by its short id when it has none', () => {
    expect(releaseName({ id: ID, label: 12 })).toBe('v12')
    expect(releaseName({ id: ID, label: null })).toBe('01JG8Q2M…')
    expect(releaseName({ id: ID })).toBe('01JG8Q2M…')
  })

  test('the short id keeps its label beside it in text', () => {
    expect(idWithLabel(ID, 13)).toBe('01JG8Q2M… v13')
    expect(idWithLabel(ID, null)).toBe('01JG8Q2M…')
  })
})
