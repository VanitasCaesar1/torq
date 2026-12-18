import com.margelo.nitro.torq.TorqAssetEntry
import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqBinary
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqFetched
import com.margelo.nitro.torq.TorqLaunchRule
import com.margelo.nitro.torq.TorqRequest
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.TorqTimeoutException
import com.margelo.nitro.torq.TorqVerify
import com.margelo.nitro.torq.writeAtomicallyDefault
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Converts JSON to plain maps and lists, dropping nulls, so a missing key and an explicit null compare equal. */
private fun plain(value: Any?): Any? =
  when (value) {
    is JSONObject -> value.keySet().filter { !value.isNull(it) }.associateWith { plain(value.get(it)) }
    is JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
    JSONObject.NULL -> null
    else -> value
  }

class VectorTests {
  private val vectors = File(System.getProperty("torq.vectors"))

  @Test fun beginLaunchVectors() = run("begin-launch")

  @Test fun operationVectors() = run("operations")

  @Test fun stageUpdateVectors() = run("stage-update")

  @Test fun assetFetchVectors() = run("asset-fetch")

  @Test fun downloadVectors() = run("download")

  @Test fun cleanupVectors() = run("cleanup")

  @Test fun announcementVectors() = run("announcements")

  @Test fun feedbackVectors() = run("feedback")

  @Test fun installReportVectors() = run("install-report")
  @Test fun errorReasonVectors() = run("error-reasons")

  @Test fun launchAnswerVectors() = run("launch-answer")

  @Test
  fun launchRuleVectors() {
    val cases = JSONObject(File(vectors, "launch-rule.json").readText()).getJSONArray("android")
    assertTrue(cases.length() > 0)
    for (i in 0 until cases.length()) {
      val case = cases.getJSONObject(i)
      assertEquals(case.getString("name"), case.getBoolean("counts"), TorqLaunchRule.counts(case.getBoolean("activityIsReact")))
    }
  }

  @Test
  fun binaryVectors() {
    val cases = JSONArray(File(vectors, "binary.json").readText())
    assertTrue(cases.length() > 0)
    for (i in 0 until cases.length()) {
      val case = cases.getJSONObject(i)
      val name = case.getString("name")
      val parsed = TorqBinary.parse(case.getString("text").toByteArray(), case.getString("platform"))
      val expected = case.optJSONObject("parsed")
      if (expected == null) {
        assertNull(name, parsed)
      } else {
        assertTrue(name, parsed != null)
        assertEquals(name, expected.getString("framework"), parsed!!.framework)
        assertEquals(name, expected.getString("platform"), parsed.platform)
        assertEquals(name, expected.getString("frameworkId"), parsed.frameworkId)
        assertEquals(name, expected.getString("engine"), parsed.engine)
      }
    }
  }

  private fun run(name: String) {
    val file = JSONObject(File(vectors, "$name.json").readText())
    val defaults = file.getJSONObject("defaults")
    val cases = file.getJSONArray("cases")
    assertTrue(cases.length() > 0)
    for (i in 0 until cases.length()) runCase(cases.getJSONObject(i), defaults)
  }

