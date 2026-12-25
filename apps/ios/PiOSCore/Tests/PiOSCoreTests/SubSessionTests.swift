import XCTest
@testable import PiOSCore

final class SubSessionTests: XCTestCase {
    func testTheListArrivesWithParentsAndOnThisDevicesClock() throws {
        let now = Date().timeIntervalSince1970 * 1000
        let daemon = now - 60_000
        let frame = try ServerFrame(text: """
        {"v":2,"type":"sub_sessions","now":\(daemon),"sessions":[{"sessionId":"c1","parentId":"p1","handle":"s1","name":"ios git folders","status":"running","waiting":false,"startedAt":\(daemon - 5_000),"activity":"edit GitTabs.swift"},{"sessionId":"c2","parentId":"p1","handle":"s2","name":"desktop","status":"running","waiting":true,"startedAt":1}]}
        """)
        guard case let .subSessions(list) = frame.body else { return XCTFail("not a sub_sessions frame") }
        XCTAssertEqual(list.map(\.sessionId), ["c1", "c2"])
        XCTAssertEqual(list[0].parentId, "p1")
        XCTAssertEqual(list[1].handle, "s2")
        XCTAssertEqual(list[0].nowText, "edit GitTabs.swift")
        XCTAssertEqual(list[1].nowText, "asked you a question")
        XCTAssertEqual(now - list[0].startedAt, 5_000, accuracy: 1_000)
    }

    func testAnAnswerMessageReadsBackAsAnAnswer() throws {
        let text = """
        <pios-session handle="s1" name="ios &quot;git&quot; folders" status="done" duration="6m 10s">
        Sub-session s1 ("ios "git" folders") finished after 6m 10s.
        Read the whole session with session_read s1 if you need more than its answer.
        Its last answer:
        Folders now group their files.
        Changed two files.
        </pios-session>
        """
        let result = try XCTUnwrap(SubSessionResult(text: text))
        XCTAssertEqual(result.handle, "s1")
        XCTAssertEqual(result.name, "ios \"git\" folders")
        XCTAssertEqual(result.status, .done)
        XCTAssertEqual(result.answer, "Folders now group their files.\nChanged two files.")
        XCTAssertEqual(result.statusText, "done · 6m 10s")
        XCTAssertNil(SubSessionResult(text: "hello"))
    }
}
