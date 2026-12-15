// Generated from packages/torq-native-core/android/TorqAssets.kt. Edit it there.
package com.margelo.nitro.torq

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import org.json.JSONException
import org.json.JSONObject

// The download half of update assets (docs/designs/update-assets.md, section 4, "The download, before the bundle").
// The one-file download, with a temporary file, a running hash and a rename into the asset store, follows the shape of
// expo-updates' FileDownloader.swift (MIT, https://github.com/expo/expo). No code is copied from it.

/** One GET, as `TorqEnvironment.fetchObject` gives it. `next` returns null at the end of the body. */
class TorqFetched(val status: Int, val next: () -> ByteArray?, val close: () -> Unit)

/** One entry of an asset list. */
internal class TorqAssetEntry(val key: String, val sha256: String, val size: Long, val from: String) {
  /** The name in the asset store: the content hash and the key's extension, lowercased. */
  val fileName: String get() = "$sha256.${TorqAssets.fileExtension(key)}"
  val isShipped: Boolean get() = from == "update"
}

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
    Regex("""(?!main\.hbc\z)(?:[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*/)*[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\.[A-Za-z0-9]{1,8}""")

  internal fun isHex64(text: String): Boolean = text.length == 64 && text.all { it in '0'..'9' || it in 'a'..'f' }

  internal fun isValidKey(key: String): Boolean = key.length <= 200 && KEY_RULE.matches(key)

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
      val temporary = File(folder, ".tmp-${UUID.randomUUID()}")
      var finished = false
      try {
        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        val out = try { java.io.FileOutputStream(temporary) } catch (_: IOException) { return Downloaded.STORAGE }
        try {
          while (true) {
            val piece = try { fetched.next() } catch (_: Exception) { return Downloaded.NETWORK }
            if (piece == null) break
            total += piece.size
            // More bytes than the list says is a mismatch; stop reading.
            if (total > size) return Downloaded.HASH
            digest.update(piece)
            out.write(piece)
          }
          out.flush()
          out.fd.sync()
        } catch (_: IOException) {
          return Downloaded.STORAGE
        } finally {
          try { out.close() } catch (_: IOException) {}
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (total != size || actual != sha256) return Downloaded.HASH
        try {
          Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (_: IOException) {
          return Downloaded.STORAGE
        }
        finished = true
        destination.setLastModified(env.nowMs())
        return Downloaded.STORED
      } finally {
        if (!finished) temporary.delete()
      }
    } finally {
      fetched.close()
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

  /**
   * `fetchAssets`: checks the offer, downloads the manifest's asset list and decides, for each entry, whether the binary
   * or the asset store holds it. Answers `""` or one of `hash`, `missing`, `server`, `network`, `storage`, `invalid`,
   * `signature`, `incompatible`, `failed_before`. It blocks its caller, and one call runs at a time. The steps that
   * touch the store run inside `env.onStoreThread`; the rest run on the caller's thread.
   *
   * This slice downloads the list only. A shipped file that is neither in the binary nor in the asset store is
   * `incompatible` until files download (UA PR 4).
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

    // Step 2: the list.
    val listFile = File(store.assetsDirectory, "${ref.sha256}.json")
    var assets = readList(listFile, ref.sha256)
    if (assets == null) {
      // A stored list that does not match its name is replaced.
      listFile.delete()
      val url = "${env.config.server.trimEnd('/')}/v1/bundles/${ref.sha256}"
      when (download(env, url, ref.sha256, ref.size.toLong(), listFile)) {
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

    // Step 4: on the store's thread.
    return onStore(store) {
      var needed = false
      for ((index, entry) in assets.files.withIndex()) {
        if (held[index]) continue
        if (!entry.isShipped) return@onStore store.fail(manifest, "incompatible")
        store.noteFetching(entry.fileName)
        val file = File(store.assetsDirectory, entry.fileName)
        if (file.isFile) file.setLastModified(env.nowMs()) else needed = true
      }
      // A needed file would be downloaded here (UA PR 4). Until then nothing can supply it.
      if (needed) store.fail(manifest, "incompatible") else ""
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
}
