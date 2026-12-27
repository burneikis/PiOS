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

    private func send(_ text: String, to whom: String = "pilot") {
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == %@", "Message \(whom)")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText(text)
        sleep(1)
        if text == "LIST_SESSIONS" { shot("12-typing") }
        app.buttons.matching(NSPredicate(format: "label IN {'Arrow Up', 'arrow.up', 'Up'}")).allElementsBoundByIndex.last?.tap()
        sleep(1)
        // Pulled down with the transcript, as a hand puts it away.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)))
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

    func testFlicker() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK_STALE"] ?? "", "PIOS_STORAGE": "flick-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(2)
        for round in 1 ... 4 {
            mark("pilot \(round)"); onScreen("Pilot").tap(); sleep(3)
            mark("sessions \(round)"); onScreen("Sessions").tap(); sleep(2)
            guard round == 2 else { continue }
            mark("session"); onScreen("docs search").tap(); sleep(2)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.095)).tap(); sleep(2)
        }
        onScreen("Pilot").tap(); sleep(2)
        app.terminate(); sleep(1); mark("relaunch"); app.launch(); sleep(8)
        mark("flicker-end"); shot("40-steady")
    }

    func testTabs() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "tabs-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        pilot.tap()
        wait("Pilot starts sessions"); shot("50-chat-empty")
        send("PILOT_START docs: search page: SLOW_WORK 60")
        tab("Projects"); shot("51-projects-empty")
        app.buttons["New project"].firstMatch.tap()
        let name = app.textFields["project-name"].firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5)); sleep(1)
        name.tap(); name.typeText("Garden"); shot("52-new")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Existing folder'")).firstMatch.tap(); sleep(3); shot("53-folder")
        app.buttons.matching(identifier: "Cancel").allElementsBoundByIndex.last?.tap(); sleep(1)
        app.buttons["Create"].firstMatch.tap()
        wait("This chat runs Garden"); sleep(1); shot("54-project-empty")
        send("PILOT_START -: beds: dig the beds", to: "Garden")
        send("PILOT_START -: roses: ASK_QUESTIONS 1", to: "Garden")
        sleep(3); shot("55-project-chat")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'beds' AND label CONTAINS 'finished'")).firstMatch.tap(); sleep(2)
        shot("56-project-task")
        swipeFromEdge(); sleep(1); shot("57-back-in-project")
        app.buttons["More"].firstMatch.tap(); sleep(1); shot("58-project-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.6)).tap(); sleep(1)
        swipeFromEdge(); sleep(1); shot("59-projects")
        tab("Tasks"); shot("60-tasks")
        tab("Todos")
        app.buttons["Add a todo to Garden"].firstMatch.tap(); sleep(1)
        app.typeText("water it\n"); usleep(600_000)
        app.typeText("\n"); sleep(1); shot("61-todos")
        tab("Chat"); send("PILOT_TELL Garden: water the roses"); sleep(2); shot("62-told")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Passed on to its chat'")).firstMatch.tap(); sleep(3); shot("63-from-pilot")
        swipeFromEdge(); sleep(1); shot("64-back-in-pilot")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.005, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))); sleep(1); shot("65-sidebar")
        mark("end")
    }
}
