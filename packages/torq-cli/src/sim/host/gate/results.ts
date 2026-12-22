// What the check of a session leaves (docs/designs/sim-host.md, "Evidence" and "A session"): its result, made of what
// the slot said and what the order said, and the files around it. A slot is a stranger, so what was checked comes from
// the order, and the files a result names are the ones the gate wrote.
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SHOT_NAMES, type ReportVideo } from '../../report/data'
import { writeReports } from '../../report/write'
import { explain } from '../../text'
import type { SimResult } from '../../types'
import type { SlotMessage, StartOrder } from '../protocol'
import type { VideoRecord } from './recorder'

const CHECK = 'check/'

/** The check's own videos, as its report names them. */
const checkVideos = (videos: VideoRecord[]): ReportVideo[] =>
  videos.flatMap(({ name, offsetMs, seconds }) =>
    name.startsWith(CHECK) ? [{ name: name.slice(CHECK.length), offsetMs, seconds }] : [],
  )

/** Writes the check's files. `listed` is false for a result the gate made, which names no files. */
export async function writeCheck(
  folder: string,
  input: { result: SimResult; crash: string | null; log: string[]; videos: VideoRecord[]; listed: boolean },
): Promise<void> {
  const { result, crash, log, listed } = input
  const out = join(folder, 'check')
  const videos = checkVideos(input.videos)
  if (listed)
    result.files = [
      ...SHOT_NAMES.map((name) => `shots/${name}.png`).filter((name) => existsSync(join(out, name))),
      ...videos.map(({ name }) => name),
      ...(existsSync(join(folder, 'app.log')) ? ['app.log'] : []),
      'result.json',
    ]
  const written = await writeReports(out, { result, videos, crash, log }, {})
  if (listed) result.files.push(...written)
  // The design keeps the crash record beside the log, not among the check's files.
  if (crash !== null) renameSync(join(out, 'crash.txt'), join(folder, 'crash.txt'))
  writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
}

/** What a check's result says about what was checked. The gate has it from the order, never from a slot. */
function ordered(order: StartOrder): Pick<SimResult, 'appId' | 'nativeCode' | 'update' | 'build'> {
  const update = order.update as NonNullable<StartOrder['update']>
  const { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode } = order.build
  return {
    appId: order.build.appId,
    nativeCode: order.nativeCode,
    update: {
      commit: order.git.commit,
      dirty: order.git.dirty,
      codeSha256: update.codeSha256,
      assetsSha256: update.assetsSha256,
      frameworkId: update.frameworkId,
    },
    build: { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode },
  }
}

export interface ResultOf {
  id: string
  host: string
  order: StartOrder
}

/** The result a slot sent. The slot does not know the session's name, and may not name files of the gate's. */
export const givenResult = (
  { id, host, order }: ResultOf,
  { result }: Extract<SlotMessage, { t: 'result' }>,
): SimResult => ({ ...result, ...ordered(order), id, session: { host, id, watchUrl: null }, files: [] })

/** The result of a check whose session ended before it had one. */
export const missingResult = (
  { id, host, order }: ResultOf,
  about: { reason: 'stopped' | 'sim_died'; steps: SimResult['steps']; startedAt: string; finishedAt: string },
): SimResult => ({
  v: 1,
  id,
  ...ordered(order),
  result: 'inconclusive',
  exitCode: 3,
  reason: about.reason,
  explanation: explain('inconclusive', about.reason),
  attempts: [],
  sim: null,
  timings: { bootMs: null, firstContactMs: null, downloadMs: null, healthyMs: null },
  steps: about.steps,
  extras: [],
  then: null,
  files: [],
  session: { host, id, watchUrl: null },
  startedAt: about.startedAt,
  finishedAt: about.finishedAt,
})
