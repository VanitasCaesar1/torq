import Foundation
import NitroUIRuntime

/// Hands NitroUI the bundle Torq picked. NitroUI calls it on a cold launch and on every `reloadRuntime()`. The choices
/// are made by `TorqLaunchChain` and the store; this class only turns files into NitroUI's descriptors.
@MainActor
public final class TorqBundleProvider: OTABundleProvider {
  public static let shared = TorqBundleProvider()

  private lazy var chain: TorqLaunchChain? = TorqRuntime.store.map { store in
    TorqLaunchChain(begin: { store.beginLaunch() }, loaded: { store.loaded }, failed: { store.loadFailed($0) })
  }

  public func resolveBundle(embeddedFileURL: URL) -> OTABundleDescriptor? {
    guard let store = TorqRuntime.store, let file = chain?.resolve() else { return nil }
    return descriptor(file, in: store)
  }

  public func handleLaunchFailure(bundle: OTABundleDescriptor, error: any Error) -> OTABundleDescriptor? {
    // Only the update this chain started can fail it; anything else is left alone.
    guard let store = TorqRuntime.store, let running = chain?.running, bundle.fileURL == store.fileURL(forRelative: running),
      let file = chain?.failure()
    else { return nil }
    return descriptor(file, in: store)
  }

  // `willBootEmbedded` keeps NitroUI's default (nothing). Every path to the embedded bundle has already left `loaded` nil:
  // `beginLaunch()` answered nil, or `loadFailed` returned nil. A staged update is not cleared: it is for the next
  // launch, and a good one must not be lost because the one before it failed.

  // `notifyForegroundLaunch` keeps NitroUI's default (nothing). Torq counts an attempt when `beginLaunch()` runs, as
  // before. A later change can count it here instead, with `beginLaunch(counted: false)` and `countLaunch()`.

  // `reportUncaughtError` keeps NitroUI's default (nothing). `TorqProvider` already captures these errors in
  // JavaScript (timers, microtasks, rejections) and reports them through `reportFailure` and `reportEvent`.

  private func descriptor(_ file: String, in store: TorqStore) -> OTABundleDescriptor {
    let fileURL = store.fileURL(forRelative: file)
    // The sourceURL is what the bundle's stack frames name, as in the embedded bundle's.
    let sourceURL = URL(string: "app:///main.hbc") ?? fileURL
    return OTABundleDescriptor(fileURL: fileURL, sourceURL: sourceURL, isOTA: true)
  }
}

/// Call from `AppDelegate` before `super.application(_:didFinishLaunchingWithOptions:)`. Release builds only.
@MainActor
public func registerTorqLoader() {
  #if !DEBUG
  if NitroUIAppDelegate.otaBundleProvider == nil { NitroUIAppDelegate.otaBundleProvider = TorqBundleProvider.shared }
  #endif
}
