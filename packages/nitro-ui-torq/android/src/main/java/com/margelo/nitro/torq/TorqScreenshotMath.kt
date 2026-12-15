// Generated from packages/torq-native-core/android/TorqScreenshotMath.kt. Edit it there.
package com.margelo.nitro.torq

import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** How a screenshot is sized and encoded. No Android classes, so the JVM tests compile it; `TorqScreenshot` has the rest. */
internal object TorqScreenshotMath {
  /** A screenshot's bytes stay under this. The server takes 1.5 MiB (1,572,864), which is more. */
  const val MAX_BYTES = 1_500_000
  /** The sizes tried after the first: each is this share of the one before it. */
  const val SHRINK_STEPS = 4
  const val SHRINK_FACTOR = 0.75
  /** JPEG qualities tried at one size, as shares of the one asked for, and never below the floor. */
  val QUALITY_STEPS = listOf(1.0, 0.8, 0.6, 0.45)
  const val QUALITY_FLOOR = 0.3

  /**
   * The size that fits [maxEdge] on its long edge, with the aspect ratio kept and no side under 1 px. A picture that
   * already fits keeps its size: nothing is scaled up.
   */
  fun fitted(width: Int, height: Int, maxEdge: Int): Pair<Int, Int> {
    val w = max(width, 1)
    val h = max(height, 1)
    val longEdge = max(w, h)
    if (maxEdge < 1 || longEdge <= maxEdge) return Pair(w, h)
    val scale = maxEdge.toDouble() / longEdge
    return Pair(max((w * scale).roundToInt(), 1), max((h * scale).roundToInt(), 1))
  }

  /**
   * The JPEG of a picture of [width] x [height], at most [maxEdge] px on its long edge and at most [maxBytes].
   * [render] draws the picture at a size; [jpeg] encodes it at a quality. It tries the asked quality, lower ones, and
   * then smaller sizes. Null when nothing fits or a step fails.
   */
  fun <Picture> encode(
    width: Int,
    height: Int,
    maxEdge: Int,
    quality: Double,
    maxBytes: Int = MAX_BYTES,
    render: (Int, Int) -> Picture?,
    jpeg: (Picture, Double) -> ByteArray?,
  ): ByteArray? {
    var size = fitted(width, height, maxEdge)
    val start = min(max(quality, QUALITY_FLOOR), 1.0)
    for (step in 0..SHRINK_STEPS) {
      if (step > 0) size = Pair(max((size.first * SHRINK_FACTOR).roundToInt(), 1), max((size.second * SHRINK_FACTOR).roundToInt(), 1))
      val picture = render(size.first, size.second) ?: return null
      val tried = mutableListOf<Double>()
      for (share in QUALITY_STEPS) {
        val level = max(start * share, QUALITY_FLOOR)
        if (level in tried) continue
        tried.add(level)
        val data = jpeg(picture, level) ?: return null
        if (data.size <= maxBytes) return data
      }
    }
    return null
  }
}
