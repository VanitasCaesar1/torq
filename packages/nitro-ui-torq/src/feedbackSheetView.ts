import { createElement, type ReactElement } from 'react'
import { BANNER_STYLE, NITRO_FONT_WEIGHT, type BannerScheme } from './banner-style'

// The optional feedback sheet is built the way the banner is: from NitroUI's host elements by name ('View', 'Text' and
// 'TextInput'), so it adds no NitroUI import to the app. NitroUI has no switch, so the switch is a view with a tap.

export interface TorqFeedbackLabels {
  title: string
  placeholder: string
  screenshot: string
  send: string
  cancel: string
  done: string
  sending: string
  sent: string
  queued: string
  failed: string
}

export const DEFAULT_FEEDBACK_LABELS: TorqFeedbackLabels = {
  title: 'Send feedback',
  placeholder: 'What happened?',
  screenshot: 'Include a screenshot',
  send: 'Send',
  cancel: 'Cancel',
  done: 'Done',
  sending: 'Sending…',
  sent: 'Thank you. Your feedback was sent.',
  queued: 'Saved. It will be sent when you are back online.',
  failed: 'Your feedback could not be saved. Try again.',
}

/** The sheet's values, in points. Colours of the banner's cards are reused, so the two look alike. */
export const SHEET_STYLE = {
  radius: BANNER_STYLE.radius,
  cornerCurve: BANNER_STYLE.cornerCurve,
  borderWidth: BANNER_STYLE.borderWidth,
  padding: 14,
  gap: 12,
  inputHeight: 120,
  inputRadius: 10,
  /** The switch: a 51 × 31 track with a 27 pt knob, as iOS draws it. */
  switchWidth: 51,
  switchHeight: 31,
  knob: 27,
  knobInset: 2,
  /** Buttons are at least 44 pt tall, the touch target everywhere. */
  buttonHeight: 44,
  buttonRadius: 10,
  buttonPaddingHorizontal: 18,
  title: BANNER_STYLE.title,
  body: BANNER_STYLE.body,
  label: { fontSize: 15, lineHeight: 20, fontWeight: 400 as const },
  button: { fontSize: 15, lineHeight: 20, fontWeight: 600 as const },
  colors: {
    light: {
      ...BANNER_STYLE.colors.light,
      inputBackground: '#F4F5F8',
      switchOff: '#C9CDD6',
      switchOn: '#0A5BD8',
      knob: '#FFFFFF',
      primary: '#0A5BD8',
      primaryText: '#FFFFFF',
      primaryDisabled: '#B7C4DC',
      error: '#B3261E',
    },
    dark: {
      ...BANNER_STYLE.colors.dark,
      inputBackground: '#262A33',
      switchOff: '#4A505C',
      switchOn: '#6EA8FF',
      knob: '#FFFFFF',
      primary: '#6EA8FF',
      primaryText: '#0B1220',
      primaryDisabled: '#3B4558',
      error: '#F2B8B5',
    },
  },
} as const

export type SheetPhase = 'editing' | 'sending' | 'sent' | 'queued' | 'error'

export interface SheetModel {
  phase: SheetPhase
  /** What the input starts with, when it is drawn again. */
  message: string
  screenshot: boolean
  /** Send does something: there is text, and nothing is being sent. */
  canSend: boolean
  labels: TorqFeedbackLabels
  scheme: BannerScheme
}

type Gestures = unknown[] | undefined

export interface SheetHandlers {
  /** The ref of the text input: it wires the input's text changes. Returns what to run when the input goes away. */
  attachInput: (input: any) => (() => void) | void
  toggle: Gestures
  send: Gestures
  cancel: Gestures
  done: Gestures
}

function label(
  text: string,
  color: string,
  style: { fontSize: number; lineHeight: number; fontWeight: 400 | 500 | 600 },
) {
  return createElement(
    'Text',
    { color, fontSize: style.fontSize, lineHeight: style.lineHeight, fontWeight: NITRO_FONT_WEIGHT[style.fontWeight] },
    text,
  )
}

