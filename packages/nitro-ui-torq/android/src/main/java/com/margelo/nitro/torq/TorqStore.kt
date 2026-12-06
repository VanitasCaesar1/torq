package com.margelo.nitro.torq

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The config block `torq deploy` prints into `AndroidManifest.xml`. It is part of the signed binary. */
data class TorqConfig(
  val server: String,
  val appId: String,
  val channel: String,
  val platform: String,
  val binaryVersion: String,
  /** Entries of the form `"<keyId>:<base64 SPKI DER>"`. */
  val publicKeys: List<String>,
)

class TorqEnvironment(
  val directory: File,
  val config: TorqConfig,
  val binaryKey: String,
  val embeddedBytecodeVersion: () -> Int?,
  val hasFont: (String) -> Boolean,
  val today: () -> String,
  val newUUID: () -> String,
  /** Epoch milliseconds, for `rejected` entries. */
  val nowMs: () -> Long,
)

private class BundleRef(val id: String, val frameworkId: String) {
  fun toJson() = JSONObject().put("id", id).put("frameworkId", frameworkId)
}

private class CurrentBundle(val id: String, val frameworkId: String, var confirmed: Boolean, var attempts: Int) {
  fun toJson() =
    JSONObject().put("id", id).put("frameworkId", frameworkId).put("confirmed", confirmed).put("attempts", attempts)
}

/** An update whose download failed its hash check. JavaScript sends its id as failed for 24 hours. */
private class RejectedUpdate(val id: String, val at: Long) {
  fun toJson() = JSONObject().put("id", id).put("at", at)
}

private class QueuedEvent(val id: String, val type: String, val updateId: String, val reason: String?, val day: String) {
  fun toJson(): JSONObject {
    val json = JSONObject().put("id", id).put("type", type).put("updateId", updateId)
    if (reason != null) json.put("reason", reason)
    return json.put("day", day)
  }
}

/** A message from a launch response. `endsAt` is the text the server sent; JavaScript compares it with the clock. */
private class Announcement(val id: String, val title: String, val body: String, val url: String?, val endsAt: String?) {
  fun toJson(): JSONObject {
    val json = JSONObject().put("id", id).put("title", title).put("body", body)
    if (url != null) json.put("url", url)
    if (endsAt != null) json.put("endsAt", endsAt)
    return json
  }

  fun sameAs(other: Announcement) =
    id == other.id && title == other.title && body == other.body && url == other.url && endsAt == other.endsAt

  companion object {
    /** The announcement in [json], or null when `id`, `title` or `body` is missing, empty or not text. */
    fun fromJson(json: JSONObject): Announcement? {
      val id = json.optText("id")
      val title = json.optText("title")
      val body = json.optText("body")
      if (id.isNullOrEmpty() || title.isNullOrEmpty() || body.isNullOrEmpty()) return null
      return Announcement(id, title, body, json.optText("url"), json.optText("endsAt"))
    }

    /** Valid items of [array], without repeated ids, at most [TorqStore.MAX_ANNOUNCEMENTS]. */
    fun listFrom(array: JSONArray): MutableList<Announcement> {
      val list = mutableListOf<Announcement>()
      for (i in 0 until array.length()) {
        val item = Announcement.fromJson(array.optJSONObject(i) ?: continue) ?: continue
        if (list.none { it.id == item.id }) list.add(item)
        if (list.size == TorqStore.MAX_ANNOUNCEMENTS) break
      }
      return list
    }
  }
}

/** `state.json`. Nullable fields are written as explicit nulls. */
private class State(var installId: String, var binaryKey: String) {
  var binaryFrameworkId: String? = null
  var current: CurrentBundle? = null
  var previous: BundleRef? = null
  var pending: BundleRef? = null
  var failed = mutableListOf<String>()
  var rejected = mutableListOf<RejectedUpdate>()
  var events = mutableListOf<QueuedEvent>()
  var lastActiveDay: String? = null

