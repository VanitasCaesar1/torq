// Generated from packages/torq-native-core/android/TorqBase64.kt. Edit it there.
package com.margelo.nitro.torq

/**
 * Base64 and base64url without `java.util.Base64`, which needs Android API 26 (the React Native library runs on 24),
 * and without `android.util.Base64`, which the JVM tests do not have. Decoding is strict like the JDK's decoders: only
 * the alphabet of the variant, padding optional but exact, no whitespace. Bad input returns null.
 */
internal object TorqBase64 {
  private const val STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  private const val URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  private fun table(alphabet: String): IntArray {
    val table = IntArray(128) { -1 }
    for (index in alphabet.indices) table[alphabet[index].code] = index
    return table
  }

  private val standardTable = table(STANDARD)
  private val urlTable = table(URL_SAFE)

  /** Standard alphabet, with `=` padding. */
  fun encode(bytes: ByteArray): String = encode(bytes, STANDARD, pad = true)

  /** URL-safe alphabet, no padding. */
  fun encodeUrl(bytes: ByteArray): String = encode(bytes, URL_SAFE, pad = false)

  /** Standard alphabet; padding is accepted and not required. Null for anything else. */
  fun decode(text: String): ByteArray? = decode(text, standardTable)

  /** URL-safe alphabet; padding is accepted and not required. Null for anything else. */
  fun decodeUrl(text: String): ByteArray? = decode(text, urlTable)

  private fun encode(bytes: ByteArray, alphabet: String, pad: Boolean): String {
    val out = StringBuilder((bytes.size + 2) / 3 * 4)
    var index = 0
    while (index + 2 < bytes.size) {
      val group = (bytes[index].toInt() and 0xFF shl 16) or (bytes[index + 1].toInt() and 0xFF shl 8) or
        (bytes[index + 2].toInt() and 0xFF)
      out.append(alphabet[group shr 18]).append(alphabet[group shr 12 and 63])
        .append(alphabet[group shr 6 and 63]).append(alphabet[group and 63])
      index += 3
    }
    when (bytes.size - index) {
      1 -> {
        val group = bytes[index].toInt() and 0xFF shl 16
        out.append(alphabet[group shr 18]).append(alphabet[group shr 12 and 63])
        if (pad) out.append("==")
      }
      2 -> {
        val group = (bytes[index].toInt() and 0xFF shl 16) or (bytes[index + 1].toInt() and 0xFF shl 8)
        out.append(alphabet[group shr 18]).append(alphabet[group shr 12 and 63]).append(alphabet[group shr 6 and 63])
        if (pad) out.append('=')
      }
    }
    return out.toString()
  }

  private fun decode(text: String, table: IntArray): ByteArray? {
    var end = text.length
    if (end > 0 && end % 4 == 0) {
      // Padding is only valid as the last one or two characters of a full final group.
      if (text[end - 1] == '=') end--
      if (end > 0 && text[end - 1] == '=') end--
    }
    if (end % 4 == 1) return null
    val out = ByteArray(end * 3 / 4)
    var written = 0
    var bits = 0
    var count = 0
    for (index in 0 until end) {
      val char = text[index].code
      val value = if (char < 128) table[char] else -1
      if (value < 0) return null
      bits = (bits shl 6) or value
      count++
      if (count == 4) {
        out[written++] = (bits shr 16).toByte()
        out[written++] = (bits shr 8).toByte()
        out[written++] = bits.toByte()
        bits = 0
        count = 0
      }
    }
    when (count) {
      2 -> out[written++] = (bits shr 4).toByte()
      3 -> {
        out[written++] = (bits shr 10).toByte()
        out[written++] = (bits shr 2).toByte()
      }
    }
    return out
  }
}
