import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** The box in a Settings section's title row where its one primary action goes. The layout owns it. */
export const SectionActionSlot = createContext<HTMLElement | null>(null)

/**
 * A section's action, drawn in the title row: at the right of the title from 640 px, and beside the section select
 * under it. The section owns what it does and the layout owns where it sits.
 */
export function SectionAction({ children }: { children: ReactNode }) {
  const slot = useContext(SectionActionSlot)
  return slot ? createPortal(children, slot) : null
}
