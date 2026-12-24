import XCTest
@testable import PiOSCore

final class GitTreeTests: XCTestCase {
    private func f(_ path: String, from: String? = nil, untracked: Bool? = nil) -> GitFile {
        GitFile(path: path, index: ".", work: "M", from: from, untracked: untracked, unmerged: nil)
    }

    private func shape(_ rows: [GitTreeRow]) -> [String] {
        rows.map { row in
            let pad = String(repeating: "  ", count: row.depth)
            switch row {
            case let .folder(_, label, _, count, _): return "\(pad)\(label)/ (\(count))"
            case let .file(_, label, _): return "\(pad)\(label)"
            }
        }
    }

    func testFilesSitIndentedUnderTheirFoldersFoldersFirst() {
        let rows = GitTree.rows([
            f("README.md"),
            f("packages/harness/index.ts"),
            f("packages/harness/test/ask-user.test.ts"),
            f("packages/protocol/src/questions.ts", untracked: true),
            f("plan.md"),
        ])
        XCTAssertEqual(shape(rows), [
            "packages/ (3)",
            "  harness/ (2)",
            "    test/ (1)",
            "      ask-user.test.ts",
            "    index.ts",
            "  protocol/src/ (1)",
            "    questions.ts",
            "README.md",
            "plan.md",
        ])
    }

    func testAFolderHoldingOnlyOneFolderSharesItsRow() {
        let rows = GitTree.rows([f("apps/web/src/components/card.tsx"), f("apps/web/src/styles.css")])
        XCTAssertEqual(shape(rows), ["apps/web/src/ (2)", "  components/ (1)", "    card.tsx", "  styles.css"])
        XCTAssertEqual(rows[1].id, "d:apps/web/src/components")
    }

    func testAClosedFolderKeepsItsRowButHidesWhatIsInside() {
        let files = [f("a/one.ts"), f("a/b/two.ts"), f("c.ts")]
        XCTAssertEqual(shape(GitTree.rows(files, closed: ["a"])), ["a/ (2)", "c.ts"])
        guard case let .folder(_, _, _, _, open) = GitTree.rows(files, closed: ["a"])[0] else { return XCTFail("not a folder") }
        XCTAssertFalse(open)
        XCTAssertEqual(shape(GitTree.rows(files)), ["a/ (2)", "  b/ (1)", "    two.ts", "  one.ts", "c.ts"])
    }

    func testARenameIsPlacedByItsNewPathAndNamesTheOldOne() {
        let rows = GitTree.rows([f("src/new.ts", from: "lib/old.ts")])
        XCTAssertEqual(shape(rows), ["src/ (1)", "  lib/old.ts → new.ts"])
    }
}
