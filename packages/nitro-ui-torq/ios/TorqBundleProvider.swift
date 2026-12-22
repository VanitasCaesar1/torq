import Foundation
import NitroUIRuntime
import UIKit

/// Hands NitroUI the bundle Torq picked. NitroUI calls it on a cold launch and on every `reloadRuntime()`. The choices
/// are made by `TorqLaunchChain` and the store; this class only turns files into NitroUI's descriptors.
@MainActor
public final class TorqBundleProvider: OTABundleProvider {
  public static let shared = TorqBundleProvider()

  private lazy var chain: TorqLaunchChain? = TorqRuntime.store.map { store in
    TorqLaunchChain(
      begin: { store.beginLaunch() }, loaded: { store.loaded }, failed: { store.loadFailed($0) },
      ignored: { store.loadIgnored($0) })
  }

  private init() {
    // NitroUI sends `notifyForegroundLaunch` only when its process is not prewarmed (`ActivePrewarm` stays set for the
    // life of a prewarmed process, after the user opens the app too). A scene that becomes foreground active starts the
    // health window as well; the first of the two signals wins. The notification arrives on the main queue.
    NotificationCenter.default.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { note in
      MainActor.assumeIsolated {
        // Only a window scene, as NitroUI's own signal: a CarPlay scene shows no NitroUI screen.
        if let scene = note.object as? UIWindowScene, scene.activationState == .foregroundActive {
          TorqBundleProvider.shared.chain?.foreground()
        }
      }
    }
  }

  public func resolveBundle(embeddedFileURL: URL) -> OTABundleDescriptor? {
    guard let store = TorqRuntime.store, let file = chain?.resolve() else { return nil }
    checkForegroundScenes()
    return descriptor(file, in: store)
  }

  /// A runtime that starts while a scene is already foreground active (a reload, a fallback after a mount failure) gets
  /// no `didActivateNotification`. Once NitroUI has mounted it, look at the scenes once.
  private func checkForegroundScenes() {
    DispatchQueue.main.async {
      MainActor.assumeIsolated {
        let active = UIApplication.shared.connectedScenes.contains {
          $0 is UIWindowScene && $0.activationState == .foregroundActive
        }
        if active { TorqBundleProvider.shared.chain?.foreground() }
      }
    }
  }

  // JavaScript confirmed the update through the store (`markHealthy`). A failure from a later scene fails nothing now.
  func updateConfirmed(_ ranUpdateId: String?) {
    chain?.confirmed(ranUpdateId)
  }

  // NitroUI also calls this when a scene connects later and its mount throws (a second iPad window, a scene the system
  // discarded). More than 5 seconds after the foreground activation, or after the update was confirmed,
  // `TorqLaunchChain` fails nothing, reports a
  // `js_error` and answers nil, so NitroUI runs the embedded bundle in every scene for the rest of the process. A
  // confirmed update loads again at the next launch; one that never finished its health window is failed then.
  public func handleLaunchFailure(bundle: OTABundleDescriptor, error: any Error) -> OTABundleDescriptor? {
    // Only the update this chain started can fail it; anything else is left alone.
    guard let store = TorqRuntime.store, let running = chain?.running, bundle.fileURL == store.fileURL(forRelative: running),
      let file = chain?.failure()
    else { return nil }
    checkForegroundScenes()
    return descriptor(file, in: store)
  }

  // NitroUI calls this once per runtime boot, when a scene is foreground active (never for a background launch, and not
  // in a prewarmed process). The update's 5-second health window runs from here, or from the first scene that becomes
  // foreground active, whichever is first.
  public func notifyForegroundLaunch(bundle: OTABundleDescriptor) {
    guard let store = TorqRuntime.store, let running = chain?.running, bundle.fileURL == store.fileURL(forRelative: running)
    else { return }
    chain?.foreground()
  }

  // `willBootEmbedded` keeps NitroUI's default (nothing). Every path to the embedded bundle has already left `loaded` nil:
  // `beginLaunch()` answered nil, or `loadFailed` returned nil. A staged update is not cleared: it is for the next
  // launch, and a good one must not be lost because the one before it failed.

  // Torq counts an attempt when `beginLaunch()` runs, as before, not at the foreground activation. A later change can
  // count it in `notifyForegroundLaunch` instead, with `beginLaunch(counted: false)` and `countLaunch()`.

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
