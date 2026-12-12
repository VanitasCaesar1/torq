import type { DashRelease, Ramp, RampDetail } from 'torq-protocol'
import { FRAMEWORK_ID } from './helpers'

/** A ramp as the console answers it: v14 on ios/production, step 2 of 4, checked at 14:15 UTC. */
export function rampFixture(overrides: Partial<Ramp> = {}): Ramp {
  return {
    releaseId: '01JG8Q2M-0000-7000-8000-000000000014',
    appId: 'myapp',
    platform: 'ios',
    channel: 'production',
    frameworkId: FRAMEWORK_ID,
    steps: [1, 5, 25, 100],
    step: 1,
    dwellMinutes: 120,
    threshold: 0.05,
    minSample: 50,
    referenceDevices: 16_000,
    state: 'active',
    stepStartedAt: '2026-12-12T12:30:00.000Z',
    stepFrom: 1,
    reason: 'sample',
    detail: detailFixture(),
    checkedAt: '2026-12-12T14:15:00.000Z',
    endReason: null,
    createdBy: 'admin-token',
    createdAt: '2026-12-12T10:30:00.000Z',
    endedBy: null,
    endedAt: null,
    ...overrides,
  }
}

export function detailFixture(overrides: Partial<RampDetail> = {}): RampDetail {
  return {
    n: 34,
    applied: 34,
    failed: 0,
    rate: 0,
    lower: 0,
    upper: 0.102,
    threshold: 0.05,
    minSample: 50,
    elapsedMinutes: 80,
    dwellMinutes: 120,
    capNow: 6,
    capAtDwell: 8,
    comparison: {
      releaseId: '01JG8Q2M-0000-7000-8000-000000000013',
      label: 13,
      n: 2000,
      failed: 20,
      verdict: 'too_few_a',
      points: null,
    },
    gates: {
      failure_cap: 'passed',
      failure_rate: 'passed',
      regression: 'passed',
      dwell: 'waiting',
      sample: 'waiting',
      rate_high: 'passed',
    },
    ...overrides,
  }
}

/** The console's view of v14: rollout 5%, live, with a ramp. */
export function dashRelease(overrides: Partial<DashRelease> = {}): DashRelease {
  return {
    seq: 14,
    id: '01JG8Q2M-0000-7000-8000-000000000014',
    label: 14,
    appId: 'myapp',
    platform: 'ios',
    channel: 'production',
    frameworkId: FRAMEWORK_ID,
    manifest: '{}',
    signature: 's',
    bundleSha256: 'h',
    bundleSize: 1,
    rolloutPercent: 5,
    enabled: true,
    paused: false,
    message: null,
    createdAt: '2026-12-12T10:30:00.000Z',
    updatedAt: null,
    state: 'live',
    ...overrides,
  } as DashRelease
}
