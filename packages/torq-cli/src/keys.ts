import { createPrivateKey, createPublicKey } from "node:crypto";
import { keyIdOf } from "torq-protocol";
import { CliError } from "./errors";

/** The key id (first 4 bytes of SHA-256 of the SPKI DER, as hex) of a PKCS#8 private key PEM. */
export async function keyIdOfPrivatePem(privatePem: string): Promise<string> {
  try {
    const spki = createPublicKey(createPrivateKey(privatePem)).export({ type: "spki", format: "der" });
    return await keyIdOf(new Uint8Array(spki));
  } catch {
    throw new CliError("the signing key is not a valid PKCS#8 private key PEM");
  }
}
