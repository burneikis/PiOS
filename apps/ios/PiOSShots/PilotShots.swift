import XCTest

@MainActor
final class PilotShots: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws {
        if let run = testRun, run.failureCount > 0 { shot("failure-ios"); print(app.debugDescription) }
    }

    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func wait(_ text: String, _ timeout: TimeInterval = 30, line: UInt = #line) {
        let match = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", text, text)
        XCTAssertTrue(app.descendants(matching: .any).matching(match).firstMatch.waitForExistence(timeout: timeout), "no \(text)", line: line)
    }

    private func send(_ text: String) {
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == %@", "Message pilot")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(text)
        sleep(1)
        if text == "LIST_SESSIONS" { shot("12-typing") }
        app.buttons.matching(NSPredicate(format: "label IN {'Arrow Up', 'arrow.up', 'Up', 'Send'}")).allElementsBoundByIndex.last?.tap()
        sleep(1)
        app.swipeDown()
        sleep(1)
    }

    /// The drawer keeps a copy of the bar off to the side.
    private func onScreen(_ label: String) -> XCUIElement {
        let all = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label))
        return all.allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.width > 0 } ?? all.firstMatch
    }

    private func swipeFromEdge() {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.005, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
    }

    private func mark(_ what: String) { print("MARK \(Date().timeIntervalSince1970) \(what)") }

    func testExport() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "exp-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        pilot.tap()
        wait("Pilot starts sessions")
        send("Thanks, one more"); sleep(4)
        for (index, pause) in [0, 20].enumerated() {
            sleep(UInt32(pause))
            mark("export \(index)"); send("/export")
            for n in 0..<4 { shot("4\(index)\(n)-export"); usleep(900_000) }
            let close = app.buttons["Close"].firstMatch
            if close.exists { close.tap() } else { app.swipeDown() }
            sleep(6)
            shot("4\(index)9-after")
        }
        mark("end")
    }
}
