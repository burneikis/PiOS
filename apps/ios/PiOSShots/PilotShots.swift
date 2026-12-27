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

    private func onScreen(_ label: String) -> XCUIElement {
        let all = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label))
        return all.allElementsBoundByIndex.first { $0.frame.minX >= 0 && $0.frame.width > 0 } ?? all.firstMatch
    }

    private func said(_ text: String) -> XCUIElement {
        app.textViews.matching(NSPredicate(format: "value CONTAINS %@", text)).firstMatch
    }

    private func open(_ extra: [String: String]) {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "m-\(UUID().uuidString)"].merging(extra) { $1 }
        app.launch()
        XCTAssertTrue(app.buttons["Pilot"].firstMatch.waitForExistence(timeout: 40), "no switch")
        sleep(1)
    }

    private func hold(_ name: String, _ extra: [String: String]) {
        open(extra)
        onScreen("Pilot").tap()
        wait("give paid keys 600 a minute"); sleep(1)
        let mine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Morning! What's waiting")).firstMatch
        print("MINE \(name) \(mine.exists) \(mine.frame)")
        mine.press(forDuration: 1.3); sleep(1); shot("9\(name)1-text")
        print("MENU \(name) text reply=\(app.buttons["Reply"].exists) item=\(app.menuItems["Reply"].exists) copy=\(app.buttons["Copy"].exists) \(app.menuItems["Copy"].exists)")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.32)).tap(); sleep(1)
        mine.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: -7, dy: 10)).press(forDuration: 1.3); sleep(1); shot("9\(name)2-edge")
        print("MENU \(name) edge reply=\(app.buttons["Reply"].exists) item=\(app.menuItems["Reply"].exists) copy=\(app.buttons["Copy"].exists) \(app.menuItems["Copy"].exists)")
    }

    func testMenuAsIs() { hold("0", [:]) }
    func testMenuNoSwipe() { hold("1", ["NOSWIPE": "1"]) }
    func testMenuNoSelect() { hold("2", ["NOSELECT": "1"]) }
    func testMenuNeither() { hold("3", ["NOSWIPE": "1", "NOSELECT": "1"]) }

    func testSwipeMine() {
        open([:]); onScreen("Pilot").tap()
        wait("give paid keys 600 a minute"); sleep(1)
        let mine = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Morning! What's waiting")).firstMatch
        let start = mine.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 150, dy: 4)))
        XCTAssertTrue(app.buttons["Cancel reply"].waitForExistence(timeout: 5), "a swipe on my own words does not reply"); shot("94-mine")
    }

    /// An ordinary session, as the menu was before.
    func testMenuSession() {
        open([:]); sleep(2); shot("950-sessions")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "rate limits")).firstMatch
        guard row.waitForExistence(timeout: 5) else { print(app.debugDescription); return XCTFail("no session") }
        row.tap(); sleep(3); shot("951-session")
        for text in app.staticTexts.allElementsBoundByIndex.prefix(40) { print("TEXT \(text.label.prefix(60)) \(text.frame)") }
        let mine = app.staticTexts.allElementsBoundByIndex.first { $0.frame.minX > 60 && $0.frame.maxX > 360 && $0.frame.minY > 120 && $0.isHittable }
        mine?.press(forDuration: 1.3); sleep(1); shot("952-menu")
        print("MENU session copy=\(app.buttons["Copy"].exists) rewind=\(app.buttons["Rewind to here"].exists)")
    }

    func testReplies() throws {
        app = XCUIApplication()
        app.launchEnvironment = ["PIOS_PAIR_LINK": ProcessInfo.processInfo.environment["PIOS_LINK"] ?? "", "PIOS_STORAGE": "reply-\(UUID().uuidString)"]
        app.launch()
        XCTAssertTrue(app.buttons["Pilot"].firstMatch.waitForExistence(timeout: 40), "no switch")
        sleep(1)
        onScreen("Pilot").tap()
        wait("give paid keys 600 a minute"); sleep(1); shot("80-chat")

        let answer = said("Nothing is waiting on you")
        let start = answer.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 30, dy: 0))); sleep(1)
        XCTAssertFalse(app.buttons["Cancel reply"].exists, "a short pull is no reply")
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 150, dy: 4)))
        XCTAssertTrue(app.buttons["Cancel reply"].waitForExistence(timeout: 5), "a swipe does not reply")
        sleep(1); shot("81-swiped")
        app.buttons["Cancel reply"].tap(); sleep(1)

        answer.press(forDuration: 1.0); sleep(1); shot("82-agent-menu")
        let item = app.menuItems["Reply"].firstMatch.exists ? app.menuItems["Reply"].firstMatch : app.buttons["Reply"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 5), "no Reply in the menu of pilot's words")
        item.tap()
        XCTAssertTrue(app.buttons["Cancel reply"].waitForExistence(timeout: 5)); sleep(1)
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the cursor is not in the field")
        app.typeText("Not even on branch 3?"); sleep(1); shot("83-writing")
        app.buttons.matching(NSPredicate(format: "label IN {'Arrow Up', 'arrow.up', 'Up'}")).allElementsBoundByIndex.last?.tap()
        wait("echo: Not even on branch 3?"); sleep(1); shot("84-sent")

        let quote = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "60 requests a minute for each key")).firstMatch
        XCTAssertTrue(quote.waitForExistence(timeout: 5))
        quote.tap()
        wait("What should the public routes be limited to?", 15); usleep(400_000); shot("85-found"); sleep(3); shot("86-found-settled")
        XCTAssertTrue(said("I'd go with 60 requests").isHittable, "not on screen")
        let mine = app.staticTexts["Yes, do that"].firstMatch
        mine.press(forDuration: 1.0); sleep(1); shot("87-user-menu")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap(); sleep(1)

        // Up and down still scrolls, from on top of a message.
        let old = said("I'd go with 60 requests")
        let before = old.frame.minY
        let middle = old.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: -160))); sleep(1)
        shot("88-scrolled")
        XCTAssertLessThan(old.frame.minY, before - 60, "a drag on a message no longer scrolls")
        XCTAssertFalse(app.buttons["Cancel reply"].exists)
    }
}
