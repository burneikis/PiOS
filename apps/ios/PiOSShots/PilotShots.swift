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

    func testReopen() throws {
        app = XCUIApplication()
        let storage = "flick-\(UUID().uuidString)"
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": storage]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        pilot.tap()
        wait("Pilot starts sessions")
        for text in ["LIST_SESSIONS", "PILOT_START pios: cache store: hello", "What about the other one? It should keep to the same plan as before.", "LIST_SESSIONS", "Thanks, one more", "PILOT_START pios: picker: ASK_QUESTIONS 1"] { send(text); sleep(3) }
        sleep(2)
        mark("A sessions"); onScreen("Sessions").tap(); sleep(2)
        mark("A pilot"); onScreen("Pilot").tap(); sleep(4)
        mark("B sessions"); onScreen("Sessions").tap(); sleep(16)
        mark("B pilot asleep"); onScreen("Pilot").tap(); sleep(5)
        mark("C home"); XCUIDevice.shared.press(.home); sleep(18)
        mark("C activate"); app.activate(); sleep(6)
        mark("D terminate"); app.terminate(); sleep(14)
        app.launchEnvironment = ["PIOS_STORAGE": storage]
        mark("D launch"); app.launch(); sleep(7)
        shot("30-after")
        mark("E session"); app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "done ·")).firstMatch.tap(); sleep(3)
        mark("E back"); app.navigationBars.buttons.allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.width > 0 }!.tap(); sleep(4)
        mark("end")
    }
}
