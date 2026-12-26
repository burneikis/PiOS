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

    func testPilot() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "shots-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(2)
        shot("10-sessions")
        pilot.tap()
        wait("Pilot starts sessions")
        sleep(1)
        shot("11-empty")
        send("LIST_SESSIONS")
        wait("Nothing running or waiting")
        sleep(1)
        shot("13-list")
        send("PILOT_START pios: cache store: ASK_QUESTIONS 1")
        XCTAssertTrue(app.buttons["SQLite"].firstMatch.waitForExistence(timeout: 30))
        onScreen("Sessions").tap()
        sleep(2)
        shot("14-needs-you")
        onScreen("Pilot").tap()
        sleep(2)
        shot("14b-question")
        app.buttons["SQLite"].firstMatch.tap()
        sleep(1)
        shot("15-picked")
        app.buttons["Send"].firstMatch.tap()
        wait("cache store finished")
        sleep(1)
        shot("16-answered")
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "done ·")).firstMatch.tap()
        wait("started this session")
        sleep(1)
        shot("17-session")
        app.navigationBars.buttons.allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.width > 0 }!.tap()
        wait("cache store finished")
        sleep(1)
        shot("17a-back")
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "done ·")).firstMatch.tap()
        wait("started this session")
        sleep(1)
        swipeFromEdge()
        sleep(1)
        shot("17b-swiped-back")
        wait("cache store finished")
        swipeFromEdge()
        sleep(1)
        shot("17c-pilot-list")
        XCTAssertGreaterThanOrEqual(onScreen("Pilot chat").frame.minX, 0, "the list is not swiped in")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        sleep(1)
        onScreen("Sessions").tap()
        sleep(1)
        shot("18-sessions-tagged")
        onScreen("api rate limits").tap()
        sleep(2)
        shot("19-ordinary-session")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.115)).tap()
        sleep(1)
        shot("20-drawer")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        sleep(1)
        shot("21-drawer-closed")
    }
}
