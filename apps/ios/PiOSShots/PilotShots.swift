import XCTest

@MainActor
final class PilotShots: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws { continueAfterFailure = true }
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

    private var bar: XCUIElement { app.tabBars.firstMatch }
    private var barShows: Bool { bar.exists && bar.isHittable }
    private var field: XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == %@", "Message Garden")).firstMatch }

    /// On the old code only the pictures count.
    private func check(_ ok: Bool, _ what: String, line: UInt = #line) {
        print("CHECK \(ok ? "ok" : "NO") \(what)")
        if ProcessInfo.processInfo.environment["PIOS_OLD"] == nil { XCTAssertTrue(ok, what, line: line) }
    }

    private func state(_ what: String) {
        let all = app.buttons.matching(NSPredicate(format: "label == 'Sessions'")).allElementsBoundByIndex
        print("STATE \(what) switch=\(all.map { "\($0.frame) \($0.isHittable)" }) stack=\(field.exists && field.isHittable)")
    }

    func skipVariants() throws {
        for (n, variant) in ["none", "pop", "id", "idlate", "width"].enumerated() {
            app = XCUIApplication()
            app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "variants", "PIOS_VARIANT": variant]
            app.launch()
            XCTAssertTrue(app.buttons["Pilot"].firstMatch.waitForExistence(timeout: 40), "no switch"); sleep(1)
            if !bar.exists { onScreen("Pilot").tap(); sleep(1) }
            tab("Projects")
            if n == 0 {
                app.buttons["New project"].firstMatch.tap()
                let name = app.textFields["project-name"].firstMatch
                XCTAssertTrue(name.waitForExistence(timeout: 5)); sleep(1)
                name.tap(); name.typeText("Garden")
                app.buttons["Create"].firstMatch.tap(); wait("This chat runs Garden"); sleep(1)
                tab("Projects"); sleep(1)
            }
            onScreen("Garden").tap(); sleep(2); state("\(variant) in Garden")
            tab("Tasks"); shot("\(n)1-\(variant)-tasks"); state("\(variant) tasks")
            tab("Projects"); shot("\(n)2-\(variant)-projects"); state("\(variant) projects")
            sleep(1); onScreen("Garden").tap(); sleep(2)
            tab("Chat"); shot("\(n)3-\(variant)-chat"); state("\(variant) chat")
            tab("Projects"); shot("\(n)4-\(variant)-projects-again"); state("\(variant) projects again")
            onScreen("Garden").tap(); sleep(2); tab("Projects"); shot("\(n)5-\(variant)-same-tab"); state("\(variant) same tab")
        }
    }

    /// The simulated swipe is sometimes not taken for one; said when so.
    private func goBack(from box: String?) {
        for attempt in 1 ... 4 {
            swipeFromEdge(); sleep(2)
            if field.exists, field.isHittable { print("SWIPE \(box ?? "files") took \(attempt)"); return }
        }
        XCTFail("no way back")
    }

    private func switchShows(_ on: String) {
        let one = onScreen("Sessions")
        check(one.exists && one.isHittable && one.frame.maxX < app.frame.maxX, "the switch, on \(on)")
    }

    func testTabs() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "tabs-\(UUID().uuidString)"]
        app.launch()
        let pilot = app.buttons["Pilot"].firstMatch
        XCTAssertTrue(pilot.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        pilot.tap()
        wait("Pilot starts sessions"); shot("10-pilot")
        tab("Projects")
        app.buttons["New project"].firstMatch.tap()
        let name = app.textFields["project-name"].firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5)); sleep(1)
        name.tap(); name.typeText("Garden")
        app.buttons["Create"].firstMatch.tap()
        wait("This chat runs Garden"); sleep(1)
        send("PILOT_START -: beds: dig the beds", to: "Garden")
        wait("beds finished"); sleep(2); shot("11-project")
        print("FRAMES bar=\(bar.exists ? "\(bar.frame)" : "none") field=\(field.frame) screen=\(app.frame)")
        check(barShows, "tabs under a project's chat")
        if bar.exists { check(field.frame.maxY <= bar.frame.minY, "message box above the tabs") }

        field.tap(); sleep(1); shot("12-typing")
        let keys = app.keyboards.firstMatch
        print("FRAMES typing keys=\(keys.frame) field=\(field.frame) bar=\(bar.exists ? "\(bar.frame)" : "none")")
        check(keys.exists && field.frame.maxY <= keys.frame.minY, "message box above the keyboard")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)))
        sleep(2); shot("13-keyboard-away")
        check(barShows, "tabs after the keyboard")
        if bar.exists { check(field.frame.maxY <= bar.frame.minY, "message box above the tabs again") }

        let answer = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", "beds finished")).firstMatch
        if answer.exists {
            let start = answer.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 150, dy: 4))); sleep(1)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)))
            sleep(2); shot("14-reply")
            let cancel = app.buttons["Cancel reply"]
            check(cancel.exists, "reply bar")
            if cancel.exists {
                print("FRAMES reply=\(cancel.frame) field=\(field.frame)")
                if bar.exists { check(cancel.frame.maxY <= bar.frame.minY, "reply bar above the tabs") }
                cancel.tap(); sleep(1)
            }
        } else { check(false, "an answer to reply to") }

        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'beds' AND label CONTAINS 'finished'")).firstMatch.tap(); sleep(2)
        shot("15-task"); check(!barShows, "a task's session has the whole screen")
        goBack(from: "Message pi"); shot("16-back-in-project"); check(barShows, "tabs once back from it")
        app.buttons["More"].firstMatch.tap(); sleep(1)
        app.buttons["Files"].firstMatch.tap(); sleep(2)
        shot("17-files"); check(!barShows, "files have the whole screen")
        goBack(from: nil); shot("18-back-from-files"); check(barShows, "tabs once back from files")

        guard barShows else { return }
        tab("Projects"); sleep(1); shot("19-projects")
        check(app.buttons["New project"].firstMatch.isHittable, "Projects goes back to the list"); check(barShows, "tabs under the list"); switchShows("Projects, same tab")
        onScreen("Garden").tap(); sleep(2); shot("20-opened-again")
        check(field.isHittable && barShows, "opened from the list")
        tab("Tasks"); sleep(1); shot("21-tasks"); check(!field.isHittable && barShows, "to Tasks from a project's chat"); switchShows("Tasks")
        tab("Projects"); sleep(1); shot("22-projects-again"); check(app.buttons["New project"].firstMatch.isHittable, "Projects after Tasks"); switchShows("Projects after Tasks")
        tab("Chat"); send("PILOT_TELL Garden: water the roses"); sleep(2)
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Passed on to its chat'")).firstMatch.tap(); sleep(3); shot("23-over-chat")
        check(field.isHittable && barShows, "opened from pilot's chat")
        tab("Chat"); sleep(1); shot("24-chat"); check(!field.isHittable && barShows, "Chat goes back to pilot"); switchShows("Chat, same tab")
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'Passed on to its chat'")).firstMatch.tap(); sleep(2)
        tab("Todos"); sleep(1); shot("25-todos"); check(barShows, "tabs on Todos"); switchShows("Todos")
        tab("Chat"); sleep(1); shot("26-chat-again"); switchShows("Chat after Todos")
        wait("Passed that on"); check(app.descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == 'Message pilot'")).firstMatch.isHittable, "pilot's own message box")
        mark("end")
    }
}
