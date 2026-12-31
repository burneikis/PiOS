import XCTest
@testable import PiOSCore

/// The same cases as the web client's `file-mentions.test.ts`.
final class MentionTests: XCTestCase {
    private func query(_ text: String) -> String? { Mention(endOf: text)?.query }
    private func pick(_ path: String, in text: String) -> String? { Mention(endOf: text)?.complete(text, with: path) }

    func testStartsAtAWordAndEndsAtASpace() {
        XCTAssertEqual(query("@"), "")
        XCTAssertEqual(query("see\n@../src/ma"), "../src/ma")
        XCTAssertEqual(query("@~/Code @/etc/ho"), "/etc/ho")
        XCTAssertEqual(query("node_modules @node_modules/@types/no"), "node_modules/@types/no")
        XCTAssertNil(query("me@example.com"))
        XCTAssertNil(query("@src/app.ts "))
        XCTAssertNil(query("@src\n"))
        XCTAssertNil(query(""))
    }

    func testHoldsSpacesInQuotesUntilTheyCloseOnAFile() {
        XCTAssertEqual(query("read @\"my no"), "my no")
        XCTAssertEqual(query("@\"My Docs/\"pl"), "My Docs/pl")
        XCTAssertNil(query("@\"my notes.txt\""))
        XCTAssertEqual(query("@\"My Docs/\" and @src"), "src")
        XCTAssertNil(query("@\"My Docs/\" and"))
    }

    func testAFileEndsTheMentionAndADirectoryGoesOn() {
        XCTAssertEqual(pick("notes.txt", in: "look\nat @no"), "look\nat @notes.txt ")
        XCTAssertEqual(pick("my notes.txt", in: "at @no"), "at @\"my notes.txt\" ")
        XCTAssertEqual(pick("../lib/", in: "at @../l"), "at @../lib/")
        let directory = pick("~/My Docs/", in: "at @~/My")!
        XCTAssertEqual(directory, "at @\"~/My Docs/\"")
        XCTAssertEqual(query(directory), "~/My Docs/")
        XCTAssertEqual(pick("~/My Docs/plan.md", in: directory), "at @\"~/My Docs/plan.md\" ")
    }
}
