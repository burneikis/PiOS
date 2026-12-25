import XCTest
@testable import PiOSCore

/// The same cases as the protocol package's status-line tests, so the two
/// apps draw the same line.
final class StatusLineTests: XCTestCase {
    private let now = ISO8601DateFormatter().date(from: "2026-12-25T10:00:00Z")!

    private func at(_ minutes: Int) -> String {
        ISO8601DateFormatter().string(from: now.addingTimeInterval(Double(minutes) * 60))
    }

    private func usage(session: Double = 63.4, sessionReset: Int = 136) throws -> UsageReport {
        let text = """
        {"windows":[
          {"key":"session","label":"Current session (5h)","percent":\(session),"resetsAt":"\(at(sessionReset))"},
          {"key":"weekly_all","label":"This week, all models","percent":73,"resetsAt":"\(at(2 * 1440 + 600))"}
        ],"spend":null,"fetchedAt":0}
        """
        return try JSONDecoder().decode(UsageReport.self, from: Data(text.utf8))
    }

    private let stats = SessionStats(json: [
        "cost": .number(0.229),
        "tokens": .object(["total": .number(12345)]),
        "contextUsage": .object(["tokens": .number(27000), "contextWindow": .number(1_000_000), "percent": .number(2.7)]),
    ])

    func testDefaultLineReadsLikePiStatus() throws {
        let parts = statusLineParts(StatusLineItem.defaults, stats: stats, usage: try usage(), now: now)
        XCTAssertEqual(parts.map(\.text), ["$0.229", "2.7%/1.0M", "5h:63% ↺2h16m 7d:73% ↺2d10h"])
        XCTAssertEqual(parts.last?.tone, .warn)
    }

    func testOnlyPickedPartsShow() throws {
        XCTAssertEqual(statusLineParts([.tokens, .weekly], stats: stats, usage: try usage(), now: now).map(\.text), ["12k tok", "7d:73%"])
        XCTAssertTrue(statusLineParts(StatusLineItem.defaults, stats: nil, usage: nil, now: now).isEmpty)
    }

    func testRestartedWindowAndLimits() throws {
        XCTAssertEqual(statusLineParts([.session, .sessionReset], stats: nil, usage: try usage(sessionReset: -5), now: now).map(\.text), ["5h:0%"])
        XCTAssertEqual(statusLineParts([.session], stats: nil, usage: try usage(session: 85), now: now).first?.tone, .danger)
    }

    func testItemsAreNormalised() {
        XCTAssertEqual(StatusLineItem.normalised(["weekly", "cost", "nope"]), [.cost, .weekly])
    }
}
