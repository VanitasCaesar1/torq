import com.margelo.nitro.torq.TorqBinary
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqLaunchRule
import com.margelo.nitro.torq.TorqStore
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
      val nowMs = if (case.has("nowMs")) case.getLong("nowMs") else defaults.getLong("nowMs")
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
