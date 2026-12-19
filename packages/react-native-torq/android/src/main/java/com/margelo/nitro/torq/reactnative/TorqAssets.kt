// Generated from packages/torq-native-core/android/TorqAssets.kt. Edit it there.
package com.margelo.nitro.torq

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import org.json.JSONException
import org.json.JSONObject

// The download half of update assets (docs/designs/update-assets.md, section 4, "The download, before the bundle").
// The one-file download, with a temporary file, a running hash and a rename into the asset store, follows the shape of
// expo-updates' FileDownloader.swift (MIT, https://github.com/expo/expo). No code is copied from it.

/**
 * One GET, as `TorqEnvironment.fetchObject` gives it, or one request, as `TorqEnvironment.fetchRequest` gives it. `next`
 * returns null at the end of the body, throws [TorqTimeoutException] when a request's deadline passed, and any other
 * `IOException` on a connection failure. A `fetchObject` body is read only when the status is 200; a `fetchRequest` body
 * is readable for every status.
 */
class TorqFetched(val status: Int, val next: () -> ByteArray?, val close: () -> Unit)

/** A request for `TorqEnvironment.fetchRequest`. [deadlineMs] runs from the start of the request to the end of its body. */
class TorqRequest(
  val url: String,
  val method: String = "GET",
  val body: ByteArray? = null,
  val contentType: String? = null,
  val deadlineMs: Int,
)

/** The deadline of a [TorqRequest] passed. */
class TorqTimeoutException : IOException("The request's deadline passed")

/** One entry of an asset list. */
internal class TorqAssetEntry(val key: String, val sha256: String, val size: Long, val from: String) {
  /** The name in the asset store: the content hash and the key's extension, lowercased. */
  val fileName: String get() = "$sha256.${TorqAssets.fileExtension(key)}"
  val isShipped: Boolean get() = from == "update"
}

/** A file to download: its content hash and size, and the asset store names that hold the bytes, one per extension. */
internal class TorqAssetDownload(val sha256: String, val size: Long, val names: MutableList<String>)

/** An asset list that follows section 1's rules, with the keys in order. */
internal class TorqAssetList(val files: List<TorqAssetEntry>)

/** Only `java.*` and `org.json`, so the JVM can test it. */
object TorqAssets {
  private const val MAX_LIST_BYTES = 2 * 1024 * 1024
  private const val MAX_ENTRIES = 10_000
  private const val MAX_FILE_BYTES = 25L * 1024 * 1024
  private const val MAX_SHIPPED_BYTES = 100L * 1024 * 1024
  private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991.0

  /** Process-wide: one `fetch` at a time, whatever JavaScript runtime calls it. */
  private val lock = ReentrantLock()

  // The list

  /** The key rule of section 1, matched against the whole text, so a trailing newline does not pass. */
  private val KEY_RULE =
    Regex("""(?!main\.hbc\z)(?:(?!\.\.?/)[A-Za-z0-9_.@+=\[\]-]+/)*[A-Za-z0-9_.@+=\[\]-]*\.[A-Za-z0-9]{1,8}""")

  internal fun isHex64(text: String): Boolean = text.length == 64 && text.all { it in '0'..'9' || it in 'a'..'f' }

  internal fun isValidKey(key: String): Boolean = key.length <= 512 && KEY_RULE.matches(key)

  /** The part of the key after its last dot, lowercased. A valid key always has one. */
  internal fun fileExtension(key: String): String = key.substringAfterLast('.').lowercase(java.util.Locale.ROOT)

  /** A whole number JSON gave, within JavaScript's safe integers. Text, booleans and fractions are null. */
  private fun integer(value: Any?): Long? {
    if (value !is Number) return null
    val double = value.toDouble()
    if (double != Math.floor(double) || Math.abs(double) > MAX_SAFE_INTEGER) return null
    return double.toLong()
  }