  private fun runCase(case: JSONObject, defaults: JSONObject) {
    val name = case.getString("name")
    if (case.optString("only", "android") != "android") return // iOS-only case
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val files = case.optJSONArray("files")
      for (i in 0 until (files?.length() ?: 0)) {
        val update = File(directory, "updates/${files!!.getString(i)}/main.hbc")
        update.parentFile.mkdirs()
        update.writeText("x")
      }
      case.optJSONObject("preFiles")?.let { written ->
        for (path in written.keySet()) {
          val file = File(directory, path)
          file.parentFile.mkdirs()
          file.writeText(written.getString(path))
        }
      }
      // Every asset store file is modified at `nowMs` unless the case says how much earlier.
      val nowMs = if (case.has("nowMs")) case.getLong("nowMs") else defaults.getLong("nowMs")
      val ages = case.optJSONObject("assetAges")
      case.optJSONObject("assetFiles")?.let { written ->
        for (assetName in written.keySet()) {
          val file = File(directory, "assets/$assetName")
          file.parentFile.mkdirs()
          file.writeBytes(Base64.getDecoder().decode(written.getString(assetName)))
          file.setLastModified(nowMs - (ages?.optLong(assetName, 0) ?: 0))
        }
      }
      case.optJSONObject("feedbackFiles")?.let { written ->
        for (path in written.keySet()) {
          val file = File(directory, path)
          file.parentFile.mkdirs()
          file.writeText(written.getString(path))
        }
      }
      val stateFile = File(directory, "state.json")
      case.optJSONObject("stateFile")?.let {
        if (it.has("json")) stateFile.writeText(it.getJSONObject("json").toString()) else stateFile.writeText(it.getString("raw"))
        // An update the state names has its file, unless the case lists it in `omitFiles` or expects it missing.
        fun ids(list: org.json.JSONArray?) = list?.let { l -> (0 until l.length()).map { i -> l.getString(i) } } ?: emptyList()
        val omitted = ids(case.optJSONArray("omitFiles")) + ids(case.optJSONObject("expected")?.optJSONArray("missingFiles"))
        val named = it.optJSONObject("json")
        for (slot in listOf("current", "previous", "pending")) {
          val id = named?.optJSONObject(slot)?.optString("id", "") ?: ""
          if (id.isEmpty() || id in omitted) continue
          val update = File(directory, "updates/$id/main.hbc")
          if (!update.exists()) {
            update.parentFile.mkdirs()
            update.writeText("x")
          }
        }
      }

      // A case's `config` is merged over the defaults.
      val configJson = JSONObject(defaults.getJSONObject("config").toString())
      case.optJSONObject("config")?.let { over -> for (key in over.keySet()) configJson.put(key, over.get(key)) }
      val config =
        TorqConfig(
          configJson.getString("server"), configJson.getString("appId"), configJson.getString("channel"),
          configJson.getString("platform"), configJson.getString("binaryVersion"),
          configJson.getJSONArray("publicKeys").let { keys -> (0 until keys.length()).map { keys.getString(it) } },
          configJson.optBoolean("signedAnswers", false), configJson.optLong("minStatementSeq", 0),
        )
      val fonts = defaults.getJSONArray("fonts").let { array -> (0 until array.length()).map { array.getString(it) }.toSet() }
      val embeddedVersion = defaults.getInt("embeddedBytecodeVersion")
      var counter = 0
      var failSaves = false
      // The generated files for the update store set `freeBytes` in their defaults; the others never ask for it.
      val freeBytes = if (case.has("freeBytes")) case.getLong("freeBytes") else defaults.optLong("freeBytes", Long.MAX_VALUE)
      val delays = case.optJSONObject("delays")
      val delayAll = case.optLong("delayAll", 0)
      // The binary's held files, and the fake server: a path maps to a response, or to responses used in turn.
      val held = case.optJSONObject("binaryHeld") ?: JSONObject()
      val served = HashMap<String, Any>()
      case.optJSONObject("server")?.let { table -> for (path in table.keySet()) served[path] = table.get(path) }
      // The paths asked for, and how many requests were open at once. Downloads run on four threads, so every change is
      // under the lock.
      val requests = ArrayList<String>()
      var open = 0
      var mostOpen = 0
      val fetchObject = { url: String ->
        val path = java.net.URI(url).path
        var response: Any?
        synchronized(requests) {
          requests.add(path)
          open += 1
          mostOpen = maxOf(mostOpen, open)
          response = served[path]
          val turns = response
          if (turns is JSONArray) {
            response = if (turns.length() > 0) turns.get(0) else null
            served[path] = JSONArray((1 until turns.length()).map { turns.get(it) })
          }
        }
        val end = { synchronized(requests) { open -= 1 } }
        // The server takes its time when the case says so, with the request still open.
        val delay = if (delays != null && delays.has(path)) delays.getLong(path) else delayAll
        if (delay > 0) Thread.sleep(delay)
        val answer = response
        if (answer !is JSONObject) {
          end()
          TorqFetched(404, { null }, {})
        } else {
          if (answer.optBoolean("network", false)) {
            end()
            throw IOException("offline")
          }
          var data = Base64.getDecoder().decode(answer.optString("bodyBase64", ""))
          // The body arrives in two pieces, as a real one does.
          TorqFetched(
            answer.getInt("status"),
            {
              if (data.isEmpty()) null
              else {
                val piece = data.copyOfRange(0, maxOf(1, data.size / 2))
                data = data.copyOfRange(piece.size, data.size)
                piece
              }
            },
            { end() },
          )
        }
      }
      // `fetchRequest`'s fake: the key is "<METHOD> <path>", and the body and content type of each request are noted.
      val bodies = ArrayList<String>()
      val contentTypes = ArrayList<String>()
      val fetchRequest = { request: TorqRequest ->
        val key = "${request.method} ${java.net.URI(request.url).path}"
        var response: Any?
        synchronized(requests) {
          requests.add(key)
          open += 1
          mostOpen = maxOf(mostOpen, open)
          bodies.add(request.body?.let { String(it) } ?: "")
          contentTypes.add(request.contentType ?: "")
          response = served[key]
          val turns = response
          if (turns is JSONArray) {
            response = if (turns.length() > 0) turns.get(0) else null
            served[key] = JSONArray((1 until turns.length()).map { turns.get(it) })
          }
        }
        val end = { synchronized(requests) { open -= 1 } }
        val answer = response
        if (answer !is JSONObject) {
          end()
          TorqFetched(404, { null }, {})
        } else {
          if (answer.optBoolean("network", false)) {
            end()
            throw IOException("offline")
          }
          if (answer.optBoolean("timeout", false)) {
            end()
            throw TorqTimeoutException()
          }
          var data = if (answer.has("bodyLength")) ByteArray(answer.getInt("bodyLength")) { 0x78 } else Base64.getDecoder().decode(answer.optString("bodyBase64", ""))
          val stalls = answer.optBoolean("timeoutInBody", false)
          var served = false
          // The body arrives in two pieces, as a real one does; a stall serves the first and then runs out of time.
          TorqFetched(
            answer.getInt("status"),
            {
              if (stalls && served) throw TorqTimeoutException()
              if (data.isEmpty()) null
              else {
                served = true
                val piece = data.copyOfRange(0, maxOf(1, data.size / 2))
                data = data.copyOfRange(piece.size, data.size)
                piece
              }
            },
            { end() },
          )
        }
      }
      val newStore = {
        TorqStore(
          TorqEnvironment(
            directory = directory,
            config = config,
            binaryKey = case.optString("binaryKey", defaults.getString("binaryKey")),
            embeddedBytecodeVersion = { embeddedVersion },
            hasFont = { it in fonts },
            today = { case.optString("today", defaults.getString("today")) },
            newUUID = {
              counter += 1
              "00000000-0000-4000-8000-%012d".format(counter)
            },
            nowMs = { nowMs },
            framework = case.optString("framework", "nitro-ui"),
            writeState = { file, bytes ->
              if (failSaves) throw IOException("disk full")
              writeAtomicallyDefault(file, bytes)
            },
            binaryHas = { key, sha256 -> held.optString(key, "") == sha256 },
            fetchObject = fetchObject,
            fetchRequest = fetchRequest,
            freeBytes = { freeBytes },
          ),
        )
      }
      var store = newStore()

      val steps = case.getJSONArray("steps")
      for (s in 0 until steps.length()) {
        val step = steps.getJSONObject(s)
        if (step.getString("op") == "restart") {
          // A new process reads what the last one saved.
          store = newStore()
          continue
        }
        failSaves = step.optBoolean("saveFails", false)
        val result = perform(step, store, directory)
        failSaves = false
        if (step.has("returnsJson")) {
          val expectedJson = step.get("returnsJson")
          val actualJson = if (expectedJson is JSONArray) JSONArray(result as String) else JSONObject(result as String)
          assertEquals("$name: ${step.getString("op")} return value", plain(expectedJson), plain(actualJson))
        }
        if (step.has("returnsBodyLength")) {
          val answer = JSONObject(result as String)
          assertEquals("$name: status", step.getInt("returnsStatus"), answer.getInt("status"))
          assertEquals("$name: body length", step.getInt("returnsBodyLength"), answer.getString("body").toByteArray().size)
        }
        if (step.has("returns")) {
          val expected = if (step.isNull("returns")) null else step.get("returns")
          assertEquals("$name: ${step.getString("op")} return value", expected, result)
        }
      }

      val expected = case.getJSONObject("expected")
      val onDisk = JSONObject(stateFile.readText())
      assertEquals("$name: state.json", plain(expected.getJSONObject("state")), plain(onDisk))
      assertEquals("$name: loaded", if (expected.isNull("loaded")) null else expected.getString("loaded"), store.loaded)
      assertEquals("$name: launchRan", expected.getBoolean("launchRan"), store.launchRan)
      expected.optJSONArray("files")?.let { ids ->
        for (i in 0 until ids.length()) {
          assertTrue("$name: update ${ids.getString(i)} should exist", File(directory, "updates/${ids.getString(i)}/main.hbc").exists())
        }
      }
      expected.optJSONArray("missingFiles")?.let { ids ->
        for (i in 0 until ids.length()) {
          assertFalse("$name: update ${ids.getString(i)} should be gone", File(directory, "updates/${ids.getString(i)}").exists())
        }
      }
      expected.optJSONArray("feedbackDir")?.let { names ->
        val wanted = (0 until names.length()).map { names.getString(it) }.sorted()
        assertEquals("$name: feedback directory", wanted, File(directory, "feedback").list().orEmpty().sorted())
      }
      expected.optJSONObject("files2")?.let { files ->
        for (path in files.keySet()) {
          val file = File(directory, path)
          assertEquals("$name: $path", files.getString(path), if (file.isFile) file.readText() else null)
        }
      }
      expected.optJSONArray("assetFiles")?.let { names ->
        val wanted = (0 until names.length()).map { names.getString(it) }.sorted()
        assertEquals("$name: asset store", wanted, File(directory, "assets").list().orEmpty().sorted())
      }
      expected.optJSONArray("requests")?.let { paths ->
        assertEquals("$name: requests", (0 until paths.length()).map { paths.getString(it) }, requests.toList())
      }
      expected.optJSONArray("requestsAnyOrder")?.let { paths ->
        assertEquals("$name: requests, in any order", (0 until paths.length()).map { paths.getString(it) }.sorted(), requests.sorted())
      }
      expected.optJSONArray("requestBodies")?.let { list ->
        assertEquals("$name: request bodies", (0 until list.length()).map { list.getString(it) }, bodies.toList())
      }
      expected.optJSONArray("requestContentTypes")?.let { list ->
        assertEquals("$name: request content types", (0 until list.length()).map { list.getString(it) }, contentTypes.toList())
      }
      expected.optJSONArray("updatesDir")?.let { names ->
        val wanted = (0 until names.length()).map { names.getString(it) }.sorted()
        assertEquals("$name: updates folder", wanted, File(directory, "updates").list().orEmpty().sorted())
      }
      if (expected.has("maxInFlight")) assertEquals("$name: most requests open at once", expected.getInt("maxInFlight"), mostOpen)
      expected.optJSONObject("assetMtimes")?.let { times ->
        for (assetName in times.keySet()) {
          assertEquals("$name: $assetName modification time", times.getLong(assetName), File(directory, "assets/$assetName").lastModified())
        }
      }
      expected.optJSONObject("placements")?.let { records ->
        for (id in records.keySet()) {
          val file = File(directory, "updates/$id/.torq-assets.json")
          if (records.isNull(id)) assertFalse("$name: no placement record for $id", file.exists())
          else assertEquals("$name: placement record of $id", plain(records.getJSONObject(id)), plain(JSONObject(file.readText())))
        }
      }
      // Staging writes through a temp file and a rename: nothing is left behind.
      assertEquals("$name: temp files left behind", emptyList<String>(), directory.walkTopDown().filter { it.name.endsWith(".tmp") }.map { it.name }.toList())
      // The state file never carries in-memory fields.
      assertFalse("$name: in-memory fields leaked", onDisk.has("loaded") || onDisk.has("launchRan"))
    } finally {
      directory.deleteRecursively()
    }
  }

  private fun perform(step: JSONObject, store: TorqStore, directory: File): Any? {
    when (val op = step.getString("op")) {
      "beginLaunch" -> return store.beginLaunch(step.optBoolean("counted", true))
      "countLaunch" -> return store.countLaunch()
      "loadFailed" -> return store.loadFailed(step.getString("id"))
      "markHealthy" ->
        return store.markHealthy(if (step.isNull("ranUpdateId")) null else step.getString("ranUpdateId"), step.getString("frameworkId"))
      "reportFailure" -> return store.reportFailure(step.getString("reason"))
      "rejectUpdate" -> store.rejectUpdate(step.getString("manifest"), step.getString("reason"))
      "reportEvent" -> store.reportEvent(step.getJSONObject("event").toString())
      "dropEvents" -> store.dropEvents(step.getJSONArray("ids").toString())
      "resetToEmbedded" -> store.resetToEmbedded()
      "setAnnouncements" ->
        store.setAnnouncements(if (step.has("json")) step.getString("json") else JSONObject.wrap(step.get("items")).toString())
      "dismissAnnouncement" -> store.dismissAnnouncement(step.getString("id"))
      "getAnnouncements" -> return store.announcementsJson()
      "writeCapture" -> {
        val capture = store.screenshotCaptureFile
        capture.parentFile.mkdirs()
        capture.writeText(step.getString("text"))
      }
      "queueFeedback" -> {
        val text = if (step.has("json")) step.getString("json") else step.getJSONObject("report").toString()
        var path = ""
        if (step.optBoolean("screenshot")) path = store.screenshotCaptureFile.path
        if (step.has("screenshotFile")) path = File(directory, step.getString("screenshotFile")).path
        return store.queueFeedback(text, path)
      }
      "getQueuedFeedback" -> return store.queuedFeedbackJson()
      "dropQueuedFeedback" -> store.dropQueuedFeedback(step.getString("id"), step.getInt("number"), step.getString("replyToken"))
      "readQueuedScreenshot" -> return String(store.readQueuedScreenshot(step.getString("id")))
      "getSentFeedback" -> return store.sentFeedbackJson()
      "recordFeedbackReplies" ->
        store.recordFeedbackReplies(step.getString("replyToken"), step.getString("state"), step.getInt("seen"), step.getLong("checkedAt"))
      "setInstallReport" -> store.setInstallReport(step.getString("json"))
      "getInstallReport" -> return store.installReportJson()
      "stateJsonHas" -> return if (JSONObject(store.stateJson()).has(step.getString("key"))) "yes" else "no"
      "verifyLaunchAnswer" ->
        return store.verifyLaunchAnswer(step.getString("requestBody"), step.getInt("status"), step.getString("responseBody"))
      "stateConfig" -> return JSONObject(store.stateJson()).getJSONObject("config").toString()
      "stageUpdate" ->
        return store.stageUpdate(
          step.getString("manifest"), step.getString("signature"), Base64.getDecoder().decode(step.getString("bundleBase64")),
          step.getString("frameworkId"),
        )
      "fetchAssets" ->
        return TorqAssets.fetch(store, step.getString("manifest"), step.getString("signature"), step.getString("frameworkId"))
      "downloadUpdate" ->
        return TorqAssets.downloadUpdate(
          store, step.getString("manifest"), step.getString("signature"), store.env.config.server + step.getString("path"),
          step.getString("frameworkId"), step.getInt("deadlineMs"),
        )
      "fetchLaunch" ->
        return TorqAssets.fetchLaunch(
          store.env, store.env.config.server + step.getString("path"), step.getString("body"), step.getInt("deadlineMs"),
        )
      "writeFile" -> {
        val file = File(directory, step.getString("path"))
        file.parentFile.mkdirs()
        file.writeText(step.getString("text"))
      }
      "removeAsset" -> File(store.assetsDirectory, step.getString("name")).delete()
      // Sets the file's time to `ageMs` before now (the case's `nowMs`).
      "ageAsset" -> File(store.assetsDirectory, step.getString("name")).setLastModified(store.env.nowMs() - step.getLong("ageMs"))
      "writeAsset" -> {
        store.assetsDirectory.mkdirs()
        File(store.assetsDirectory, step.getString("name")).writeBytes(Base64.getDecoder().decode(step.getString("base64")))
      }
      "readAssetFile" -> return store.readAssetFile(step.getString("key"))?.let { String(it) }
      else -> error("unknown op $op")
    }
    return null
  }
}

