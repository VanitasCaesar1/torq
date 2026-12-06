import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import {
  DEFAULT_FEEDBACK_LABELS,
  feedbackSheetView,
  SHEET_STYLE,
  type SheetHandlers,
  type SheetModel,
} from '../src/feedbackSheetView'

const model = (o: Partial<SheetModel> = {}): SheetModel => ({
  phase: 'editing',
  message: '',
  screenshot: false,
  canSend: true,
  labels: DEFAULT_FEEDBACK_LABELS,
  scheme: 'light',
  ...o,
})
const gesture = (name: string) => [{ name }]
const handlers: SheetHandlers = {
  attachInput: () => undefined,
  toggle: gesture('toggle'),
  send: gesture('send'),
  cancel: gesture('cancel'),
  done: gesture('done'),
}

/** Every element of the tree, in order. */
function walk(node: unknown, into: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((child) => walk(child, into))
  else if (node && typeof node === 'object' && 'props' in node) {
    into.push(node as ReactElement)
    walk((node as ReactElement<any>).props.children, into)
  }
  return into
}
const texts = (root: ReactElement) =>
  walk(root)
    .filter((el) => el.type === 'Text')
    .map((el) => (el.props as any).children as string)
const kind = (root: ReactElement, type: string) => walk(root).filter((el) => el.type === type)
/** The button that has this label: the innermost View around it, the one that holds the gesture. */
const buttonFor = (root: ReactElement, text: string) =>
  walk(root)
    .filter(
      (el) =>
        el.type === 'View' &&
        walk((el.props as any).children).some((c) => c.type === 'Text' && (c.props as any).children === text),
    )
    .at(-1)

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

describe('the sheet', () => {
  test('shows a title, a text field, the screenshot switch, Cancel and Send', () => {
    const view = feedbackSheetView(model(), handlers)
    expect(texts(view)).toEqual(['Send feedback', 'Include a screenshot', 'Cancel', 'Send'])
    const [input] = kind(view, 'TextInput') as ReactElement<any>[]
    expect(input?.props).toMatchObject({ multiline: true, initialText: '', placeholder: 'What happened?' })
    expect(input?.props.ref).toBe(handlers.attachInput)
  })

  test('the switch moves its knob and changes colour with its state', () => {
    const track = (on: boolean) => {
      const view = feedbackSheetView(model({ screenshot: on }), handlers)
      const row = kind(view, 'View').find(
        (el) => (el.props as any).gestureRecognizers === handlers.toggle,
      ) as ReactElement<any>
      const knob = walk(row.props.children).find((el) => el.type === 'View') as ReactElement<any>
      return { track: row.props.style.background, left: knob.props.layout.left }
    }
    const off = track(false)
    const on = track(true)
    expect(off.track).toBe(SHEET_STYLE.colors.light.switchOff)
    expect(on.track).toBe(SHEET_STYLE.colors.light.switchOn)
    expect(on.left - off.left).toBe(SHEET_STYLE.switchWidth - SHEET_STYLE.knob - 2 * SHEET_STYLE.knobInset)
  })

  test('Send answers a tap only when there is text and nothing is being sent', () => {
    const tap = (m: Partial<SheetModel>) =>
      (buttonFor(feedbackSheetView(model(m), handlers), 'Send')?.props as any).gestureRecognizers
    expect(tap({ canSend: true })).toBe(handlers.send)
    expect(tap({ canSend: false })).toBeUndefined()
    const disabled = buttonFor(feedbackSheetView(model({ canSend: false }), handlers), 'Send')
    expect((disabled?.props as any).style.background).toBe(SHEET_STYLE.colors.light.primaryDisabled)
  })

  test('draws the text again after a screenshot', () => {
    const [input] = kind(
      feedbackSheetView(model({ message: 'typed so far' }), handlers),
      'TextInput',
    ) as ReactElement<any>[]
    expect(input?.props.initialText).toBe('typed so far')
  })

  test('says what is happening, in red when it failed', () => {
    const status = (phase: SheetModel['phase']) => feedbackSheetView(model({ phase }), handlers)
    expect(texts(status('sending'))).toContain('Sending…')
    expect(texts(status('error'))).toContain('Your feedback could not be saved. Try again.')
    const failed = kind(status('error'), 'Text').find((el) =>
      (el.props as any).children.startsWith('Your feedback'),
    ) as ReactElement<any>
    expect(failed.props.color).toBe(SHEET_STYLE.colors.light.error)
    // A failed report can be sent again.
    expect(kind(status('error'), 'TextInput')).toHaveLength(1)
  })

  test('once sent or saved it shows the result and Done, not the form', () => {
    for (const [phase, text] of [
      ['sent', DEFAULT_FEEDBACK_LABELS.sent],
      ['queued', DEFAULT_FEEDBACK_LABELS.queued],
    ] as const) {
      const view = feedbackSheetView(model({ phase }), handlers)
      expect(texts(view)).toEqual(['Send feedback', text, 'Done'])
      expect(kind(view, 'TextInput')).toHaveLength(0)
      expect((buttonFor(view, 'Done')?.props as any).gestureRecognizers).toBe(handlers.done)
    }
  })

  test('uses the labels it is given', () => {
    const view = feedbackSheetView(
      model({ labels: { ...DEFAULT_FEEDBACK_LABELS, send: 'Senden', title: 'Rückmeldung' } }),
      handlers,
    )
    expect(texts(view)).toContain('Senden')
    expect(texts(view)).toContain('Rückmeldung')
  })

  test('every button is at least 44 pt tall', () => {
    const view = feedbackSheetView(model(), handlers)
    for (const text of ['Cancel', 'Send'])
      expect((buttonFor(view, text)?.props as any).layout.minHeight).toBeGreaterThanOrEqual(44)
  })

  test('text and buttons keep 4.5:1 contrast in both schemes', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = SHEET_STYLE.colors[scheme]
      for (const text of [c.title, c.body, c.error]) expect(contrast(text, c.background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(c.body, c.inputBackground)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(c.primaryText, c.primary)).toBeGreaterThanOrEqual(4.5)
      // The switch is a control, not text: 3:1 against the card.
      expect(contrast(c.switchOn, c.background)).toBeGreaterThanOrEqual(3)
      expect(contrast(c.switchOff, c.background)).toBeGreaterThanOrEqual(1.5)
    }
  })
})
