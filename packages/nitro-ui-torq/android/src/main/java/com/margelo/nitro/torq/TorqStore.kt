// Generated from packages/torq-native-core/android/TorqStore.kt. Edit it there.
package com.margelo.nitro.torq

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID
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
  /** `dev.torq.SIGNED_ANSWERS`: the binary acts only on launch answers its server signed. */
  val signedAnswers: Boolean = false,
  /** `dev.torq.MIN_STATEMENT_SEQ`: the oldest server key statement a fresh install accepts. */
  val minStatementSeq: Long = 0,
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
  /** The framework this SDK runs, which a manifest's `framework` must equal: `nitro-ui` or `react-native`. */
  val framework: String = "nitro-ui",
  /** Writes `state.json`. Tests replace it with one that throws an `IOException`, to see a failed save. */
  val writeState: (File, ByteArray) -> Unit = ::writeAtomicallyDefault,
  /** Runs `block` on the native store's thread and returns when it has run. The default runs it inline. */
  val onStoreThread: (block: () -> Unit) -> Unit = { block -> block() },
  /**
   * Whether the binary holds `key` with this content. Called off the native store's thread by `fetchAssets`, and by
   * `stageUpdate` on it, where an SDK's answers are cached from the download.
   */
  val binaryHas: (key: String, sha256: String) -> Boolean = { _, _ -> false },
  /** One GET. Throws on a connection failure. Called off the native store's thread. */
  val fetchObject: (url: String) -> TorqFetched = TorqAssets::httpFetch,
  /**
   * One request with a method, a body and a deadline, whose body is readable for every status. Throws
   * [TorqTimeoutException] when the deadline passes before the answer arrives, and again from `TorqFetched.next` when it
   * passes while the body is read; any other failure throws an `IOException`. Called off the native store's thread, by
   * the launch request and the bundle download.
   */
  val fetchRequest: (request: TorqRequest) -> TorqFetched = TorqAssets::httpRequest,
  /** Bytes free on the volume that holds `directory`. `File.usableSpace` also runs on the JVM test builds. */
  val freeBytes: () -> Long = { directory.usableSpace },
)

/**
 * Renames [from] over [to] in one step. `java.nio.file` needs Android API 26 and the library runs on 24, so this is
 * `File.renameTo`, which is rename(2) there: atomic within one volume, and it replaces an existing file. A failed
 * rename throws and leaves [to] as it was; it never deletes [to] first, because that would lose the old file if the
 * next step failed.
 */
internal fun moveReplacing(from: File, to: File) {
  if (!from.renameTo(to)) throw IOException("Could not rename ${from.name} to ${to.name}")
}

/** Copies [source] to [destination], which must not exist yet, and flushes it to disk. Works on API 24. */
internal fun copyFileToDisk(source: File, destination: File) {
  FileInputStream(source).use { input ->
    FileOutputStream(destination).use { out ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        out.write(buffer, 0, read)
      }
      out.flush()
      out.fd.sync()
    }
  }
}

/** Writes the bytes to a temporary file, flushes it to disk, then renames it over the target. */
fun writeAtomicallyDefault(target: File, bytes: ByteArray) {
  target.parentFile?.mkdirs()
  val temp = File(target.parentFile, target.name + ".tmp")
  try {
    // Flush to disk before the rename, so a power loss never leaves a renamed but empty file.
    FileOutputStream(temp).use { out ->
      out.write(bytes)
      out.flush()
      out.fd.sync()
    }
    moveReplacing(temp, target)
  } catch (error: Throwable) {
    temp.delete()
    throw error
  }
}

private class BundleRef(val id: String, val frameworkId: String) {
  fun toJson() = JSONObject().put("id", id).put("frameworkId", frameworkId)
}

private class CurrentBundle(val id: String, val frameworkId: String, var confirmed: Boolean, var attempts: Int) {
  fun toJson() =
    JSONObject().put("id", id).put("frameworkId", frameworkId).put("confirmed", confirmed).put("attempts", attempts)
}

/**
 * A release the device refused, a transfer whose hash did not match, or a file the server lacked. `rejected` holds
 * refusals, hash mismatches and missing files, and JavaScript sends their ids as failed for 24 hours. A release that ran
 * and failed is in `failed` instead.
 */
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

/**
 * A feedback report that has not reached the server. [report] holds the text fields the app sends (all strings), and
 * the screenshot, when there is one, waits in `feedback/<id>.jpg`.
 */
private class QueuedFeedback(val id: String, val at: Long, val report: Map<String, String>, val screenshot: Boolean) {
  fun toJson(): JSONObject =
    JSONObject().put("id", id).put("at", at).put("report", JSONObject(report)).put("screenshot", screenshot)

  companion object {
    /** The entry in [json], or null when it is not one: no id, no time, or a report with a value that is not text. */
    fun fromJson(json: JSONObject): QueuedFeedback? {
      val id = json.optText("id")
      val at = json.opt("at") as? Number
      val report = json.optJSONObject("report")
      if (id.isNullOrEmpty() || at == null || report == null) return null
      val fields = mutableMapOf<String, String>()
      // `keys()`, not `keySet()`: Android's org.json has it only from API 33.
      for (key in report.keys()) fields[key] = report.opt(key) as? String ?: return null
      return QueuedFeedback(id, at.toLong(), fields, json.opt("screenshot") as? Boolean ?: false)
    }
  }
}

/** A report the server stored. The reply token reads its thread; nothing else of the report is kept. */
private class SentFeedback(val number: Int, val replyToken: String, var state: String, var seen: Int, var checkedAt: Long) {
  fun toJson(): JSONObject =
    JSONObject().put("number", number).put("replyToken", replyToken).put("state", state).put("seen", seen).put("checkedAt", checkedAt)