  /**
   * Parses a list with every rule of section 1 except the server's refusal of other top-level keys: a device ignores
   * them, so a later release can add one. Null when any rule fails.
   */
  internal fun parseList(bytes: ByteArray): TorqAssetList? {
    if (bytes.size > MAX_LIST_BYTES) return null
    return try {
      val json = JSONObject(String(bytes, Charsets.UTF_8))
      if (integer(json.opt("v")) != 1L) return null
      val raw = json.optJSONArray("files") ?: return null
      if (raw.length() < 1 || raw.length() > MAX_ENTRIES) return null
      val entries = ArrayList<TorqAssetEntry>(raw.length())
      for (index in 0 until raw.length()) {
        val fields = raw.optJSONObject(index) ?: return null
        if (fields.length() != 4) return null
        val key = fields.opt("key") as? String ?: return null
        val sha256 = fields.opt("sha256") as? String ?: return null
        val from = fields.opt("from") as? String ?: return null
        if (!fields.has("size")) return null
        if (!isValidKey(key) || !isHex64(sha256)) return null
        val size = integer(fields.opt("size")) ?: return null
        if (size <= 0 || (from != "update" && from != "binary")) return null
        entries.add(TorqAssetEntry(key, sha256, size, from))
      }
      // Keys are ASCII here, so this is JavaScript's string order.
      for (index in 1 until entries.size) if (entries[index - 1].key >= entries[index].key) return null
      val sizes = HashMap<String, Long>()
      val shipped = HashMap<String, Long>()
      for (entry in entries) {
        val known = sizes[entry.sha256]
        if (known != null && known != entry.size) return null
        sizes[entry.sha256] = entry.size
        if (entry.isShipped) {
          if (entry.size > MAX_FILE_BYTES) return null
          shipped[entry.sha256] = entry.size
        }
      }
      if (shipped.values.sum() > MAX_SHIPPED_BYTES) return null
      TorqAssetList(entries)
    } catch (_: JSONException) {
      null
    }
  }

  /** Reads a stored list and checks its bytes against the hash it is named by, then its rules. */
  internal fun readList(file: File, sha256: String): TorqAssetList? {
    val bytes = try { file.readBytes() } catch (_: IOException) { return null }
    return if (TorqVerify.sha256Hex(bytes) == sha256) parseList(bytes) else null
  }

  // Fetching, one file

  internal enum class Downloaded { STORED, HASH, MISSING, SERVER, NETWORK, STORAGE }

  /**
   * GETs [url] into [destination] through a temporary file in the same folder. The file is renamed into place only when
   * its size and SHA-256 match; a mismatch is tried once more, and a second one is `HASH`.
   */
  internal fun download(env: TorqEnvironment, url: String, sha256: String, size: Long, destination: File): Downloaded {
    val folder = destination.parentFile ?: return Downloaded.STORAGE
    if (!folder.isDirectory && !folder.mkdirs() && !folder.isDirectory) return Downloaded.STORAGE
    var attempt = 0
    while (true) {
      attempt += 1
      val result = downloadOnce(env, url, sha256, size, destination, folder)
      if (result == Downloaded.HASH && attempt < 2) continue
      return result
    }
  }

  private fun downloadOnce(
    env: TorqEnvironment, url: String, sha256: String, size: Long, destination: File, folder: File,
  ): Downloaded {
    val fetched = try { env.fetchObject(url) } catch (_: Exception) { return Downloaded.NETWORK }
    try {
      if (fetched.status == 404) return Downloaded.MISSING
      if (fetched.status != 200) return Downloaded.SERVER
      val temporary =
        when (val result = downloadToTemporary(fetched, size, sha256, folder)) {
          is Temporary.Failure -> return result.reason
          is Temporary.Stored -> result.file
        }
      try {
        moveReplacing(temporary, destination)
      } catch (_: IOException) {
        temporary.delete()
        return Downloaded.STORAGE
      }
      destination.setLastModified(env.nowMs())
      return Downloaded.STORED
    } finally {
      fetched.close()
    }
  }

  internal sealed class Temporary {
    /** A file in the folder whose size and SHA-256 match. */
    class Stored(val file: File) : Temporary()

    /** `HASH`, `NETWORK` or `STORAGE`. No file is left. */
    class Failure(val reason: Downloaded) : Temporary()
  }

