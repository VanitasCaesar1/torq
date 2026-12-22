package com.margelo.nitro.torq.reactnative

import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri

/**
 * Registers the launch gate before `Application.onCreate`. Android creates a process's content providers first, so the
 * gate sees every activity of the process, `MainActivity` included. Doing it in `Torq.jsBundleFile` would be too late.
 * It stores nothing and answers no query. Apps should not remove it (the docs say so): without it every load counts.
 */
class TorqInitProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    (context?.applicationContext as? Application)?.let { TorqLaunchGate.register(it) }
    // Creates the notification channels and links the shared notification code at process start, so a push that
    // starts the app in the background finds both.
    context?.let { TorqNotificationsHost.link(it) }
    return true
  }

  override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}
