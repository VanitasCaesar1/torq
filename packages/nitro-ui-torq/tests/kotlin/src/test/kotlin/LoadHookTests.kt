import com.margelo.nitro.torq.TorqLoadHook
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LoadHookTests {
  private fun frame(className: String, method: String) = StackTraceElement(className, method, "X.kt", 1)

  private val withRuntime =
    arrayOf(
      frame("com.margelo.nitroui.runtime.HybridNetworking", "initialize"),
      frame("com.margelo.nitroui.runtime.JSRuntime", "<init>"),
      frame("com.margelo.nitroui.runtime.NitroActivity", "startBundled"),
    )
  private val withoutRuntime =
    arrayOf(frame("android.app.Activity", "getApplicationContext"), frame("com.margelo.nitroui.runtime.NitroActivity", "startBundled"))

  @Test
  fun readingTheGetterTwiceRunsNoLaunchLogic() {
    val hook = TorqLoadHook()
    hook.onBundleAssetRead()
    hook.onBundleAssetRead()
    // Arming is all the reads do: nothing installs until the runtime frame shows up.
    assertTrue(hook.shouldInstall(withRuntime))
    assertFalse(hook.shouldInstall(withRuntime))
  }

  @Test
  fun stackWithoutRuntimeInitReturnsFalseAndStaysArmed() {
    val hook = TorqLoadHook()
    hook.onBundleAssetRead()
    assertFalse(hook.shouldInstall(withoutRuntime))
    assertTrue(hook.shouldInstall(withRuntime))
  }

  @Test
  fun runtimeFrameReturnsTrueOnceThenFalse() {
    val hook = TorqLoadHook()
    hook.onBundleAssetRead()
    assertTrue(hook.shouldInstall(withRuntime))
    assertFalse(hook.shouldInstall(withRuntime))
  }

  @Test
  fun withoutAPriorReadItReturnsFalse() {
    val hook = TorqLoadHook()
    assertFalse(hook.shouldInstall(withRuntime))
  }

  @Test
  fun aNewReadRearmsTheHookForTheNextLoad() {
    val hook = TorqLoadHook()
    hook.onBundleAssetRead()
    assertTrue(hook.shouldInstall(withRuntime))
    hook.onBundleAssetRead()
    assertTrue(hook.shouldInstall(withRuntime))
  }
}