  companion object {
    fun fromJson(json: JSONObject): SentFeedback? {
      val number = json.opt("number") as? Number
      val token = json.optText("replyToken")
      val state = json.optText("state")
      val seen = json.opt("seen") as? Number
      val checkedAt = json.opt("checkedAt") as? Number
      if (number == null || token.isNullOrEmpty() || state == null || seen == null || checkedAt == null) return null
      return SentFeedback(number.toInt(), token, state, seen.toInt(), checkedAt.toLong())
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

  /**
   * Feedback reports waiting to be sent (oldest first), and the ones sent. Same rules as the announcements: left out of
   * the file while empty, and a value that cannot be read counts as empty.
   */
  var feedbackQueue = mutableListOf<QueuedFeedback>()
  var sentFeedback = mutableListOf<SentFeedback>()

  /**
   * The highest statement `seq` a verified launch answer carried. Left out of the file while 0. The config's
   * `MinStatementSeq` is a floor on top of it: see `TorqStore.statementSeq`.
   */
  var statementSeq = 0L

  /**
   * The last install report, as the JSON text JavaScript gave. Native never parses it. Left out of the file while there
   * is none, and a value that is not text counts as none.
   */
  var installReport: String? = null

  /**
   * The secret the notification server gave this install on its first registration (notifications.md, N16). Left out of
   * the file while there is none, and a value that is not text counts as none. A new install id drops it.
   */
  var installSecret: String? = null

  /** True once the app asked for notification permission or a push token. Left out of the file while false. */
  var pushOptIn = false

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
        if (feedbackQueue.isNotEmpty()) json.put("feedbackQueue", JSONArray().also { array -> feedbackQueue.forEach { array.put(it.toJson()) } })
        if (sentFeedback.isNotEmpty()) json.put("sentFeedback", JSONArray().also { array -> sentFeedback.forEach { array.put(it.toJson()) } })
        if (statementSeq > 0) json.put("statementSeq", statementSeq)
        installReport?.let { json.put("installReport", it) }
        installSecret?.let { json.put("installSecret", it) }
        if (pushOptIn) json.put("pushOptIn", true)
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
      // The same for feedback. A malformed entry is skipped; the newest are kept when there are too many.
      try {
        json.optJSONArray("feedbackQueue")?.let { array ->
          val list = (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(QueuedFeedback::fromJson) }
          state.feedbackQueue = list.takeLast(TorqStore.MAX_FEEDBACK_QUEUE).toMutableList()
        }
      } catch (_: Exception) {
        state.feedbackQueue = mutableListOf()
      }
      try {
        json.optJSONArray("sentFeedback")?.let { array ->
          val list = (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(SentFeedback::fromJson) }
          state.sentFeedback = list.takeLast(TorqStore.MAX_SENT_FEEDBACK).toMutableList()
        }
      } catch (_: Exception) {
        state.sentFeedback = mutableListOf()
      }
      // A missing or unreadable value is 0: it never decides whether the update fields load.
      state.statementSeq = ((json.opt("statementSeq") as? Number)?.toLong() ?: 0L).coerceAtLeast(0L)
      state.installReport = (json.opt("installReport") as? String)?.takeIf { it.isNotEmpty() }
      state.installSecret = (json.opt("installSecret") as? String)?.takeIf { it.isNotEmpty() }
      state.pushOptIn = json.opt("pushOptIn") == true
      return state
    }
  }
}

private fun JSONObject.optStringOrNull(key: String): String? = if (isNull(key)) null else getString(key)

/** The value when it is JSON text, otherwise null. Unlike `getString`, a number is not turned into text. */
private fun JSONObject.optText(key: String): String? = opt(key) as? String

/** The manifest's `assets`: the asset list it names. */
internal class TorqAssetRef(val sha256: String, val size: Int)

internal class ParsedManifest(
  val id: String,
  val keyId: String,
  val appId: String,
  val platform: String,
  val channel: String,
  val frameworkId: String,
  val sha256: String,
  val size: Int,
  val fonts: List<String>,
  /** The asset list the manifest names; null when it names none. */
  val assets: TorqAssetRef?,
  /** `nitro-ui` when the manifest has no `framework` (the protocol default); `?` when it is not text. */
  val framework: String,
)

/** Update state, staging and launch bookkeeping. Only `java.*` and `org.json`, so the JVM can test it. */
class TorqStore(internal val env: TorqEnvironment) {
  /**
   * The embedded bundle's Hermes bytecode version, read once when the store is made: the stage check compares an update
   * with it, and `stateJson` hands it to JavaScript for the launch request (reported-bytecode.md).
   */
  internal val embeddedVersion: Int? = env.embeddedBytecodeVersion()

  private var state: State

  /** The asset store names a download in this process holds on to: the list's and the shipped files'. In memory only. */
  internal var fetching: MutableSet<String> = mutableSetOf()
    private set

  /** False until `beginLaunch()` has finished in this process. */
  var launchRan = false
    private set

  /** The id native loaded in this process; null for the embedded bundle. Never written to disk. */
  var loaded: String? = null
    private set

  /**
   * The id of the loaded update whose failure reached `state.json` in this process: set by `reportFailure` only, and
   * only when the save succeeded. `failed` is updated in memory first, so it says nothing about whether the rollback is
   * on disk. A `hook_miss` from `markHealthy` does not set it. Never written to disk.
   */
  var failureSaved: String? = null
    private set

  /** Whether this load counts as an attempt (R9). A load that shows no screen is not counted until `countLaunch()`. */
  var counted = true
    private set

