// Adapted from the NitroUI docs site (MIT, Margelo); see apps/docs/THIRD_PARTY_NOTICES.md.
import type { ThemeRegistration } from 'shiki'

// Shiki themes for the docs' code blocks, in the landing page's palette:
// blue keywords, teal strings, plain ink for names and faint punctuation.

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
      {
        scope: ['comment', 'punctuation.definition.comment'],
        settings: { foreground: palette.comment, fontStyle: 'italic' },
      },
      {
        scope: ['keyword', 'storage', 'storage.type', 'storage.modifier', 'keyword.operator.new', 'keyword.control'],
        settings: { foreground: palette.keyword },
      },
      {
        scope: ['string', 'string.quoted', 'string.template', 'markup.inline.raw'],
        settings: { foreground: palette.string },
      },
      {
        scope: ['constant.numeric', 'constant.language', 'constant.character'],
        settings: { foreground: palette.number },
      },
      {
        scope: ['entity.name.function', 'support.function', 'meta.function-call entity.name.function'],
        settings: { foreground: palette.name, fontStyle: 'bold' },
      },
      {
        scope: [
          'entity.name.type',
          'entity.name.class',
          'support.type',
          'support.class',
          'entity.name.tag',
          'support.class.component',
        ],
        settings: { foreground: palette.name, fontStyle: 'bold' },
      },
      {
        scope: [
          'entity.other.attribute-name',
          'variable.other.property',
          'meta.object-literal.key',
          'support.type.property-name',
        ],
        settings: { foreground: palette.property },
      },
      {
        scope: ['punctuation', 'meta.brace', 'keyword.operator', 'punctuation.definition.tag', 'meta.tag'],
        settings: { foreground: palette.punctuation },
      },
      { scope: ['variable', 'variable.other', 'variable.parameter'], settings: { foreground: palette.foreground } },
      {
        scope: ['entity.name.section', 'markup.heading'],
        settings: { foreground: palette.keyword, fontStyle: 'bold' },
      },
    ],
  }
}

export const torqLight = theme('torq-light', 'light', {
  background: '#fbfcfe',
  foreground: '#0b1020',
  keyword: '#1d5cff',
  string: '#0b7a83',
  number: '#0b7a83',
  name: '#0b1020',
  property: '#5d6679',
  punctuation: '#8a93a6',
  comment: '#8a93a6',
})

export const torqDark = theme('torq-dark', 'dark', {
  background: '#111829',
  foreground: '#eef2fa',
  keyword: '#6f9bff',
  string: '#5fd0d8',
  number: '#5fd0d8',
  name: '#eef2fa',
  property: '#9aa3b8',
  punctuation: '#5f6a82',
  comment: '#737d93',
})
