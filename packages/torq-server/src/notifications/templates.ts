// Templates (notifications.md, N15): Liquid through `liquidjs`, set up so a template can read no file, loop without end
// or run long. This file has no database import, so `torq notify workflows check` bundles it into the CLI.
//
// What N15 asks for, and where it is done:
//   no file reads         `templates: {}` and `relativeReference: false`; `include`, `render` and `layout` are replaced
//                         by tags that refuse to parse
//   strict                `strictVariables`, `strictFilters`, `ownPropertyOnly`
//   the three limits      `parseLimit` 16,384 characters, `renderLimit` 50 ms, `memoryLimit` 1 MB. liquidjs checks them
//                         between template nodes, so one slow filter can pass them
//   a capped `for`        liquidjs has no loop cap, so `for` stops at 100 items
//   an output check       4 KB per field, after rendering
// Templates read plain objects parsed from JSON: `ownPropertyOnly` still lets `join`, `for` and `reverse` read
// inherited array indices, so nothing but JSON-made values goes in.
import { Context, Emitter, ForTag, Liquid, Tag, Tokenizer, evalToken, type Template, type ValueToken } from 'liquidjs'

/** The longest rendered field. A push body is cut to 4 KB anyway; a longer field is a mistake in the template. */
export const MAX_OUTPUT_BYTES = 4096
/** `parseLimit`: characters of one template. */
const PARSE_LIMIT = 16_384
/** `renderLimit`: milliseconds of one render. */
const RENDER_LIMIT_MS = 50
/** `memoryLimit`: bytes one render may allocate. */
const MEMORY_LIMIT = 1_000_000
/** The most items a `for` loop visits. */
export const MAX_LOOP_ITEMS = 100

/** Counts the templates parsed and rendered, so a test can see that a version is parsed once and shared fields render once. */
export const templateStats = { parses: 0, renders: 0 }

export class TemplateError extends Error {}

/** The name of the variable the capped `for` reads its items from. */
const CAPPED = '__torq_items'

/** `{% include %}`, `{% render %}` and `{% layout %}` read other templates, which Torq has none of. */
function refusedTag(name: string) {
  return class extends Tag {
    constructor(...args: ConstructorParameters<typeof Tag>) {
      super(...args)
      throw new Error(`{% ${name} %} is not available in Torq templates`)
    }
    render() {}
  }
}

/** The built-in `for`, reading at most `MAX_LOOP_ITEMS` items of its collection. */
class CappedFor extends ForTag {
  private readonly source: ValueToken

  constructor(...args: ConstructorParameters<typeof ForTag>) {
    super(...args)
    // The parent reads `this.collection`. It is replaced by a variable that `render` fills with the capped items.
    this.source = this.collection
    this.collection = new Tokenizer(CAPPED).readValue() as ValueToken
  }

  /** The variables the tag reads are the ones the template wrote, not the capped copy's. */
  *arguments() {
    for (const argument of super.arguments()) yield argument === this.collection ? this.source : argument
  }

  *render(ctx: Context, emitter: Emitter) {
    const value: unknown = yield evalToken(this.source, ctx)
    ctx.push({ [CAPPED]: toItems(value).slice(0, MAX_LOOP_ITEMS) })
    try {
      yield* super.render(ctx, emitter)
    } finally {
      ctx.pop()
    }
  }
}

/** What the built-in loop makes of a value that is not a list: a string is one item, an object its entries. */
function toItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return value.length > 0 ? [value] : []
  if (typeof value === 'object') {
    const iterable = value as { [Symbol.iterator]?: () => Iterator<unknown> }
    if (typeof iterable[Symbol.iterator] === 'function') return Array.from(value as Iterable<unknown>)
    return Object.entries(value as Record<string, unknown>)
  }
  return []
}

let engine: Liquid | null = null

function liquid(): Liquid {
  if (engine) return engine
  const made = new Liquid({
    templates: {},
    relativeReference: false,
    strictVariables: true,
    strictFilters: true,
    ownPropertyOnly: true,
    parseLimit: PARSE_LIMIT,
    renderLimit: RENDER_LIMIT_MS,
    memoryLimit: MEMORY_LIMIT,
  })
  for (const name of ['include', 'render', 'layout']) made.registerTag(name, refusedTag(name))
  made.registerTag('for', CappedFor)
  engine = made
  return made
}

export interface ParsedTemplate {
  source: string
  templates: Template[]
  /** The variables the template reads from the scope's top level, such as `data` and `recipient`. */
  roots: ReadonlySet<string>
}

/** Parses a template. Throws `TemplateError` with liquidjs's own sentence (a line and column, never a value). */
export function parseTemplate(source: string): ParsedTemplate {
  templateStats.parses++
  try {
    const templates = liquid().parse(source)
    return { source, templates, roots: new Set(liquid().globalVariablesSync(templates)) }
  } catch (error) {
    throw new TemplateError(error instanceof Error ? error.message : 'the template does not parse')
  }
}

const encoder = new TextEncoder()

/** Renders a template against a scope of plain objects. Throws `TemplateError` for an unknown variable or a limit. */
export function renderTemplate(parsed: ParsedTemplate, scope: Record<string, unknown>): string {
  templateStats.renders++
  let output: string
  try {
    output = liquid().renderSync(parsed.templates, scope) as string
  } catch (error) {
    throw new TemplateError(error instanceof Error ? error.message : 'the template does not render')
  }
  if (encoder.encode(output).length > MAX_OUTPUT_BYTES) {
    throw new TemplateError(`the output is longer than ${MAX_OUTPUT_BYTES} bytes`)
  }
  return output
}