  /**
   * The announcements of the last launch response, and the ids the user dismissed. Both are left out of the file while
   * empty, and a value that cannot be read counts as empty: they never decide whether the update fields load.
   */
  var announcements = mutableListOf<Announcement>()
  var dismissedAnnouncements = mutableListOf<String>()

  fun toJson(): JSONObject =
    JSONObject()
      .put("v", 1)
      .put("installId", installId)
      .put("binaryKey", binaryKey)
      .put("binaryFrameworkId", binaryFrameworkId ?: JSONObject.NULL)
      .put("current", current?.toJson() ?: JSONObject.NULL)
      .put("previous", previous?.toJson() ?: JSONObject.NULL)
      .put("pending", pending?.toJson() ?: JSONObject.NULL)
      .put("failed", JSONArray(failed))
      .put("rejected", JSONArray().also { array -> rejected.forEach { array.put(it.toJson()) } })
      .put("events", JSONArray().also { array -> events.forEach { array.put(it.toJson()) } })
      .put("lastActiveDay", lastActiveDay ?: JSONObject.NULL)
      .also { json ->
        if (announcements.isNotEmpty()) json.put("announcements", JSONArray().also { array -> announcements.forEach { array.put(it.toJson()) } })
        if (dismissedAnnouncements.isNotEmpty()) json.put("dismissedAnnouncements", JSONArray(dismissedAnnouncements))
      }

  companion object {
    /** Throws when the JSON is not a valid version 1 state. */
    fun fromJson(json: JSONObject): State {
      if (json.getInt("v") != 1) throw JSONException("unknown version")
      val state = State(json.getString("installId"), json.getString("binaryKey"))
      state.binaryFrameworkId = json.optStringOrNull("binaryFrameworkId")
      json.optJSONObject("current")?.let {
        state.current = CurrentBundle(it.getString("id"), it.getString("frameworkId"), it.getBoolean("confirmed"), it.getInt("attempts"))
      }
      json.optJSONObject("previous")?.let { state.previous = BundleRef(it.getString("id"), it.getString("frameworkId")) }
      json.optJSONObject("pending")?.let { state.pending = BundleRef(it.getString("id"), it.getString("frameworkId")) }
      val failed = json.getJSONArray("failed")
      for (i in 0 until failed.length()) state.failed.add(failed.getString(i))
      // A state file written before `rejected` existed has no such key: it reads as empty.
      val rejected = json.optJSONArray("rejected")
      for (i in 0 until (rejected?.length() ?: 0)) {
        val r = rejected!!.getJSONObject(i)
        state.rejected.add(RejectedUpdate(r.getString("id"), r.getLong("at")))
      }
      val events = json.getJSONArray("events")
      for (i in 0 until events.length()) {
        val e = events.getJSONObject(i)
        state.events.add(QueuedEvent(e.getString("id"), e.getString("type"), e.getString("updateId"), e.optStringOrNull("reason"), e.getString("day")))
      }
      state.lastActiveDay = json.optStringOrNull("lastActiveDay")
      // A malformed announcements value must not make the whole file unreadable, which would drop the updates.
      try {
        json.optJSONArray("announcements")?.let { state.announcements = Announcement.listFrom(it) }
        json.optJSONArray("dismissedAnnouncements")?.let { array ->
          state.dismissedAnnouncements = (0 until array.length()).mapNotNull { array.opt(it) as? String }.toMutableList()
        }
      } catch (_: Exception) {
        state.announcements = mutableListOf()
        state.dismissedAnnouncements = mutableListOf()
      }
      return state
    }
  }
}

private fun JSONObject.optStringOrNull(key: String): String? = if (isNull(key)) null else getString(key)

/** The value when it is JSON text, otherwise null. Unlike `getString`, a number is not turned into text. */
private fun JSONObject.optText(key: String): String? = opt(key) as? String

private class ParsedManifest(
  val id: String,
  val keyId: String,
  val appId: String,
  val platform: String,
  val channel: String,
  val frameworkId: String,
  val sha256: String,
  val size: Int,
  val fonts: List<String>,
)

