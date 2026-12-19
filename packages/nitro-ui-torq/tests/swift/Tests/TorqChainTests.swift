import XCTest

@testable import TorqChain

/// A stand-in for the store: updates ordered newest first; failing one drops it and the next one loads.
@MainActor
private final class FakeStore {
  private var queue: [String]
  var beginCalls = 0
  var failedIds: [String] = []
  var loaded: String?
  /// As the real store: an uncounted load (R9) fails nothing and runs the embedded bundle.
  var counted = true

  init(_ updates: [String]) { queue = updates }

  func file(_ id: String) -> String { "updates/\(id)/main.hbc" }

  func begin() -> String? {
    beginCalls += 1
    loaded = queue.first
    return loaded.map(file)
  }

  func loadFailed(_ id: String) -> String? {
    guard counted else {
      loaded = nil
      return nil
    }
    failedIds.append(id)
    queue.removeAll { $0 == id }
    loaded = queue.first
    return loaded.map(file)
  }

  func chain() -> TorqLaunchChain {
    TorqLaunchChain(begin: { self.begin() }, loaded: { self.loaded }, failed: { self.loadFailed($0) })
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

  func testAFailureInAnUncountedLoadFailsNothingAndRunsTheEmbeddedBundle() {
    let store = FakeStore(["b", "a"])
    store.counted = false
    let chain = store.chain()
    XCTAssertEqual(chain.resolve(), "updates/b/main.hbc")
    // The store answers nil, so the launch does not fall back to "a": it runs the embedded bundle.
    XCTAssertNil(chain.failure())
    XCTAssertNil(chain.running)
    XCTAssertNil(store.loaded)
    XCTAssertEqual(store.failedIds, [])
    // An error in the embedded bundle never fails an update either.
    XCTAssertNil(chain.failure())
    XCTAssertEqual(store.failedIds, [])
  }

  func testAnUpdateThatFailedUncountedIsStillThereForTheNextLaunch() {
    let store = FakeStore(["b", "a"])
    store.counted = false
    let chain = store.chain()
    _ = chain.resolve()
    _ = chain.failure()
    XCTAssertEqual(chain.resolve(), "updates/b/main.hbc")
    XCTAssertEqual(store.beginCalls, 2)
  }
}
