// Generated from packages/torq-native-core/android/TorqBinary.kt. Edit it there.
package com.margelo.nitro.torq

import org.json.JSONException
import org.json.JSONObject

/** `torq-binary.json`: who this binary is, written into the build. Only `org.json`, so the JVM can test it. */
class TorqBinary(val framework: String, val platform: String, val frameworkId: String, val engine: String) {
  companion object {
    private val HEX64 = Regex("^[0-9a-f]{64}$")

    /**
     * Returns null unless `v` is 1, `framework` is `react-native`, `platform` is the given platform, `frameworkId` is
     * 64 lowercase hex characters and `engine` is a non-empty string. The device does not read `sources` or `writer`.
     */
    fun parse(bytes: ByteArray, platform: String): TorqBinary? =
      try {
        val json = JSONObject(String(bytes, Charsets.UTF_8))
        val version = json.opt("v")
        val framework = json.opt("framework")
        val filePlatform = json.opt("platform")
        val frameworkId = json.opt("frameworkId")
        val engine = json.opt("engine")
        if (
          version is Int && version == 1 && framework == "react-native" && filePlatform == platform &&
            frameworkId is String && HEX64.matches(frameworkId) && engine is String && engine.isNotEmpty()
        ) {
          TorqBinary("react-native", platform, frameworkId, engine)
        } else {
          null
        }
      } catch (_: JSONException) {
        null
      }
  }
}
