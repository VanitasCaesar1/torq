import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.reactnative.TorqLaunchGateState
import com.margelo.nitro.torq.reactnative.TorqProcessActions
import com.margelo.nitro.torq.reactnative.TorqRollback
import java.io.File
import java.nio.file.Files
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** R9 on Android: an uncounted load never fails or confirms an update, and only a `ReactActivity` makes a load count. */
class LaunchGateTests {
  private val directories = mutableListOf<File>()

  @After fun cleanUp() = directories.forEach { it.deleteRecursively() }

  private class Actions(var resumed: Boolean = true, var restartThrows: Boolean = false) : TorqProcessActions {
    val calls = mutableListOf<String>()

    override fun activityResumed() = resumed

    override fun restart() {
      if (restartThrows) throw IllegalStateException("background start")
      calls.add("restart")
    }

    override fun kill() {
      calls.add("kill")
    }

    override fun killLater() {
      calls.add("killLater")
    }

    override fun log(line: String) {
      calls.add("log")
    }
  }

  /** A folder holding an unconfirmed update `u1` with no attempts, on top of a confirmed `u0`. */
  private fun directoryWithUnconfirmedUpdate(): File {
    val directory = Files.createTempDirectory("torq-rn-").toFile().also { directories.add(it) }
    File(directory, "updates/u1").mkdirs()
    File(directory, "updates/u1/main.hbc").writeText("x")
    File(directory, "updates/u0").mkdirs()
    File(directory, "updates/u0/main.hbc").writeText("x")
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
    return directory
  }

  private var uuids = 0
  private var failSaves = false