/** The launch answer check, against the vectors `torq-protocol`'s `verifyLaunchEnvelope` is tested with. */
class LaunchEnvelopeVectorTests {
  @Test
  fun sharedLaunchVectors() {
    val vectors = JSONObject(File(System.getProperty("torq.launchVectors")).readText()).getJSONArray("vectors")
    assertTrue(vectors.length() >= 25)
    for (i in 0 until vectors.length()) {
      val vector = vectors.getJSONObject(i)
      val name = vector.getString("name")
      val expected = vector.getJSONObject("expected")
      val result =
        TorqVerify.verifyLaunchEnvelope(
          vector.getJSONArray("releasePublicKeys").let { keys -> (0 until keys.length()).map { keys.getString(it) } },
          vector.getString("appId"), vector.getString("server"), vector.getLong("statementSeq"), vector.getInt("status"),
          vector.getString("request").toByteArray(), vector.getString("envelope"),
        )
      if (expected.getBoolean("ok")) {
        assertTrue("$name: should verify", result is TorqVerify.LaunchCheck.Ok)
        result as TorqVerify.LaunchCheck.Ok
        assertEquals("$name: answer", expected.getString("answer"), result.answer)
        assertEquals("$name: seq", expected.getLong("seq"), result.seq)
      } else {
        assertTrue("$name: should be rejected", result is TorqVerify.LaunchCheck.Rejected)
        assertEquals(name, expected.getString("reason"), (result as TorqVerify.LaunchCheck.Rejected).reason)
      }
    }
  }

