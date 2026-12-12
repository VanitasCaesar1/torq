import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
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

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)

private fun handle(request: JSONObject): Any? {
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
            nowMs = { System.currentTimeMillis() },
            framework = if (request.has("framework")) request.getString("framework") else "nitro-ui",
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
    // The answer is whether the state was saved: false during a load that shows no screen (R9).
    "markHealthy" -> s.markHealthy(request.text("ranUpdateId"), request.getString("frameworkId"))
    "reportFailure" -> s.reportFailure(request.getString("reason"))
    "rejectUpdate" -> s.rejectUpdate(request.getString("manifest"), request.getString("reason"))
    "reportEvent" -> s.reportEvent(request.getString("json"))
    "dropEvents" -> s.dropEvents(request.getString("json"))
    "resetToEmbedded" -> s.resetToEmbedded()
    "stageUpdate" ->
      s.stageUpdate(request.getString("manifest"), request.getString("signature"), Base64.getDecoder().decode(request.getString("bundleBase64")), request.getString("frameworkId"))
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
