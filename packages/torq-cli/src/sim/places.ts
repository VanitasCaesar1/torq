// Where an update's error came from, as a file and a line (docs/designs/simulators.md, "Results"). The app names places
// in the compiled code. The update's source map says which lines those are, and it never leaves this machine: a sim host
// gives its result with the numbers, and they are named here.
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { symbolicate, type Position } from 'torq-protocol/symbolicate'
import { parseMapBytes } from '../commands/symbolicate'
import type { SignedPackage, SimResult } from './types'

/** The step that carries the places. */
export const PLACES_STEP = 'The app named where the error came from'

const OFFSETS = /^\d+(\.\d+)*$/

const text = ({ source, line, column }: Position): string => `${source}:${line}:${column}`

/**
 * Whether the place is where an error class of the app's makes the error, which Hermes puts before the place that threw
 * it: the class's first line, or the call of `super` in its constructor.
 */
function makesError(root: string, { source, line }: Position): boolean {
  try {
    const code = readFileSync(resolve(root, source), 'utf8').split('\n')[line - 1] ?? ''
    return /\bclass\b.*\bextends\b/.test(code) || /\bsuper\s*\(/.test(code)
  } catch {
    return false
  }
}

/**
 * Names the places in the result of an update that threw, with paths from the app's folder. A result stays as it is
 * when there is no map, or when the map knows none of the places. Only a rolled back update is looked at: after a
 * healthy one, `safety-net` runs other code.
 */
export function namePlaces(result: SimResult, { sourceMap }: Pick<SignedPackage, 'sourceMap'>, root: string): void {
  if (sourceMap === undefined || result.result !== 'rolled_back' || result.reason !== 'js_error') return
  const steps = result.steps.filter(({ what, detail }) => what === PLACES_STEP && OFFSETS.test(detail ?? ''))
  if (steps.length === 0) return
  let map: Parameters<typeof symbolicate>[0]
  try {
    ;({ map } = parseMapBytes(sourceMap, 'the source map of the update'))
  } catch {
    // The numbers are still there, and they never decide a result.
    return
  }
  // A map has whole paths for files outside the app's folder, as in a monorepo. They would show the person's own folders.
  const fromRoot = (place: Position | null): Position | null =>
    place === null || !isAbsolute(place.source)
      ? place
      : { ...place, source: relative(root, place.source).split(sep).join('/') }
  let from: Position | null = null
  for (const step of steps) {
    const offsets = (step.detail as string).split('.')
    const places = symbolicate(map, offsets.map(Number)).map(fromRoot)
    const known = places.filter((place) => place !== null)
    if (known.length === 0) continue
    step.detail = places.map((place, i) => (place === null ? (offsets[i] as string) : text(place))).join(', ')
    // The app's own code is what the reader can change, also when a library threw.
    const own = known.filter(({ source }) => !source.includes('node_modules/'))
    from = own.find((place) => !makesError(root, place)) ?? own[0] ?? (known[0] as Position)
  }
  if (from !== null) result.explanation += ` The error came from ${text(from)}.`
}
