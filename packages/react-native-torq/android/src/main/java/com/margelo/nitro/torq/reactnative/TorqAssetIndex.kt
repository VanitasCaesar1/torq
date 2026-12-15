package com.margelo.nitro.torq.reactnative

import android.content.Context
import org.json.JSONObject

/**
 * `TorqEnvironment.binaryHas` for React Native on Android (update-assets.md, section 6, "Binary check").
 *
 * With the binary asset index (`torq-assets.json`, written by `torq-assets.gradle`: `{ "v": 1, "files": { "<key>":
 * "<sha256>" } }`) an entry is held when the index has its key with the same SHA-256. The index hashes Metro's output,
 * which is what the CLI listed; the APK's own copies of `drawable-*` PNGs are crunched and differ.
 *
 * Without the index (a bare app that skipped the Gradle line) only `.xml` entries can be held: one is held when
 * `getIdentifier(<name>, <folder type>, packageName)` finds the resource. Its content cannot be checked, so a vector
 * drawable changed under the same name goes undetected until the app adds the line. Every other entry counts as not
 * held.
 */
internal class TorqAssetIndex(private val context: Context) {
  /** Key to SHA-256, or null when the build has no index (or it cannot be read). Read once per process. */
  private val index: Map<String, String>? by lazy { readIndex() }

  fun holds(key: String, sha256: String): Boolean {
    val files = index
    if (files != null) return files[key] == sha256
    return holdsXml(key)
  }

  private fun readIndex(): Map<String, String>? =
    try {
      val json = JSONObject(context.assets.open("torq-assets.json").use { String(it.readBytes(), Charsets.UTF_8) })
      if (json.opt("v") != 1) null
      else {
        val files = json.getJSONObject("files")
        files.keys().asSequence().associateWith { files.getString(it) }
      }
    } catch (_: Exception) {
      null
    }

  private fun holdsXml(key: String): Boolean {
    if (!key.endsWith(".xml")) return false
    val parts = key.split('/')
    if (parts.size != 2) return false
    // `drawable-mdpi` is the folder type `drawable` with a qualifier; `drawable-v24` too.
    val type = parts[0].substringBefore('-')
    val name = parts[1].removeSuffix(".xml")
    return context.resources.getIdentifier(name, type, context.packageName) != 0
  }
}
