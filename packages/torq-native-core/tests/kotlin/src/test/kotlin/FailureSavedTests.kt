import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** `failureSaved` says a failure reached `state.json`; `failed` is updated in memory before the save. */
class FailureSavedTests {
  private val directories = mutableListOf<File>()
  private var failSaves = false

  @After fun cleanUp() = directories.forEach { it.deleteRecursively() }

  /** A folder holding an unconfirmed update `u1` with no attempts, on top of a confirmed `u0`. */
  private fun launchedStore(counted: Boolean = true): TorqStore {
    val directory = Files.createTempDirectory("torq-failure-saved-").toFile().also { directories.add(it) }
    for (id in listOf("u0", "u1")) {
      File(directory, "updates/$id").mkdirs()
      File(directory, "updates/$id/main.hbc").writeText("x")
    }
    val state =
      JSONObject()
        .put("v", 1)
        .put("installId", "00000000-0000-4000-8000-000000000001")
        .put("binaryKey", "1.0.0/1/100")
        .put("binaryFrameworkId", JSONObject.NULL)
        .put("current", JSONObject().put("id", "u1").put("frameworkId", "f").put("confirmed", false).put("attempts", 0))
        .put("previous", JSONObject().put("id", "u0").put("frameworkId", "f"))
        .put("pending", JSONObject.NULL)
        .put("failed", JSONArray())
        .put("rejected", JSONArray())
        .put("events", JSONArray())
        .put("lastActiveDay", JSONObject.NULL)
    File(directory, "state.json").writeText(state.toString())
    var counter = 0
    val store =
      TorqStore(
        TorqEnvironment(
          directory = directory,
          config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0/1", emptyList()),
          binaryKey = "1.0.0/1/100",
          embeddedBytecodeVersion = { 96 },
          hasFont = { false },
          today = { "2026-12-03" },
          newUUID = { counter += 1; "00000000-0000-4000-8000-%012d".format(counter) },
          nowMs = { 1_796_292_000_000 },
          framework = "react-native",
          writeState = { file, bytes -> if (failSaves) throw IOException("disk full") else file.writeBytes(bytes) },
        ),
      )
    store.beginLaunch(counted)
    assertEquals("u1", store.loaded)
    return store
  }

  private fun failed(store: TorqStore): List<String> {
    val list = JSONObject(store.stateJson()).getJSONArray("failed")
    return (0 until list.length()).map { list.getString(it) }
  }

  @Test
  fun aSavedFailureIsRecorded() {
    val store = launchedStore()
    assertNull(store.failureSaved)
    assertTrue(store.reportFailure("js_error"))
    assertEquals("u1", store.failureSaved)
  }

  @Test
  fun aFailedSaveLeavesTheFailureUnsaved() {
    val store = launchedStore()
    failSaves = true
    assertEquals(false, store.reportFailure("js_error"))
    assertEquals("marked in memory", listOf("u1"), failed(store))
    assertNull(store.failureSaved)
  }

  @Test
  fun aHookMissFailsTheUpdateButIsNotASavedFailure() {
    val store = launchedStore()
    assertTrue(store.markHealthy("someone-else", "f"))
    assertEquals(listOf("u1"), failed(store))
    assertNull(store.failureSaved)
  }

  @Test
  fun aFailureWithNothingToFailIsNotRecorded() {
    val store = launchedStore(counted = false)
    assertEquals(false, store.reportFailure("js_error"))
    assertNull(store.failureSaved)
  }
}
