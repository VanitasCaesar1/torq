// Generated from packages/torq-native-core/android/TorqVerify.kt. Edit it there.
package com.margelo.nitro.torq

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.KeyFactory
import java.math.BigInteger
import java.security.MessageDigest
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.Locale
import org.json.JSONObject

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

  // Signed launch answers (protocol v2)

  /** A statement that passed the shape rules: exactly `appId`, `key`, `seq`, `server` and `v: 1`. */
  class ServerStatement(val appId: String, val key: String, val seq: Long, val server: String)

  sealed class LaunchCheck {
    class Ok(val answer: String, val seq: Long) : LaunchCheck()
    class Rejected(val reason: String) : LaunchCheck()
  }

  private const val STATEMENT_PREFIX = "torq-server-key-v1\n"
  private const val LAUNCH_PREFIX = "torq-launch-v2\n"
  private const val MAX_SEQ = 2147483647L

  /** The 26-byte header of a P-256 SPKI DER, then 0x04 and the 64 bytes of the point. */
  private val p256SpkiPrefix = "3059301306072a8648ce3d020106082a8648ce3d030107034200".chunked(2).map { it.toInt(16).toByte() } + 0x04.toByte()
  private val spkiShape = Regex("^[A-Za-z0-9+/]{121}[AQgw]==$")

  // The P-256 curve: y^2 = x^3 - 3x + b (mod p).
  private val curveP = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
  private val curveB = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)

  /** 16 fresh random bytes as 22 base64url characters. */
  fun newLaunchNonce(): String {
    val bytes = ByteArray(16)
    SecureRandom().nextBytes(bytes)
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
  }

  /** A whole number in [range] that is not a JSON boolean (a Kotlin `Boolean` is not a `Number`). */
  private fun wholeNumber(value: Any?, range: LongRange): Long? {
    val number = value as? Number ?: return null
    val double = number.toDouble()
    if (double != Math.rint(double) || double < range.first.toDouble() || double > range.last.toDouble()) return null
    return double.toLong()
  }

  private fun isP256Spki(base64: String): Boolean {
    if (!spkiShape.matches(base64)) return false
    val der = try { Base64.getDecoder().decode(base64) } catch (_: IllegalArgumentException) { return false }
    return der.size == 91 && p256SpkiPrefix.indices.all { der[it] == p256SpkiPrefix[it] }
  }

  /** The statement's text as a [ServerStatement], or null when it breaks a rule of "The statement" in protocol-v2.md. */
  fun parseStatement(text: String): ServerStatement? =
    try {
      val json = JSONObject(text)
      val keys = mutableSetOf<String>()
      for (key in json.keys()) keys.add(key)
      val appId = json.opt("appId") as? String
      val key = json.opt("key") as? String
      val server = json.opt("server") as? String
      val seq = wholeNumber(json.opt("seq"), 1L..MAX_SEQ)
      if (keys != setOf("appId", "key", "seq", "server", "v") || wholeNumber(json.opt("v"), 1L..1L) == null ||
        appId.isNullOrEmpty() || key == null || !isP256Spki(key) || seq == null || server.isNullOrEmpty()
      ) null
      else ServerStatement(appId, key, seq, server)
    } catch (_: Exception) {
      null
    }

  /**
   * A P-256 key from base64 SPKI DER, or null. The JDK does not reject a point that is off the curve when it reads a key,
   * so that is checked here: such a key is a bad statement, not a bad answer signature.
   */
  private fun publicKey(spkiBase64: String): PublicKey? =
    try {
      val der = Base64.getDecoder().decode(spkiBase64)
      val x = BigInteger(1, der.copyOfRange(27, 59))
      val y = BigInteger(1, der.copyOfRange(59, 91))
      val onCurve = der.size == 91 && x < curveP && y < curveP &&
        y.multiply(y).mod(curveP) == x.pow(3).subtract(x.multiply(BigInteger.valueOf(3))).add(curveB).mod(curveP)
      if (onCurve) KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der)) else null
    } catch (_: Exception) {
      null
    }

  private fun isValid(signature: String, message: ByteArray, key: PublicKey?): Boolean {
    val raw = base64UrlDecode(signature) ?: return false
    if (key == null || raw.size != 64) return false
    return try {
      val verifier = Signature.getInstance("SHA256withECDSA")
      verifier.initVerify(key)
      verifier.update(message)
      verifier.verify(p1363ToDer(raw))
    } catch (_: Exception) {
      false
    }
  }

  /** `M`: the launch prefix, the status as 3 digits, SHA-256 of the request, and the answer's UTF-8 bytes. */
  fun launchSignedBytes(status: Int, requestBytes: ByteArray, answer: String): ByteArray =
    (LAUNCH_PREFIX + String.format(Locale.US, "%03d", status) + "\n").toByteArray() +
      MessageDigest.getInstance("SHA-256").digest(requestBytes) + answer.toByteArray()

  /**
   * Checks a launch envelope in the device's order: unsigned, bad_statement, old_statement, bad_signature.
   * [releasePublicKeys] are `"<keyId>:<base64 SPKI DER>"` entries; [statementSeq] is the lowest `seq` still accepted.
   * The reference is `verifyLaunchEnvelope` in `torq-protocol`.
   */
  fun verifyLaunchEnvelope(
    releasePublicKeys: List<String>, appId: String, server: String, statementSeq: Long, status: Int,
    requestBytes: ByteArray, envelopeText: String,
  ): LaunchCheck {
    val envelope = try { JSONObject(envelopeText) } catch (_: Exception) { return LaunchCheck.Rejected("unsigned") }
    val answer = envelope.opt("answer") as? String
    val sig = envelope.opt("sig") as? String
    val statement = envelope.opt("statement") as? String
    val statementSig = envelope.opt("statementSig") as? String
    if (answer == null || sig == null || statement == null || statementSig == null) return LaunchCheck.Rejected("unsigned")

    val bad = LaunchCheck.Rejected("bad_statement")
    val dot = statementSig.indexOf('.')
    if (dot < 0) return bad
    val releaseSpki = parsePublicKeys(releasePublicKeys)[statementSig.substring(0, dot)] ?: return bad
    val releaseKey = publicKey(releaseSpki) ?: return bad
    if (!isValid(statementSig.substring(dot + 1), (STATEMENT_PREFIX + statement).toByteArray(), releaseKey)) return bad
    val parsed = parseStatement(statement) ?: return bad
    if (parsed.appId != appId || parsed.server != server.trimEnd('/')) return bad
    val serverKey = publicKey(parsed.key) ?: return bad

    if (parsed.seq < statementSeq) return LaunchCheck.Rejected("old_statement")

    if (!isValid(sig, launchSignedBytes(status, requestBytes, answer), serverKey)) return LaunchCheck.Rejected("bad_signature")
    return LaunchCheck.Ok(answer, parsed.seq)
  }
}
