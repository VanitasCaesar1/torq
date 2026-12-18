// `torq notify workflows check` (notifications.md, section 3, "Checks"): the schema, every template parsed and rendered
// against the file's `sample`, unknown variables refused, and the size of the APNs and FCM payloads of each push. The
// server runs the first part again on every push. This file has no database import, so the CLI bundles it.
import { validateWorkflow, type Workflow, type WorkflowError, type WorkflowStep } from 'torq-protocol/workflow'
import { buildApns, buildFcm, type PushOptions } from './payload'
import { compileProgram, type Scope } from './steps'
import { parseTemplate, renderTemplate, TemplateError } from './templates'

export interface PayloadSize {
  /** The step, such as `steps[2]`. */
  path: string
  /** Bytes of the APNs body; null for a silent push to Android, or when it can not be made to fit. */
  apnsBytes: number | null
  fcmBytes: number | null
  /** True when the payload had to be cut to fit 4 KB. */
  truncated: boolean
}

export interface CheckReport {
  errors: WorkflowError[]
  payloads: PayloadSize[]
}

/** The scope `check` renders against: the sample's values over plain defaults. */
function sampleScope(workflow: Workflow, refs: string[]): Scope {
  const sample = workflow.sample ?? {}
  return {
    data: sample.data ?? {},
    recipient: { kind: 'user', id: 'sample-user', locale: 'en', timezone: 'UTC', ...sample.recipient },
    install: {
      platform: 'ios',
      channel: 'production',
      binaryVersion: '1.0.0',
      framework: 'nitro-ui',
      ...sample.install,
    },
    refs: Object.fromEntries(refs.map((ref) => [ref, { status: 'queued' }])),
  }
}

function refsOf(steps: WorkflowStep[]): string[] {
  const found: string[] = []
  for (const step of steps) {
    if (step.ref !== undefined) found.push(step.ref)
    if (step.type === 'branch') {
      for (const branch of step.branches) found.push(...refsOf(branch.steps))
      found.push(...refsOf(step.default?.steps ?? []))
    }
  }
  return found
}

/** Checks a workflow file's content. An empty `errors` list means the workflow can be pushed. */
export function checkWorkflow(definition: unknown): CheckReport {
  const errors = validateWorkflow(definition)
  if (errors.length > 0) return { errors, payloads: [] }
  const workflow = definition as Workflow
  const compiled = compileProgram(workflow)
  if (compiled.errors.length > 0) return { errors: compiled.errors, payloads: [] }

  const scope = sampleScope(workflow, refsOf(workflow.steps))
  const sample = workflow.sample?.data ?? {}
  const payloads: PayloadSize[] = []
  const problems: WorkflowError[] = []

  const render = (source: string | undefined, path: string): string | null => {
    if (source === undefined) return null
    try {
      return renderTemplate(parseTemplate(source), { ...scope })
    } catch (error) {
      problems.push({ path, message: error instanceof TemplateError ? error.message : 'the template does not render' })
      return null
    }
  }

  const walk = (steps: WorkflowStep[], prefix: string): void => {
    steps.forEach((step, index) => {
      const path = `${prefix}[${index}]`
      if (step.type === 'batch') {
        render(step.key, `${path}.key`)
        // The steps after it see a digest of two sample activities.
        const activity = { actor: 'Sample actor', ...sample }
        scope.activities = [activity, activity]
        scope.total_activities = 2
        scope.actors = ['Sample actor']
        scope.total_actors = 1
      } else if (step.type === 'delay') render(step.until, `${path}.until`)
      else if (step.type === 'throttle') render(step.key, `${path}.key`)
      else if (step.type === 'push' || step.type === 'inbox') {
        const title = render(step.title, `${path}.title`)
        const body = render(step.body, `${path}.body`)
        const url = render(step.url, `${path}.url`)
        const data: Record<string, string> = {}
        for (const [name, source] of Object.entries(step.data ?? {})) {
          const text = render(source, `${path}.data.${name}`)
          if (text !== null) data[name] = text
        }
        if (step.type === 'push') {
          const options: PushOptions = {}
          if (step.silent === true) options.silent = true
          if (step.sound !== undefined) options.sound = step.sound
          if (typeof step.badge === 'number') options.badge = step.badge
          if (step.urgent !== undefined) options.urgent = step.urgent
          if (step.channelId !== undefined) options.channelId = step.channelId
          const content = {
            messageId: '01SAMPLE00000000000000000',
            workflowKey: workflow.key,
            title,
            body,
            url,
            data,
            options,
          }
          const apns = buildApns(content, 'com.example.app', 0)
          const fcm = buildFcm(content, { field: 'token', value: 'x'.repeat(163) })
          if (apns === null || fcm === null) {
            problems.push({ path, message: 'the push does not fit in 4 KB, even with its text cut' })
          } else {
            payloads.push({
              path,
              apnsBytes: new TextEncoder().encode(apns.body).length,
              fcmBytes: new TextEncoder().encode(fcm.body).length,
              truncated: apns.truncated || fcm.truncated,
            })
          }
        }
      } else {
        step.branches.forEach((branch, number) => walk(branch.steps, `${path}.branches[${number}].steps`))
        if (step.default) walk(step.default.steps, `${path}.default.steps`)
      }
    })
  }
  walk(workflow.steps, 'steps')
  return { errors: problems, payloads }
}
