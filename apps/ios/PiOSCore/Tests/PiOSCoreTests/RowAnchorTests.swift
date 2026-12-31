import XCTest

@testable import PiOSCore

/// The transcript as the scroll view shows it: rows stacked from `above`
/// down, which is the height a lazy stack only guesses at.
final class RowAnchorTests: XCTestCase {
    private struct Chat {
        var anchor = RowAnchor()
        var above = 9000.0
        var offset = 0.0
        var now = 0.0
        let rows: [(id: String, height: Double)] = (0 ..< 12).map { ("r\($0)", $0 % 2 == 0 ? 60 : 150) }
        let gap = 18.0
        let top = 100.0

        func content(_ index: Int) -> Double { rows[..<index].reduce(above) { $0 + $1.height + gap } }
        func screen(_ index: Int) -> Double { content(index) - offset }

        /// One layout pass: every row reports, in order, and a correction moves the offset.
        mutating func pass(holds: Bool = true, without gone: Set<String> = []) {
            now += 1 / 60
            let before = offset
            for (index, row) in rows.enumerated() where !gone.contains(row.id) {
                let spot = RowSpot(screen: content(index) - before, content: content(index), height: row.height)
                if let shift = anchor.report(row.id, spot, top: top, at: now, holds: holds) { offset += shift }
            }
        }

        /// Puts `row` with its top edge this far down the screen.
        mutating func show(_ index: Int, at y: Double) { offset = content(index) - y }
    }

    func testHoldsTheRowsThroughOneShiftAfterAnother() {
        var chat = Chat()
        chat.show(6, at: 70)
        chat.pass()
        // Each further than a screen, so no row is where it was until corrected.
        for shift in [-2207.0, -1470, -980, 412] {
            chat.above += shift
            chat.pass()
            XCTAssertEqual(chat.screen(6), 70, accuracy: 0.01, "after \(shift)")
        }
    }

    func testHoldsTheRowsWhileTheTopIsBetweenTwo() {
        var chat = Chat()
        chat.show(6, at: 90)
        chat.pass()
        // Row 5 ends at 92 and row 6 starts at 110: neither is at the top.
        chat.show(6, at: 110)
        chat.pass()
        chat.above -= 1470
        chat.pass()
        XCTAssertEqual(chat.screen(6), 110, accuracy: 0.01)
    }

    func testTheNextRowTakesOverFromOneThatLeftTheStack() {
        var chat = Chat()
        chat.show(6, at: 70)
        chat.pass()
        chat.show(5, at: 70)
        chat.pass(without: ["r6"])
        chat.pass(without: ["r6"])
        chat.above -= 1470
        chat.pass(without: ["r6"])
        XCTAssertEqual(chat.screen(5), 70, accuracy: 0.01)
    }

    func testAReplyLandingAtTheEndIsNoSpeedToJudgeTheNextScrollBy() {
        var chat = Chat()
        chat.show(6, at: 70)
        chat.pass(holds: false)
        // Kept at the end as replies land, the offset leaps with no scroll.
        chat.show(6, at: 20)
        chat.pass(holds: false)
        chat.show(6, at: 40)
        chat.above -= 60
        chat.offset -= 60
        chat.pass(holds: false)
        chat.above -= 900
        chat.offset -= 5
        chat.pass()
        XCTAssertEqual(chat.screen(6), 45, accuracy: 0.01)
    }

    func testLeavesAloneWhatTheScrollViewFollowed() {
        var chat = Chat()
        chat.show(6, at: 70)
        chat.pass()
        chat.above -= 2207
        chat.offset -= 2207
        chat.pass()
        XCTAssertEqual(chat.screen(6), 70, accuracy: 0.01)
        // And a plain scroll is a scroll.
        chat.offset -= 30
        chat.pass()
        XCTAssertEqual(chat.screen(6), 100, accuracy: 0.01)
    }
}