  /**
   * Streams [fetched]'s body into `.tmp-<uuid>` in [folder], hashing as it goes. It stops reading at the first byte past
   * [size], so at most [size] bytes are ever written (counted after gzip is undone, which is what `next` hands out). A
   * mismatch is `HASH`, a read error (a timeout too) `NETWORK`, a write error `STORAGE`; the file is deleted on every
   * failure, and the caller owns it on success.
   */
  internal fun downloadToTemporary(fetched: TorqFetched, size: Long, sha256: String, folder: File): Temporary {
    val temporary = File(folder, ".tmp-${UUID.randomUUID()}")
    var finished = false
    try {
      val digest = MessageDigest.getInstance("SHA-256")
      var total = 0L
      val out = try { java.io.FileOutputStream(temporary) } catch (_: IOException) { return Temporary.Failure(Downloaded.STORAGE) }
      try {
        while (true) {
          val piece = try { fetched.next() } catch (_: Exception) { return Temporary.Failure(Downloaded.NETWORK) }
          if (piece == null) break
          total += piece.size
          // More bytes than the signed size is a mismatch; stop reading.
          if (total > size) return Temporary.Failure(Downloaded.HASH)
          digest.update(piece)
          out.write(piece)
        }
        out.flush()
        out.fd.sync()
      } catch (_: IOException) {
        return Temporary.Failure(Downloaded.STORAGE)
      } finally {
        try { out.close() } catch (_: IOException) {}
      }
      val actual = digest.digest().joinToString("") { "%02x".format(it) }
      if (total != size || actual != sha256) return Temporary.Failure(Downloaded.HASH)
      finished = true
      return Temporary.Stored(temporary)
    } finally {
      if (!finished) temporary.delete()
    }
  }

  /** The result of [readCapped]: the whole body, or null when it has more than the cap. */
  internal class Capped(val body: ByteArray?)

  /** Reads [fetched] to its end, or answers `Capped(null)` once the total passes [maxBytes]. Throws what `next` throws. */
  internal fun readCapped(fetched: TorqFetched, maxBytes: Int): Capped {
    val out = java.io.ByteArrayOutputStream()
    while (true) {
      val piece = fetched.next() ?: break
      if (out.size().toLong() + piece.size > maxBytes) return Capped(null)
      out.write(piece)
    }
    return Capped(out.toByteArray())
  }

  // The launch request and the bundle, in native code

  /** The most of a launch answer the device holds: 1 MiB. */
  internal const val MAX_LAUNCH_BYTES = 1_048_576

  /** A deadline from JavaScript's number as whole milliseconds: 10 seconds for a value that is not a number, and never below 0 or above 10 minutes. */
  fun deadline(fromJavaScript: Double): Int = (if (fromJavaScript.isFinite()) fromJavaScript else 10_000.0).coerceIn(0.0, 600_000.0).toInt()

  /**
   * `fetchLaunch`: one POST of [body] to [url] with a deadline, and the answer read up to 1 MiB. Answers
   * `{"status":n,"body":"…"}` for any status when the body fits, `{"error":"too_large"}` past the cap,
   * `{"error":"timeout"}` when the deadline passed, and `{"error":"network"}` for any other failure. It blocks its
   * caller; it never touches the store.
   */
  fun fetchLaunch(env: TorqEnvironment, url: String, body: String, deadlineMs: Int): String {
    fun error(name: String) = JSONObject().put("error", name).toString()
    return try {
      val fetched =
        env.fetchRequest(TorqRequest(url, "POST", body.toByteArray(Charsets.UTF_8), "application/json", deadlineMs))
      try {
        val read = readCapped(fetched, MAX_LAUNCH_BYTES).body ?: return error("too_large")
        JSONObject().put("status", fetched.status).put("body", String(read, Charsets.UTF_8)).toString()
      } finally {
        fetched.close()
      }
    } catch (_: TorqTimeoutException) {
      error("timeout")
    } catch (_: Exception) {
      error("network")
    }
  }

