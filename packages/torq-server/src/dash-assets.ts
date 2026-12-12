// The console's routes for update assets (update-assets.md, section 3): which hashes the server lacks, and the upload of
// one file or one asset list. The device Worker never imports this file; devices read these objects through
// `GET /v1/bundles/<sha256>`, and `scripts/size-check.ts` fails if `asset_objects` or the route path appears in
// `dist/worker.js`.
import {
  ASSET_FILE_MAX_BYTES,
  ASSET_LIST_MAX_BYTES,
  ASSET_MISSING_MAX,
  AssetListError,
  distinctShipped,
  parseAssetList,
  type AssetPutResponse,
  type AssetsMissingResponse,
} from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readObject } from './dash-team'
import { HttpError, badRequest, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'
import { HashMismatchError, readUploadBody, streamUploadBody } from './upload'

const HEX64 = /^[0-9a-f]{64}$/

/** The hashes with no `asset_objects` row, in the order given. One query, the hashes as one JSON parameter. */
async function missingOf(db: D1Database, hashes: string[]): Promise<string[]> {
  if (hashes.length === 0) return []
  const { results } = await db
    .prepare('SELECT sha256 FROM asset_objects WHERE sha256 IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(hashes))
    .all<{ sha256: string }>()
  const stored = new Set(results.map((row) => row.sha256))
  return hashes.filter((hash) => !stored.has(hash))
}

/** R2 refuses a body whose SHA-256 differs with error 10037 ("BadDigest"); the folder adapter throws its own class. */
function isHashMismatch(error: unknown): boolean {
  return (
    error instanceof HashMismatchError ||
    (error instanceof Error && (/\(10037\)/.test(error.message) || /checksum|digest/i.test(error.message)))
  )
}

/**
 * Stores one file under its SHA-256 and records its row (section 3, "Files"). R2, or the folder adapter, checks the
 * bytes against `sha256` while it stores them. `stored` is false when a concurrent upload stored the object first.
 */
export async function storeAssetObject(
  bucket: R2Bucket,
  db: D1Database,
  sha256: string,
  upload: { body: ReadableStream<Uint8Array>; length: number },
): Promise<{ stored: boolean }> {
  const insert = (size: number) =>
    db.prepare('INSERT OR IGNORE INTO asset_objects (sha256, size) VALUES (?, ?)').bind(sha256, size).run()
  let object: { size: number } | null | undefined
  try {
    object = await bucket.put(sha256, upload.body, { sha256 })
  } catch (error) {
    const head = await bucket.head(sha256)
    if (head) {
      await insert(head.size)
      return { stored: false }
    }
    if (isHashMismatch(error)) throw new HttpError('hash_mismatch', 'the body does not have the SHA-256 sent with it')
    // A body past its `content-length` fails the stream with a 413 that R2 passes on as a copy.
    if ((error as { code?: unknown } | null)?.code === 'payload_too_large') {
      throw new HttpError('payload_too_large', 'the body is longer than its content-length')
    }
    throw error
  }
  // The size the store reports is what it holds; a body that ran short of its `content-length` can't change it.
  await insert(object?.size ?? upload.length)
  return { stored: true }
}

/** `POST /v1/dash/assets/missing`: which of 1 to 10,001 distinct hashes are not stored. */
export async function missingAssets({ env, request }: DashContext): Promise<Response> {
  const body = await readObject(request)
  const hashes = body.sha256
  if (!Array.isArray(hashes) || hashes.length === 0) throw badRequest('sha256 must be a non-empty array')
  if (hashes.length > ASSET_MISSING_MAX) throw badRequest(`sha256 has at most ${ASSET_MISSING_MAX} values`)
  const seen = new Set<string>()
  for (const hash of hashes) {
    if (typeof hash !== 'string' || !HEX64.test(hash))
      throw badRequest('every sha256 must be 64 lowercase hex characters')
    if (seen.has(hash)) throw badRequest('sha256 has a duplicate value')
    seen.add(hash)
  }
  return json({ missing: await missingOf(env.DB, hashes as string[]) } satisfies AssetsMissingResponse)
}

/** `PUT /v1/dash/assets/<sha256>[?kind=list]`: one file, or one asset list. */
export async function putAsset(
  { env, request, url, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const sha256 = decodeURIComponent(match[1] ?? '')
  if (!HEX64.test(sha256)) throw badRequest('the sha256 must be 64 lowercase hex characters')
  const kind = url.searchParams.get('kind')
  if (kind !== null && kind !== 'list') throw badRequest('kind must be "list" when present')

  const row = await env.DB.prepare('SELECT size FROM asset_objects WHERE sha256 = ?')
    .bind(sha256)
    .first<{ size: number }>()
  if (row) return json({ sha256, size: row.size, stored: false } satisfies AssetPutResponse)

  if (kind === null) {
    const upload = streamUploadBody(request, { maxBytes: ASSET_FILE_MAX_BYTES })
    const { stored } = await storeAssetObject(env.BUNDLES, env.DB, sha256, upload)
    const size = (
      await env.DB.prepare('SELECT size FROM asset_objects WHERE sha256 = ?').bind(sha256).first<{ size: number }>()
    )?.size
    return json({ sha256, size: size ?? upload.length, stored } satisfies AssetPutResponse, stored ? 201 : 200)
  }

  const bytes = await readUploadBody(request, { sha256, maxBytes: ASSET_LIST_MAX_BYTES })
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  } catch {
    throw badRequest('asset list is invalid: json')
  }
  let list
  try {
    list = parseAssetList(text, { strict: true })
  } catch (error) {
    if (error instanceof AssetListError) throw badRequest(error.message)
    throw error
  }
  const shipped = [...new Set(list.files.filter((entry) => entry.from === 'update').map((entry) => entry.sha256))]
  const missing = await missingOf(env.DB, shipped)
  if (missing.length > 0) {
    return json(
      { error: 'conflict', message: `${missing.length} shipped file(s) are not stored; upload them first`, missing },
      409,
    )
  }
  await env.BUNDLES.put(sha256, bytes, { sha256 })
  const { count, bytes: total } = distinctShipped(list)
  const at = requestNow(env, request).toISOString()
  // The audit row follows the insert and is written only when the insert added the row, so a repeat leaves none.
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO asset_objects (sha256, size) VALUES (?, ?)').bind(sha256, bytes.byteLength),
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'assets.uploaded', ?, json_object('files', ?, 'bytes', ?) WHERE changes() = 1`,
    ).bind(at, actorOf(principal), sha256, count, total),
  ])
  return json({ sha256, size: bytes.byteLength, stored: true } satisfies AssetPutResponse, 201)
}
