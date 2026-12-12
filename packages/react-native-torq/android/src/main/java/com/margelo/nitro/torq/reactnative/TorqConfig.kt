// Generated from packages/torq-native-core/android/TorqConfig.kt. Edit it there.
package com.margelo.nitro.torq

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/** Reads the `<meta-data>` entries `dev.torq.*` from `AndroidManifest.xml`. */
internal object TorqConfigLoader {
  fun load(context: Context): TorqConfig? {
    val appInfo = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
    val meta = appInfo.metaData ?: return null
    // Android parses a numeric android:value as a number, so read every entry as text.
    fun text(key: String): String? = meta.get(key)?.toString()
    val server = text("dev.torq.SERVER") ?: return null
    val appId = text("dev.torq.APP_ID") ?: return null
    val channel = text("dev.torq.CHANNEL") ?: return null
    val keys = (text("dev.torq.PUBLIC_KEYS") ?: "").split(",").map { it.trim() }.filter { it.isNotEmpty() }
    val info = packageInfo(context)
    val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
    // The server's "binary version": versionName/versionCode.
    val version = "${info.versionName ?: ""}/$code"
    // A <meta-data> `true` arrives as a Boolean and a whole number as an Int: `text` turns both into exact text.
    val signed = text("dev.torq.SIGNED_ANSWERS") == "true"
    val minSeq = text("dev.torq.MIN_STATEMENT_SEQ")?.toLongOrNull() ?: 0L
    return TorqConfig(server, appId, channel, "android", version.take(64), keys, signed, minSeq)
  }

  /** `versionCode/lastUpdateTime`. The install time tells a new binary apart when it reuses a version code. */
  fun binaryKey(context: Context): String {
    val info = packageInfo(context)
    val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
    return "$code/${info.lastUpdateTime}"
  }

  private fun packageInfo(context: Context) = context.packageManager.getPackageInfo(context.packageName, 0)
}
