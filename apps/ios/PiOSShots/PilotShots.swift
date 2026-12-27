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
        app.buttons.matching(NSPredicate(format: "label IN {'Arrow Up', 'arrow.up', 'Up'}")).allElementsBoundByIndex.last?.tap()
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

    private func tab(_ name: String) { app.tabBars.buttons[name].firstMatch.tap(); sleep(1) }

    func testTabs() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "tabs-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        pilot.tap()
        wait("Pilot starts sessions"); shot("50-chat-empty")
        tab("Tasks"); shot("51-tasks-empty")
        tab("Todos"); shot("52-todos-empty")
        let field = app.textFields["new-todo"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("Pick a date for the 0.9 release\n"); usleep(600_000)
        app.typeText("Remember the mode row per folder when I come back to it\n"); usleep(600_000)
        app.typeText("Look into relay reconnects\n"); usleep(600_000)
        shot("53-todos-writing")
        app.typeText("\n"); sleep(1)
        app.buttons["Todo 1, Pick a date for the 0.9 release"].firstMatch.tap(); sleep(1)
        shot("54-todos")
        tab("Chat")
        send("PILOT_START pios #2: mode row: SLOW_WORK 40")
        send("PILOT_START -: release notes: draft them")
        send("PILOT_START api: rate limits: ASK_QUESTIONS 1")
        send("PILOT_START docs: search page: SLOW_WORK 40")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)))
        sleep(1)
        mark("tabs"); tab("Tasks"); shot("56-tasks")
        tab("Todos"); shot("57-todos-doing")
        mark("open"); tab("Tasks")
        XCTAssertTrue(app.staticTexts["Finished this week"].exists, "not on Tasks"); onScreen("rate limits").tap(); sleep(2)
        shot("58-task-session")
        mark("back"); swipeFromEdge(); sleep(1); shot("59-back"); XCTAssertTrue(app.staticTexts["Finished this week"].isHittable, "not back on Tasks")
        tab("Chat"); shot("60-chat")
        mark("sessions"); onScreen("Sessions").tap(); sleep(1); shot("61-sessions")
        mark("pilot"); onScreen("Pilot").tap(); sleep(1); shot("62-pilot-again")
        tab("Todos")
        app.staticTexts["3"].firstMatch.swipeLeft(); sleep(1); shot("63-swipe")
        mark("end")
    }
}