  /**
   * `downloadUpdate`: checks the offer, downloads the bundle to a temporary file in `updates/` and stages it, all with
   * the deadline [deadlineMs]. Answers `""`, `same`, `missing`, `server:<status>`, `network`, `storage`, `hash`, or a
   * reason of `stageUpdate` (`invalid`, `signature`, `incompatible`, `failed_before`, `bytecode`, `write_failed`). It
   * blocks its caller, and one call runs at a time. The steps that touch the store run inside `env.onStoreThread`.
   * `fetching` is empty after, whatever the answer.
   */
  fun downloadUpdate(
    store: TorqStore, manifest: String, signature: String, url: String, frameworkId: String, deadlineMs: Int,
  ): String {
    lock.lock()
    try {
      val env = store.env
      val parsed =
        when (val start = onStore(store) { store.beginBundleDownload(manifest, signature, frameworkId) }) {
          is TorqStore.BundleStart.Answer -> return start.reason
          is TorqStore.BundleStart.Download -> start.manifest
        }
      // From here `fetching` is held, and every answer but `stageFile`'s empties it.
      fun ended(answer: String): String {
        onStore(store) { store.endFetching() }
        return answer
      }
      val fetched = try { env.fetchRequest(TorqRequest(url, deadlineMs = deadlineMs)) } catch (_: Exception) {
        return ended("network")
      }
      try {
        if (fetched.status == 404) return ended("missing")
        if (fetched.status != 200) return ended("server:${fetched.status}")
        val folder = store.updatesDirectory
        if (!folder.isDirectory && !folder.mkdirs() && !folder.isDirectory) return ended("storage")
        return when (val result = downloadToTemporary(fetched, parsed.size.toLong(), parsed.sha256, folder)) {
          is Temporary.Failure ->
            when (result.reason) {
              Downloaded.HASH -> ended(onStore(store) { store.rejectHash(parsed.id) })
              Downloaded.STORAGE -> ended("storage")
              else -> ended("network")
            }
          is Temporary.Stored -> onStore(store) { store.stageFile(manifest, parsed, result.file) }
        }
      } finally {
        fetched.close()
      }
    } finally {
      lock.unlock()
    }
  }

  // The entry point

  /** Runs [body] on the store's thread and returns its result. `env.onStoreThread` runs the block before it returns. */
  private fun <T> onStore(store: TorqStore, body: () -> T): T {
    var result: Any? = null
    store.env.onStoreThread { result = body() }
    @Suppress("UNCHECKED_CAST")
    return result as T
  }

  /** Free space the device keeps after the downloads: 20 MiB. */
  internal const val STORAGE_MARGIN = 20L * 1024 * 1024

  /** Downloads running at once. */
  private const val CONCURRENT_DOWNLOADS = 4

  /** A name in the asset store: a content hash and an extension, as `TorqAssetEntry.fileName` builds it. */
  private val STORE_NAME = Regex("""[0-9a-f]{64}\.[a-z0-9]{1,8}""")

  internal fun isStoreName(name: String): Boolean = STORE_NAME.matches(name)

  /** The font a `fonts/<name>.<ext>` key names, or null for any other key. */
  internal fun fontName(key: String): String? {
    if (!key.startsWith("fonts/")) return null
    val file = key.substring("fonts/".length)
    val dot = file.lastIndexOf('.')
    if ('/' in file || dot <= 0) return null
    return file.substring(0, dot)
  }

  /**
   * `fetchAssets`: checks the offer, downloads the manifest's asset list and every file the binary and the asset store
   * lack, four at a time. Answers `""` or one of `hash`, `missing`, `server`, `network`, `storage`, `invalid`,
   * `signature`, `incompatible`, `failed_before`. It blocks its caller, and one call runs at a time. The steps that
   * touch the store run inside `env.onStoreThread`; the rest run on the caller's thread.
   */
  fun fetch(store: TorqStore, manifest: String, signature: String, frameworkId: String): String {
    lock.lock()
    try {
      val answer = fetchLocked(store, manifest, signature, frameworkId)
      // Any answer but "" empties `fetching`; "" keeps the names for `stageUpdate`.
      if (answer != "") onStore(store) { store.endFetching() }
      return answer
    } finally {
      lock.unlock()
    }
  }

