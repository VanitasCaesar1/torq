import com.margelo.nitro.torq.reactnative.TorqPendingPrompt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingPromptTests {
  @Test
  fun aSecondRequestFromTheSameActivityIsRefusedWhileTheFirstWaits() {
    val prompt = TorqPendingPrompt()
    val activity = Any()
    assertTrue(prompt.begin(activity) { }.taken)
    val second = prompt.begin(activity) { }
    assertFalse(second.taken)
    assertNull(second.lost)
  }

  @Test
  fun aRequestFromARecreatedActivityTakesTheSeatAndAnswersTheLostOne() {
    // The first activity was destroyed mid-prompt: its answer never comes, and the next request must still ask.
    val prompt = TorqPendingPrompt()
    val answers = mutableListOf<String>()
    assertTrue(prompt.begin(Any()) { answers.add("lost:$it") }.taken)
    val next = prompt.begin(Any()) { answers.add("next:$it") }
    assertTrue(next.taken)
    next.lost!!.invoke(false)
    assertEquals(listOf("lost:false"), answers)
    // The answer that does come goes to the request that waits.
    prompt.finish()!!.invoke(true)
    assertEquals(listOf("lost:false", "next:true"), answers)
  }

  @Test
  fun anAnsweredRequestFreesTheSeat() {
    val prompt = TorqPendingPrompt()
    val activity = Any()
    prompt.begin(activity) { }
    assertTrue(prompt.finish() != null)
    assertNull(prompt.finish())
    assertTrue(prompt.begin(activity) { }.taken)
  }
}
