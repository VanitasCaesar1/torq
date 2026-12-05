import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { BannerScheme } from './banner-style'
import type { FeedbackResult } from './feedback'
import { sendTorqFeedback } from './feedbackRuntime'
import {
  DEFAULT_FEEDBACK_LABELS,
  feedbackSheetView,
  type SheetPhase,
  type TorqFeedbackLabels,
} from './feedbackSheetView'
import { subscribeToScheme, systemScheme, tapRecognizer } from './nativeUi'

export type { TorqFeedbackLabels }

/** The sheet is not drawn for this long before a screenshot, so the screenshot shows the app and not the sheet. */
const CAPTURE_DELAY_MS = 120

export interface TorqFeedbackSheetProps {
  /** Defaults to the system's light or dark setting. */
  scheme?: BannerScheme
  /** The name of the screen the report comes from. Cut to 128 characters. */
  screen?: string
  /** The sheet's texts, for another language. Any you leave out keep their English default. */
  labels?: Partial<TorqFeedbackLabels>
  /** Cancel, and Done once the report is sent or saved. The app removes the sheet. */
  onClose?: () => void
  /** The report was sent (`number` is its number) or saved to send later (`number` is null). */
  onSent?: (result: FeedbackResult) => void
}

/**
 * An optional sheet for feedback: a text field, a switch for a screenshot (off until the person turns it on) and Send.
 * It is a card in your layout, like `<TorqAnnouncementBanner />`; show it where you want it and remove it in `onClose`.
 * With the screenshot on, the sheet disappears for a moment while the window is captured. To draw your own, call
 * `Torq.sendFeedback`.
 */
export function TorqFeedbackSheet({ scheme, screen, labels, onClose, onSent }: TorqFeedbackSheetProps) {
  const system = useSyncExternalStore(subscribeToScheme, systemScheme)
  const [phase, setPhase] = useState<SheetPhase | 'capturing'>('editing')
  const [screenshot, setScreenshot] = useState(false)
  const [hasText, setHasText] = useState(false)
  // The text lives in a ref, so typing does not draw the sheet again. It is drawn again after a screenshot, from here.
  const message = useRef('')
  const mounted = useRef(true)
  const latest = useRef({ screen, onClose, onSent, screenshot })
  latest.current = { screen, onClose, onSent, screenshot }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const start = (withScreenshot: boolean) => {
    const { screen: name, onSent: done } = latest.current
    // `sendTorqFeedback` takes the screenshot before its first `await`, so the sheet may be drawn again at once.
    const pending = sendTorqFeedback({ message: message.current, screen: name, screenshot: withScreenshot })
    setPhase('sending')
    pending.then(
      (result) => {
        try {
          done?.(result)
        } catch {
          // The app's callback is its own.
        }
        if (mounted.current) setPhase(result.number === null ? 'queued' : 'sent')
      },
      () => {
        if (mounted.current) setPhase('error')
      },
    )
  }

  useEffect(() => {
    if (phase !== 'capturing') return
    const timer = setTimeout(() => start(true), CAPTURE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [phase])

  const gestures = useMemo(() => {
    const send = () => {
      if (message.current.trim() === '') return
      if (latest.current.screenshot) setPhase('capturing')
      else start(false)
    }
    return {
      toggle: tapRecognizer(() => setScreenshot((on) => !on)),
      send: tapRecognizer(send),
      cancel: tapRecognizer(() => latest.current.onClose?.()),
      done: tapRecognizer(() => latest.current.onClose?.()),
    }
  }, [])
  useEffect(
    () => () => {
      for (const gesture of Object.values(gestures)) gesture?.dispose()
    },
    [gestures],
  )

  const attachInput = useMemo(
    () => (input: any) => {
      if (input === null || input === undefined) return
      try {
        const subscription = input.addOnTextChangedListener((change: { text: string }) => {
          message.current = change.text
          setHasText(change.text.trim() !== '')
        })
        return () => subscription.remove()
      } catch {
        return undefined
      }
    },
    [],
  )

  // Hidden for the capture; the input is drawn again afterwards with what was typed.
  if (phase === 'capturing') return null
  return feedbackSheetView(
    {
      phase,
      message: message.current,
      screenshot,
      canSend: hasText && phase !== 'sending',
      labels: { ...DEFAULT_FEEDBACK_LABELS, ...labels },
      scheme: scheme ?? system,
    },
    {
      attachInput,
      toggle: gestures.toggle && [gestures.toggle],
      send: gestures.send && [gestures.send],
      cancel: gestures.cancel && [gestures.cancel],
      done: gestures.done && [gestures.done],
    },
  )
}
