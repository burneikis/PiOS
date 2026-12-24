import XCTest
@testable import PiOSCore

final class MarkdownTableTests: XCTestCase {
    private func parse(_ text: String) -> (table: MarkdownTable, end: Int)? {
        MarkdownTable.parse(text.components(separatedBy: "\n"), at: 0)
    }

    func testEmptyCornerCellAndEndOfTable() throws {
        let parsed = try XCTUnwrap(parse("| | Result |\n|---|---|\n| Mac app | Debug |\n| Tests | `pnpm test` |\n- after"))
        XCTAssertEqual(parsed.table.header, ["", "Result"])
        XCTAssertEqual(parsed.table.rows, [["Mac app", "Debug"], ["Tests", "`pnpm test`"]])
        XCTAssertEqual(parsed.end, 4)
    }

    func testAlignmentsAndNoOuterPipes() throws {
        let table = try XCTUnwrap(parse("a | b | c | d\n--- | :-- | :-: | --:\n1 | 2 | 3 | 4")).table
        XCTAssertEqual(table.alignments, [.left, .left, .center, .right])
        XCTAssertEqual(table.rows, [["1", "2", "3", "4"]])
    }

    func testPipesInCodeAndEscapedPipesStayInTheCell() throws {
        let table = try XCTUnwrap(parse("| a | b |\n|---|---|\n| `x | y` | p \\| q |")).table
        XCTAssertEqual(table.rows, [["`x | y`", "p | q"]])
    }

    func testRowsTakeTheHeadersWidth() throws {
        let table = try XCTUnwrap(parse("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |")).table
        XCTAssertEqual(table.rows, [["1", ""], ["1", "2"]])
    }

    func testNotATableWithoutAMatchingDelimiter() {
        XCTAssertNil(parse("| a | b |"))
        XCTAssertNil(parse("| a | b |\n|---|"))
        XCTAssertNil(parse("| a | b |\n| 1 | 2 |"))
        XCTAssertNil(parse("a or b\n|---|"))
    }
}
