import type { DashRelease, Ramp } from 'torq-protocol'

/** Every action a release page can offer. `copy` is "Copy release id", which opens nothing. */
export type ActionId =
  | 'stop'
  | 'pause'
  | 'raise'
  | 'unpause'
  | 'enable'
  | 'rollback'
  | 'copy'
  | 'ramp-setup'
  | 'ramp-edit'
  | 'ramp-cancel'
  | 'ramp-resume'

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
 * release to go back to. `arm` is true for an arm of a running experiment: its percent belongs to the experiment, so
 * Raise is not offered (the server refuses it with `experiment_arm`), and nor is a ramp. `ramp` is the release's
 * current ramp that the next check won't end (`livingRamp`), or null.
 *
 * | State                       | Row                       | Primary          |
 * | Rolling out, no alert       | stop, pause, raise        | none             |
 * | Rolling out, an open alert  | stop, pause (raise in …)  | pause            |
 * | Live at 100%                | stop                      | none             |
 * | Paused (under 100%)         | stop, raise, unpause      | unpause, unless an alert is open |
 * | Paused at 100%              | stop, unpause             | unpause, unless an alert is open |
 * | Stopped                     | enable                    | none             |
 *
 * The ramp rows of guarded-rollouts.md, section 9. Under 100% a release with no ramp also has `Set up ramp…` in the
 * menu.
 *
 * | Live, ramp active           | stop, pause, edit ramp    | none (pause with an open alert); menu: raise, cancel ramp |
 * | Paused, ramp active         | stop, raise, unpause      | unpause, unless an alert is open; menu: edit ramp, cancel ramp |
 * | Paused, ramp held           | stop, resume ramp         | none; menu: unpause (it ends the ramp), cancel ramp |
 */
export function actionsFor(
  release: Pick<DashRelease, 'state' | 'rolloutPercent'>,
  options: { alert: boolean; canRollBack: boolean; arm?: boolean; ramp?: Pick<Ramp, 'state'> | null },
): ActionSet {
  const set = withRamp(baseActions(release, options), release, options)
  if (!options.arm) return set
  const withoutRaise = (ids: ActionId[]) => ids.filter((id) => id !== 'raise')
  return { ...set, row: withoutRaise(set.row), menu: withoutRaise(set.menu) }
}

/** Puts the ramp's actions into the state's row and menu. The menu keeps `Roll back…` and `Copy release id` last. */
function withRamp(
  set: ActionSet,
  release: Pick<DashRelease, 'state' | 'rolloutPercent'>,
  options: { alert: boolean; arm?: boolean; ramp?: Pick<Ramp, 'state'> | null },
): ActionSet {
  // An arm's percent belongs to its experiment, and a stopped release has no ramp to set up or change.
  if (options.arm || release.state === 'stopped') return set
  const tail = set.menu.filter((id) => id === 'rollback' || id === 'copy')
  const head = set.menu.filter((id) => id !== 'rollback' && id !== 'copy')
  const ramp = options.ramp ?? null
  if (ramp === null) {
    // At 100% there is nothing above the release's percent to ramp to.
    if (release.rolloutPercent >= 100) return set
    return { ...set, menu: [...head, 'ramp-setup', ...tail] }
  }
  if (ramp.state === 'held') {
    return { row: ['stop', 'ramp-resume'], primary: null, menu: ['unpause', 'ramp-cancel', ...tail] }
  }
  if (release.state === 'paused') {
    return { ...set, menu: [...head, 'ramp-edit', 'ramp-cancel', ...tail] }
  }
  // Live, ramp active: stop, pause, edit ramp. An open alert keeps Pause the primary, last in the row.
  return {
    row: options.alert ? ['stop', 'ramp-edit', 'pause'] : ['stop', 'pause', 'ramp-edit'],
    primary: options.alert ? 'pause' : null,
    menu: ['raise', 'ramp-cancel', ...tail],
  }
}

function baseActions(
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
