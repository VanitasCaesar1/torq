import { sha256Hex } from "./manifest";

const encoder = new TextEncoder();
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64UrlEncode(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    return fromBase64(padded);
  } catch {
    return null;
  }
}

function pemEncode(der: Uint8Array, label: string): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function pemDecode(pem: string, label: string): Uint8Array<ArrayBuffer> {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
  if (!match?.[1]) throw new Error(`expected a ${label} PEM block`);
  return fromBase64(match[1].replace(/\s+/g, ""));
}

/** First 4 bytes of SHA-256 of the SPKI DER, as 8 lowercase hex characters. */
export async function keyIdOf(spkiBytes: Uint8Array): Promise<string> {
  return (await sha256Hex(spkiBytes)).slice(0, 8);
}

export async function generateKeyPair(): Promise<{
  privatePem: string;
  publicSpkiBase64: string;
  keyId: string;
}> {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return {
    privatePem: pemEncode(pkcs8, "PRIVATE KEY"),
    publicSpkiBase64: toBase64(spki),
    keyId: await keyIdOf(spki),
  };
}

/** Signs the exact UTF-8 bytes of the manifest. Returns base64url of the 64-byte r || s signature. */
export async function signManifest(text: string, privatePem: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pemDecode(privatePem, "PRIVATE KEY"), ECDSA, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, key, encoder.encode(text)));
  return base64UrlEncode(signature);
}

export async function verifyManifest(
  text: string,
  signature: string,
  publicSpkiBase64: string,
): Promise<boolean> {
  const raw = base64UrlDecode(signature);
  if (!raw || raw.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey("spki", fromBase64(publicSpkiBase64), ECDSA, false, ["verify"]);
    return await crypto.subtle.verify(SIGN, key, raw, encoder.encode(text));
  } catch {
    return false;
  }
}
