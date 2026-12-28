import XCTest
@testable import PiOSCore

final class ArtifactTests: XCTestCase {
    private func artifact(_ fields: String) throws -> ArtifactRef? {
        ArtifactRef(json: try JSON.parse(fields))
    }

    func testACardIsReadFromTheCallsDetails() throws {
        let result = try JSON.parse("""
        {"content":[{"type":"text","text":"ok"}],"details":{"artifact":{"id":"a1b2c3d4","version":2,"title":"Checkout","name":"checkout.html","kind":"page","bytes":1200}}}
        """)
        let shown = try XCTUnwrap(ToolExecution(toolCallId: "t", toolName: "artifact", result: result).shownArtifact)
        XCTAssertEqual([shown.id, shown.title, shown.label], ["a1b2c3d4", "Checkout", "Web page"])
        XCTAssertEqual(shown.version, 2)
        XCTAssertNil(ToolExecution(toolCallId: "t", toolName: "read", result: result).shownArtifact)
        XCTAssertNil(ToolExecution(toolCallId: "t", toolName: "artifact").shownArtifact)
    }

    func testOnlyAnIdAndNameThatFitAPathAreTaken() throws {
        XCTAssertNil(try artifact(#"{"id":"../auth","version":1,"title":"t","name":"a.md","kind":"markdown"}"#))
        XCTAssertNil(try artifact(#"{"id":"a1","version":0,"title":"t","name":"a.md","kind":"markdown"}"#))
        XCTAssertEqual(try artifact(#"{"id":"a1","version":1,"title":"t","name":"../../a.md","kind":"markdown"}"#)?.name, "a.md")
        XCTAssertEqual(try artifact(#"{"id":"a1","version":1,"title":"t","name":"a.x","kind":"hologram"}"#)?.kind, .text)
    }

    func testAnAnswerBringsWhatWasMade() throws {
        let text = """
        <pios-session handle="s1" name="design" status="done" duration="6m 10s" artifacts="[{&quot;id&quot;:&quot;a1b2c3d4&quot;,&quot;version&quot;:2,&quot;title&quot;:&quot;The \\&quot;new&quot; cart &amp; card&quot;,&quot;name&quot;:&quot;cart.svg&quot;,&quot;kind&quot;:&quot;page&quot;,&quot;bytes&quot;:12}]">
        Session s1 finished.
        Its last answer:
        Two mockups.
        </pios-session>
        """.replacingOccurrences(of: "new&quot; cart", with: "new\\&quot; cart")
        let result = try XCTUnwrap(SubSessionResult(text: text))
        XCTAssertEqual(result.answer, "Two mockups.")
        XCTAssertEqual(result.artifacts.map(\.title), [#"The "new" cart & card"#])
        XCTAssertEqual(result.artifacts.first?.label, "Drawing")
        XCTAssertEqual(ArtifactRef.list("[oops"), [])
    }

    func testTheSealGoesAheadOfThePage() throws {
        let page = try XCTUnwrap(try artifact(#"{"id":"a1","version":1,"title":"t","name":"a.html","kind":"page"}"#))
        let sealed = page.sealedPage("<script>go()</script>")
        let policy = try XCTUnwrap(sealed.range(of: "connect-src 'none'"))
        XCTAssertLessThan(policy.lowerBound, try XCTUnwrap(sealed.range(of: "<script>")).lowerBound)
        XCTAssertTrue(sealed.hasPrefix("<!doctype html><meta http-equiv=\"Content-Security-Policy\""))
        let drawing = try XCTUnwrap(try artifact(#"{"id":"a1","version":1,"title":"t","name":"a.svg","kind":"page"}"#))
        XCTAssertTrue(drawing.sealedPage("<svg></svg>").hasSuffix("</style><svg></svg>"))
    }

    func testOnlyAPlainWebAddressCanBeOpened() {
        XCTAssertNotNil(openableLink(URL(string: "https://example.com/a?b=1")))
        for address in ["javascript:alert(1)", "file:///etc/passwd", "pios://x", "https://bank.example@evil.example/", "https:"] {
            XCTAssertNil(openableLink(URL(string: address)), address)
        }
        XCTAssertNil(openableLink(nil))
    }
}
