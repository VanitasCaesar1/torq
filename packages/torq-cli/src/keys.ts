import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPair, keyIdOf, pemToDer, signStatement, statementText } from 'torq-protocol'
import { MAX_STATEMENT_SEQ, readPrivateKey, readPublicKeys } from './config'
import type { Context } from './context'
import { CliError } from './errors'

/**
 * The key id (first 4 bytes of SHA-256 of the SPKI DER, as hex) of a PKCS#8 P-256 private key PEM. It imports the key
 * the way `signManifest` does, so a key that Node reads (SEC1, RSA, P-384) but signing refuses fails here, not after
 * a build.
 */
export async function keyIdOfPrivatePem(privatePem: string): Promise<string> {
  try {
    await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(privatePem, 'PRIVATE KEY'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
    const spki = createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'der' })
    return await keyIdOf(new Uint8Array(spki))
  } catch {
    throw new CliError('the signing key is not a P-256 PKCS#8 private key PEM')
  }
}

// ---- Server keys (protocol-v2.md, "CLI") --------------------------------------------------------------------------

const SERVER_KEY_FILE = '.torq/server-key.pub'
const SERVER_KEY_LINE = /^([0-9a-f]{8}):([A-Za-z0-9+/]+={0,2})$/

export interface ServerKeyPub {
  keyId: string
  /** The public key, SPKI DER as base64. */
  spki: string
  /** `<keyId>:<base64 SPKI>`, as `.torq/server-key.pub` and the server's health write it. */
  line: string
}

/** A new server key. `secret` is the private half as the server stores it: base64 of the PKCS #8 DER. Never print it. */
export async function makeServerKey(): Promise<ServerKeyPub & { secret: string }> {
  const pair = await generateKeyPair()
  const der = pemToDer(pair.privatePem, 'PRIVATE KEY')
  return {
    keyId: pair.keyId,
    spki: pair.publicSpkiBase64,
    line: `${pair.keyId}:${pair.publicSpkiBase64}`,
    secret: Buffer.from(der).toString('base64'),
  }
}

/** The public half of a stored server key secret (the base64 PKCS #8 DER). Null when it is not a P-256 key. */
export async function serverKeyPubOfSecret(secret: string): Promise<ServerKeyPub | null> {
  try {
    const spki = createPublicKey(createPrivateKey({ key: Buffer.from(secret, 'base64'), format: 'der', type: 'pkcs8' }))
      .export({ type: 'spki', format: 'der' })
      .toString('base64')
    const keyId = await keyIdOf(Uint8Array.from(Buffer.from(spki, 'base64')))
    return { keyId, spki, line: `${keyId}:${spki}` }
  } catch {
    return null
  }
}

/** Reads `<keyId>:<base64 SPKI>` text. Null when it is not that. */
export function parseServerKeyLine(text: string): ServerKeyPub | null {
  const match = SERVER_KEY_LINE.exec(text.trim())
  return match ? { keyId: match[1] as string, spki: match[2] as string, line: text.trim() } : null
}

/** `.torq/server-key.pub`, or null when it is missing. A file that is not a key line is an error, not a missing file. */
export async function readServerKeyPub(root: string): Promise<ServerKeyPub | null> {
  const file = Bun.file(join(root, SERVER_KEY_FILE))
  if (!(await file.exists())) return null
  const parsed = parseServerKeyLine(await file.text())
  if (!parsed)
    throw new CliError(
      `${SERVER_KEY_FILE} is not a <keyId>:<base64 key> line. Copy it again from the repo that deployed this server`,
    )
  return parsed
}

/** Writes the public half of the server key. It is public, so it needs no owner-only mode. */
export async function writeServerKeyPub(root: string, key: ServerKeyPub): Promise<void> {
  await mkdir(join(root, '.torq'), { recursive: true })
  await Bun.write(join(root, SERVER_KEY_FILE), `${key.line}\n`)
}

/** The next statement's `seq`: the larger of the local clock and `minStatementSeq` plus 1. Nothing from the network. */
export function nextStatementSeq(minStatementSeq: number | undefined, now: Date = new Date()): number {
  const seq = Math.max(Math.floor(now.getTime() / 1000), (minStatementSeq ?? 0) + 1)
  if (seq > MAX_STATEMENT_SEQ)
    throw new CliError("the next statement seq does not fit in 2^31 - 1; check this machine's clock")
  return seq
}

/** The private keys this checkout holds, as PEM: the primary first, then the files in `.torq/`. */
async function localPrivateKeys(root: string, ctx: Pick<Context, 'env'>): Promise<string[]> {
  const pems = [await readPrivateKey(root, ctx)]
  for (const name of ['.torq/private-key.pem', '.torq/backup-private-key.pem']) {
    const file = Bun.file(join(root, name))
    if (await file.exists()) pems.push(await file.text())
  }
  return pems
}

/**
 * Signs a statement for `key` (the local `.torq/server-key.pub`). Builds already in the field trust the keys they were
 * built with, so it signs with the key that signed the stored statement (`storedSignerKeyId`) when this checkout holds
 * it, and with the primary key otherwise. A stored signer that is not held, and is not the primary, is an error unless
 * `newStatementKey` says every build in use trusts the primary. The signing key must be one the binaries trust.
 */
export async function signServerStatement(
  root: string,
  ctx: Pick<Context, 'env'>,
  input: {
    appId: string
    server: string
    key: ServerKeyPub
    seq: number
    storedSignerKeyId?: string
    newStatementKey?: boolean
  },
): Promise<{ statement: string; signature: string }> {
  const pems = await localPrivateKeys(root, ctx)
  let privatePem = pems[0] as string
  let signingKeyId = await keyIdOfPrivatePem(privatePem)
  const stored = input.storedSignerKeyId
  if (stored && stored !== signingKeyId && !input.newStatementKey) {
    let held: string | undefined
    for (const pem of pems.slice(1)) {
      if ((await keyIdOfPrivatePem(pem).catch(() => null)) === stored) held = pem
    }
    if (!held) {
      throw new CliError(
        `this app's statement on the server is signed with release key ${stored}, and the signing key here is ${signingKeyId}. ` +
          `Builds that do not trust key ${signingKeyId} will ignore every answer from this server, rollbacks included. ` +
          `Put the private key ${stored} back in .torq (private-key.pem or backup-private-key.pem) to keep signing with it, ` +
          `or pass \`--new-statement-key\` once every build in use trusts ${signingKeyId}`,
      )
    }
    privatePem = held
    signingKeyId = stored
  }
  const trusted = (await readPublicKeys(root)).map((line) => line.split(':')[0])
  if (!trusted.includes(signingKeyId)) {
    throw new CliError(
      `the signing key (${signingKeyId}) is not in .torq/public-key.txt (${trusted.join(', ')}), so binaries built from it would reject the statement`,
    )
  }
  const statement = statementText({
    appId: input.appId,
    key: input.key.spki,
    seq: input.seq,
    server: input.server,
    v: 1,
  })
  return { statement, signature: await signStatement(statement, privatePem) }
}
