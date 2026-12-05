import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqScreenshotMath
import com.margelo.nitro.torq.TorqStore
import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenshotMathTests {
  @Test
  fun fittedScalesTheLongEdgeAndKeepsTheRatio() {
    assertEquals(Pair(1600, 1067), TorqScreenshotMath.fitted(3000, 2000, 1600))
    assertEquals(Pair(739, 1600), TorqScreenshotMath.fitted(1170, 2532, 1600))
    assertEquals(Pair(1600, 1600), TorqScreenshotMath.fitted(2000, 2000, 1600))
  }

  @Test
  fun fittedNeverScalesUpAndNeverReturnsAnEmptySide() {
    assertEquals(Pair(1200, 800), TorqScreenshotMath.fitted(1200, 800, 1600))
    assertEquals(Pair(1600, 900), TorqScreenshotMath.fitted(1600, 900, 1600))
    assertEquals(Pair(1600, 1), TorqScreenshotMath.fitted(10000, 1, 1600))
    assertEquals(Pair(1, 1), TorqScreenshotMath.fitted(0, 0, 1600))
    assertEquals(Pair(100, 50), TorqScreenshotMath.fitted(100, 50, 0))
  }

  @Test
  fun theByteLimitIsUnderWhatTheServerTakes() {
    assertEquals(1_500_000, TorqScreenshotMath.MAX_BYTES)
    assertTrue(TorqScreenshotMath.MAX_BYTES < 1_572_864)
  }

  private class Run(val data: ByteArray?, val sizes: List<List<Int>>, val levels: List<Double>)

  /** A picture is its size; its JPEG is `width * height * quality` bytes. */
  private fun run(width: Int, height: Int, quality: Double, maxBytes: Int): Run {
    val sizes = mutableListOf<List<Int>>()
    val levels = mutableListOf<Double>()
    val data =
      TorqScreenshotMath.encode(
        width, height, 1600, quality, maxBytes,
        render = { w, h -> listOf(w, h).also { sizes.add(it) } },
        jpeg = { picture, level -> levels.add(level); ByteArray((picture[0] * picture[1] * level).toInt()) },
      )
    return Run(data, sizes, levels)
  }

  @Test
  fun aPictureThatFitsIsEncodedOnceAtTheAskedQuality() {
    val result = run(3000, 2000, 0.8, 10_000_000)
    assertEquals(listOf(listOf(1600, 1067)), result.sizes)
    assertEquals(listOf(0.8), result.levels)
    assertEquals((1600 * 1067 * 0.8).toInt(), result.data?.size)
  }

  @Test
  fun aPictureThatIsTooBigTriesLowerQualitiesBeforeSmallerSizes() {
    val result = run(3000, 2000, 1.0, 1_200_000)
    assertEquals(listOf(listOf(1600, 1067)), result.sizes)
    assertEquals(3, result.levels.size)
    listOf(1.0, 0.8, 0.6).forEachIndexed { i, want -> assertEquals(want, result.levels[i], 1e-9) }
    assertTrue((result.data?.size ?: Int.MAX_VALUE) <= 1_200_000)
  }

  @Test
  fun thenItShrinksBySteps() {
    val result = run(3000, 2000, 1.0, 300_000)
    assertEquals(listOf(listOf(1600, 1067), listOf(1200, 800), listOf(900, 600)), result.sizes)
    assertTrue((result.data?.size ?: Int.MAX_VALUE) <= 300_000)
  }

  @Test
  fun nothingThatFitsIsNull() {
    val result = run(3000, 2000, 1.0, 10)
    assertNull(result.data)
    assertEquals(TorqScreenshotMath.SHRINK_STEPS + 1, result.sizes.size)
  }

  @Test
  fun theQualityStaysBetweenTheFloorAndOne() {
    // At the floor every share gives the same level, so each size is tried once.
    assertEquals(List(TorqScreenshotMath.SHRINK_STEPS + 1) { TorqScreenshotMath.QUALITY_FLOOR }, run(100, 100, 0.01, 0).levels)
    assertEquals(listOf(1.0), run(100, 100, 7.0, 1_000_000).levels)
  }

  @Test
  fun aFailedStepIsNull() {
    assertNull(TorqScreenshotMath.encode<Int>(10, 10, 1600, 0.8, render = { _, _ -> null }, jpeg = { _, _ -> ByteArray(0) }))
    assertNull(TorqScreenshotMath.encode(10, 10, 1600, 0.8, render = { _, _ -> 1 }, jpeg = { _, _ -> null }))
  }
}

class FeedbackStoreTests {
  private fun makeStore(directory: File): TorqStore {
    var counter = 0
    return TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0", emptyList()),
        binaryKey = "1.0.0/1/100",
        embeddedBytecodeVersion = { 96 },
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { counter += 1; "00000000-0000-4000-8000-%012d".format(counter) },
        nowMs = { 1_796_292_000_000 },
      ),
    )
  }

  @Test
  fun whatJavaScriptReadsHasNoFeedbackInIt() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val store = makeStore(directory)
      assertTrue(store.queueFeedback("""{"message":"private words"}""", "").isNotEmpty())
      store.dropQueuedFeedback("x", 3, "secret-token")
      assertTrue(store.queueFeedback("""{"message":"more private words"}""", "").isNotEmpty())

      val state = JSONObject(store.stateJson())
      assertFalse(state.has("feedbackQueue"))
      assertFalse(state.has("sentFeedback"))
      assertTrue(state.has("config"))
      assertFalse(store.stateJson().contains("private words"))
      assertFalse(store.stateJson().contains("secret-token"))
      // They are on disk, apart from the update fields.
      val onDisk = JSONObject(File(directory, "state.json").readText())
      assertTrue(onDisk.has("feedbackQueue"))
      assertTrue(onDisk.has("sentFeedback"))
    } finally {
      directory.deleteRecursively()
    }
  }

  @Test
  fun aReportSurvivesARestart() {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      val first = makeStore(directory)
      val capture = first.screenshotCaptureFile
      capture.parentFile.mkdirs()
      capture.writeText("jpeg")
      val id = first.queueFeedback("""{"message":"hello"}""", capture.path)
      assertTrue(id.isNotEmpty())

      val second = makeStore(directory)
      assertEquals("jpeg", String(second.readQueuedScreenshot(id)))
      assertTrue(second.queuedFeedbackJson().contains("hello"))
      assertNotNull(second)
    } finally {
      directory.deleteRecursively()
    }
  }
}