/** Update state, staging and launch bookkeeping. Only `java.*` and `org.json`, so the JVM can test it. */
class TorqStore(private val env: TorqEnvironment) {
  private var state: State

  /** False until `beginLaunch()` has finished in this process. */
  var launchRan = false
    private set

  /** The id native loaded in this process; null for the embedded bundle. Never written to disk. */
  var loaded: String? = null
    private set

  init {
    state =
      try {
        State.fromJson(JSONObject(stateFile.readText()))
      } catch (_: Exception) {
        // Missing, unreadable or unknown version: start over and drop any leftover updates.
        updatesDirectory.deleteRecursively()
        State(env.newUUID(), env.binaryKey)
      }
  }

  private val stateFile get() = File(env.directory, "state.json")
  private val updatesDirectory get() = File(env.directory, "updates")

  fun fileFor(relativePath: String): File = File(env.directory, relativePath)

  fun hasFont(name: String): Boolean = env.hasFont(name)

  private fun save() {
    try {
      env.directory.mkdirs()
      writeAtomically(stateFile, state.toJson().toString().toByteArray())
    } catch (_: IOException) {
      // A failed save leaves the previous state.json, which is still valid.
    }
  }

  private fun writeAtomically(target: File, bytes: ByteArray) {
    target.parentFile?.mkdirs()
    val temp = File(target.parentFile, target.name + ".tmp")
    try {
      // Flush to disk before the rename, so a power loss never leaves a renamed but empty file.
      FileOutputStream(temp).use { out ->
        out.write(bytes)
        out.flush()
        out.fd.sync()
      }
      Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    } catch (error: IOException) {
      temp.delete()
      throw error
    }
  }

  // Launch

  /** Once per load, before any JavaScript. Returns the update file to load, relative to the directory, or null for the embedded bundle. */
  fun beginLaunch(): String? {
    if (state.binaryKey != env.binaryKey) {
      updatesDirectory.deleteRecursively()
      state.current = null
      state.previous = null
      state.pending = null
      state.binaryFrameworkId = null
      state.failed = mutableListOf()
      state.rejected = mutableListOf()
      state.binaryKey = env.binaryKey
    }
    state.pending?.let { pending ->
      state.current?.let { current -> if (current.confirmed) state.previous = BundleRef(current.id, current.frameworkId) }
      state.current = CurrentBundle(pending.id, pending.frameworkId, confirmed = false, attempts = 0)
      state.pending = null
    }
    state.current?.let { if (!it.confirmed && it.attempts >= 1) markFailed(it.id, "not_marked") }
    state.current?.let { current ->
      val known = state.binaryFrameworkId
      if (known != null && known != current.frameworkId) markFailed(current.id, "incompatible")
    }
    state.current?.let { if (!it.confirmed) it.attempts += 1 }
    loaded = state.current?.id
    launchRan = true
    save()
    return state.current?.let { relativeFile(it.id) }
  }

  private fun relativeFile(id: String) = "updates/$id/main.hbc"

  private fun queueEvent(type: String, updateId: String, reason: String? = null) {
    state.events.add(QueuedEvent(env.newUUID(), type, updateId, reason, env.today()))
    while (state.events.size > MAX_EVENTS) state.events.removeAt(0)
  }

  private fun markFailed(id: String, reason: String) {
    if (!state.failed.contains(id)) state.failed.add(id)
    while (state.failed.size > MAX_FAILED) state.failed.removeAt(0)
    queueEvent("failed", id, reason)
    val current = state.current
    if (current != null && current.id == id) {
      val previous = state.previous
      state.current = if (previous != null) CurrentBundle(previous.id, previous.frameworkId, confirmed = true, attempts = 0) else null
      state.previous = null
    }
    if (state.pending?.id == id) state.pending = null
  }

  // Calls from JavaScript