  private fun fetchLocked(store: TorqStore, manifest: String, signature: String, frameworkId: String): String {
    val env = store.env
    // Steps 1 and 2 (the bookkeeping).
    val start = onStore(store) { store.beginAssetFetch(manifest, signature, frameworkId) }
    val (parsed, ref) =
      when (start) {
        is TorqStore.AssetFetchStart.Answer -> return start.text
        is TorqStore.AssetFetchStart.Fetch -> start.manifest to start.list
      }
    val base = env.config.server.trimEnd('/')

    // Step 2: the list.
    val listFile = File(store.assetsDirectory, "${ref.sha256}.json")
    var assets = readList(listFile, ref.sha256)
    if (assets == null) {
      // A stored list that does not match its name is replaced.
      listFile.delete()
      when (download(env, "$base/v1/bundles/${ref.sha256}", ref.sha256, ref.size.toLong(), listFile)) {
        Downloaded.STORED -> Unit
        Downloaded.HASH -> return onStore(store) { store.rejectHash(parsed.id) }
        Downloaded.MISSING -> return onStore(store) { store.rejectMissing(parsed.id) }
        Downloaded.SERVER -> return "server"
        Downloaded.NETWORK -> return "network"
        Downloaded.STORAGE -> return "storage"
      }
      assets = readList(listFile, ref.sha256)
    }
    if (assets == null) return onStore(store) { store.fail(manifest, "invalid") }

    // Step 3: what the binary holds, off the store's thread.
    val held = assets.files.map { env.binaryHas(it.key, it.sha256) }

    // Step 4: on the store's thread, which files are needed.
    val needed =
      when (val plan = onStore(store) { store.planAssetDownloads(manifest, assets, held) }) {
        is TorqStore.AssetPlan.Answer -> return plan.text
        is TorqStore.AssetPlan.Download -> plan.files
      }
    if (needed.isEmpty()) return ""

    // Step 5: room for the files, and 20 MiB to spare.
    store.assetsDirectory.mkdirs()
    if (env.freeBytes() < needed.sumOf { it.size } + STORAGE_MARGIN) return "storage"

    // Step 6: off the store's thread, four at a time. The first download that stops the step sets the flag, and its
    // reason is the answer; no new download starts once it is set, and those in flight finish.
    val stopped = AtomicReference<String?>(null)
    val pool = Executors.newFixedThreadPool(CONCURRENT_DOWNLOADS)
    try {
      for (file in needed) {
        pool.execute {
          if (stopped.get() != null) return@execute
          val first = File(store.assetsDirectory, file.names[0])
          val result =
            try {
              download(env, "$base/v1/bundles/${file.sha256}", file.sha256, file.size, first)
            } catch (_: Exception) {
              Downloaded.NETWORK
            }
          val reason =
            when (result) {
              Downloaded.STORED -> null
              Downloaded.HASH -> "hash"
              Downloaded.MISSING -> "missing"
              Downloaded.SERVER -> "server"
              Downloaded.NETWORK -> "network"
              Downloaded.STORAGE -> "storage"
            }
          if (reason != null) {
            stopped.compareAndSet(null, reason)
            return@execute
          }
          // The same bytes under another extension: a local copy of the verified file, with no second download.
          for (name in file.names.drop(1)) {
            if (!copy(first, File(store.assetsDirectory, name), env.nowMs())) {
              stopped.compareAndSet(null, "storage")
              return@execute
            }
          }
        }
      }
    } finally {
      pool.shutdown()
      pool.awaitTermination(Long.MAX_VALUE, TimeUnit.NANOSECONDS)
    }

    // Step 7: the answer. A stop is recorded on the store's thread; every file that verified stays.
    return when (val reason = stopped.get()) {
      null -> ""
      "hash" -> onStore(store) { store.rejectHash(parsed.id) }
      "missing" -> onStore(store) { store.rejectMissing(parsed.id) }
      else -> reason
    }
  }

  /** Copies [source] to [destination] through a temporary file in the same folder and a rename. */
  private fun copy(source: File, destination: File, nowMs: Long): Boolean {
    val temporary = File(destination.parentFile, ".tmp-${UUID.randomUUID()}")
    return try {
      copyFileToDisk(source, temporary)
      moveReplacing(temporary, destination)
      destination.setLastModified(nowMs)
      true
    } catch (_: IOException) {
      temporary.delete()
      false
    }
  }

  // The network

