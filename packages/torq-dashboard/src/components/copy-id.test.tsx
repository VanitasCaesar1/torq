import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { CopyId } from '@/components/copy-id'
import { copy } from '@/copy'
import { shortId } from '@/lib/format'

const ID = '01JG8Q2M3K5N7P9R2T4V6X8Z0B'
const html = renderToStaticMarkup(<CopyId id={ID} label={`${copy.ids.copyRelease} ${shortId(ID)}`} />)

describe('the copy button beside an id', () => {
  test('is a real button with a label that names the id, so it is reachable and announced', () => {
    expect(html).toStartWith('<button type="button"')
    expect(html).toContain('aria-label="Copy release id 01JG8Q2M…"')
    expect(html).toContain('data-slot="copy-id"')
    // The icon is decoration; the label is the name.
    expect(html).toContain('aria-hidden="true"')
  })

  test('hides until the row is hovered or focused, shows on its own focus, and stays shown under a coarse pointer', () => {
    for (const rule of [
      'opacity-0',
      'group-hover/row:opacity-100',
      'group-focus-within/row:opacity-100',
      'focus-visible:opacity-100',
      'coarse:opacity-100',
    ])
      expect(html).toContain(rule)
    // Hidden by opacity, never by display or visibility, so the keyboard still reaches it.
    const classes = / class="([^"]*)"/.exec(html)?.[1] ?? ''
    expect(classes.split(' ')).not.toContain('hidden')
    expect(classes.split(' ')).not.toContain('invisible')
  })

  test('is 12 px, with a larger hit area than its box', () => {
    expect(html).toContain('size-3')
    expect(html).toContain('before:-inset-1.5')
  })

  test('its labels are the ones the tables use', () => {
    expect(copy.ids.copyRelease).toBe('Copy release id')
    expect(copy.ids.copyFramework).toBe('Copy framework id')
    expect(copy.toast.copied).toBe('Copied')
  })
})