  fun markHealthy(ranUpdateId: String?, frameworkId: String) {
    state.binaryFrameworkId = frameworkId
    if (!launchRan) {
      queueEvent("hook_not_run", "embedded")
      save()
      return
    }
    val ranLoaded = loaded
    if (ranUpdateId != ranLoaded) {
      if (ranLoaded != null) markFailed(ranLoaded, "hook_miss")
    } else {
      val current = state.current
      if (current != null && !current.confirmed) {
        current.confirmed = true
        current.attempts = 0
        queueEvent("applied", current.id)
      }
    }
    removeUnusedUpdates()
    save()
  }

  fun reportFailure(reason: String) {
    val ranLoaded = loaded
    if (!launchRan || ranLoaded == null) return
    markFailed(ranLoaded, reason)
    save()
  }

  fun rejectUpdate(manifest: String, reason: String) {
    val id = manifestId(manifest) ?: return
    if (id == state.current?.id) return
    markFailed(id, reason)
    save()
  }

  fun reportEvent(json: String) {
    val event = try { JSONObject(json) } catch (_: JSONException) { return }
    val type = event.optString("event", "")
    if (type !in EVENT_TYPES) return
    val today = env.today()
    if (type == "active") {
      if (state.lastActiveDay == today) return
      state.lastActiveDay = today
    }
    val updateId = event.optStringOrNull("updateId") ?: loaded ?: "embedded"
    queueEvent(type, updateId, event.optStringOrNull("reason"))
    save()
  }

  fun dropEvents(idsJson: String) {
    val ids = try { JSONArray(idsJson) } catch (_: JSONException) { return }
    val drop = (0 until ids.length()).mapNotNull { ids.optString(it, null) }.toSet()
    state.events.removeAll { it.id in drop }
    save()
  }

  fun resetToEmbedded() {
    state.current = null
    state.previous = null
    state.pending = null
    save()
  }

  /** state.json plus the native config, as JSON. */
  fun stateJson(): String {
    val config = env.config
    return state.toJson()
      .put(
        "config",
        JSONObject().put("server", config.server).put("appId", config.appId).put("channel", config.channel)
          .put("platform", config.platform).put("binaryVersion", config.binaryVersion),
      )
      .toString()
  }

  // Announcements
  //
  // Apart from the update logic: nothing here reads or changes an update field, nothing throws, and a bad value is
  // ignored, so announcements can never affect an update check, verification or a rollback.

  /**
   * Replaces the stored announcements with those of a launch response (a JSON array; the first 3 valid ones are kept).
   * Dismissed ids whose announcement is no longer sent are dropped. Text that is not a JSON array changes nothing.
   */
  fun setAnnouncements(json: String) {
    try {
      val list = Announcement.listFrom(JSONArray(json))
      val ids = list.map { it.id }.toSet()
      val dismissed = state.dismissedAnnouncements.filter { it in ids }.toMutableList()
      val current = state.announcements
      val same = list.size == current.size && list.indices.all { list[it].sameAs(current[it]) }
      if (same && dismissed == state.dismissedAnnouncements) return
      state.announcements = list
      state.dismissedAnnouncements = dismissed
      save()
    } catch (_: Exception) {
      // Not a JSON array: keep what is stored.
    }
  }

  /** The stored announcements that are not dismissed, as a JSON array. */
  fun announcementsJson(): String =
    try {
      JSONArray().also { array ->
        state.announcements.filter { it.id !in state.dismissedAnnouncements }.forEach { array.put(it.toJson()) }
      }.toString()
    } catch (_: Exception) {
      "[]"
    }

  /** Hides one announcement until the server stops sending it. At most 50 ids are kept, the oldest dropped. */
  fun dismissAnnouncement(id: String) {
    if (id.isEmpty() || id in state.dismissedAnnouncements) return
    state.dismissedAnnouncements.add(id)
    while (state.dismissedAnnouncements.size > MAX_DISMISSED_ANNOUNCEMENTS) state.dismissedAnnouncements.removeAt(0)
    save()
  }

  // Staging