  /**
   * `TorqEnvironment.fetchObject`'s default: `HttpURLConnection` with a 15 second connect timeout and a 30 second read
   * timeout, read in 64 KiB pieces. A timeout throws, which the download answers as `network`.
   */
  fun httpFetch(url: String): TorqFetched {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.connectTimeout = 15_000
    connection.readTimeout = 30_000
    connection.useCaches = false
    try {
      val status = connection.responseCode
      val stream: InputStream? = if (status == 200) connection.inputStream else null
      val buffer = ByteArray(64 * 1024)
      return TorqFetched(
        status,
        next = {
          val read = stream?.read(buffer) ?: -1
          if (read < 0) null else buffer.copyOf(read)
        },
        close = {
          try { stream?.close() } catch (_: IOException) {}
          connection.disconnect()
        },
      )
    } catch (error: IOException) {
      connection.disconnect()
      throw error
    }
  }

  /** One daemon thread that runs the deadlines of `httpRequest`: each is a `disconnect()` at its time. */
  private val deadlines =
    java.util.concurrent.ScheduledThreadPoolExecutor(1) { task -> Thread(task, "torq-deadlines").apply { isDaemon = true } }
      .apply { removeOnCancelPolicy = true }

  /**
   * `TorqEnvironment.fetchRequest`'s default: `HttpURLConnection` with a method and a body, the body readable for every
   * status (`errorStream` from 400), and a deadline. A scheduled task calls `disconnect()` at the deadline, whether the
   * response head has arrived or not; an error that follows is [TorqTimeoutException]. The connect and read timeouts
   * are the deadline too: on the JVM, `disconnect()` waits for a read that is blocked, so a stalled body ends only when
   * a read times out. A read that waits that long is already past the deadline. It sends `Accept-Encoding: gzip` itself, because a connection that was not
   * given the header decodes only on a device, and wraps the stream in `GZIPInputStream` when the answer says
   * `Content-Encoding: gzip`: the pieces `next` hands out are decoded, on a device and on the JVM the tests run on.
   */
  fun httpRequest(request: TorqRequest): TorqFetched {
    val connection = URL(request.url).openConnection() as HttpURLConnection
    val timedOut = java.util.concurrent.atomic.AtomicBoolean(false)
    val timer =
      deadlines.schedule(
        {
          timedOut.set(true)
          connection.disconnect()
        },
        request.deadlineMs.toLong().coerceAtLeast(0),
        TimeUnit.MILLISECONDS,
      )
    // Any failure after the deadline fired is the timeout, whatever the closed socket reports.
    fun <T> guarded(block: () -> T): T =
      try {
        block()
      } catch (error: IOException) {
        throw if (timedOut.get() || error is java.net.SocketTimeoutException) TorqTimeoutException() else error
      }
    try {
      return guarded {
        connection.connectTimeout = request.deadlineMs.coerceAtLeast(1)
        connection.readTimeout = request.deadlineMs.coerceAtLeast(1)
        connection.useCaches = false
        connection.requestMethod = request.method
        connection.setRequestProperty("Accept-Encoding", "gzip")
        request.contentType?.let { connection.setRequestProperty("Content-Type", it) }
        request.body?.let { body ->
          connection.doOutput = true
          connection.setFixedLengthStreamingMode(body.size)
          connection.outputStream.use { it.write(body) }
        }
        val status = connection.responseCode
        var stream: InputStream? = if (status >= 400) connection.errorStream else connection.inputStream
        val gzip = connection.getHeaderField("Content-Encoding")?.trim()?.equals("gzip", ignoreCase = true) == true
        if (stream != null && gzip) stream = java.util.zip.GZIPInputStream(stream)
        val body = stream
        val buffer = ByteArray(64 * 1024)
        TorqFetched(
          status,
          next = {
            guarded {
              val read = body?.read(buffer) ?: -1
              if (read < 0) null else buffer.copyOf(read)
            }
          },
          close = {
            timer.cancel(false)
            try { body?.close() } catch (_: IOException) {}
            connection.disconnect()
          },
        )
      }
    } catch (error: IOException) {
      timer.cancel(false)
      connection.disconnect()
      throw error
    }
  }
}
