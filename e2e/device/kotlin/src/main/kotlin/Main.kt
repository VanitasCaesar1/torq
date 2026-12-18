import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqFetched
import com.margelo.nitro.torq.TorqRequest
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.TorqVerify
import java.io.File
import java.io.FileOutputStream
import java.util.Base64
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

// Usage: MainKt <request-fifo> <response-fifo>
// Reads one JSON object per line from the request pipe and answers with one JSON line.
// `init` builds a TorqStore on a directory (calling it again is a process restart).

private var store: TorqStore? = null

// The harness sends its clock and two download hooks with every request, so the device and the JavaScript above it agree
// on the time and the harness can damage or hide a file on the way in. Without `nowMs` the real clock runs.
// `tamper` names the hashes whose first byte is flipped; `notFound` the hashes the server "does not have" (a 404).
// Both act on the device side of the connection, so they work against any server.
@Volatile private var clockMs: Long? = null
@Volatile private var tamper: Set<String> = emptySet()
@Volatile private var notFound: Set<String> = emptySet()

private fun hashes(request: JSONObject, key: String): Set<String> =
  request.optJSONArray(key)?.let { a -> (0 until a.length()).map { a.getString(it) }.toSet() } ?: emptySet()

private fun applyContext(request: JSONObject) {
  clockMs = if (request.has("nowMs")) request.getLong("nowMs") else null
  tamper = hashes(request, "tamper")
  notFound = hashes(request, "notFound")
}

/** The production download, with the two hooks. The object's hash is the last part of its path. */
private fun fetchObject(url: String): TorqFetched {
  val hash = url.substringAfterLast('/')
  if (hash in notFound) return TorqFetched(404, { null }, {})
  val fetched = TorqAssets.httpFetch(url)
  if (hash !in tamper || fetched.status != 200) return fetched
  var flipped = false
  return TorqFetched(
    fetched.status,
    {
      fetched.next()?.also { piece ->
        if (!flipped && piece.isNotEmpty()) {
          piece[0] = (piece[0].toInt() xor 0xff).toByte()
          flipped = true
        }
      }
    },
    fetched.close,
  )
}

/** The production request (launch answers and bundles), with the same two hooks for a bundle's GET. */
private fun fetchRequest(request: TorqRequest): TorqFetched {
  if (request.method != "GET") return TorqAssets.httpRequest(request)
  val hash = request.url.substringAfterLast('/')
  if (hash in notFound) return TorqFetched(404, { null }, {})
  val fetched = TorqAssets.httpRequest(request)
  if (hash !in tamper || fetched.status != 200) return fetched
  var flipped = false
  return TorqFetched(
    fetched.status,
    {
      fetched.next()?.also { piece ->
        if (!flipped && piece.isNotEmpty()) {
          piece[0] = (piece[0].toInt() xor 0xff).toByte()
          flipped = true
        }
      }
    },
    fetched.close,
  )
}

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)

