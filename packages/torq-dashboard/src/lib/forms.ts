import type { MouseEvent } from 'react'

/**
 * For a form's Save button, as `onMouseDown`. A mouse press no longer takes focus from the field being edited, so the
 * field's on-blur check doesn't run under the pointer: its message would push the button down between the press and
 * the release, and the click would land beside it. Save checks every field itself and focuses the first one that is
 * wrong. Keyboard and touch are unchanged.
 */
export const keepFieldFocus = (event: MouseEvent) => event.preventDefault()
