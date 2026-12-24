import XCTest
@testable import PiOSCore

final class FilesTests: XCTestCase {
    func testAttachedFilesAreListedUnderThePrompt() {
        XCTAssertEqual(promptText("read this", attaching: []), "read this")
        XCTAssertEqual(
            promptText("read this", attaching: [".pios-uploads/a.pdf", ".pios-uploads/b c.txt"]),
            "read this\n\nAttached files:\n- .pios-uploads/a.pdf\n- .pios-uploads/b c.txt"
        )
        XCTAssertEqual(promptText("", attaching: ["a.pdf"]), "Attached files:\n- a.pdf")
    }

    func testDotfilesAndWhatIsInsideDotDirectoriesAreHidden() {
        for path in [".env", ".git/config", "src/.cache/x.ts"] { XCTAssertTrue(isHiddenPath(path), path) }
        for path in ["README.md", "src/a.b.ts", "./src/a.ts", "../a.ts"] { XCTAssertFalse(isHiddenPath(path), path) }
    }

    func testAPlusInANameSurvivesTheQuery() {
        XCTAssertEqual(percentEncodedQuery([.init(name: "name", value: "a+b & c.txt")]), "name=a%2Bb%20%26%20c.txt")
    }

    func testDecodesAnUpload() throws {
        let data = Data(#"{"path":"/p/docs/a (2).txt","relativePath":"docs/a (2).txt","bytes":3}"#.utf8)
        let file = try JSONDecoder().decode(UploadedFile.self, from: data)
        XCTAssertEqual(file.relativePath, "docs/a (2).txt")
    }
}
