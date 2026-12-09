import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReleaseLabel } from '@/components/release-label'

describe('the label beside a release id', () => {
  test('is muted text in the id mono, with the v and the number', () => {
    const html = renderToStaticMarkup(<ReleaseLabel label={13} />)
    expect(html).toContain('data-slot="release-label"')
    expect(html).toContain('>v13<')
    expect(html).toContain('mono-12')
    expect(html).toContain('text-muted-foreground')
  })

  test('takes the id type of the place it is in', () => {
    expect(renderToStaticMarkup(<ReleaseLabel label={13} size={13} />)).toContain('class="mono ')
    expect(renderToStaticMarkup(<ReleaseLabel label={13} size="title" />)).toContain('mono-title')
  })

  test('renders nothing without a label', () => {
    expect(renderToStaticMarkup(<ReleaseLabel label={null} />)).toBe('')
    expect(renderToStaticMarkup(<ReleaseLabel label={undefined} />)).toBe('')
  })
})