  @Test
  fun theNonceIs22Base64UrlCharactersAndFresh() {
    val first = TorqVerify.newLaunchNonce()
    val second = TorqVerify.newLaunchNonce()
    assertTrue(first != second)
    for (nonce in listOf(first, second)) {
      assertTrue(nonce, Regex("^[A-Za-z0-9_-]{22}$").matches(nonce))
      assertEquals(16, TorqVerify.base64UrlDecode(nonce)?.size)
    }
  }

  @Test
  fun aStatementWithABooleanOrFractionalNumberIsNotAStatement() {
    val key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE63lwCPxC3pjn3piNgstPfevk36fk9QEFjTlNp0HEbwhCoPMBcvtThkb6wmFz1VLOW0DA65IQJmiWtt3CK6jQTA=="
    fun text(seq: String, v: String = "1") = """{"appId":"my-app","key":"$key","seq":$seq,"server":"https://x.example","v":$v}"""
    // A real 10-digit MIN_STATEMENT_SEQ must stay exact: it is read as a Long.
    assertEquals(1_790_000_000L, TorqVerify.parseStatement(text("1790000000"))?.seq)
    assertNull(TorqVerify.parseStatement(text("true")))
    assertNull(TorqVerify.parseStatement(text("1.5")))
    assertNull(TorqVerify.parseStatement(text("0")))
    assertNull(TorqVerify.parseStatement(text("2147483648")))
    assertNull(TorqVerify.parseStatement(text("1790000000", v = "true")))
    assertNull(TorqVerify.parseStatement(text("1790000000", v = "2")))
  }
}

