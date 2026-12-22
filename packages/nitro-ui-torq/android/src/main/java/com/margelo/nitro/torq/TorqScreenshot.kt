package com.margelo.nitro.torq

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.view.PixelCopy
import android.view.WindowManager
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt
import org.json.JSONObject

/** The Android side of feedback: a screenshot of the activity's window, and a few device fields. */
internal object TorqScreen {
  private var current: WeakReference<Activity>? = null

  /** `TorqInitializer` says which activity is in front. The reference is weak, so a screenshot never keeps one alive. */
  fun resumed(activity: Activity) {
    current = WeakReference(activity)
  }

  fun paused(activity: Activity) {
    if (current?.get() === activity) current = null
  }

  /**
   * Draws the activity's window, scaled to at most [maxEdge] px on its long edge, and writes a JPEG under 1.5 MB to
   * [file]. Returns the path, or an empty string when no activity is in front, the window is secure (`FLAG_SECURE`:
   * the app asked for it not to be captured), or the picture cannot be made small enough. Runs on the main thread, and
   * waits for the window copy for at most 2 seconds.
   */
  fun capture(maxEdge: Int, quality: Double, file: File): String {
    val window = current?.get()?.window ?: return ""
    if (window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0) return ""
    val view = window.decorView
    if (view.width <= 0 || view.height <= 0) return ""
    val made = mutableListOf<Bitmap>()
    try {
      val data =
        TorqScreenshotMath.encode(
          view.width, view.height, maxEdge, quality,
          render = { width, height ->
            try {
              Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { bitmap ->
                made.add(bitmap)
                if (!copyWindow(window, bitmap)) drawView(view, bitmap)
              }
            } catch (_: Exception) {
              null
            }
          },
          jpeg = { bitmap, level ->
            val out = ByteArrayOutputStream()
            if (bitmap.compress(Bitmap.CompressFormat.JPEG, (level * 100).roundToInt().coerceIn(1, 100), out)) out.toByteArray() else null
          },
        ) ?: return ""
      file.parentFile?.mkdirs()
      val temp = File(file.parentFile, file.name + ".tmp")
      temp.writeBytes(data)
      Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
      return file.path
    } catch (_: IOException) {
      return ""
    } finally {
      made.forEach { it.recycle() }
    }
  }

  /** `PixelCopy` reads what the window really shows, and scales it to the bitmap's size. API 26 and later. */
  private fun copyWindow(window: android.view.Window, bitmap: Bitmap): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    // The callback must not run on the main thread, which is waiting for it.
    val thread = HandlerThread("torq-screenshot").also { it.start() }
    try {
      val done = CountDownLatch(1)
      var result = PixelCopy.ERROR_UNKNOWN
      PixelCopy.request(window, bitmap, { code ->
        result = code
        done.countDown()
      }, Handler(thread.looper))
      return done.await(2, TimeUnit.SECONDS) && result == PixelCopy.SUCCESS
    } catch (_: Exception) {
      return false
    } finally {
      thread.quitSafely()
    }
  }

  /** The fallback: the view draws itself, which leaves out surfaces such as video. */
  private fun drawView(view: android.view.View, bitmap: Bitmap) {
    val canvas = Canvas(bitmap)
    canvas.scale(bitmap.width / view.width.toFloat(), bitmap.height / view.height.toFloat())
    view.draw(canvas)
  }

  /** `{ os, model, locale }`: "Android 15", the maker and model ("Google Pixel 9"), and the language tag ("en-US"). */
  fun deviceInfoJson(): String {
    val model = if (Build.MODEL.startsWith(Build.MANUFACTURER, ignoreCase = true)) Build.MODEL else "${Build.MANUFACTURER} ${Build.MODEL}"
    return JSONObject()
      .put("os", "Android ${Build.VERSION.RELEASE}")
      .put("model", model.trim())
      .put("locale", Locale.getDefault().toLanguageTag())
      .toString()
  }
}
