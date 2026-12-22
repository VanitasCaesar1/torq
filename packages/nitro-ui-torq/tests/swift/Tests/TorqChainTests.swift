import XCTest

@testable import TorqChain

/// A stand-in for the store: updates ordered newest first; failing one drops it and the next one loads.
@MainActor
private final class FakeStore {
  private var queue: [String]
  var beginCalls = 0
  var failedIds: [String] = []
  var loaded: String?
  var ignoredIds: [String] = []
  var clock: TimeInterval = 100

  init(_ updates: [String]) { queue = updates }

  func file(_ id: String) -> String { "updates/\(id)/main.hbc" }

  func begin() -> String? {
    beginCalls += 1
    loaded = queue.first
    return loaded.map(file)
  }

  func loadFailed(_ id: String) -> String? {
    failedIds.append(id)
    queue.removeAll { $0 == id }
    loaded = queue.first
    return loaded.map(file)
  }

  func chain() -> TorqLaunchChain {
    TorqLaunchChain(
      begin: { self.begin() }, loaded: { self.loaded }, failed: { self.loadFailed($0) },
      ignored: { self.ignoredIds.append($0); self.loaded = nil }, now: { self.clock })
  }
}

@MainActor
final class TorqChainTests: XCTestCase {
  func testAnUpdateRunsWhenTheStorePicksOne() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    XCTAssertEqual(chain.resolve(), "updates/b/main.hbc")
    XCTAssertEqual(chain.running, "updates/b/main.hbc")
    XCTAssertEqual(store.failedIds, [])
  }

  func testNoUpdateRunsTheEmbeddedBundleAndNothingCanFail() {
    let store = FakeStore([])
    let chain = store.chain()
    XCTAssertNil(chain.resolve())
    XCTAssertNil(chain.running)
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, [])
  }

  func testAFailureFailsTheLoadedUpdateAndRunsTheNextOne() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
    XCTAssertEqual(chain.running, "updates/a/main.hbc")
  }

  func testAFailureWithNothingBehindItRunsTheEmbeddedBundle() {
    let store = FakeStore(["b"])
    let chain = store.chain()
    _ = chain.resolve()
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["b"])
    XCTAssertNil(chain.running)
  }

  func testTheSecondFailureIsRecordedAndFallsBackToTheEmbeddedBundleEvenWithAThirdUpdate() {
    let store = FakeStore(["c", "b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    XCTAssertEqual(chain.failure(), "updates/b/main.hbc")
    // The store would offer "a", but a launch falls back once.
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["c", "b"])
    XCTAssertNil(chain.running)
  }

  func testAFailureAfterTheChainEndedFailsNothingMore() {
    let store = FakeStore(["b"])
    let chain = store.chain()
    _ = chain.resolve()
    _ = chain.failure()
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["b"])
  }

  func testANewLaunchStartsOverWithItsOwnFallback() {
    let store = FakeStore(["c", "b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    _ = chain.failure()
    _ = chain.failure()
    // A reload: the store picks again (here the one left after the two failures) and may fall back once more.
    XCTAssertEqual(chain.resolve(), "updates/a/main.hbc")
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["c", "b", "a"])
    XCTAssertEqual(store.beginCalls, 2)
  }

  func testAnUpdateTheStoreGivesNoIdForCannotFail() {
    // A store that answers a file but says nothing is loaded: there is nothing to record.
    let chain = TorqLaunchChain(begin: { "updates/x/main.hbc" }, loaded: { nil }, failed: { _ in XCTFail("unexpected"); return nil })
    _ = chain.resolve()
    XCTAssertNil(chain.failure())
  }

  func testAFailureInsideTheHealthWindowFailsTheUpdate() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += TorqLaunchChain.healthWindow - 0.1
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
    XCTAssertEqual(store.ignoredIds, [])
  }

  func testAFailureFromALaterSceneAfterTheWindowFailsNothing() {
    // A second iPad window, or a scene the system discarded, mounts long after the update was confirmed.
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += TorqLaunchChain.healthWindow
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, [])
    XCTAssertEqual(store.ignoredIds, ["b"])
    XCTAssertNil(chain.running)
    // The embedded bundle runs now: a second error from another scene changes nothing.
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.ignoredIds, ["b"])
  }

  func testAMountFailureBeforeAnyForegroundActivationFailsTheUpdateHoweverLate() {
    // A background launch (a silent push): the runtime starts, and the user opens the app minutes later.
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    store.clock += 600
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
    XCTAssertEqual(store.ignoredIds, [])
  }

  func testAFallbackGetsItsOwnWindow() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += TorqLaunchChain.healthWindow - 0.1
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    // The fallback's runtime has not been foreground active yet, so its failure is its own.
    store.clock += 60
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["b", "a"])
    XCTAssertEqual(store.ignoredIds, [])
  }

  func testAReloadStartsANewWindow() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += 60
    _ = chain.resolve()
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
    XCTAssertEqual(store.ignoredIds, [])
  }

  func testAPrewarmedProcessStartsTheWindowFromTheSceneObserver() {
    // Prewarm: NitroUI sends no `notifyForegroundLaunch`, ever. The provider's scene observer calls `foreground()`
    // when the user opens the app, and a failure hours later is a later scene's, not the update's.
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    store.clock += 3600
    chain.foreground()
    store.clock += 3 * 3600
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, [])
    XCTAssertEqual(store.ignoredIds, ["b"])
    XCTAssertNil(chain.running)
  }

  func testTheFirstForegroundSignalStartsTheWindow() {
    // NitroUI's signal and the observer both arrive: the second one must not move the start.
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += 4
    chain.foreground()
    store.clock += 1
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.ignoredIds, ["b"])
  }

  func testAConfirmedUpdateIgnoresALaterFailureInsideTheWindow() {
    // The device slept: the uptime clock stood still, so only the confirmation can tell the update ran fine.
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    store.clock += 1
    chain.confirmed("b")
    store.clock += 1
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, [])
    XCTAssertEqual(store.ignoredIds, ["b"])
  }

  func testAConfirmationForAnotherIdChangesNothing() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    chain.confirmed("a")
    chain.confirmed(nil)
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
  }

  func testAFallbackIsNotConfirmedByTheFailedUpdatesConfirmation() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.foreground()
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, ["b", "a"])
  }

  func testAReloadForgetsTheConfirmation() {
    let store = FakeStore(["b", "a"])
    let chain = store.chain()
    _ = chain.resolve()
    chain.confirmed("b")
    _ = chain.resolve()
    XCTAssertEqual(chain.failure(), "updates/a/main.hbc")
    XCTAssertEqual(store.failedIds, ["b"])
  }
}