class SigningVectorTests {
  @Test
  fun signingVectorsFromTheProtocolPackage() {
    val vectors = JSONArray(File(System.getProperty("torq.signingVectors")).readText())
    assertTrue(vectors.length() >= 23)
    for (i in 0 until vectors.length()) {
      val vector = vectors.getJSONObject(i)
      val result =
        TorqVerify.verifySignature(
          vector.getString("manifest").toByteArray(), vector.getString("signature"), vector.getString("publicSpkiBase64"),
        )
      assertEquals(vector.getString("name"), vector.getBoolean("valid"), result)
    }
  }

  @Test
  fun derConversionTrimsLeadingZerosAndPadsHighBits() {
    val raw = ByteArray(64)
    raw[0] = 0x00
    raw[1] = 0x01 // r = 0x01 followed by 30 zero bytes: leading zero trimmed
    raw[32] = 0x80.toByte() // s has its high bit set: needs a 0x00 prefix
    val der = TorqVerify.p1363ToDer(raw)
    assertEquals(0x30, der[0].toInt())
    assertEquals(0x02, der[2].toInt())
    assertEquals(31, der[3].toInt()) // r: 63 - ... trimmed to 31 bytes
    val sOffset = 4 + 31
    assertEquals(0x02, der[sOffset].toInt())
    assertEquals(33, der[sOffset + 1].toInt())
    assertEquals(0x00, der[sOffset + 2].toInt())
    assertEquals(0x80, der[sOffset + 3].toInt() and 0xFF)
  }

