/** The one `TORQ_*` variable a child process may still see. */
const KEPT = 'TORQ_EXPERIMENTAL_SHIP'

/**
 * A copy of `env` for a process the CLI starts: no `TORQ_*` variable except `TORQ_EXPERIMENTAL_SHIP`, none of
 * `extraSecretNames` (the variables a `--*-password-env` flag names), and no undefined values. A process that needs a
 * store password gets it added back by its caller. `env` is not changed.
 */
export function childEnv(
  env: Record<string, string | undefined>,
  extraSecretNames: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (name.startsWith('TORQ_') && name !== KEPT) continue
    if (extraSecretNames.includes(name)) continue
    out[name] = value
  }
  return out
}
