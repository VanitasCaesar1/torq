import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** What JavaScript reads for the launch request's `bytecodeVersion` (reported-bytecode.md). */
class StateJsonTests {
  private fun makeStore(directory: File, version: () -> Int?): TorqStore =
    TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0", emptyList()),
        binaryKey = "1.0.0/1/100",
        embeddedBytecodeVersion = version,
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { java.util.UUID.randomUUID().toString() },
        nowMs = { 1_796_292_000_000 },
      ),
    )

  private fun withDirectory(block: (File) -> Unit) {
    val directory = Files.createTempDirectory("torq-").toFile()
    try {
      block(directory)
    } finally {
      directory.deleteRecursively()
    }
  }

  private fun config(store: TorqStore): JSONObject = JSONObject(store.stateJson()).getJSONObject("config")

  @Test
  fun theConfigCarriesTheEmbeddedVersion() = withDirectory { directory ->
    assertEquals(99, config(makeStore(directory) { 99 }).getInt("bytecodeVersion"))
  }

  @Test
  fun theConfigLeavesItOutWithNoEmbeddedBundle() = withDirectory { directory ->
    assertFalse(config(makeStore(directory) { null }).has("bytecodeVersion"))
  }

  @Test
  fun theEmbeddedBundleIsReadOnce() = withDirectory { directory ->
    var reads = 0
    val store = makeStore(directory) {
      reads += 1
      99
    }
    store.stateJson()
    store.stateJson()
    assertEquals(99, store.embeddedVersion)
    assertEquals(1, reads)
  }
}
