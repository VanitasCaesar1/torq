// Where an update's error came from, as a file and a line (docs/designs/simulators.md, "Results"). The app names places
// in the compiled code. The update's source map says which lines those are, and it never leaves this machine: a sim host
// gives its result with the numbers, and they are named here.
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { positionsAfter, symbolicate, type ComposedMap, type Position } from 'torq-protocol/symbolicate'
import { parseMapBytes } from '../commands/symbolicate'
import type { SignedPackage, SimResult } from './types'

/** The step that carries the places. */
export const PLACES_STEP = 'The app named where the error came from'

const OFFSETS = /^\d+(\.\d+)*$/

const text = ({ source, line, column }: Position): string => `${source}:${line}:${column}`

/** The source's line, or nothing when it can't be read. */
function lineAt(root: string, { source, line }: Position): string {
  try {
    return readFileSync(resolve(root, source), 'utf8').split('\n')[line - 1] ?? ''
  } catch {
    return ''
  }
}

/**
 * Whether the place is where an error class of the app's makes the error, which Hermes puts before the place that threw
 * it: the class's first line, or the call of `super` in its constructor.
 */
function makesError(root: string, place: Position): boolean {
  const code = lineAt(root, place)
  return /\bclass\b.*\bextends\b/.test(code) || /\bsuper\s*\(/.test(code)
}

/**
 * Where an error is thrown that was made at this offset. hermesc often puts the constructor into the function that
 * throws, and then the stack has no place for the `throw`. It follows in the same function.
 */
const throwAfter = (map: ComposedMap, offset: number, root: string): Position | undefined =>
  positionsAfter(map, offset).find((place) => /^throw\b/.test(lineAt(root, place).slice(place.column - 1)))

/**
 * Names the places in the result of an update that threw, with paths from the app's folder. A result stays as it is
 * when there is no map, or when the map knows none of the places. Only a rolled back update is looked at: after a
 * healthy one, `safety-net` runs other code.
 */
export function namePlaces(result: SimResult, { sourceMap }: Pick<SignedPackage, 'sourceMap'>, root: string): void {
  if (sourceMap === undefined || result.result !== 'rolled_back' || result.reason !== 'js_error') return
  const steps = result.steps.filter(({ what, detail }) => what === PLACES_STEP && OFFSETS.test(detail ?? ''))
  if (steps.length === 0) return
  let map: ComposedMap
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
    const known = places.flatMap((place, i) => (place === null ? [] : [{ place, offset: Number(offsets[i]) }]))
    if (known.length === 0) continue
    step.detail = places.map((place, i) => (place === null ? (offsets[i] as string) : text(place))).join(', ')
    // The app's own code is what the reader can change, also when a library threw.
    const own = known.filter(({ place }) => !place.source.includes('node_modules/'))
    from = (own[0] ?? (known[0] as (typeof known)[number])).place
    for (const { place, offset } of own) {
      const thrown = makesError(root, place) ? throwAfter(map, offset, root) : place
      if (thrown === undefined) continue
      from = fromRoot(thrown) as Position
      break
    }
  }
  if (from !== null) result.explanation += ` The error came from ${text(from)}.`
}
