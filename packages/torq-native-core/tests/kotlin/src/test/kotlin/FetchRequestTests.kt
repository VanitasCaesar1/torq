import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqRequest
import com.margelo.nitro.torq.TorqTimeoutException
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The real `TorqAssets.httpRequest` against a local server (hardening-0.5.md, change 1b). The vector tests use a fake
 * `fetchRequest`; only a real connection shows what happens to gzip, and what a silent or stalled server does to the
 * deadline.
 */
class FetchRequestTests {
  private var server: HttpServer? = null
  private val release = CountDownLatch(1)

  @After
  fun stop() {
    release.countDown()
    server?.stop(0)
  }

  /** Starts a server whose single context `/` runs [handler], and returns the URL of [path]. */
  private fun serve(path: String, handler: (HttpExchange) -> Unit): String {
    val started = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
    started.createContext("/") { exchange ->
      try {
        handler(exchange)
      } catch (_: Exception) {
        // The client hung up: that is what the deadline does.
      } finally {
        exchange.close()
      }
    }
    // A stalled handler must not block the next request.
    started.executor = java.util.concurrent.Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
    started.start()
    server = started
    return "http://127.0.0.1:${started.address.port}$path"
  }

  private fun gzipOfZeros(count: Int): ByteArray {
    val out = ByteArrayOutputStream()
    GZIPOutputStream(out).use { gzip ->
      val block = ByteArray(64 * 1024)
      var left = count
      while (left > 0) {
        val piece = minOf(left, block.size)
        gzip.write(block, 0, piece)
        left -= piece
      }
    }
    return out.toByteArray()
  }

  @Test
  fun gzipBodyThatInflatesPastTheCapIsStoppedAtTheCapInDecodedBytes() {
    val packed = gzipOfZeros(8 * 1024 * 1024)
    assertTrue("the probe is small on the wire", packed.size < 64 * 1024)
    val url =
      serve("/bomb") { exchange ->
        // The server only sends gzip to a client that asked for it.
        assertEquals("gzip", exchange.requestHeaders.getFirst("Accept-Encoding"))
        exchange.responseHeaders.add("Content-Encoding", "gzip")
        exchange.sendResponseHeaders(200, packed.size.toLong())
        exchange.responseBody.write(packed)
      }
    val fetched = TorqAssets.httpRequest(TorqRequest(url, deadlineMs = 10_000))
    try {
      assertEquals(200, fetched.status)
      assertNull(TorqAssets.readCapped(fetched, TorqAssets.MAX_LAUNCH_BYTES).body)
    } finally {
      fetched.close()
    }
  }

  @Test
  fun gzipBodyUnderTheCapIsReadDecoded() {
    val packed = gzipOfZeros(1000)
    val url =
      serve("/small") { exchange ->
        exchange.responseHeaders.add("Content-Encoding", "gzip")
        exchange.sendResponseHeaders(200, packed.size.toLong())
        exchange.responseBody.write(packed)
      }
    val fetched = TorqAssets.httpRequest(TorqRequest(url, deadlineMs = 10_000))
    try {
      assertEquals(1000, TorqAssets.readCapped(fetched, TorqAssets.MAX_LAUNCH_BYTES).body!!.size)
    } finally {
      fetched.close()
    }
  }

  @Test
  fun aServerThatSendsNothingIsStoppedAtTheDeadline() {
    val url = serve("/silent") { release.await(30, TimeUnit.SECONDS) }
    val started = System.nanoTime()
    try {
      TorqAssets.httpRequest(TorqRequest(url, deadlineMs = 400))
      fail("the deadline should have passed")
    } catch (_: TorqTimeoutException) {
      // As wanted.
    }
    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 2_000)
  }

  @Test
  fun aServerThatSendsHeadersAndThenStallsIsStoppedAtTheDeadline() {
    val url =
      serve("/stall") { exchange ->
        exchange.sendResponseHeaders(200, 1000)
        exchange.responseBody.write("partial".toByteArray())
        exchange.responseBody.flush()
        release.await(30, TimeUnit.SECONDS)
      }
    val started = System.nanoTime()
    val fetched = TorqAssets.httpRequest(TorqRequest(url, deadlineMs = 400))
    try {
      assertEquals(200, fetched.status)
      assertEquals("partial", String(fetched.next()!!))
      try {
        fetched.next()
        fail("the deadline should have passed")
      } catch (_: TorqTimeoutException) {
        // As wanted.
      }
    } finally {
      fetched.close()
    }
    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 2_000)
  }

  @Test
  fun theBodyOfA400IsRead() {
    val answer = """{"error":"invalid_request"}"""
    var seenBody: String? = null
    var seenType: String? = null
    var seenMethod: String? = null
    val url =
      serve("/v1/launch") { exchange ->
        seenMethod = exchange.requestMethod
        seenType = exchange.requestHeaders.getFirst("Content-Type")
        seenBody = String(exchange.requestBody.readBytes())
        val bytes = answer.toByteArray()
        exchange.sendResponseHeaders(400, bytes.size.toLong())
        exchange.responseBody.write(bytes)
      }
    val fetched =
      TorqAssets.httpRequest(TorqRequest(url, "POST", """{"a":1}""".toByteArray(), "application/json", 10_000))
    try {
      assertEquals(400, fetched.status)
      assertEquals(answer, String(TorqAssets.readCapped(fetched, 1024).body!!))
    } finally {
      fetched.close()
    }
    assertEquals("POST", seenMethod)
    assertEquals("application/json", seenType)
    assertNotNull(seenBody)
    assertEquals("""{"a":1}""", seenBody)
  }
}