  private fun store(directory: File) =
    TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0/1", emptyList()),
        binaryKey = "1.0.0/1/100",
        embeddedBytecodeVersion = { 96 },
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { "00000000-0000-4000-8000-%012d".format(++uuids) },
        nowMs = { 1796292000000 },
        framework = "react-native",
        writeState = { file, bytes -> if (failSaves) throw java.io.IOException("disk full") else file.writeBytes(bytes) },
      ),
    )

  private fun attempts(store: TorqStore) = JSONObject(store.stateJson()).getJSONObject("current").getInt("attempts")

  private fun currentId(store: TorqStore) = JSONObject(store.stateJson()).optJSONObject("current")?.getString("id")

  // The gate

  @Test
  fun aLoadWithOnlyAnotherActivityBeforeItIsHeadless() {
    val gate = TorqLaunchGateState()
    assertFalse(gate.activityCreated("com.app.CallActivity", isReactActivity = false))
    assertFalse(gate.loadRequested())
  }

  @Test
  fun anotherActivityFirstLeavesTheLoadHeadlessUntilTheReactActivity() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.CallActivity", false)
    assertFalse(gate.loadRequested())
    assertNull(gate.firstReactActivity)
    // The call screen was not React Native; the ReactActivity counts the load, once.
    assertTrue(gate.activityCreated("com.app.MainActivity", true))
    assertFalse(gate.activityCreated("com.app.OtherReactActivity", true))
    assertEquals("com.app.MainActivity", gate.firstReactActivity)
  }

  @Test
  fun aReactActivityBeforeTheHostCountsTheLoadAtOnce() {
    val gate = TorqLaunchGateState()
    // MainActivity's onActivityCreated comes before the delegate asks for the host (ReactActivity.onCreate order).
    assertFalse(gate.activityCreated("com.app.MainActivity", true))
    assertTrue(gate.loadRequested())
    assertEquals("com.app.MainActivity", gate.firstReactActivity)
    // Counted already, so no later activity asks for countLaunch().
    assertFalse(gate.activityCreated("com.app.MainActivity2", true))
  }

  @Test
  fun aHeadlessTaskLoadIsUncountedAndEveryLoadCountsWithoutTheProvider() {
    assertFalse(TorqLaunchGateState().loadRequested())
    assertTrue(TorqLaunchGateState().loadRequested(everyLoadCounts = true))
  }

  @Test
  fun theFirstLoadDecidesAndOnlyAResumedActivityMeansForeground() {
    val gate = TorqLaunchGateState()
    assertFalse(gate.loadRequested())
    assertFalse(gate.loadRequested(everyLoadCounts = true))
    assertFalse(gate.hasResumedActivity)
    gate.activityResumed()
    assertTrue(gate.hasResumedActivity)
    gate.activityPaused()
    gate.activityPaused()
    assertFalse(gate.hasResumedActivity)
  }

  // R9 with the store

  @Test
  fun aHeadlessLoadNeverCountsConfirmsOrFailsTheUpdate() {
    val directory = directoryWithUnconfirmedUpdate()
    val gate = TorqLaunchGateState()
    val store = store(directory)
    assertEquals("updates/u1/main.hbc", store.beginLaunch(gate.loadRequested()))
    assertFalse(store.counted)
    assertEquals(0, attempts(store))
    assertFalse(store.markHealthy("u1", "f"))
    assertFalse(store.reportFailure("js_error"))
    assertEquals("u1", currentId(store))
    assertFalse(JSONObject(store.stateJson()).getJSONObject("current").getBoolean("confirmed"))
    assertEquals(0, JSONObject(store.stateJson()).getJSONArray("failed").length())
    assertEquals(0, JSONObject(store.stateJson()).getJSONArray("events").length())
  }

  @Test
  fun aNativeErrorInAHeadlessLoadIsHandedOnAndReloadAsksForNoRollback() {
    val gate = TorqLaunchGateState()
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    val actions = Actions()
    assertFalse(TorqRollback.inWindow(store))
    assertFalse("the caller rethrows", TorqRollback.onFatal(store, actions))
    assertEquals(emptyList<String>(), actions.calls)
    assertEquals("u1", currentId(store))
  }

  @Test
  fun theReactActivityThatCountsTheLoadStartsTheWindowOnce() {
    val gate = TorqLaunchGateState()
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    assertTrue(gate.activityCreated("com.app.MainActivity", true))
    assertTrue(store.countLaunch())
    assertFalse("a second call changes nothing", store.countLaunch())
    assertEquals(1, attempts(store))
    assertTrue(TorqRollback.inWindow(store))
  }

  @Test
  fun aHeadlessCrashThenAUiLaunchFailsNothing() {
    val directory = directoryWithUnconfirmedUpdate()
    val headless = store(directory)
    headless.beginLaunch(TorqLaunchGateState().loadRequested())
    // The process dies here. The next process is a UI launch.
    val ui = store(directory)
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    assertEquals("updates/u1/main.hbc", ui.beginLaunch(gate.loadRequested()))
    assertEquals(1, attempts(ui))
    assertEquals("u1", currentId(ui))
  }

  @Test
  fun aUiLaunchThatNeverConfirmedFailsTheUpdateAtTheNextCountedLaunch() {
    val directory = directoryWithUnconfirmedUpdate()
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    store(directory).beginLaunch(gate.loadRequested())
    val next = store(directory)
    assertEquals("updates/u0/main.hbc", next.beginLaunch(true))
    assertEquals("u0", currentId(next))
  }

  // The rollback

  @Test
  fun aFatalInAUnconfirmedCountedLoadRestartsWhenTheAppIsInTheForeground() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    val actions = Actions(resumed = true)
    assertTrue(TorqRollback.onFatal(store, actions))
    assertEquals(listOf("restart", "killLater"), actions.calls)
    assertEquals("u0", currentId(store))
  }

  @Test
  fun aFatalWithNoResumedActivityKillsTheProcessAfterSavingTheFailure() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    val actions = Actions(resumed = false)
    assertTrue(TorqRollback.onFatal(store, actions))
    assertEquals(listOf("log", "kill"), actions.calls)
    assertEquals("u0", currentId(store))
  }

  @Test
  fun aRestartAndroidRefusesFallsBackToKill() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    val actions = Actions(resumed = true, restartThrows = true)
    TorqRollback.onFatal(store, actions)
    assertEquals(listOf("log", "kill"), actions.calls)
  }

  @Test
  fun aFailureThatCouldNotBeSavedKillsWithoutARestart() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    failSaves = true
    val actions = Actions(resumed = true)
    assertTrue(TorqRollback.onFatal(store, actions))
    assertEquals(listOf("log", "kill"), actions.calls)
  }

  @Test
  fun aFatalAfterTheUpdateIsConfirmedIsHandedOn() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())
    assertTrue(store.markHealthy("u1", "f"))
    val actions = Actions()
    assertFalse(TorqRollback.onFatal(store, actions))
    assertEquals(emptyList<String>(), actions.calls)
  }

  @Test
  fun reloadAfterASavedJavaScriptFailureRollsBackAndOtherwiseOnlyRestartsInTheForeground() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)
    val store = store(directoryWithUnconfirmedUpdate())
    store.beginLaunch(gate.loadRequested())

    // A plain reload with the app in the background does nothing.
    val background = Actions(resumed = false)
    assertFalse(TorqRollback.reload(store, background))
    assertEquals(listOf("log"), background.calls)

    // JavaScript saved the failure, then asks for the reload: that is a rollback, so a background app is killed.
    assertTrue(store.reportFailure("js_error"))
    val killed = Actions(resumed = false)
    assertTrue(TorqRollback.reload(store, killed))
    assertEquals(listOf("log", "kill"), killed.calls)
    val restarted = Actions(resumed = true)
    assertTrue(TorqRollback.reload(store, restarted))
    assertEquals(listOf("restart", "killLater"), restarted.calls)
  }

  @Test
  fun reloadReportsFalseWhenTheRestartThrows() {
    val actions = Actions(resumed = true, restartThrows = true)
    assertFalse(TorqRollback.reload(null, actions))
    assertEquals(listOf("log"), actions.calls)
  }

  @Test
  fun reloadAfterAnUnsavedFailureOrAHookMissIsNotARollback() {
    val gate = TorqLaunchGateState()
    gate.activityCreated("com.app.MainActivity", true)

    // A hook_miss fails the update on the list and saves it, but JavaScript asks for no rollback: an app's own reload
    // with no activity resumed is logged and skipped, not a kill.
    val missed = store(directoryWithUnconfirmedUpdate())
    missed.beginLaunch(gate.loadRequested())
    assertTrue(missed.markHealthy("someone-else", "f"))
    assertTrue(JSONObject(missed.stateJson()).getJSONArray("failed").toString().contains("u1"))
    val missedActions = Actions(resumed = false)
    TorqRollback.reload(missed, missedActions)
    assertEquals(listOf("log"), missedActions.calls)

    // A failure whose save failed is in the list in memory only: no rollback is on disk, so no kill.
    val unsaved = store(directoryWithUnconfirmedUpdate())
    unsaved.beginLaunch(gate.loadRequested())
    failSaves = true
    assertFalse(unsaved.reportFailure("js_error"))
    failSaves = false
    val unsavedActions = Actions(resumed = false)
    TorqRollback.reload(unsaved, unsavedActions)
    assertEquals(listOf("log"), unsavedActions.calls)
  }
}
