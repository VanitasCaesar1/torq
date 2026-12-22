import com.margelo.nitro.torq.reactnative.TorqRestartSteps
import com.margelo.nitro.torq.reactnative.TorqRestartSteps.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** R8 on Android: when the restart activity starts the app, and when it leaves the screen. */
class RestartTests {
  /** Polls as the activity does and returns each step that is no wait, with its time. */
  private fun run(
    steps: TorqRestartSteps,
    until: Long,
    gone: (Long) -> Boolean? = { true },
    resumed: (Long) -> Boolean = { true },
    stopped: (Long) -> Boolean = { false },
  ): List<Pair<Long, Step>> =
    (0..until step TorqRestartSteps.POLL_MS)
      .map { it to steps.next(it, gone(it), resumed(it), stopped(it)) }
      .filter { it.second != Step.WAIT }

  @Test
  fun theAppStartsOnceItsOldProcessIsGoneInTwoLooksInARow() {
    assertEquals(listOf(25L to Step.LAUNCH), run(TorqRestartSteps(0), 9_000))
    // Listed until 400 ms, but for one look.
    assertEquals(listOf(425L to Step.LAUNCH), run(TorqRestartSteps(0), 9_000, gone = { it >= 400 || it == 100L }))
  }

  @Test
  fun theAppDoesNotStartBeforeTheRestartIsInFront() {
    assertEquals(listOf(600L to Step.LAUNCH), run(TorqRestartSteps(0), 9_000, resumed = { it >= 600 }))
  }

  @Test
  fun aProcessThatNeverLeavesTheListDelaysTheStartForThreeSeconds() {
    assertEquals(listOf(3_000L to Step.LAUNCH), run(TorqRestartSteps(0), 9_000, gone = { false }))
    assertEquals(listOf(3_000L to Step.LAUNCH), run(TorqRestartSteps(0), 9_000, gone = { null }))
  }

  @Test
  fun itStaysUntilTheAppCoversIt() {
    val steps = TorqRestartSteps(0)
    assertEquals(Step.WAIT, steps.stopped())
    assertFalse(steps.launched)
    run(steps, 1_000)
    assertTrue(steps.launched)
    assertEquals(Step.LEAVE, steps.stopped())
  }

  @Test
  fun itLeavesByItselfTenSecondsAfterTheStart() {
    val left = run(TorqRestartSteps(0), 12_000).first { it.second == Step.LEAVE }
    assertEquals(10_025L, left.first)
  }

  @Test
  fun aUserWhoLeavesFirstGetsNoAppInFrontOfThem() {
    val gone = run(TorqRestartSteps(0), 9_900, resumed = { false }, stopped = { true })
    assertEquals(emptyList<Pair<Long, Step>>(), gone)
    val steps = TorqRestartSteps(0)
    assertEquals(10_000L to Step.LEAVE, run(steps, 10_000, resumed = { false }, stopped = { true }).single())
    assertFalse(steps.launched)
  }

  @Test
  fun aPageThatAndroidKeepsOpenStartsTheAppWheneverItIsInFront() {
    // Nothing was started: the screen was off for the whole time.
    val steps = TorqRestartSteps(0)
    run(steps, 10_000, resumed = { false }, stopped = { true })
    steps.keptOpen()
    assertEquals(TorqRestartSteps.KEPT_POLL_MS, steps.pollMs)
    assertEquals(Step.WAIT, steps.next(60_000, true, resumed = false, stopped = true))
    // Visible under a window of another app, so not in front.
    assertEquals(Step.WAIT, steps.next(61_000, true, resumed = false, stopped = false))
    assertEquals(Step.LAUNCH, steps.next(62_000, true, resumed = true, stopped = false))
    // The app covers it, Android keeps it again, and much later the app is gone.
    assertEquals(Step.LEAVE, steps.stopped())
    steps.keptOpen()
    assertEquals(Step.WAIT, steps.next(63_000, true, resumed = false, stopped = true))
    assertEquals(Step.LAUNCH, steps.next(900_000, true, resumed = true, stopped = false))
  }

  @Test
  fun aUserWhoComesBackGetsTheApp() {
    val back = run(TorqRestartSteps(0), 9_900, resumed = { it >= 5_000 }, stopped = { it < 5_000 })
    assertEquals(5_000L to Step.LAUNCH, back.single())
  }
}
