import type { DashRelease } from 'torq-protocol'

/** Every action a release page can offer. `copy` is "Copy release id", which opens nothing. */
export type ActionId = 'stop' | 'pause' | 'raise' | 'unpause' | 'enable' | 'rollback' | 'copy'

export interface ActionSet {
  /** The buttons on the page, in order, the primary last. */
  row: ActionId[]
  /** The filled one, if the state has one. */
  primary: ActionId | null
  /** What the `…` menu holds beyond the row. */
  menu: ActionId[]
}

/**
 * The "Release actions" table (docs/designs/dashboard.md, Release actions by state). A button that doesn't apply is
 * hidden. `alert` is whether the release has an open alert, and `canRollBack` whether the channel has another enabled
 * release to go back to.
 *
 * | State                       | Row                       | Primary          |
 * | Rolling out, no alert       | stop, pause, raise        | none             |
 * | Rolling out, an open alert  | stop, pause (raise in …)  | pause            |
 * | Live at 100%                | stop                      | none             |
 * | Paused (under 100%)         | stop, raise, unpause      | unpause, unless an alert is open |
 * | Paused at 100%              | stop, unpause             | unpause, unless an alert is open |
 * | Stopped                     | enable                    | none             |
 */
export function actionsFor(
  release: Pick<DashRelease, 'state' | 'rolloutPercent'>,
  options: { alert: boolean; canRollBack: boolean },
): ActionSet {
  const tail: ActionId[] = [...(options.canRollBack ? (['rollback'] as const) : []), 'copy']
  switch (release.state) {
    case 'stopped':
      return { row: ['enable'], primary: null, menu: tail }
    case 'paused':
      // At 100% there is nothing to raise to, so Raise would open a dialog that can't confirm.
      return {
        row: release.rolloutPercent < 100 ? ['stop', 'raise', 'unpause'] : ['stop', 'unpause'],
        primary: options.alert ? null : 'unpause',
        menu: tail,
      }
    case 'live':
      return { row: ['stop'], primary: null, menu: tail }
    case 'rolling_out':
      return options.alert
        ? { row: ['stop', 'pause'], primary: 'pause', menu: ['raise', ...tail] }
        : { row: ['stop', 'pause', 'raise'], primary: null, menu: tail }
  }
}

/**
 * What the phone's ActionBar holds. Its button is the state's primary action, or `Actions…` when there is none.
 * `Stop release…` is never the bar's own button. `more` is everything else, for the `…` button.
 */
export function barFor(set: ActionSet): { button: ActionId | 'actions'; sheet: ActionId[]; more: ActionId[] } {
  if (set.primary !== null) {
    return {
      button: set.primary,
      sheet: [],
      more: [...set.row.filter((a) => a !== set.primary), ...set.menu],
    }
  }
  return { button: 'actions', sheet: set.row, more: set.menu }
}
