import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqEventHub
import com.margelo.nitro.torq.TorqMessageRing
import com.margelo.nitro.torq.TorqOpenedIds
import com.margelo.nitro.torq.TorqPushPayload
import com.margelo.nitro.torq.TorqPushToken
import com.margelo.nitro.torq.TorqStore
import java.io.File
import java.nio.file.Files
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private fun vectors(): JSONObject =
  JSONObject(File(System.getProperty("torq.vectors"), "notifications.json").readText())

/** Removes nulls, so a missing key and an explicit null compare equal. */
private fun normalized(value: Any?): Any? =
  when (value) {
    is JSONObject -> value.keySet().filter { !value.isNull(it) }.associateWith { normalized(value.get(it)) }
    is JSONArray -> (0 until value.length()).map { normalized(value.get(it)) }
    JSONObject.NULL -> null
    else -> value
  }

class PushPayloadVectorTests {
  @Test
  fun everyAndroidCaseParsesToTheSamePushMessage() {
    val cases = vectors().getJSONArray("android")
    assertTrue(cases.length() > 0)
    for (i in 0 until cases.length()) {
      val case = cases.getJSONObject(i)
      val name = case.getString("name")
      val data = case.getJSONObject("data").let { json -> json.keySet().associateWith { json.getString(it) } }
      val notification =
        case.optJSONObject("notification")?.let {
          (if (it.isNull("title")) null else it.getString("title")) to (if (it.isNull("body")) null else it.getString("body"))
        }
      val parsed = TorqPushPayload.parse(data, notification, case.getBoolean("opened"))
      if (case.isNull("expected")) {
        assertNull(name, parsed)
        continue
      }
      assertNotNull(name, parsed)
      assertEquals(name, normalized(case.getJSONObject("expected")), normalized(JSONObject(parsed!!.toJson())))
    }
  }

  @Test
  fun theRingDropsARepeatAndForgetsThe201stOldest() {
    val cases = vectors().getJSONArray("ring")
    assertTrue(cases.length() > 0)
    for (i in 0 until cases.length()) {
      val case = cases.getJSONObject(i)
      val adds = case.getJSONArray("adds").let { a -> (0 until a.length()).map { a.getString(it) } }
      val expected = case.getJSONArray("expected").let { a -> (0 until a.length()).map { a.getBoolean(it) } }
      val ring = TorqMessageRing()
      assertEquals(case.getString("name"), expected, adds.map { ring.add(it) })
    }
  }

  @Test
  fun aTokenWritesItsKindAndProvider() {
    val json = JSONObject(TorqPushToken("fid", "abc").toJson())
    assertEquals("fcm", json.getString("provider"))
    assertEquals("fid", json.getString("kind"))
    assertEquals("abc", json.getString("token"))
  }
}

class EventHubTests {
  @Test
  fun eventsBeforeAListenerWaitAndReachTheNextOne() {
    val hub = TorqEventHub()
    hub.emit("a")
    hub.emit("b")
    val got = mutableListOf<String>()
    hub.add { got.add(it) }
    assertEquals(listOf("a", "b"), got)
    hub.emit("c")
    assertEquals(listOf("a", "b", "c"), got)
  }

  @Test
  fun aRemovedListenerGetsNothingAndEventsQueueAgainForTheNext() {
    val hub = TorqEventHub()
    val first = mutableListOf<String>()
    val remove = hub.add { first.add(it) }
    hub.emit("a")
    remove()
    hub.emit("b")
    assertEquals(listOf("a"), first)
    val second = mutableListOf<String>()
    hub.add { second.add(it) }
    assertEquals(listOf("b"), second)
  }

  @Test
  fun aNewListenerReplacesTheOldOneAndTheOldRemoverLeavesTheNewOneAlone() {
    // A runtime that went away without removing its listener must not keep the seat.
    val hub = TorqEventHub()
    val dead = mutableListOf<String>()
    val removeDead = hub.add { dead.add(it) }
    val live = mutableListOf<String>()
    hub.add { live.add(it) }
    hub.emit("a")
    removeDead()
    hub.emit("b")
    assertEquals(emptyList<String>(), dead)
    assertEquals(listOf("a", "b"), live)
    assertEquals(1, hub.listenerCount)
  }

