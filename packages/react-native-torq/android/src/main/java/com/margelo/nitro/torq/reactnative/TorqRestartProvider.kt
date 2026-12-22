package com.margelo.nitro.torq.reactnative

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.util.Log
import android.webkit.WebView

/**
 * Gives WebView a folder of its own in the restart's process (`:torq_restart`). That process and the restarted app run
 * at the same time for a moment, and Android stops a process that opens WebView on a folder another one holds. An app
 * that uses WebView in `Application.onCreate` would do so in both. It stores nothing and answers no query.
 */
class TorqRestartProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    try {
      if (Build.VERSION.SDK_INT >= 28) WebView.setDataDirectorySuffix("torq_restart")
    } catch (error: Throwable) {
      Log.w("Torq", "WebView keeps its folder in the restart process: ${error.message}")
    }
    context?.let {
      if (java.io.File(it.filesDir, "spike-webview").exists()) android.webkit.WebView(it).loadData("a", "text/plain", null)
    }
    return true
  }

  override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}
