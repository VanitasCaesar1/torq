import { RampPanel } from '@/components/ramp-panel'
import { panelModel } from '@/lib/ramps'

/**
 * The release page's Ramp panel with its view model. Both are here, and not in the page, so the ramp's code (its
 * formatting and the gate maths from `torq-protocol`) loads after the first paint, as the dialogs do (`useIdleLoad`).
 */
export function RampSection(input: Parameters<typeof panelModel>[0]) {
  return <RampPanel model={panelModel(input)} />
}