function button(text: string, fill: string | undefined, color: string, gestures: Gestures): ReactElement {
  const s = SHEET_STYLE
  return createElement(
    'View',
    {
      layout: {
        minHeight: s.buttonHeight,
        paddingHorizontal: s.buttonPaddingHorizontal,
        alignItems: 'center',
        justifyContent: 'center',
      },
      style: { background: fill, cornerRadius: s.buttonRadius, cornerCurve: s.cornerCurve },
      gestureRecognizers: gestures,
    },
    label(text, color, s.button),
  )
}

function switchView(on: boolean, scheme: BannerScheme, gestures: Gestures): ReactElement {
  const s = SHEET_STYLE
  const colors = s.colors[scheme]
  const travel = s.switchWidth - s.knob - 2 * s.knobInset
  return createElement(
    'View',
    {
      layout: { width: s.switchWidth, height: s.switchHeight },
      style: { background: on ? colors.switchOn : colors.switchOff, cornerRadius: s.switchHeight / 2 },
      gestureRecognizers: gestures,
    },
    createElement('View', {
      layout: {
        position: 'absolute',
        width: s.knob,
        height: s.knob,
        top: s.knobInset,
        left: s.knobInset + (on ? travel : 0),
      },
      style: { background: colors.knob, cornerRadius: s.knob / 2 },
    }),
  )
}

/** The sheet, drawn from `SHEET_STYLE`. Exported for the tests. */
export function feedbackSheetView(model: SheetModel, handlers: SheetHandlers): ReactElement {
  const s = SHEET_STYLE
  const colors = s.colors[model.scheme]
  const { labels, phase } = model
  const finished = phase === 'sent' || phase === 'queued'
  const status =
    phase === 'sending'
      ? labels.sending
      : phase === 'sent'
        ? labels.sent
        : phase === 'queued'
          ? labels.queued
          : phase === 'error'
            ? labels.failed
            : null

  const form = finished
    ? []
    : [
        createElement('TextInput', {
          key: 'input',
          multiline: true,
          initialText: model.message,
          placeholder: labels.placeholder,
          ref: handlers.attachInput,
          layout: { height: s.inputHeight, overflow: 'hidden' },
          style: { background: colors.inputBackground, cornerRadius: s.inputRadius, cornerCurve: s.cornerCurve },
        }),
        createElement(
          'View',
          {
            key: 'screenshot',
            layout: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: s.gap },
          },
          createElement('View', { layout: { flex: 1 } }, label(labels.screenshot, colors.body, s.label)),
          switchView(model.screenshot, model.scheme, handlers.toggle),
        ),
      ]

  const buttons = finished
    ? [button(labels.done, colors.primary, colors.primaryText, handlers.done)]
    : [
        button(labels.cancel, undefined, colors.body, handlers.cancel),
        button(
          labels.send,
          model.canSend ? colors.primary : colors.primaryDisabled,
          colors.primaryText,
          model.canSend ? handlers.send : undefined,
        ),
      ]

  return createElement(
    'View',
    {
      layout: { flexDirection: 'column', padding: s.padding, gap: s.gap, borderWidth: s.borderWidth },
      style: {
        background: colors.background,
        borderColor: colors.border,
        cornerRadius: s.radius,
        cornerCurve: s.cornerCurve,
      },
    },
    label(labels.title, colors.title, s.title),
    ...form,
    status === null
      ? null
      : createElement(
          'Text',
          {
            color: phase === 'error' ? colors.error : colors.body,
            fontSize: s.body.fontSize,
            lineHeight: s.body.lineHeight,
            fontWeight: NITRO_FONT_WEIGHT[s.body.fontWeight],
          },
          status,
        ),
    createElement('View', { layout: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 } }, ...buttons),
  )
}