private fun handle(request: JSONObject): Any? {
  applyContext(request)
  when (request.getString("op")) {
    "init" -> {
      val c = request.getJSONObject("config")
      val keys = c.getJSONArray("publicKeys").let { a -> (0 until a.length()).map { a.getString(it) } }
      val config = TorqConfig(c.getString("server"), c.getString("appId"), c.getString("channel"), c.getString("platform"), c.getString("binaryVersion"), keys, c.optBoolean("signedAnswers", false), c.optLong("minStatementSeq", 0))
      val fonts = (request.optJSONArray("fonts") ?: JSONArray()).let { a -> (0 until a.length()).map { a.getString(it) }.toSet() }
      val version = if (request.isNull("hermesVersion")) null else request.getInt("hermesVersion")
      val today = request.getString("today")
      store =
        TorqStore(
          TorqEnvironment(
            directory = File(request.getString("dir")),
            config = config,
            binaryKey = request.getString("binaryKey"),
            embeddedBytecodeVersion = { version },
            hasFont = { it in fonts },
            today = { today },
            newUUID = { UUID.randomUUID().toString() },
            nowMs = { clockMs ?: System.currentTimeMillis() },
            framework = if (request.has("framework")) request.getString("framework") else "nitro-ui",
            // `onStoreThread` keeps its default: this program calls the store synchronously from one thread.
            fetchObject = ::fetchObject,
            fetchRequest = ::fetchRequest,
          ),
        )
      return true
    }
    "verify" -> {
      val bundle = Base64.getDecoder().decode(request.optString("bundleBase64", ""))
      return JSONObject()
        .put("signature", TorqVerify.verifySignature(request.getString("manifest").toByteArray(), request.getString("signature"), request.getString("spki")))
        .put("sha256", TorqVerify.sha256Hex(bundle))
        .put("hermesVersion", TorqVerify.hermesVersion(bundle) ?: JSONObject.NULL)
    }
  }
  val s = store ?: error("not initialised")
  return when (val op = request.getString("op")) {
    "beginLaunch" -> s.beginLaunch(request.optBoolean("counted", true))
    "countLaunch" -> s.countLaunch()
    "loadFailed" -> s.loadFailed(request.getString("id"))
    // The answer is whether the state was saved: false during a load that shows no screen (R9).
    "markHealthy" -> s.markHealthy(request.text("ranUpdateId"), request.getString("frameworkId"))
    "reportFailure" -> s.reportFailure(request.getString("reason"))
    "rejectUpdate" -> s.rejectUpdate(request.getString("manifest"), request.getString("reason"))
    "reportEvent" -> s.reportEvent(request.getString("json"))
    "dropEvents" -> s.dropEvents(request.getString("json"))
    "resetToEmbedded" -> s.resetToEmbedded()
    "stageUpdate" ->
      s.stageUpdate(request.getString("manifest"), request.getString("signature"), Base64.getDecoder().decode(request.getString("bundleBase64")), request.getString("frameworkId"))
    // Blocks until the download answers, as the SDKs' `fetchAssets` does on its background thread.
    "fetchAssets" -> TorqAssets.fetch(s, request.getString("manifest"), request.getString("signature"), request.getString("frameworkId"))
    // Block until the answer is read, as the SDKs' `fetchLaunch` and `downloadUpdate` do on their background thread.
    "fetchLaunch" -> TorqAssets.fetchLaunch(s.env, request.getString("url"), request.getString("body"), request.getInt("deadlineMs"))
    "downloadUpdate" ->
      TorqAssets.downloadUpdate(
        s, request.getString("manifest"), request.getString("signature"), request.getString("url"),
        request.getString("frameworkId"), request.getInt("deadlineMs"),
      )
    "getAnnouncements" -> s.announcementsJson()
    "setAnnouncements" -> s.setAnnouncements(request.getString("json"))
    "dismissAnnouncement" -> s.dismissAnnouncement(request.getString("id"))
    "setInstallReport" -> s.setInstallReport(request.getString("json"))
    "getInstallReport" -> s.installReportJson()
    "queueFeedback" -> s.queueFeedback(request.getString("json"), request.getString("screenshotPath"))
    "getQueuedFeedback" -> s.queuedFeedbackJson()
    "dropQueuedFeedback" -> s.dropQueuedFeedback(request.getString("id"), request.getInt("number"), request.getString("replyToken"))
    "readQueuedScreenshot" -> Base64.getEncoder().encodeToString(s.readQueuedScreenshot(request.getString("id")))
    "getSentFeedback" -> s.sentFeedbackJson()
    "recordFeedbackReplies" ->
      s.recordFeedbackReplies(request.getString("replyToken"), request.getString("state"), request.getInt("seen"), request.getLong("checkedAt"))
    "writeCapture" -> {
      // What `captureScreenshot` does on a phone: write the picture where the store takes it from.
      val capture = s.screenshotCaptureFile
      capture.parentFile.mkdirs()
      capture.writeBytes(Base64.getDecoder().decode(request.getString("bytesBase64")))
      capture.path
    }
    "newLaunchNonce" -> TorqVerify.newLaunchNonce()
    "verifyLaunchAnswer" -> s.verifyLaunchAnswer(request.getString("requestBody"), request.getInt("status"), request.getString("responseBody"))
    "getState" -> s.stateJson()
    // Notifications: the real store keeps the install secret and the install id the JavaScript above it registered.
    "setInstallSecret" -> s.setInstallSecret(request.getString("secret"))
    "resetInstallId" -> s.resetInstallId()
    "inspect" -> JSONObject().put("loaded", s.loaded ?: JSONObject.NULL).put("launchRan", s.launchRan)
    else -> error("unknown op $op")
  }
}

fun main(args: Array<String>) {
  val reader = File(args[0]).bufferedReader()
  val writer = FileOutputStream(File(args[1]))
  fun reply(obj: JSONObject) {
    writer.write((obj.toString() + "\n").toByteArray())
    writer.flush()
  }
  while (true) {
    val line = reader.readLine() ?: break
    if (line.isBlank()) continue
    try {
      val request = JSONObject(line)
      if (request.getString("op") == "quit") {
        reply(JSONObject().put("ok", true).put("result", JSONObject.NULL))
        break
      }
      val result = handle(request)
      reply(JSONObject().put("ok", true).put("result", if (result == null || result == Unit) JSONObject.NULL else result))
    } catch (e: Exception) {
      reply(JSONObject().put("ok", false).put("error", e.toString()))
    }
  }
}
