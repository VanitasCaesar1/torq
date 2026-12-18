// The console's routes that record uploads of a build to a store (docs/designs/ship.md, D15). The row holds no
// credential or store token. The device Worker never imports this file.
import {
  ValidationError,
  parseCreateStoreUpload,
  parseUpdateStoreUpload,
  type CreateStoreUploadRequest,
  type CreateStoreUploadResponse,
  type StoreName,
  type StoreUpload,
  type StoreUploadState,
  type StoreUploadsResponse,
} from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { pageQuery, platformQuery, requireQuery } from './dash-reads'
import { readObject } from './dash-team'
import { randomToken } from './encoding'
import { HttpError, badRequest, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'

/** The longest `detail` the server keeps. */
const MAX_DETAIL = 1000
/** A row in `uploading` or `processing` this long without a change is shown as stale. */
const STALE_MS = 2 * 60 * 60_000

/** The states a row may move to from each state. They never move back. */
const NEXT: Record<StoreUploadState, readonly StoreUploadState[]> = {
  uploading: ['processing', 'ready', 'failed'],
  processing: ['ready', 'failed'],
  ready: [],
  failed: [],
}

interface UploadRow {
  seq: number
  id: string
  app_id: string
  platform: 'ios' | 'android'
  binary_version: string
  build_number: number
  channel: string
  store: StoreName
  state: StoreUploadState
  store_ref: string | null
  artifact_sha256: string
  artifact_size: number
  commit_sha: string | null
  forced: number
  actor: string
  started_at: string
  updated_at: string
  detail: string | null
}

const SELECT = `SELECT seq, id, app_id, platform, binary_version, build_number, channel, store, state, store_ref,
  artifact_sha256, artifact_size, commit_sha, forced, actor, started_at, updated_at, detail FROM store_uploads`

function toUpload(row: UploadRow, now: Date): StoreUpload {
  const open = row.state === 'uploading' || row.state === 'processing'
  return {
    seq: row.seq,
    id: row.id,
    appId: row.app_id,
    platform: row.platform,
    binaryVersion: row.binary_version,
    buildNumber: row.build_number,
    channel: row.channel,
    store: row.store,
    state: row.state,
    storeRef: row.store_ref,
    artifactSha256: row.artifact_sha256,
    artifactSize: row.artifact_size,
    commit: row.commit_sha,
    forced: row.forced === 1,
    actor: row.actor,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    detail: row.detail,
    stale: open && now.getTime() - Date.parse(row.updated_at) > STALE_MS,
  }
}

/** `POST /v1/dash/store-uploads`: records the start of an upload, in `uploading`, with its audit row. */
export async function createStoreUpload({ env, request, principal }: DashContext): Promise<Response> {
  let req: CreateStoreUploadRequest
  try {
    req = parseCreateStoreUpload(await readObject(request))
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  // The store belongs to the platform: App Store Connect takes iOS builds and Play takes Android ones.
  if (req.store !== (req.platform === 'ios' ? 'app_store' : 'play')) {
    throw badRequest(`store ${req.store} does not take ${req.platform} builds`)
  }
  const at = requestNow(env, request).toISOString()
  const id = randomToken(12)
  const actor = actorOf(principal)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO store_uploads (id, app_id, platform, binary_version, build_number, channel, store, state,
         artifact_sha256, artifact_size, commit_sha, forced, actor, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      req.appId,
      req.platform,
      req.binaryVersion,
      req.buildNumber,
      req.channel,
      req.store,
      req.artifactSha256,
      req.artifactSize,
      req.commit,
      req.forced ? 1 : 0,
      actor,
      at,
      at,
    ),
    env.DB.prepare(`${AUDIT_INSERT} VALUES (?, ?, 'store_upload.started', ?, ?)`).bind(
      at,
      actor,
      `${req.appId}/${req.platform}`,
      JSON.stringify({
        id,
        binaryVersion: req.binaryVersion,
        buildNumber: req.buildNumber,
        channel: req.channel,
        store: req.store,
        forced: req.forced,
      }),
    ),
  ])
  const body: CreateStoreUploadResponse = { id }
  return json(body, 201)
}

/**
 * `PATCH /v1/dash/store-uploads/<id>`: moves a row to its next state. The update checks the state it read, so two
 * requests that race change the row once and the other gets 409.
 */
export async function updateStoreUpload(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  let req
  try {
    req = parseUpdateStoreUpload(await readObject(request))
  } catch (error) {
    if (error instanceof ValidationError) throw badRequest(error.message)
    throw error
  }
  const id = decodeURIComponent(match[1] as string)
  const now = requestNow(env, request)
  const row = await env.DB.prepare(`${SELECT} WHERE id = ?`).bind(id).first<UploadRow>()
  if (!row) throw new HttpError('not_found', 'no such store upload')
  if (!NEXT[row.state].includes(req.state)) {
    throw new HttpError('conflict', `a store upload in ${row.state} can not move to ${req.state}`)
  }
  if (req.state === 'processing' && row.store !== 'app_store') {
    throw new HttpError('conflict', 'only an App Store upload has a processing state')
  }
  const at = now.toISOString()
  const detail = req.detail === undefined ? row.detail : req.detail.slice(0, MAX_DETAIL)
  const storeRef = req.storeRef ?? row.store_ref
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE store_uploads SET state = ?, store_ref = ?, detail = ?, updated_at = ? WHERE id = ? AND state = ?`,
    ).bind(req.state, storeRef, detail, at, id, row.state),
    // Written only when the update above changed the row.
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'store_upload.changed', ?, ?
       WHERE EXISTS (SELECT 1 FROM store_uploads WHERE id = ? AND state = ? AND updated_at = ?)`,
    ).bind(
      at,
      actorOf(principal),
      `${row.app_id}/${row.platform}`,
      JSON.stringify({ id, buildNumber: row.build_number, from: row.state, to: req.state }),
      id,
      req.state,
      at,
    ),
  ])
  if (updated?.meta.changes === 0) {
    throw new HttpError('conflict', 'this store upload changed while you were changing it. Read it again')
  }
  const fresh = await env.DB.prepare(`${SELECT} WHERE id = ?`).bind(id).first<UploadRow>()
  if (!fresh) throw new HttpError('internal', 'the store upload could not be read back')
  return json(toUpload(fresh, now))
}

/** `GET /v1/dash/store-uploads?appId=&platform=&before=&limit=`: newest first, paged on `seq`. */
export async function listStoreUploads({ env, request, url }: DashContext): Promise<Response> {
  const appId = requireQuery(url, 'appId')
  const platform = url.searchParams.has('platform') ? platformQuery(url) : null
  const { before, limit } = pageQuery(url)
  const now = requestNow(env, request)
  const binds: (string | number)[] = [appId]
  if (platform !== null) binds.push(platform)
  if (before !== null) binds.push(before)
  // One more than the page, to know whether there is another.
  const { results } = await env.DB.prepare(
    `${SELECT} WHERE app_id = ?${platform === null ? '' : ' AND platform = ?'}${before === null ? '' : ' AND seq < ?'}
     ORDER BY seq DESC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<UploadRow>()
  const page = results.slice(0, limit)
  const body: StoreUploadsResponse = {
    uploads: page.map((row) => toUpload(row, now)),
    nextBefore: results.length > limit ? (page[page.length - 1]?.seq ?? null) : null,
  }
  return json(body)
}
