import com.margelo.nitro.torq.TorqLaunchChain
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A stand-in for the store: updates ordered newest first; failing one drops it and the next one loads. */
private class FakeStore(updates: List<String>) {
  private val queue = updates.toMutableList()
  val beginCalls = mutableListOf<String>()
  val failedIds = mutableListOf<String>()
  var loaded: String? = null

  fun file(id: String) = "updates/$id/main.hbc"

  fun begin(): String? {
    beginCalls.add("begin")
    loaded = queue.firstOrNull()
    return loaded?.let(::file)
  }

  fun loadFailed(id: String): String? {
    failedIds.add(id)
    queue.remove(id)
    loaded = queue.firstOrNull()
    return loaded?.let(::file)
  }

  fun chain() = TorqLaunchChain(begin = ::begin, loaded = { loaded }, failed = ::loadFailed)
}

class LaunchChainTests {
  @Test
  fun anUpdateRunsWhenTheStorePicksOne() {
    val store = FakeStore(listOf("b", "a"))
    val chain = store.chain()
    assertEquals("updates/b/main.hbc", chain.resolve())
    assertEquals("updates/b/main.hbc", chain.running)
    assertEquals(emptyList<String>(), store.failedIds)
  }

  @Test
  fun noUpdateRunsTheEmbeddedBundleAndNothingCanFail() {
    val store = FakeStore(emptyList())
    val chain = store.chain()
    assertNull(chain.resolve())
    assertNull(chain.running)
    assertNull(chain.failure())
    assertEquals(emptyList<String>(), store.failedIds)
  }

  @Test
  fun aFailureFailsTheLoadedUpdateAndRunsTheNextOne() {
    val store = FakeStore(listOf("b", "a"))
    val chain = store.chain()
    chain.resolve()
    assertEquals("updates/a/main.hbc", chain.failure())
    assertEquals(listOf("b"), store.failedIds)
    assertEquals("updates/a/main.hbc", chain.running)
  }

  @Test
  fun aFailureWithNothingBehindItRunsTheEmbeddedBundle() {
    val store = FakeStore(listOf("b"))
    val chain = store.chain()
    chain.resolve()
    assertNull(chain.failure())
    assertEquals(listOf("b"), store.failedIds)
    assertNull(chain.running)
  }

  @Test
  fun theSecondFailureIsRecordedAndFallsBackToTheEmbeddedBundleEvenWithAThirdUpdate() {
    val store = FakeStore(listOf("c", "b", "a"))
    val chain = store.chain()
    chain.resolve()
    assertEquals("updates/b/main.hbc", chain.failure())
    // The store would offer "a", but a launch falls back once.
    assertNull(chain.failure())
    assertEquals(listOf("c", "b"), store.failedIds)
    assertNull(chain.running)
  }

  @Test
  fun aFailureAfterTheChainEndedFailsNothingMore() {
    val store = FakeStore(listOf("b"))
    val chain = store.chain()
    chain.resolve()
    chain.failure()
    assertNull(chain.failure())
    assertEquals(listOf("b"), store.failedIds)
  }

  @Test
  fun aNewLaunchStartsOverWithItsOwnFallback() {
    val store = FakeStore(listOf("c", "b", "a"))
    val chain = store.chain()
    chain.resolve()
    chain.failure()
    chain.failure()
    // A reload: the store picks again (here the one left after the two failures) and may fall back once more.
    assertEquals("updates/a/main.hbc", chain.resolve())
    assertNull(chain.failure())
    assertEquals(listOf("c", "b", "a"), store.failedIds)
    assertEquals(2, store.beginCalls.size)
  }

  @Test
  fun anUpdateTheStoreGivesNoIdForCannotFail() {
    // A store that answers a file but says nothing is loaded: there is nothing to record.
    val chain = TorqLaunchChain(begin = { "updates/x/main.hbc" }, loaded = { null }, failed = { error("unexpected") })
    chain.resolve()
    assertNull(chain.failure())
  }
}