  @Test
  fun hermesVersionReadsLittleEndianAtOffset8() {
    val bytes = TorqVerify.hermesMagic + byteArrayOf(0x60, 0x01, 0x00, 0x00)
    assertEquals(0x160, TorqVerify.hermesVersion(bytes))
    assertNull(TorqVerify.hermesVersion(ByteArray(12)))
    assertNull(TorqVerify.hermesVersion(TorqVerify.hermesMagic))
  }

  @Test
  fun publicKeyEntriesAreParsed() {
    assertEquals(
      mapOf("a1b2c3d4" to "AAA=", "e5f6a7b8" to "BBB="),
      TorqVerify.parsePublicKeys(listOf("a1b2c3d4:AAA=", "bad", "e5f6a7b8: BBB=")),
    )
  }
}

/** The asset list rules, against the vectors `torq-protocol`'s `parseAssetList` is tested with (the `device` column). */
class AssetListVectorTests {
  @Test
  fun sharedAssetListVectors() {
    val vectors = JSONObject(File(System.getProperty("torq.assetListVectors")).readText()).getJSONArray("vectors")
    assertTrue(vectors.length() >= 50)
    for (i in 0 until vectors.length()) {
      val vector = vectors.getJSONObject(i)
      val parsed = TorqAssets.parseList(vector.getString("list").toByteArray())
      assertEquals(vector.getString("name"), vector.getString("device") == "ok", parsed != null)
    }
  }
}