  private var sweptTemporaryAssets = false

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
  internal val updatesDirectory get() = File(env.directory, "updates")

  /** `torq/assets/`: asset lists and files, each named by its hash. */
  internal val assetsDirectory get() = File(env.directory, "assets")

  private fun placementFile(id: String) = File(File(updatesDirectory, id), ".torq-assets.json")

  fun fileFor(relativePath: String): File = File(env.directory, relativePath)

  fun hasFont(name: String): Boolean = env.hasFont(name)

  /** Writes `state.json` and returns whether it was written. */
  private fun save(): Boolean =
    try {
      env.directory.mkdirs()
      env.writeState(stateFile, state.toJson().toString().toByteArray())
      true
    } catch (_: Throwable) {
      // A failed save leaves the previous state.json, which is still valid. Nothing here may reach JavaScript: not an
      // IOException, and not an Error such as a missing API on an old Android.
      false
    }

  private fun writeAtomically(target: File, bytes: ByteArray) = writeAtomicallyDefault(target, bytes)

  // Launch

  /** Once per load, before any JavaScript. Returns the update file to load, relative to the directory, or null for the embedded bundle. */
  fun beginLaunch(counted: Boolean = true): String? {
    this.counted = counted
    if (state.binaryKey != env.binaryKey) {
      updatesDirectory.deleteRecursively()
      // The files were verified against an older binary's contents.
      assetsDirectory.deleteRecursively()
      state.current = null
      state.previous = null
      state.pending = null
      state.binaryFrameworkId = null
      state.failed = mutableListOf()
      state.rejected = mutableListOf()
      // The report is about an update of the old binary.
      state.installReport = null
      state.binaryKey = env.binaryKey
    }
    // An update that ran and never became healthy fails before a staged one replaces it: the staged one would
    // otherwise overwrite `current`, and the crashed update would be neither failed nor reported.
    if (state.pending != null) {
      state.current?.let { if (!it.confirmed && it.attempts >= 1) markFailed(it.id, "not_marked") }
    }
    state.pending?.let { pending ->
      state.current?.let { current -> if (current.confirmed) state.previous = BundleRef(current.id, current.frameworkId) }
      state.current = CurrentBundle(pending.id, pending.frameworkId, confirmed = false, attempts = 0)
      state.pending = null
    }
    state.current?.let { if (!it.confirmed && it.attempts >= 1) markFailed(it.id, "not_marked") }
    dropMissingFiles()
    state.current?.let { current ->
      val known = state.binaryFrameworkId
      if (known != null && known != current.frameworkId) markFailed(current.id, "incompatible")
    }
    if (counted) state.current?.let { if (!it.confirmed) it.attempts += 1 }
    loaded = state.current?.id
    launchRan = true
    // Only the first launch of the process: a later reload may run while a download is still writing its files.
    if (!sweptTemporaryAssets) {
      sweptTemporaryAssets = true
      removeTemporaryAssets()
    }
    // An attempt that could not be written would not be seen by the next start, and an update that crashes would load
    // again every time. Do not run an unconfirmed update this process: run the confirmed one before it, or the
    // embedded bundle. Nothing is failed, since nothing was recorded.
    if (!save() && state.current?.confirmed == false) {
      val previous = state.previous
      state.current = if (previous != null) CurrentBundle(previous.id, previous.frameworkId, confirmed = true, attempts = 0) else null
      state.previous = null
      dropMissingFiles()
      loaded = state.current?.id
    }
    return state.current?.let { relativeFile(it.id) }
  }

  /**
   * A screen appeared in a load that began uncounted: from now on it is counted, and an unconfirmed update gets its
   * attempt. Returns true when this call made the load counted.
   */
  fun countLaunch(): Boolean {
    if (counted) return false
    counted = true
    val current = state.current
    if (launchRan && current != null && current.id == loaded && !current.confirmed) {
      current.attempts += 1
      save()
    }
    return true
  }

  private fun relativeFile(id: String) = "updates/$id/main.hbc"

  /**
   * The load-error fallback: the update that was just loaded threw, before or while its screen mounted. Returns the file
   * to load next, or null for the embedded bundle. During an uncounted load (R9) it fails nothing: the update stays as
   * it is and this load runs the embedded bundle, so `loaded` becomes null and a later `countLaunch()` counts no
   * attempt for a bundle that did not run.
   */
  fun loadFailed(id: String): String? {
    if (!counted) {
      loaded = null
      return null
    }
    markFailed(id, "load_error")
    loaded = state.current?.id
    save()
    return state.current?.let { relativeFile(it.id) }
  }

  private fun queueEvent(type: String, updateId: String, reason: String? = null) {
    state.events.add(QueuedEvent(env.newUUID(), type, updateId, reason, env.today()))
    while (state.events.size > MAX_EVENTS) state.events.removeAt(0)
  }

