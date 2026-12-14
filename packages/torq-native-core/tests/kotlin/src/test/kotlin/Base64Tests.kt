import com.margelo.nitro.torq.TorqBase64
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.TorqVerify
import com.margelo.nitro.torq.copyFileToDisk
import com.margelo.nitro.torq.moveReplacing
import com.margelo.nitro.torq.writeAtomicallyDefault
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.Base64
import java.util.Random
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The codec the Android library uses in place of `java.util.Base64` (API 26). The JDK's own is the oracle here. */
class Base64Tests {
  // RFC 4648, section 10.
  private val vectors = listOf("" to "", "f" to "Zg==", "fo" to "Zm8=", "foo" to "Zm9v", "foob" to "Zm9vYg==", "fooba" to "Zm9vYmE=", "foobar" to "Zm9vYmFy")

  @Test
  fun rfc4648VectorsEncodeAndDecode() {
    for ((plain, encoded) in vectors) {
      assertEquals(encoded, TorqBase64.encode(plain.toByteArray()))
      assertEquals(encoded.trimEnd('='), TorqBase64.encodeUrl(plain.toByteArray()))
      assertArrayEquals(plain.toByteArray(), TorqBase64.decode(encoded))
      assertArrayEquals(plain.toByteArray(), TorqBase64.decodeUrl(encoded))
      // Padding is optional.
      assertArrayEquals(plain.toByteArray(), TorqBase64.decode(encoded.trimEnd('=')))
      assertArrayEquals(plain.toByteArray(), TorqBase64.decodeUrl(encoded.trimEnd('=')))
    }
  }

  @Test
  fun theUrlAlphabetUsesDashAndUnderscore() {
    val bytes = byteArrayOf(0xFB.toByte(), 0xFF.toByte(), 0xBE.toByte(), 0xFF.toByte())
    assertEquals("+/++/w==", TorqBase64.encode(bytes))
    assertEquals("-_--_w", TorqBase64.encodeUrl(bytes))
    assertArrayEquals(bytes, TorqBase64.decodeUrl("-_--_w"))
    assertArrayEquals(bytes, TorqBase64.decode("+/++/w=="))
    // Each decoder refuses the other's characters.
    assertNull(TorqBase64.decodeUrl("+/++/w"))
    assertNull(TorqBase64.decode("-_--_w"))
  }

  @Test
  fun badInputIsNull() {
    for (bad in listOf("a", "abcde", "ab=", "a===", "ab=c", "====", "ab==cd", "Zm9v\n", " Zm9v", "Zm 9v", "Zm9v=", "Zm9é", "Zm9Ā")) {
      assertNull("standard: $bad", TorqBase64.decode(bad))
      assertNull("url: $bad", TorqBase64.decodeUrl(bad))
    }
  }

  @Test
  fun itMatchesTheJdkOnRandomBytes() {
    val random = Random(7)
    for (size in 0..70) {
      val bytes = ByteArray(size).also(random::nextBytes)
      assertEquals(Base64.getEncoder().encodeToString(bytes), TorqBase64.encode(bytes))
      assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(bytes), TorqBase64.encodeUrl(bytes))
      assertArrayEquals(bytes, TorqBase64.decode(Base64.getEncoder().encodeToString(bytes)))
      assertArrayEquals(bytes, TorqBase64.decodeUrl(Base64.getUrlEncoder().encodeToString(bytes)))
    }
  }

  @Test
  fun itAcceptsAndRejectsTheSameStringsAsTheJdk() {
    val random = Random(11)
    val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_= \n"
    repeat(20_000) {
      val text = String(CharArray(random.nextInt(12)) { alphabet[random.nextInt(alphabet.length)] })
      val standard = try { Base64.getDecoder().decode(text) } catch (_: IllegalArgumentException) { null }
      val url = try { Base64.getUrlDecoder().decode(text) } catch (_: IllegalArgumentException) { null }
      assertArrayEquals("standard: '$text'", standard, TorqBase64.decode(text))
      assertArrayEquals("url: '$text'", url, TorqBase64.decodeUrl(text))
    }
  }

  @Test
  fun verifyUsesTheCodec() {
    assertNull(TorqVerify.base64UrlDecode("not base64!"))
    assertArrayEquals(byteArrayOf(1, 2, 3), TorqVerify.base64UrlDecode("AQID"))
    assertEquals(22, TorqVerify.newLaunchNonce().length)
    assertFalse(TorqVerify.verifySignature(ByteArray(1), "AQID", "!!!"))
  }
}

/** The file steps the library takes without `java.nio.file`. */
class ApiLevelFileTests {
  private fun withDirectory(block: (File) -> Unit) {
    val directory = Files.createTempDirectory("torq-").toFile()
    try { block(directory) } finally { directory.deleteRecursively() }
  }

  @Test
  fun aRenameReplacesAnExistingFile() = withDirectory { directory ->
    val from = File(directory, "from").also { it.writeText("new") }
    val to = File(directory, "to").also { it.writeText("old") }
    moveReplacing(from, to)
    assertEquals("new", to.readText())
    assertFalse(from.exists())
  }

  @Test
  fun aFailedRenameThrowsAndLeavesTheTargetAlone() = withDirectory { directory ->
    val to = File(directory, "to").also { it.writeText("old") }
    try {
      moveReplacing(File(directory, "missing"), to)
      fail("expected an IOException")
    } catch (_: IOException) {
    }
    assertEquals("old", to.readText())
  }

  @Test
  fun aCopyHasTheBytesAndKeepsTheSource() = withDirectory { directory ->
    val source = File(directory, "source").also { it.writeBytes(ByteArray(200_000) { i -> i.toByte() }) }
    val copy = File(directory, "copy")
    copyFileToDisk(source, copy)
    assertArrayEquals(source.readBytes(), copy.readBytes())
    assertTrue(source.exists())
  }

  @Test
  fun anAtomicWriteReplacesTheFileAndLeavesNoTemporary() = withDirectory { directory ->
    val target = File(directory, "state.json").also { it.writeText("old") }
    writeAtomicallyDefault(target, "new".toByteArray())
    assertEquals("new", target.readText())
    assertEquals(listOf("state.json"), directory.list()!!.toList())
  }

  @Test
  fun aStorageErrorNeverEscapesAStoreCall() = withDirectory { directory ->
    var counter = 0
    val store = TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0", emptyList()),
        binaryKey = "1.0.0/1/100",
        embeddedBytecodeVersion = { 96 },
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { counter += 1; "00000000-0000-4000-8000-%012d".format(counter) },
        nowMs = { 1_796_292_000_000 },
        // What a missing API on an old Android throws: an Error, not an IOException.
        writeState = { _, _ -> throw NoSuchMethodError("java.nio.file.Files.move") },
      ),
    )
    // queueFeedback saves; the failed save is swallowed and the report is still queued.
    assertTrue(store.queueFeedback("""{"message":"hello"}""", "").isNotEmpty())
  }
}
