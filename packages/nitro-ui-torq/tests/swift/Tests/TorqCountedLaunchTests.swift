import XCTest

@testable import TorqChain

/// A stand-in for the store's counting: `countLaunch()` answers true only for the call that made the load counted.
@MainActor
private final class FakeCounting {
  var counted = false
  var counts = 0
  var lines: [String] = []

  /// What `beginLaunch(counted: false)` does.
  func begin() { counted = false }

  func countLaunch() -> Bool {
    counts += 1
    if counted { return false }
    counted = true
    return true
  }

  func launch() -> TorqCountedLaunch {
    TorqCountedLaunch(countLaunch: { self.countLaunch() }, isCounted: { self.counted }, log: { self.lines.append($0) })
  }
}

@MainActor
final class TorqCountedLaunchTests: XCTestCase {
  func testALoadThatShowsNoScreenIsNeverCounted() {
    let store = FakeCounting()
    let launch = store.launch()
    var called = 0
    store.begin()
    launch.began()
    launch.setCallback { called += 1 }
    // A silent push starts the app: no foreground call ever comes.
    XCTAssertFalse(store.counted)
    XCTAssertEqual(called, 0)
    XCTAssertEqual(store.lines, ["torq: load counted=false"])
  }

  func testTheForegroundCountsTheLoadOnceAndRunsTheCallbackOnce() {
    let store = FakeCounting()
    let launch = store.launch()
    var called = 0
    store.begin()
    launch.began()
    launch.setCallback { called += 1 }
    launch.foreground()
    launch.foreground()
    XCTAssertTrue(store.counted)
    XCTAssertEqual(store.counts, 2)
    XCTAssertEqual(called, 1)
    XCTAssertEqual(store.lines, ["torq: load counted=false", "torq: load counted=true reason=foreground"])
  }

  func testACallbackRegisteredAfterTheLoadWasCountedRunsAtOnce() {
    let store = FakeCounting()
    let launch = store.launch()
    store.begin()
    launch.began()
    launch.foreground()
    var called = 0
    launch.setCallback { called += 1 }
    XCTAssertEqual(called, 1)
  }

  func testACallbackRegisteredBeforeTheLoadIsCountedWaits() {
    let store = FakeCounting()
    let launch = store.launch()
    store.begin()
    launch.began()
    var called = 0
    launch.setCallback { called += 1 }
    XCTAssertEqual(called, 0)
    launch.foreground()
    XCTAssertEqual(called, 1)
  }

  func testANewCallbackReplacesTheOldOne() {
    let store = FakeCounting()
    let launch = store.launch()
    store.begin()
    launch.began()
    var first = 0
    var second = 0
    launch.setCallback { first += 1 }
    launch.setCallback { second += 1 }
    launch.foreground()
    XCTAssertEqual(first, 0)
    XCTAssertEqual(second, 1)
  }

  func testAReloadCountsAgainAndDropsTheOldRuntimesCallback() {
    let store = FakeCounting()
    let launch = store.launch()
    var old = 0
    store.begin()
    launch.began()
    launch.setCallback { old += 1 }
    launch.foreground()
    XCTAssertEqual(old, 1)
    // `reloadRuntime()`: a new load begins uncounted, and the old runtime's callback is gone.
    store.begin()
    launch.began()
    launch.foreground()
    XCTAssertEqual(old, 1)
    XCTAssertTrue(store.counted)
    XCTAssertEqual(
      store.lines,
      [
        "torq: load counted=false", "torq: load counted=true reason=foreground", "torq: load counted=false",
        "torq: load counted=true reason=foreground",
      ])
  }
}