/** `loadedAssets()` and the process-wide lock of `TorqAssets.fetch`. */
class AssetStoreTests {
  private val updateId = "0193a5c0-0000-7000-8000-000000000001"

  private fun makeStore(directory: File, current: Boolean, onStoreThread: ((() -> Unit) -> Unit)? = null): TorqStore {
    directory.mkdirs()
    if (current) {
      File(directory, "state.json").writeText(
        JSONObject(
            mapOf(
              "v" to 1, "installId" to "install-1", "binaryKey" to "1.0.0/1/100", "binaryFrameworkId" to JSONObject.NULL,
              "current" to JSONObject(mapOf("id" to updateId, "frameworkId" to "a".repeat(64), "confirmed" to true, "attempts" to 0)),
              "previous" to JSONObject.NULL, "pending" to JSONObject.NULL, "failed" to JSONArray(), "rejected" to JSONArray(),
              "events" to JSONArray(), "lastActiveDay" to JSONObject.NULL,
            ),
          )
          .toString(),
      )
      File(directory, "updates/$updateId/main.hbc").apply {
        parentFile.mkdirs()
        writeText("x")
      }
    }
    val config =
      TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0", emptyList())
    val environment =
      TorqEnvironment(
        directory = directory, config = config, binaryKey = "1.0.0/1/100", embeddedBytecodeVersion = { 96 },
        hasFont = { false }, today = { "2026-12-03" }, newUUID = { java.util.UUID.randomUUID().toString() },
        nowMs = { 1_796_292_000_000 }, framework = "react-native",
        onStoreThread = onStoreThread ?: { block -> block() },
      )
    return TorqStore(environment).also { it.beginLaunch() }
  }