  /** Returns an empty string on success, or the first failing reason. */
  fun stageUpdate(manifest: String, signature: String, bundle: ByteArray, frameworkId: String): String {
    val knownId = manifestId(manifest)
    if (knownId != null && knownId == state.current?.id) {
      state.pending = null
      save()
      return ""
    }
    val parsed = parseManifest(manifest) ?: return fail(manifest, "invalid")
    val config = env.config
    val key = TorqVerify.parsePublicKeys(config.publicKeys)[parsed.keyId]
    if (key == null || !TorqVerify.verifySignature(manifest.toByteArray(), signature, key)) return fail(manifest, "signature")
    if (parsed.appId != config.appId || parsed.platform != config.platform || parsed.channel != config.channel ||
      parsed.frameworkId != frameworkId
    ) return fail(manifest, "incompatible")
    if (parsed.size != bundle.size || parsed.sha256 != TorqVerify.sha256Hex(bundle)) return rejectHash(parsed.id)
    val version = TorqVerify.hermesVersion(bundle)
    if (version == null || version != env.embeddedBytecodeVersion()) return fail(manifest, "bytecode")
    if (!parsed.fonts.all(env.hasFont)) return fail(manifest, "incompatible")
    if (state.failed.contains(parsed.id)) return fail(manifest, "failed_before")

    try {
      writeAtomically(fileFor(relativeFile(parsed.id)), bundle)
    } catch (_: IOException) {
      return "write_failed"
    }
    state.pending = BundleRef(parsed.id, frameworkId)
    state.binaryFrameworkId = frameworkId
    queueEvent("downloaded", parsed.id)
    save()
    return ""
  }

  /**
   * A hash mismatch is almost always a bad transfer, so it is not a permanent failure: the id goes into `rejected`
   * (replacing an older entry of the same id, oldest dropped past 10) and JavaScript skips it for 24 hours.
   */
  private fun rejectHash(id: String): String {
    queueEvent("failed", id, "hash")
    state.rejected.removeAll { it.id == id }
    state.rejected.add(RejectedUpdate(id, env.nowMs()))
    while (state.rejected.size > MAX_REJECTED) state.rejected.removeAt(0)
    if (state.pending?.id == id) state.pending = null
    save()
    return "hash"
  }

  private fun fail(manifest: String, reason: String): String {
    manifestId(manifest)?.let {
      markFailed(it, reason)
      save()
    }
    return reason
  }

  /** Deletes update directories other than `current`, `previous` and `pending`. */
  private fun removeUnusedUpdates() {
    val keep = setOfNotNull(state.current?.id, state.previous?.id, state.pending?.id)
    for (directory in updatesDirectory.listFiles().orEmpty()) {
      if (directory.name !in keep) directory.deleteRecursively()
    }
  }

  // Manifest parsing

  private fun manifestId(manifest: String): String? =
    try {
      JSONObject(manifest).optString("id", "").takeIf { UUID_PATTERN.matches(it) }
    } catch (_: JSONException) {
      null
    }

  private fun parseManifest(text: String): ParsedManifest? =
    try {
      val json = JSONObject(text)
      val id = json.getString("id")
      val bundle = json.getJSONObject("bundle")
      val requires = json.getJSONObject("requires")
      requires.getJSONArray("classes")
      requires.getJSONArray("images")
      val fonts = requires.getJSONArray("fonts").let { array -> (0 until array.length()).map { array.getString(it) } }
      if (json.getInt("v") != 1 || !UUID_PATTERN.matches(id)) null
      else ParsedManifest(
        id, json.getString("keyId"), json.getString("appId"), json.getString("platform"), json.getString("channel"),
        json.getString("frameworkId"), bundle.getString("sha256"), bundle.getInt("size"), fonts,
      )
    } catch (_: JSONException) {
      null
    }

  companion object {
    const val MAX_EVENTS = 200
    const val MAX_FAILED = 50
    const val MAX_REJECTED = 10
    const val MAX_ANNOUNCEMENTS = 3
    const val MAX_DISMISSED_ANNOUNCEMENTS = 50
    private val EVENT_TYPES = setOf("downloaded", "applied", "active", "failed", "js_error", "hook_not_run")
    private val UUID_PATTERN = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
  }
}
