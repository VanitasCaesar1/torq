package com.margelo.nitro.torq

import com.margelo.nitroui.runtime.OTABundleDescriptor
import com.margelo.nitroui.runtime.OTABundleProvider
import java.io.File

/**
 * Hands NitroUI the bundle Torq picked. `NitroActivity` calls it on a cold start and on every reload. The choices are
 * made by [TorqLaunchChain] and the store; this class only turns files into NitroUI's descriptors.
 *
 * `willBootEmbedded` keeps NitroUI's default (nothing). Every path to the embedded bundle has already left `loaded`
 * null: `beginLaunch()` answered null, or `loadFailed` returned null. A staged update is not cleared: it is for the next
 * launch, and a good one must not be lost because the one before it failed.
 *
 * `notifyForegroundLaunch` keeps the default too. Every Android load is counted: `beginLaunch()` runs only when an
 * Activity starts the runtime, so a service started by an FCM message loads no JavaScript and counts nothing.
 *
 * `reportUncaughtError` keeps the default. `TorqProvider` already captures these errors in JavaScript (timers,
 * microtasks, rejections) and reports them through `reportFailure` and `reportEvent`.
 */
internal object TorqBundleProvider : OTABundleProvider {
  private var launch: TorqLaunchChain? = null

  /** Builds the chain once the store exists. Nothing to build when the manifest has no Torq config. */
  @Synchronized
  private fun current(): Pair<TorqStore, TorqLaunchChain>? {
    val store = TorqRuntime.store ?: return null
    val existing = launch ?: TorqLaunchChain(begin = { store.beginLaunch() }, loaded = { store.loaded }, failed = { store.loadFailed(it) })
    launch = existing
    return store to existing
  }

  override fun resolveBundle(embeddedAssetName: String): OTABundleDescriptor? {
    val (store, chain) = current() ?: return null
    val file = chain.resolve() ?: return null
    return descriptor(store.fileFor(file))
  }

  override fun handleLaunchFailure(bundle: OTABundleDescriptor, error: Throwable): OTABundleDescriptor? {
    val (store, chain) = current() ?: return null
    // Only the update this chain started can fail it; anything else is left alone.
    val running = chain.running ?: return null
    if (bundle.filePath != store.fileFor(running).path) return null
    val file = chain.failure() ?: return null
    return descriptor(store.fileFor(file))
  }

  // The sourceURL is what the bundle's stack frames name, as in the embedded bundle's.
  private fun descriptor(file: File) = OTABundleDescriptor(filePath = file.path, sourceURL = "app:///main.hbc", isOTA = true)
}