  @Test
  fun loadedAssetsIsEmptyForTheEmbeddedBundleAndForAReleaseWithNoList() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      assertEquals("", makeStore(directory, current = false).loadedAssets())
      val store = makeStore(directory, current = true)
      assertEquals(updateId, store.loaded)
      assertEquals("", store.loadedAssets())
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun loadedAssetsIsThePlacementRecord() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val store = makeStore(directory, current = true)
      val folder = File(directory, "updates/$updateId")
      folder.mkdirs()
      val file = "d".repeat(64) + ".png"
      File(folder, ".torq-assets.json").writeText("""{"v":1,"list":"${"c".repeat(64)}","placed":{"assets/a.png":"$file"}}""")
      val answer = JSONObject(store.loadedAssets())
      assertEquals(1, answer.getInt("v"))
      assertEquals("file://" + File(directory, "assets").absolutePath + "/", answer.getString("storeUrl"))
      assertTrue(answer.isNull("binaryDir"))
      assertEquals(mapOf("assets/a.png" to file), plain(answer.getJSONObject("placed")))
      // A record that cannot be read is no placement.
      File(folder, ".torq-assets.json").writeText("not json")
      assertEquals("", store.loadedAssets())
    } finally {
      directory.deleteRecursively()
    }
  }

  /**
   * A download whose bytes do not match its hash never reaches its final name, and a good one reaches it only after the
   * check: the destination does not exist while the body is still being read.
   */
  @Test
  fun aWrongHashNeverReachesTheFinalName() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val good = "the right bytes".toByteArray()
      val sha = TorqVerify.sha256Hex(good)
      val assets = File(directory, "assets")
      val destination = File(assets, "$sha.png")
      val seen = ArrayList<Boolean>()
      fun environment(served: String) =
        TorqEnvironment(
          directory = directory, config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0", emptyList()),
          binaryKey = "1.0.0/1/100", embeddedBytecodeVersion = { 96 }, hasFont = { false }, today = { "2026-12-03" },
          newUUID = { java.util.UUID.randomUUID().toString() }, nowMs = { 1_796_292_000_000 }, framework = "react-native",
          fetchObject = {
            val pieces = ArrayDeque(listOf(served.toByteArray().copyOfRange(0, 5), served.toByteArray().copyOfRange(5, served.length)))
            TorqFetched(200, { seen.add(destination.exists()); pieces.removeFirstOrNull() }, {})
          },
        )
      val url = "https://torq.example.workers.dev/v1/bundles/$sha"

      assertEquals(TorqAssets.Downloaded.HASH, TorqAssets.download(environment("the wrong bytes"), url, sha, good.size.toLong(), destination))
      assertFalse(destination.exists())
      assertEquals(emptyList<String>(), assets.list().orEmpty().toList())

      assertEquals(TorqAssets.Downloaded.STORED, TorqAssets.download(environment("the right bytes"), url, sha, good.size.toLong(), destination))
      assertTrue(good.contentEquals(destination.readBytes()))
      assertEquals(listOf("$sha.png"), assets.list().orEmpty().toList())
      assertFalse("the final name appeared before the hash was checked", seen.contains(true))
    } finally {
      directory.deleteRecursively()
    }
  }

  /** Asset store names are a content hash and a lower-case extension, whatever the key's folders and capitals. */
  @Test
  fun assetStoreNamesComeFromHashesOnly() {
    val sha = "e".repeat(64)
    for ((key, name) in
      listOf(
        "assets/src/a.png" to "$sha.png", "assets/Deep/Name.PNG" to "$sha.png", "fonts/My-Font@2x.OTF" to "$sha.otf",
        "a.b.c.jpeg" to "$sha.jpeg",
      )) {
      assertEquals(name, TorqAssetEntry(key, sha, 1, "update").fileName)
      assertTrue(TorqAssets.isStoreName(name))
    }
    for (key in listOf("../a.png", "assets/../a.png", "/abs.png", "a b.png", "./a.png", "main.hbc", "a/./b.png", "a/..", "a\n.png")) {
      assertFalse(key, TorqAssets.isValidKey(key))
    }
    for (key in listOf(".hidden.png", "a/.b.png", "assets/node_modules/.pnpm/p@1_q/node_modules/p/a@2x.png", "assets/node_modules/.pnpm/p@1_patch_hash=ab12_q/node_modules/p/a@2x.png", "assets/[metro-watchFolders]/0/node_modules/.pnpm/p@1_q/node_modules/p/a@2x.png", "a".repeat(508) + ".png")) {
      assertTrue(key, TorqAssets.isValidKey(key))
    }
    assertFalse(TorqAssets.isValidKey("a".repeat(509) + ".png"))
    for (name in listOf("a.png", "../$sha.png", "$sha/x.png", "$sha.PNG", sha, ".tmp-1")) {
      assertFalse(name, TorqAssets.isStoreName(name))
    }
  }

  @Test
  fun twoFetchesFromTwoThreadsRunOneAfterTheOther() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val log = java.util.Collections.synchronizedList(ArrayList<String>())
      // Every store step records its thread and waits, so a second fetch that did not wait would interleave.
      val store =
        makeStore(directory, current = false) { block ->
          log.add(Thread.currentThread().name)
          Thread.sleep(150)
          block()
        }
      val threads =
        listOf("one", "two").map { label ->
          Thread(
            {
              // A manifest that does not parse: the call asks the store twice (the offer, then `endFetching`).
              assertEquals("invalid", TorqAssets.fetch(store, "nope", "", ""))
            },
            label,
          )
        }
      threads.forEach { it.start() }
      threads.forEach { it.join() }
      assertEquals(4, log.size)
      assertEquals(log[0], log[1])
      assertEquals(log[2], log[3])
      assertTrue(log[0] != log[2])
    } finally {
      directory.deleteRecursively()
    }
  }
}
