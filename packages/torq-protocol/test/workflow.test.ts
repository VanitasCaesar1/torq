import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import schema from '../src/workflow.schema.json'
import { MAX_STEPS_TOTAL, parseDuration, validateWorkflow } from '../src/workflow'

// A small evaluator for the part of JSON Schema that `workflow.schema.json` uses, so the test needs no dependency.
type Schema = Record<string, unknown>

function resolve(root: Schema, ref: string): Schema {
  let node: unknown = root
  for (const part of ref.replace(/^#\//, '').split('/')) node = (node as Record<string, unknown>)[part]
  return node as Schema
}

function typeOk(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return Number.isInteger(value)
    case 'number':
      return typeof value === 'number'
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    default:
      throw new Error(`unsupported type ${type}`)
  }
}

function valid(root: Schema, node: Schema, value: unknown): boolean {
  if (typeof node.$ref === 'string' && !valid(root, resolve(root, node.$ref), value)) return false
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? (node.type as string[]) : [node.type as string]
    if (!types.some((type) => typeOk(type, value))) return false
  }
  if ('const' in node && value !== node.const) return false
  if (Array.isArray(node.enum) && !node.enum.includes(value)) return false
  if (typeof value === 'string') {
    if (typeof node.pattern === 'string' && !new RegExp(node.pattern).test(value)) return false
    if (typeof node.maxLength === 'number' && value.length > node.maxLength) return false
  }
  if (typeof value === 'number') {
    if (typeof node.minimum === 'number' && value < node.minimum) return false
    if (typeof node.maximum === 'number' && value > node.maximum) return false
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === 'number' && value.length < node.minItems) return false
    if (typeof node.maxItems === 'number' && value.length > node.maxItems) return false
    if (node.items && !value.every((item) => valid(root, node.items as Schema, item))) return false
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const properties = (node.properties ?? {}) as Record<string, Schema>
    if (Array.isArray(node.required) && !node.required.every((name) => name in record)) return false
    if (typeof node.maxProperties === 'number' && Object.keys(record).length > node.maxProperties) return false
    for (const [name, entry] of Object.entries(record)) {
      if (node.propertyNames && !valid(root, node.propertyNames as Schema, name)) return false
      if (name in properties) {
        if (!valid(root, properties[name] as Schema, entry)) return false
      } else if (node.additionalProperties === false) return false
      else if (
        typeof node.additionalProperties === 'object' &&
        !valid(root, node.additionalProperties as Schema, entry)
      )
        return false
    }
  }
  if (node.not && valid(root, node.not as Schema, value)) return false
  if (Array.isArray(node.anyOf) && !node.anyOf.some((option) => valid(root, option as Schema, value))) return false
  if (Array.isArray(node.oneOf) && node.oneOf.filter((option) => valid(root, option as Schema, value)).length !== 1)
    return false
  if (Array.isArray(node.allOf) && !node.allOf.every((part) => valid(root, part as Schema, value))) return false
  if (node.if) {
    if (valid(root, node.if as Schema, value)) {
      if (node.then && !valid(root, node.then as Schema, value)) return false
    } else if (node.else && !valid(root, node.else as Schema, value)) return false
  }
  return true
}

const dir = join(import.meta.dir, 'fixtures', 'workflows')
const fixtures = readdirSync(dir).filter((name) => name.endsWith('.json'))

describe('workflow validator and JSON Schema', () => {
  test('there are fixtures of both kinds', () => {
    expect(fixtures.filter((name) => name.startsWith('valid-')).length).toBeGreaterThanOrEqual(3)
    expect(fixtures.filter((name) => name.startsWith('invalid-')).length).toBeGreaterThanOrEqual(20)
  })

  for (const name of fixtures) {
    test(`${name} is ${name.startsWith('valid-') ? 'accepted' : 'refused'} by both`, () => {
      const value = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown
      const expected = name.startsWith('valid-')
      const errors = validateWorkflow(value)
      expect(errors.length === 0).toBe(expected)
      expect(valid(schema as Schema, schema as Schema, value)).toBe(expected)
      if (!expected) for (const error of errors) expect(error.message).not.toBe('')
    })
  }

  test('an error names the field', () => {
    const errors = validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'push' }, { type: 'push', badge: 'x' }] })
    expect(errors.map((error) => error.path)).toEqual(['steps[1].badge'])
  })

  test('rules a schema cannot say: a ref used twice, from after to, nesting and the step total', () => {
    const push = { type: 'push', ref: 'a' }
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [push, push] }).map((error) => error.path)).toEqual([
      'steps[1].ref',
    ])
    const window = { type: 'delay', window: { days: ['mon'], from: '18:00', to: '09:00' } }
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [window] })[0]?.path).toBe('steps[0].window')
    const deep = (depth: number): unknown =>
      depth === 0 ? { type: 'push' } : { type: 'branch', branches: [{ steps: [deep(depth - 1)] }] }
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [deep(3)] })).toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [deep(4)] }).length).toBeGreaterThan(0)
    const many = Array.from({ length: MAX_STEPS_TOTAL + 1 }, (_, index) => ({
      type: 'branch',
      branches: [{ steps: [{ type: 'push' }] }],
      ref: `r${index}`,
    }))
    expect(validateWorkflow({ key: 'a', app: 'b', steps: many.slice(0, 50) })).toEqual([])
    expect(
      validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'branch', branches: [{ steps: many.slice(0, 50) }] }] }),
    ).not.toEqual([])
  })

  test('a workflow has at most one batch step', () => {
    const batch = { type: 'batch', window: '10m' }
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [batch] })).toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [batch, batch] }).map((error) => error.path)).toEqual([
      'steps[1]',
    ])
    const inBranch = { type: 'branch', branches: [{ steps: [batch] }], default: { steps: [batch] } }
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [inBranch] }).length).toBe(1)
  })

  test('limits on durations', () => {
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'delay', for: '366d' }] })).not.toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'delay', for: '365d' }] })).toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'throttle', window: '32d' }] })).not.toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'push', ttl: '29d' }] })).not.toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'batch', window: '91d' }] })).not.toEqual([])
    expect(validateWorkflow({ key: 'a', app: 'b', steps: [{ type: 'batch', window: '90d' }] })).toEqual([])
  })

  test('parseDuration', () => {
    expect(parseDuration('90s')).toBe(90)
    expect(parseDuration('10m')).toBe(600)
    expect(parseDuration('2h')).toBe(7200)
    expect(parseDuration('1d')).toBe(86_400)
    expect(parseDuration('2w')).toBe(1_209_600)
    expect(parseDuration('0m')).toBeNull()
    expect(parseDuration('10')).toBeNull()
    expect(parseDuration('1 h')).toBeNull()
  })
})
