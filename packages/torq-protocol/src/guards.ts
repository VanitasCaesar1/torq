// Checks the manifest and the API's validators share, so each is written (and shipped in the device Worker) once.

export const SLUG = /^[a-z0-9-]{1,64}$/
export const HEX64 = /^[0-9a-f]{64}$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
