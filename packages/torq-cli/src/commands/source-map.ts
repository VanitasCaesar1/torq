// `torq source-map upload` (error-reports.md, "torq source-map upload"): stores a map that `torq publish` could not, or
// a rebuilt one. The map must belong to the release's bundle; a stored map is kept unless `--replace` is given.
import { sha256Hex } from 'torq-protocol'
import { ConsoleApi } from '../api'
import type { ParsedCommand } from '../args'
import { MAX_MAP_BYTES } from '../bundle/maps'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { isMissingRoute, readMapFile, releaseBundleSha, resolveTarget } from './symbolicate'
import { sizeText } from './publish'

/** Runs `torq source-map <subcommand>`; `upload` is the only one. */
export async function runSourceMap(ctx: Context, parsed: ParsedCommand): Promise<void> {
  const file = parsed.positionals[0] as string
  const replace = parsed.values.replace === true
  const { map, gzip } = await readMapFile(ctx, file)
  if (gzip.byteLength > MAX_MAP_BYTES) throw new CliError('the map is over 25 MiB')
  const own = map.x_torq?.bundleSha256
  if (typeof own !== 'string') {
    throw new CliError(
      `${file} does not say which bundle it is for (x_torq.bundleSha256): it was not made by torq publish`,
    )
  }

  const target = await resolveTarget(ctx, parsed.values, 'torq source-map upload')
  // The map is checked against the release before anything is stored.
  let releaseSha: string
  try {
    releaseSha = await releaseBundleSha(ctx, target)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && error.code === 'not_found') {
      throw new CliError(`no release ${target.ref}: a map can only be stored for a release that exists`)
    }
    throw error
  }
  if (own.toLowerCase() !== releaseSha.toLowerCase()) {
    throw new CliError(
      `${file} is for another bundle (${own.slice(0, 12)}…); ${target.ref} is ${releaseSha.slice(0, 12)}…. Nothing was uploaded`,
    )
  }

  try {
    const api = new ConsoleApi(target.console, target.token, ctx.fetch)
    const { sourceMap } = await api.putSourceMap(target.releaseId, gzip, await sha256Hex(gzip), { replace })
    ctx.out(`Source map: ${sizeText(sourceMap.bytes)} stored for ${target.ref}`)
  } catch (error) {
    if (isMissingRoute(error))
      throw new CliError('this server is too old to store source maps; run `torq deploy` to upgrade it')
    if (error instanceof HttpError && error.status === 409) {
      throw new CliError(`${target.ref} already has a source map. Add --replace to replace it`)
    }
    throw error
  }
}