  @Test
  fun afterTheLiveListenerIsRemovedEventsQueueAgain() {
    val hub = TorqEventHub()
    hub.add { }
    val remove = hub.add { }
    remove()
    hub.emit("tap")
    val next = mutableListOf<String>()
    hub.add { next.add(it) }
    assertEquals(listOf("tap"), next)
  }

  @Test
  fun theQueueKeepsTheNewest() {
    val hub = TorqEventHub()
    for (n in 0 until TorqEventHub.MAX_QUEUED + 5) hub.emit("m$n")
    val got = mutableListOf<String>()
    hub.add { got.add(it) }
    assertEquals(TorqEventHub.MAX_QUEUED, got.size)
    assertEquals("m5", got.first())
  }
}

class NotificationsStoreTests {
  private val directories = mutableListOf<File>()

  @After fun cleanUp() = directories.forEach { it.deleteRecursively() }

  private fun store(directory: File): TorqStore {
    var counter = 0
    return TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0/1", emptyList()),
        binaryKey = "1.0.0/1/100",
        embeddedBytecodeVersion = { 96 },
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { counter += 1; "00000000-0000-4000-8000-%012d".format(counter) },
        nowMs = { 1_796_292_000_000 },
      ),
    )
  }

  private fun directory() = Files.createTempDirectory("torq-notify-").toFile().also { directories.add(it) }

  @Test
  fun theInstallSecretSurvivesASaveAndLoadAndIsInWhatJavaScriptReads() {
    val dir = directory()
    store(dir).setInstallSecret("s3cret-value")
    val second = store(dir)
    val state = JSONObject(second.stateJson())
    assertEquals("s3cret-value", state.getString("installSecret"))
    assertEquals("00000000-0000-4000-8000-000000000001", state.getString("installId"))
  }

  @Test
  fun anEmptySecretClearsIt() {
    val dir = directory()
    val first = store(dir)
    first.setInstallSecret("abc")
    first.setInstallSecret("")
    assertFalse(JSONObject(File(dir, "state.json").readText()).has("installSecret"))
  }

  @Test
  fun aNewInstallIdDropsTheSecret() {
    val dir = directory()
    val first = store(dir)
    first.setInstallSecret("abc")
    val fresh = first.resetInstallId()
    assertNotEquals("00000000-0000-4000-8000-000000000001", fresh)
    val reloaded = JSONObject(store(dir).stateJson())
    assertEquals(fresh, reloaded.getString("installId"))
    assertFalse(reloaded.has("installSecret"))
  }

  @Test
  fun theOptInSurvivesARestart() {
    val dir = directory()
    val first = store(dir)
    assertFalse(first.pushOptedIn)
    first.setPushOptIn(true)
    assertTrue(store(dir).pushOptedIn)
  }

  @Test
  fun anUnreadableSecretOrFlagDoesNotDropTheUpdateFields() {
    val dir = directory()
    val first = store(dir)
    first.setInstallSecret("x")
    val file = File(dir, "state.json")
    val json = JSONObject(file.readText()).put("installSecret", 5).put("pushOptIn", "yes")
    file.writeText(json.toString())
    val reloaded = store(dir)
    assertEquals("00000000-0000-4000-8000-000000000001", JSONObject(reloaded.stateJson()).getString("installId"))
    assertFalse(JSONObject(reloaded.stateJson()).has("installSecret"))
    assertFalse(reloaded.pushOptedIn)
  }
}

class OpenedIdsTests {
  @Test
  fun aTapIsHandledOnceAndSurvivesARestart() {
    var saved: List<String> = emptyList()
    val first = TorqOpenedIds(load = { saved }, save = { saved = it })
    assertTrue(first.markIfNew("m1"))
    assertFalse(first.markIfNew("m1"))
    assertEquals(listOf("m1"), saved)
    val restarted = TorqOpenedIds(load = { saved }, save = { saved = it })
    assertFalse(restarted.markIfNew("m1"))
    assertTrue(restarted.markIfNew("m2"))
    assertEquals(listOf("m1", "m2"), saved)
  }

  @Test
  fun itKeepsTheLast50AndDropsTheOldest() {
    var saved: List<String> = emptyList()
    val ids = TorqOpenedIds(load = { saved }, save = { saved = it })
    for (i in 1..51) assertTrue(ids.markIfNew("m$i"))
    assertEquals(50, saved.size)
    assertEquals("m2", saved.first())
    assertEquals("m51", saved.last())
    assertTrue(ids.markIfNew("m1"))
    assertFalse(ids.markIfNew("m51"))
  }
}