  /**
   * An update that has not run yet (attempts 0, or confirmed) and whose `main.hbc` is gone cannot run and did nothing
   * wrong: fall back to the previous update, or to the embedded bundle, without a `failed` event. One that already ran
   * and never became healthy was failed by `not_marked` before this runs.
   */
  private fun dropMissingFiles() {
    fun present(id: String) = fileFor(relativeFile(id)).exists()
    val current = state.current ?: return
    if (present(current.id)) return
    val previous = state.previous
    state.current =
      if (previous != null && present(previous.id)) CurrentBundle(previous.id, previous.frameworkId, confirmed = true, attempts = 0)
      else null
    state.previous = null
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

  /** During an uncounted load this does nothing and returns false. Otherwise it returns whether the state was saved. */
  fun markHealthy(ranUpdateId: String?, frameworkId: String): Boolean {
    if (!counted) return false
    state.binaryFrameworkId = frameworkId
    if (!launchRan) {
      queueEvent("hook_not_run", "embedded")
      return save()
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
    cleanUp()
    return save()
  }

  /** Returns whether the failure was saved. False too during an uncounted load and with no loaded update. */
  fun reportFailure(reason: String): Boolean {
    val ranLoaded = loaded
    if (!counted || !launchRan || ranLoaded == null) return false
    markFailed(ranLoaded, reason)
    val saved = save()
    if (saved) failureSaved = ranLoaded
    return saved
  }

  fun rejectUpdate(manifest: String, reason: String) {
    val id = manifestId(manifest) ?: return
    if (id == state.current?.id) return
    fail(manifest, reason)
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

  /** Stores the install report JavaScript wrote. An empty string clears it. */
  fun setInstallReport(json: String) {
    state.installReport = json.ifEmpty { null }
    save()
  }

  /** The stored install report, or "" when there is none. */
  fun installReportJson(): String = state.installReport ?: ""

  // Notifications

  /** Stores the install secret the notification server gave. An empty string clears it. */
  fun setInstallSecret(secret: String) {
    state.installSecret = secret.ifEmpty { null }
    save()
  }

  /**
   * A new install id, with no secret: the recovery of `401 install_secret` (notifications.md, section 2). The server then
   * sees a new install. Returns the new id.
   */
  fun resetInstallId(): String {
    state.installId = env.newUUID()
    state.installSecret = null
    save()
    return state.installId
  }

  /** Remembers that the app asked for permission or a push token. */
  fun setPushOptIn(optedIn: Boolean) {
    if (state.pushOptIn == optedIn) return
    state.pushOptIn = optedIn
    save()
  }

  val pushOptedIn: Boolean get() = state.pushOptIn

  /** state.json plus the native config, as JSON. */
  fun stateJson(): String {
    val config = env.config
    // Feedback is the app user's own text: update checks have no use for it, so it stays out of what JavaScript reads.
    return state.toJson()
      .also {
        it.remove("feedbackQueue")
        it.remove("sentFeedback")
        it.remove("statementSeq")
        it.remove("installReport")
      }
      .put(
        "config",
        JSONObject().put("server", config.server).put("appId", config.appId).put("channel", config.channel)
          .put("platform", config.platform).put("binaryVersion", config.binaryVersion)
          .put("signedAnswers", config.signedAnswers).put("statementSeq", statementSeq)
          .apply { embeddedVersion?.let { put("bytecodeVersion", it) } },
      )
      .toString()
  }

  // Signed launch answers
  //
  // The check lives in `TorqVerify.verifyLaunchEnvelope`. Here is what the device does with the result: it stores the
  // statement's `seq` and queues `answer_rejected`. It reads and changes no update field.

  /** The lowest statement `seq` this device accepts: the higher of the stored one and the config's `MinStatementSeq`. */
  val statementSeq: Long get() = maxOf(state.statementSeq, env.config.minStatementSeq)

  /**
   * Checks a launch answer for JavaScript. [requestBody] is the exact body that was sent. Returns
   * `{"ok":true,"answer":"<string>"}` or `{"ok":false,"reason":"<reason>"}`. A binary without signed answers checks
   * nothing: the answer is the envelope's `answer`, or the whole body when it is not an envelope (a v1 server).
   */
  fun verifyLaunchAnswer(requestBody: String, status: Int, responseBody: String): String {
    val config = env.config
    if (!config.signedAnswers) {
      val inner = try { JSONObject(responseBody).opt("answer") as? String } catch (_: JSONException) { null }
      return JSONObject().put("ok", true).put("answer", inner ?: responseBody).toString()
    }
    return when (
      val result =
        TorqVerify.verifyLaunchEnvelope(
          config.publicKeys, config.appId, config.server, statementSeq, status, requestBody.toByteArray(), responseBody,
        )
    ) {
      is TorqVerify.LaunchCheck.Ok -> {
        if (result.seq > state.statementSeq) {
          state.statementSeq = result.seq
          save()
        }
        JSONObject().put("ok", true).put("answer", result.answer).toString()
      }
      is TorqVerify.LaunchCheck.Rejected -> {
        queueAnswerRejected(result.reason)
        save()
        JSONObject().put("ok", false).put("reason", result.reason).toString()
      }
    }
  }

  /**
   * Queues `answer_rejected` for the bundle running now, unless one with the same reason, day and update id is already
   * queued: a hostile network cannot fill the queue.
   */
  private fun queueAnswerRejected(reason: String) {
    val updateId = loaded ?: "embedded"
    val day = env.today()
    if (state.events.any { it.type == "answer_rejected" && it.reason == reason && it.day == day && it.updateId == updateId }) return
    queueEvent("answer_rejected", updateId, reason)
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

  // Feedback
  //
  // Apart from the update logic, like the announcements: nothing here reads or changes an update field, nothing
  // throws, and a bad value is ignored. What a person typed lives only in `feedbackQueue` until the server has it, and
  // is never logged. A screenshot lives in `feedback/<queue id>.jpg` until it is uploaded.

  private val feedbackDirectory get() = File(env.directory, "feedback")

  /** The one file `captureScreenshot` writes, and the only path [queueFeedback] takes a screenshot from. */
  val screenshotCaptureFile: File get() = File(feedbackDirectory, "capture.jpg")

  private fun screenshotFile(id: String) = File(feedbackDirectory, "$id.jpg")

  /**
   * Queues a report. [reportJson] is an object of the fields in `FEEDBACK_FIELDS`: other keys, values that are not
   * text, empty values and optional values over the server's limit are left out. The message must be 1 to 4,000
   * characters (UTF-16 units, as the server counts) and not blank. [screenshotPath] is [screenshotCaptureFile]'s path or
   * empty; the file moves to the queue. Returns the queue id, or an empty string when the report is refused.
   * The queue keeps 5 reports: the oldest is dropped with its screenshot.
   */
  fun queueFeedback(reportJson: String, screenshotPath: String): String {
    try {
      val json = JSONObject(reportJson)
      val report = mutableMapOf<String, String>()
      for ((key, limit) in FEEDBACK_FIELDS) {
        val value = json.opt(key) as? String ?: continue
        if (value.isNotEmpty() && value.length <= limit) report[key] = value
      }
      if (report["message"].isNullOrBlank()) return ""
      val id = env.newUUID()
      var hasScreenshot = false
      if (screenshotPath.isNotEmpty() && File(screenshotPath).canonicalFile == screenshotCaptureFile.canonicalFile) {
        hasScreenshot =
          try {
            moveReplacing(screenshotCaptureFile, screenshotFile(id))
            true
          } catch (_: IOException) {
            false
          }
      }
      state.feedbackQueue.add(QueuedFeedback(id, env.nowMs(), report, hasScreenshot))
      while (state.feedbackQueue.size > MAX_FEEDBACK_QUEUE) state.feedbackQueue.removeAt(0)
      removeUnusedFeedbackFiles()
      save()
      return id
    } catch (_: Exception) {
      return ""
    }
  }

  /**
   * The queued reports, oldest first, as `[{ id, report, screenshot }]`. Reports older than 30 days are dropped first,
   * and `screenshot` is true only while the file is there.
   */
  fun queuedFeedbackJson(): String =
    try {
      val now = env.nowMs()
      val live = state.feedbackQueue.filter { now - it.at < MAX_FEEDBACK_AGE_MS }.toMutableList()
      if (live.size != state.feedbackQueue.size) {
        state.feedbackQueue = live
        save()
      }
      removeUnusedFeedbackFiles()
      JSONArray().also { array ->
        live.forEach {
          array.put(
            JSONObject().put("id", it.id).put("report", JSONObject(it.report))
              .put("screenshot", it.screenshot && screenshotFile(it.id).isFile),
          )
        }
      }.toString()
    } catch (_: Exception) {
      "[]"
    }

  /**
   * Removes a queued report and its screenshot. A positive [number] and a reply token also record the report as sent
   * (20 are kept, the oldest dropped); the same token is recorded once.
   */
  fun dropQueuedFeedback(id: String, number: Int, replyToken: String) {
    state.feedbackQueue.removeAll { it.id == id }
    if (number > 0 && replyToken.isNotEmpty() && state.sentFeedback.none { it.replyToken == replyToken }) {
      state.sentFeedback.add(SentFeedback(number, replyToken, "open", 0, 0))
      while (state.sentFeedback.size > MAX_SENT_FEEDBACK) state.sentFeedback.removeAt(0)
    }
    removeUnusedFeedbackFiles()
    save()
  }

  /** The bytes of a queued report's screenshot, or empty when there is none. Only the queue's own files are read. */
  fun readQueuedScreenshot(id: String): ByteArray {
    val entry = state.feedbackQueue.firstOrNull { it.id == id } ?: return ByteArray(0)
    if (!entry.screenshot) return ByteArray(0)
    return try {
      screenshotFile(id).readBytes()
    } catch (_: IOException) {
      ByteArray(0)
    }
  }

  /** The reports the server stored, oldest first, as `[{ number, replyToken, state, seen, checkedAt }]`. */
  fun sentFeedbackJson(): String =
    try {
      JSONArray().also { array -> state.sentFeedback.forEach { array.put(it.toJson()) } }.toString()
    } catch (_: Exception) {
      "[]"
    }

  /** What the app learned about a sent report. An unknown token or state changes nothing. */
  fun recordFeedbackReplies(replyToken: String, newState: String, seen: Int, checkedAt: Long) {
    if (newState !in FEEDBACK_STATES || seen < 0) return
    val sent = state.sentFeedback.firstOrNull { it.replyToken == replyToken } ?: return
    sent.state = newState
    sent.seen = seen
    sent.checkedAt = checkedAt
    save()
  }

  /** Deletes files in `feedback/` that no queued report owns: an unused capture, and a screenshot whose report is gone. */
  private fun removeUnusedFeedbackFiles() {
    val keep = state.feedbackQueue.filter { it.screenshot }.map { "${it.id}.jpg" }.toSet()
    for (file in feedbackDirectory.listFiles().orEmpty()) {
      if (file.name !in keep) file.deleteRecursively()
    }
  }

  // Staging

  /**
   * The checks every offer passes first: the manifest parses (`invalid`), its signature verifies (`signature`), and its
   * app, platform, channel, framework id and framework match this binary (`incompatible`). A failure is recorded as
   * [fail] records it. Both [stageUpdate] and the asset download call it.
   */
  internal fun checkOffer(manifest: String, signature: String, frameworkId: String): OfferCheck {
    val parsed = parseManifest(manifest) ?: return OfferCheck.Refused(fail(manifest, "invalid"))
    val config = env.config
    val key = TorqVerify.parsePublicKeys(config.publicKeys)[parsed.keyId]
    if (key == null || !TorqVerify.verifySignature(manifest.toByteArray(), signature, key)) {
      return OfferCheck.Refused(fail(manifest, "signature"))
    }
    if (parsed.appId != config.appId || parsed.platform != config.platform || parsed.channel != config.channel ||
      parsed.frameworkId != frameworkId || parsed.framework != env.framework
    ) return OfferCheck.Refused(fail(manifest, "incompatible"))
    return OfferCheck.Ok(parsed)
  }

  internal sealed class OfferCheck {
    class Ok(val manifest: ParsedManifest) : OfferCheck()

    /** The reason, already recorded. */
    class Refused(val reason: String) : OfferCheck()
  }

  /**
   * Returns an empty string on success, or the first failing reason. Whatever it answers, `fetching` is empty after. The
   * bytes are checked as `downloadUpdate` checks a file: `beginBundleDownload` first, then size and SHA-256, then
   * `stageFile`.
   */
  fun stageUpdate(manifest: String, signature: String, bundle: ByteArray, frameworkId: String): String {
    val parsed =
      when (val start = beginBundleDownload(manifest, signature, frameworkId)) {
        is BundleStart.Answer -> return if (start.reason == "same") "" else start.reason
        is BundleStart.Download -> start.manifest
      }
    if (parsed.size != bundle.size || parsed.sha256 != TorqVerify.sha256Hex(bundle)) {
      fetching = mutableSetOf()
      return rejectHash(parsed.id)
    }
    val temporary = File(updatesDirectory, ".tmp-${UUID.randomUUID()}")
    try {
      updatesDirectory.mkdirs()
      FileOutputStream(temporary).use { out ->
        out.write(bundle)
        out.flush()
        out.fd.sync()
      }
    } catch (_: Exception) {
      temporary.delete()
      fetching = mutableSetOf()
      return "write_failed"
    }
    return stageFile(manifest, parsed, temporary)
  }

  internal sealed class BundleStart {
    /** The download is over: this is its answer. `same` is the release that is running. */
    class Answer(val reason: String) : BundleStart()

    /** The offer passed every check that needs no bytes. */
    class Download(val manifest: ParsedManifest) : BundleStart()
  }

  /**
   * The checks `downloadUpdate` runs before it asks for a byte. The running release: `fetching` is emptied, `pending`
   * cleared and the answer is `same`. Then the offer checks and the `failed` check; a refusal empties `fetching` and
   * answers the reason. Otherwise `fetching` stays as it is, so the asset files stay safe from `cleanUp` while the
   * bundle downloads.
   */
  internal fun beginBundleDownload(manifest: String, signature: String, frameworkId: String): BundleStart {
    val knownId = manifestId(manifest)
    if (knownId != null && knownId == state.current?.id) {
      fetching = mutableSetOf()
      state.pending = null
      save()
      return BundleStart.Answer("same")
    }
    val parsed =
      when (val offer = checkOffer(manifest, signature, frameworkId)) {
        is OfferCheck.Refused -> {
          fetching = mutableSetOf()
          return BundleStart.Answer(offer.reason)
        }
        is OfferCheck.Ok -> offer.manifest
      }
    if (state.failed.contains(parsed.id)) {
      fetching = mutableSetOf()
      return BundleStart.Answer(fail(manifest, "failed_before"))
    }
    return BundleStart.Download(parsed)
  }

  /**
   * What `stageUpdate` does after the size and SHA-256 check: the checks that read the file or the store, then the
   * placement. [file] is a verified temporary file in `updates/`; a file that fails a check is deleted, and one that is
   * placed is renamed into its release folder. Takes `fetching` and empties it, whatever it answers.
   */
  internal fun stageFile(manifest: String, parsed: ParsedManifest, file: File): String {
    val held = fetching
    fetching = mutableSetOf()
    fun discard(reason: String): String {
      file.delete()
      return reason
    }
    val version = TorqVerify.hermesVersion(file)
    if (version == null || version != embeddedVersion) return discard(fail(manifest, "bytecode"))
    var placed: Map<String, String>? = null
    var shippedFonts: Set<String> = emptySet()
    parsed.assets?.let { assets ->
      val found = presence(assets)
      placed = found?.placed
      shippedFonts = found?.fonts ?: emptySet()
      if (found == null) {
        // A download for this list ran in this process, so the file vanished after it was checked. Otherwise no
        // download ran (an older caller): nothing here can supply the file.
        return discard(if ("${assets.sha256}.json" in held) "write_failed" else fail(manifest, "incompatible"))
      }
    }
    // A font is held by the binary, or shipped as a `fonts/<name>.<ext>` entry of the list.
    if (!parsed.fonts.all { env.hasFont(it) || it in shippedFonts }) return discard(fail(manifest, "incompatible"))

    try {
      val target = fileFor(relativeFile(parsed.id))
      target.parentFile?.mkdirs()
      moveReplacing(file, target)
      val assets = parsed.assets
      val map = placed
      if (assets != null && map != null) {
        val record = JSONObject().put("v", 1).put("list", assets.sha256).put("placed", JSONObject(map))
        writeAtomically(placementFile(parsed.id), record.toString().toByteArray())
      }
    } catch (_: Exception) {
      return discard("write_failed")
    }
    state.pending = BundleRef(parsed.id, parsed.frameworkId)
    state.binaryFrameworkId = parsed.frameworkId
    queueEvent("downloaded", parsed.id)
    save()
    return ""
  }

  /** What the presence check found: the key-to-file map of what the update supplies, and the fonts it ships. */
  private class Present(val placed: Map<String, String>, val fonts: Set<String>)

  /**
   * `stageUpdate`'s presence check: the list in the asset store, and every entry held by the binary or shipped with
   * its file in the asset store. Null when something is missing.
   */
  private fun presence(ref: TorqAssetRef): Present? {
    val list = TorqAssets.readList(File(assetsDirectory, "${ref.sha256}.json"), ref.sha256) ?: return null
    val placed = linkedMapOf<String, String>()
    val fonts = mutableSetOf<String>()
    for (entry in list.files) {
      if (entry.isShipped) TorqAssets.fontName(entry.key)?.let { fonts.add(it) }
      if (env.binaryHas(entry.key, entry.sha256)) continue
      if (!entry.isShipped || !File(assetsDirectory, entry.fileName).isFile) return null
      placed[entry.key] = entry.fileName
    }
    return Present(placed, fonts)
  }

  // Asset downloads: `TorqAssets.fetch` runs these inside `env.onStoreThread`.

  internal sealed class AssetFetchStart {
    /** The download is over: this is its answer. */
    class Answer(val text: String) : AssetFetchStart()

    class Fetch(val manifest: ParsedManifest, val list: TorqAssetRef) : AssetFetchStart()
  }

  /** Steps 1 and 2's bookkeeping: the offer checks, the `failed` check, and `fetching` taking the list's name. */
  internal fun beginAssetFetch(manifest: String, signature: String, frameworkId: String): AssetFetchStart {
    val parsed =
      when (val offer = checkOffer(manifest, signature, frameworkId)) {
        is OfferCheck.Refused -> return AssetFetchStart.Answer(offer.reason)
        is OfferCheck.Ok -> offer.manifest
      }
    if (state.failed.contains(parsed.id)) return AssetFetchStart.Answer(fail(manifest, "failed_before"))
    // A manifest that names no list has nothing to download.
    val assets = parsed.assets ?: return AssetFetchStart.Answer("")
    fetching = mutableSetOf("${assets.sha256}.json")
    return AssetFetchStart.Fetch(parsed, assets)
  }

  internal fun noteFetching(name: String) {
    fetching.add(name)
  }

  internal sealed class AssetPlan {
    /** The download is over: this is its answer. */
    class Answer(val text: String) : AssetPlan()

    /** The files to download, each once, in key order. Empty when nothing is needed. */
    class Download(val files: List<TorqAssetDownload>) : AssetPlan()
  }

  /**
   * Step 4: for each entry the binary does not hold, a binary-only entry is `incompatible`; a shipped entry's file name
   * goes into `fetching`, whether or not the file exists; an existing file gets its modification time set to now, so
   * the 48-hour keep rule keeps it; a missing file is needed. Entries with the same bytes are one download, whose file is
   * copied under each extension the list uses.
   */
  internal fun planAssetDownloads(manifest: String, list: TorqAssetList, held: List<Boolean>): AssetPlan {
    val downloads = ArrayList<TorqAssetDownload>()
    val position = HashMap<String, TorqAssetDownload>()
    for ((index, entry) in list.files.withIndex()) {
      if (held[index]) continue
      if (!entry.isShipped) return AssetPlan.Answer(fail(manifest, "incompatible"))
      noteFetching(entry.fileName)
      val file = File(assetsDirectory, entry.fileName)
      if (file.isFile) {
        file.setLastModified(env.nowMs())
        continue
      }
      val known = position[entry.sha256]
      if (known != null) {
        if (entry.fileName !in known.names) known.names.add(entry.fileName)
      } else {
        val download = TorqAssetDownload(entry.sha256, entry.size, mutableListOf(entry.fileName))
        position[entry.sha256] = download
        downloads.add(download)
      }
    }
    return AssetPlan.Download(downloads)
  }

  internal fun endFetching() {
    fetching = mutableSetOf()
  }

  /** An asset list or file the server does not have: the id goes into `rejected`, with no event. */
  internal fun rejectMissing(id: String): String {
    addRejected(id)
    save()
    return "missing"
  }

  /** A placement record's `placed` map, or null when the record is missing or malformed. */
  private fun placed(id: String): JSONObject? {
    return try {
      val record = JSONObject(placementFile(id).readText())
      if (record.opt("v") != 1) return null
      val placed = record.getJSONObject("placed")
      for (key in placed.keys()) placed.getString(key)
      placed
    } catch (_: Exception) {
      null
    }
  }

  /**
   * The loaded release's placement, for the React Native resolver: `""` when the embedded bundle runs or the release has
   * no list, else `{ v, storeUrl, binaryDir, placed }` (update-assets.md, "What JavaScript reads back").
   */
  fun loadedAssets(): String {
    val id = loaded ?: return ""
    val placed = placed(id) ?: return ""
    return JSONObject()
      .put("v", 1)
      .put("storeUrl", "file://" + assetsDirectory.absolutePath.trimEnd('/') + "/")
      .put("binaryDir", JSONObject.NULL)
      .put("placed", placed)
      .toString()
  }

  /**
   * The bytes of the loaded release's placed file for [key], or null when the embedded bundle runs, the key is not
   * placed, or the file cannot be read. The name comes from the placement record and must be a store name.
   */
  fun readAssetFile(key: String): ByteArray? {
    val id = loaded ?: return null
    val name = placed(id)?.optString(key, "") ?: return null
    if (!TorqAssets.isStoreName(name)) return null
    return try {
      File(assetsDirectory, name).readBytes()
    } catch (_: IOException) {
      null
    }
  }

  /**
   * A hash mismatch is almost always a bad transfer, so it is not a permanent failure: the id goes into `rejected`
   * (replacing an older entry of the same id, oldest dropped past 10) and JavaScript skips it for 24 hours.
   */
  internal fun rejectHash(id: String): String {
    queueEvent("failed", id, "hash")
    addRejected(id)
    save()
    return "hash"
  }

  /**
   * Puts [id] in `rejected` at the current time, replacing an older entry of the same id and dropping the oldest past
   * 10. It leaves `pending` and `current` alone: a refusal is not a run outcome.
   */
  private fun addRejected(id: String) {
    state.rejected.removeAll { it.id == id }
    state.rejected.add(RejectedUpdate(id, env.nowMs()))
    while (state.rejected.size > MAX_REJECTED) state.rejected.removeAt(0)
  }

  /**
   * The refusal path. The id goes into `rejected` (not for `failed_before`, whose id is already in `failed`), and a
   * `failed` event is queued unless one with the same reason is already queued today, whatever the id: the id comes
   * from the server. It never touches `failed`, `pending` or `current`.
   */
  internal fun fail(manifest: String, reason: String): String {
    manifestId(manifest)?.let { id ->
      if (reason != "failed_before") addRejected(id)
      val day = env.today()
      if (state.events.none { it.type == "failed" && it.reason == reason && it.day == day }) queueEvent("failed", id, reason)
      save()
    }
    return reason
  }

  /**
   * `markHealthy`'s cleanup (update-assets.md, section 4, "Cleanup"). It deletes the update folders no kept release
   * names, then the asset store files nothing keeps. Kept releases are `current`, `previous`, `pending` and `loaded`.
   * When a kept release's placement record cannot be read, no asset store file is deleted in this run.
   */
  private fun cleanUp() {
    val keep = setOfNotNull(state.current?.id, state.previous?.id, state.pending?.id, loaded)
    for (directory in updatesDirectory.listFiles().orEmpty()) {
      // `.tmp-` names are a bundle that is downloading; `beginLaunch` removes what a dead process left.
      if (directory.name !in keep && !directory.name.startsWith(".tmp-")) directory.deleteRecursively()
    }

    val kept = mutableSetOf<String>()
    for (id in keep) {
      val record = placementFile(id)
      // A release with no record has no list.
      if (!record.exists()) continue
      kept.addAll(assetNames(record) ?: return)
    }
    val now = env.nowMs()
    for (file in assetsDirectory.listFiles().orEmpty()) {
      val name = file.name
      if (name.startsWith(".tmp-") || name in kept || name in fetching || !file.isFile) continue
      val modified = file.lastModified()
      // A time after now (the clock moved back) counts as old, so no file is kept forever.
      if (modified > now || now - modified > ASSET_KEEP_MS) file.delete()
    }
  }

  /** The asset store names a placement record keeps: its list and every placed file. Null when it cannot be read. */
  private fun assetNames(record: File): Set<String>? {
    return try {
      val json = JSONObject(record.readText())
      val list = json.getString("list")
      val placed = json.getJSONObject("placed")
      if (json.opt("v") != 1 || !TorqAssets.isHex64(list)) return null
      val names = mutableSetOf("$list.json")
      for (key in placed.keys()) names.add(placed.getString(key))
      names
    } catch (_: Exception) {
      null
    }
  }

  /**
   * `beginLaunch`: a download that was running when the last process ended left a temporary file, in the asset store or
   * in `updates/` (a bundle).
   */
  private fun removeTemporaryAssets() {
    for (directory in listOf(assetsDirectory, updatesDirectory)) {
      for (file in directory.listFiles().orEmpty()) {
        if (file.name.startsWith(".tmp-")) file.delete()
      }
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
      // `assets` is optional, but a value that is present must be a list reference: a manifest this device cannot
      // read whole is not staged.
      val assets =
        if (json.has("assets")) {
          val reference = json.getJSONObject("assets")
          val listSha = reference.getString("sha256")
          val listSize = reference.getInt("size")
          if (reference.length() != 2 || !TorqAssets.isHex64(listSha) || listSize <= 0) throw JSONException("assets")
          TorqAssetRef(listSha, listSize)
        } else null
      if (json.getInt("v") != 1 || !UUID_PATTERN.matches(id)) null
      else ParsedManifest(
        id, json.getString("keyId"), json.getString("appId"), json.getString("platform"), json.getString("channel"),
        json.getString("frameworkId"), bundle.getString("sha256"), bundle.getInt("size"), fonts, assets,
        if (json.has("framework")) json.opt("framework") as? String ?: "?" else "nitro-ui",
      )
    } catch (_: JSONException) {
      null
    }

  companion object {
    const val MAX_EVENTS = 200
    const val MAX_FAILED = 50
    const val MAX_REJECTED = 10

    /**
     * A file nothing keeps stays for this long, so a failed download's progress survives to the next try: 48 hours.
     * It must outlast the 24 hours JavaScript skips a rejected release for, or an offline launch right after the
     * skip ends deletes the files that did verify before the retry plans them.
     */
    const val ASSET_KEEP_MS = 48L * 60 * 60 * 1000
    const val MAX_ANNOUNCEMENTS = 3
    const val MAX_DISMISSED_ANNOUNCEMENTS = 50
    const val MAX_FEEDBACK_QUEUE = 5
    const val MAX_SENT_FEEDBACK = 20
    /** A report that has waited this long is dropped with its screenshot: 30 days. */
    const val MAX_FEEDBACK_AGE_MS = 30L * 24 * 60 * 60 * 1000
    const val MAX_FEEDBACK_MESSAGE = 4000
    /** The text fields of a report, with the longest value the server takes. Anything else in a report is left out. */
    private val FEEDBACK_FIELDS =
      mapOf(
        "appId" to 64, "platform" to 7, "channel" to 64, "installId" to 64, "binaryVersion" to 64, "currentUpdateId" to 64,
        "message" to MAX_FEEDBACK_MESSAGE, "email" to 254, "screen" to 128, "locale" to 35, "os" to 64, "model" to 64,
      )
    private val FEEDBACK_STATES = setOf("open", "acknowledged", "resolved", "gone")
    private val EVENT_TYPES = setOf("downloaded", "applied", "active", "failed", "js_error", "hook_not_run")
    private val UUID_PATTERN = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
  }
}
