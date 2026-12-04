// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { ThemeRegistration } from 'shiki'

// Shiki themes for the docs' code blocks, in the landing page's palette:
// blue keywords, brown strings, plain ink for names and faint punctuation.

interface Palette {
  background: string
  foreground: string
  keyword: string
  string: string
  number: string
  name: string
  property: string
  punctuation: string
  comment: string
}

function theme(name: string, type: 'light' | 'dark', palette: Palette): ThemeRegistration {
  return {
    name: name,
    type: type,
    colors: { 'editor.background': palette.background, 'editor.foreground': palette.foreground },
    fg: palette.foreground,
    bg: palette.background,
    tokenColors: [
      { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: palette.comment, fontStyle: 'italic' } },
      {
        scope: ['keyword', 'storage', 'storage.type', 'storage.modifier', 'keyword.operator.new', 'keyword.control'],
        settings: { foreground: palette.keyword },
      },
      { scope: ['string', 'string.quoted', 'string.template', 'markup.inline.raw'], settings: { foreground: palette.string } },
      { scope: ['constant.numeric', 'constant.language', 'constant.character'], settings: { foreground: palette.number } },
      {
        scope: ['entity.name.function', 'support.function', 'meta.function-call entity.name.function'],
        settings: { foreground: palette.name, fontStyle: 'bold' },
      },
      {
        scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'entity.name.tag', 'support.class.component'],
        settings: { foreground: palette.name, fontStyle: 'bold' },
      },
      {
        scope: ['entity.other.attribute-name', 'variable.other.property', 'meta.object-literal.key', 'support.type.property-name'],
        settings: { foreground: palette.property },
      },
      {
        scope: ['punctuation', 'meta.brace', 'keyword.operator', 'punctuation.definition.tag', 'meta.tag'],
        settings: { foreground: palette.punctuation },
      },
      { scope: ['variable', 'variable.other', 'variable.parameter'], settings: { foreground: palette.foreground } },
      { scope: ['entity.name.section', 'markup.heading'], settings: { foreground: palette.keyword, fontStyle: 'bold' } },
    ],
  }
}

export const torqLight = theme('torq-light', 'light', {
  background: '#faf8f3',
  foreground: '#3b2720',
  keyword: '#1d5cff',
  string: '#9c5a1c',
  number: '#b8410c',
  name: '#3b2720',
  property: '#7a685e',
  punctuation: '#a8968a',
  comment: '#9a887d',
})

export const torqDark = theme('torq-dark', 'dark', {
  background: '#22180f',
  foreground: '#f3f0e8',
  keyword: '#5b8cff',
  string: '#e0b07a',
  number: '#ff9a5c',
  name: '#f3f0e8',
  property: '#b3a396',
  punctuation: '#7d6b60',
  comment: '#8d7b70',
})
