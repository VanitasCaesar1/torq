import Foundation
import Network
import XCTest

@testable import TorqCore

// The real `TorqAssets.httpRequest` against a local server (hardening-0.5.md, change 1b). The vector tests use a fake
// `fetchRequest`; only a real connection shows what `URLSession` does with gzip, and what a silent or stalled server
// does to the deadline.

/// A loopback HTTP server on an `NWListener`. `respond` gets each connection and the request it sent (head and body).
private final class LocalServer {
  private let listener: NWListener
  private let queue = DispatchQueue(label: "torq.local-server")
  private let lock = NSLock()
  private var connections: [NWConnection] = []
  private var seen: [Data] = []
  private(set) var port: UInt16 = 0

  init(respond: @escaping (NWConnection, Data) -> Void) throws {
    listener = try NWListener(using: .tcp, on: .any)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { state in if case .ready = state { ready.signal() } }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { return }
      self.lock.lock()
      self.connections.append(connection)
      self.lock.unlock()
      connection.start(queue: self.queue)
      self.read(connection, buffered: Data(), respond)
    }
    listener.start(queue: queue)
    guard ready.wait(timeout: .now() + 5) == .success, let port = listener.port?.rawValue else {
      throw URLError(.cannotConnectToHost)
    }
    self.port = port
  }

  var requests: [Data] {
    lock.lock()
    defer { lock.unlock() }
    return seen
  }

  func url(_ path: String) -> URL { URL(string: "http://127.0.0.1:\(port)\(path)")! }

  func stop() {
    listener.cancel()
    lock.lock()
    let open = connections
    lock.unlock()
    for connection in open { connection.cancel() }
  }

  /// Reads until the head and `Content-Length` bytes of body have arrived.
  private func read(_ connection: NWConnection, buffered: Data, _ respond: @escaping (NWConnection, Data) -> Void) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, complete, error in
      guard let self else { return }
      var buffer = buffered
      if let data { buffer.append(data) }
      if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
        let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).lowercased()
        let length =
          head.components(separatedBy: "\r\n").compactMap { line -> Int? in
            line.hasPrefix("content-length:") ? Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) : nil
          }.first ?? 0
        if buffer.count - end.upperBound >= length {
          self.lock.lock()
          self.seen.append(buffer)
          self.lock.unlock()
          respond(connection, buffer)
          return
        }
      }
      if complete || error != nil { return }
      self.read(connection, buffered: buffer, respond)
    }
  }
}

private func send(_ connection: NWConnection, _ text: String, body: Data = Data(), close: Bool = false) {
  connection.send(content: Data(text.utf8) + body, isComplete: close, completion: .contentProcessed { _ in })
}

/// `gzip` of `count` zero bytes, made by the system's own tool.
private func gzipOfZeros(_ count: Int) throws -> Data {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
  process.arguments = ["-c"]
  let input = Pipe()
  let output = Pipe()
  process.standardInput = input
  process.standardOutput = output
  try process.run()
  let writer = Thread {
    try? input.fileHandleForWriting.write(contentsOf: Data(count: count))
    try? input.fileHandleForWriting.close()
  }
  writer.start()
  let compressed = try output.fileHandleForReading.readToEnd() ?? Data()
  process.waitUntilExit()
  return compressed
}

final class FetchRequestTests: XCTestCase {
  func testGzipBodyThatInflatesPastTheCapIsStoppedAtTheCapInDecodedBytes() throws {
    let inflated = 8 * 1024 * 1024
    let packed = try gzipOfZeros(inflated)
    XCTAssertLessThan(packed.count, 64 * 1024, "the probe is small on the wire")
    let server = try LocalServer { connection, _ in
      send(
        connection,
        "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: \(packed.count)\r\nConnection: close\r\n\r\n",
        body: packed, close: true)
    }
    defer { server.stop() }
    let fetched = try TorqAssets.httpRequest(TorqRequest(url: server.url("/bomb"), deadlineMs: 10_000))
    defer { fetched.close() }
    XCTAssertEqual(fetched.status, 200)
    XCTAssertEqual(try TorqAssets.readCapped(fetched, maxBytes: TorqAssets.maxLaunchBytes), .tooLarge)
  }

  func testGzipBodyUnderTheCapIsReadDecoded() throws {
    let packed = try gzipOfZeros(1000)
    let server = try LocalServer { connection, _ in
      send(
        connection,
        "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: \(packed.count)\r\nConnection: close\r\n\r\n",
        body: packed, close: true)
    }
    defer { server.stop() }
    let fetched = try TorqAssets.httpRequest(TorqRequest(url: server.url("/small"), deadlineMs: 10_000))
    defer { fetched.close() }
    XCTAssertEqual(try TorqAssets.readCapped(fetched, maxBytes: TorqAssets.maxLaunchBytes), .body(Data(count: 1000)))
  }

  func testAServerThatSendsNothingIsStoppedAtTheDeadline() throws {
    let server = try LocalServer { _, _ in }
    defer { server.stop() }
    let started = Date()
    XCTAssertThrowsError(try TorqAssets.httpRequest(TorqRequest(url: server.url("/silent"), deadlineMs: 400))) {
      XCTAssertEqual($0 as? TorqFetchError, .timeout)
    }
    XCTAssertLessThan(Date().timeIntervalSince(started), 5)
  }

  func testAServerThatSendsHeadersAndThenStallsIsStoppedAtTheDeadline() throws {
    let server = try LocalServer { connection, _ in
      send(connection, "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n", body: Data(repeating: 0x78, count: 16 * 1024))
    }
    defer { server.stop() }
    let started = Date()
    let fetched = try TorqAssets.httpRequest(TorqRequest(url: server.url("/stall"), deadlineMs: 400))
    defer { fetched.close() }
    XCTAssertEqual(fetched.status, 200)
    // What arrived before the deadline may be handed out first; the read that has nothing left throws the timeout.
    XCTAssertThrowsError(
      try {
        while try fetched.next() != nil {}
      }()
    ) { XCTAssertEqual($0 as? TorqFetchError, .timeout) }
    XCTAssertLessThan(Date().timeIntervalSince(started), 5)
  }

  func testTheBodyOfA400IsRead() throws {
    let answer = #"{"error":"invalid_request"}"#
    let server = try LocalServer { connection, _ in
      send(
        connection,
        "HTTP/1.1 400 Bad Request\r\nContent-Length: \(answer.utf8.count)\r\nConnection: close\r\n\r\n\(answer)", close: true)
    }
    defer { server.stop() }
    let fetched = try TorqAssets.httpRequest(
      TorqRequest(
        url: server.url("/v1/launch"), method: "POST", body: Data(#"{"a":1}"#.utf8), contentType: "application/json",
        deadlineMs: 10_000))
    defer { fetched.close() }
    XCTAssertEqual(fetched.status, 400)
    XCTAssertEqual(try TorqAssets.readCapped(fetched, maxBytes: 1024), .body(Data(answer.utf8)))
    let request = String(decoding: try XCTUnwrap(server.requests.first), as: UTF8.self)
    XCTAssertTrue(request.hasPrefix("POST /v1/launch HTTP/1.1"))
    XCTAssertTrue(request.lowercased().contains("content-type: application/json"))
    XCTAssertTrue(request.hasSuffix(#"{"a":1}"#))
  }
}
