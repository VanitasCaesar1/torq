package com.margelo.nitro.torq

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/** Signature, hash and bytecode checks. Only `java.*`, so the JVM can test it. */
internal object TorqVerify {
  val hermesMagic = byteArrayOf(0xC6.toByte(), 0x1F, 0xBC.toByte(), 0x03, 0xC1.toByte(), 0x03, 0x19, 0x1F)

  fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  /** Decodes base64url without padding, or returns null. */
  fun base64UrlDecode(text: String): ByteArray? =
    try {
      Base64.getUrlDecoder().decode(text)
    } catch (_: IllegalArgumentException) {
      null
    }

  /** Checks an IEEE P1363 (r || s) ECDSA P-256 / SHA-256 signature over the exact manifest bytes. */
  fun verifySignature(manifest: ByteArray, signature: String, spkiBase64: String): Boolean {
    val raw = base64UrlDecode(signature) ?: return false
    if (raw.size != 64) return false
    return try {
      val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.getDecoder().decode(spkiBase64)))
      val verifier = Signature.getInstance("SHA256withECDSA")
      verifier.initVerify(key)
      verifier.update(manifest)
      verifier.verify(p1363ToDer(raw))
    } catch (_: Exception) {
      false
    }
  }

  /** Converts r || s (32 bytes each) to a DER SEQUENCE of two INTEGERs. */
  fun p1363ToDer(raw: ByteArray): ByteArray {
    val r = derInteger(raw.copyOfRange(0, 32))
    val s = derInteger(raw.copyOfRange(32, 64))
    val body = r + s
    return byteArrayOf(0x30, body.size.toByte()) + body
  }

  /** An unsigned big-endian integer: leading zeros trimmed, a 0x00 added when the high bit is set. */
  private fun derInteger(unsigned: ByteArray): ByteArray {
    var start = 0
    while (start < unsigned.size - 1 && unsigned[start] == 0.toByte()) start++
    var value = unsigned.copyOfRange(start, unsigned.size)
    if (value[0] < 0) value = byteArrayOf(0) + value
    return byteArrayOf(0x02, value.size.toByte()) + value
  }

  /** Parses `"<keyId>:<base64 SPKI DER>"` entries into a map from key id to key. */
  fun parsePublicKeys(entries: List<String>): Map<String, String> {
    val keys = mutableMapOf<String, String>()
    for (entry in entries) {
      val parts = entry.split(":", limit = 2)
      if (parts.size == 2) keys[parts[0].trim()] = parts[1].trim()
    }
    return keys
  }

  /** The little-endian Hermes bytecode version at byte 8, or null when the Hermes magic is missing. */
  fun hermesVersion(bytes: ByteArray): Int? {
    if (bytes.size < 12) return null
    for (i in hermesMagic.indices) if (bytes[i] != hermesMagic[i]) return null
    return (bytes[8].toInt() and 0xFF) or ((bytes[9].toInt() and 0xFF) shl 8) or
      ((bytes[10].toInt() and 0xFF) shl 16) or ((bytes[11].toInt() and 0xFF) shl 24)
  }

  fun hermesVersion(file: File): Int? =
    try {
      file.inputStream().use { hermesVersion(it) }
    } catch (_: IOException) {
      null
    }

  /** Reads the first 12 bytes of a stream (a file or an asset) and returns its bytecode version, or null. */
  fun hermesVersion(input: InputStream): Int? {
    val head = ByteArray(12)
    var read = 0
    while (read < head.size) {
      val n = input.read(head, read, head.size - read)
      if (n < 0) return null
      read += n
    }
    return hermesVersion(head)
  }
}
