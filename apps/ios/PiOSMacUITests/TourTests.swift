import AppKit
import XCTest

/// Drives the Mac app against sandbox daemons, one per scenario, and keeps a
/// screenshot of each screen. The links come from `scripts/mac-ui-test.sh`.
@MainActor
final class TourTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
    }

    override func tearDown() async throws {
        guard let app else { return }
        if app.state != .notRunning, let run = testRun, run.failureCount > 0 {
            shot("failure-\(name.filter(\.isLetter))")
            print(app.debugDescription)
        }
        app.terminate()
    }

    /// Pairs with the scenario's sandbox, in a storage folder of its own.
    private func launch(_ scenario: String, _ arguments: [String] = []) throws {
        let name = "PIOS_LINK_\(scenario)"
        guard let link = ProcessInfo.processInfo.environment[name] else { throw XCTSkip("\(name) is not set") }
        start(["PIOS_PAIR_LINK": link], arguments)
    }

    private func start(_ environment: [String: String], _ arguments: [String] = []) {
        app = XCUIApplication()
        app.launchEnvironment = environment
        app.launchEnvironment["PIOS_STORAGE"] = "pios-uitest-\(UUID().uuidString)"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"] + arguments
        app.launch()
        app.activate()
    }

    /// The whole screen: a sheet or a second window is part of what to see.
    private func shot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// A label on screen, or a reply, whose text view holds it as its value.
    private func waitForText(_ containing: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let match = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", containing, containing)
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if app.windows.staticTexts.matching(match).firstMatch.exists || app.windows.textViews.matching(match).firstMatch.exists { return }
            usleep(300_000)
        } while Date() < deadline
        XCTFail("no text \(containing)", file: file, line: line)
    }

    private func button(_ containing: String) -> XCUIElement {
        app.windows.buttons.matching(NSPredicate(format: "label CONTAINS %@", containing)).firstMatch
    }

    /// One choice of a segmented control.
    private func segment(_ title: String) -> XCUIElement {
        app.radioButtons.matching(NSPredicate(format: "label BEGINSWITH %@ OR title BEGINSWITH %@", title, title)).firstMatch
    }

    private func tab(_ name: String) -> XCUIElement { app.windows.buttons["pilot-tab-\(name)"].firstMatch }

    /// A row's label is its title, then its directory.
    private func open(_ title: String) {
        let row = app.outlines.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "no session \(title)")
        row.click()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        sleep(1)
    }

    private var composer: XCUIElement { app.textViews["composer"] }

    func testPairingScreen() throws {
        start([:])
        waitForText("Pair with a machine", timeout: 15)
        shot("00-pairing")
    }

    func testChat() throws {
        try launch("CHAT")
        open("api")
        waitForText("Tests pass", timeout: 10)
        shot("02-chat")

        // The field has the focus already: Shift Return breaks the line and
        // Return sends.
        app.typeText("first line")
        app.typeKey(.return, modifierFlags: .shift)
        app.typeText("second line")
        XCTAssertEqual(composer.value as? String, "first line\nsecond line")
        shot("03-composer")
        app.typeKey(.return, modifierFlags: [])
        waitForText("echo: first line", timeout: 15)
        XCTAssertEqual(composer.value as? String, "")
        shot("04-reply")

        // A running job shows as two gears with a count in the toolbar.
        app.typeText("BACKGROUND sleep 6")
        app.typeKey(.return, modifierFlags: [])
        let jobs = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "background job running")).firstMatch
        XCTAssertTrue(jobs.waitForExistence(timeout: 15), "no jobs glyph")
        shot("04-job-running")
        // The glyph goes when the job ends; its result comes back as a turn
        // of its own, which the rest of the tour waits out.
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: jobs)
        wait(for: [gone], timeout: 30)
        sleep(3)

        // The commands list over the chat, which stays where it is.
        let reply = app.windows.textViews.matching(NSPredicate(format: "value CONTAINS %@", "echo: first line")).firstMatch
        let before = reply.frame.minY
        app.typeText("/")
        XCTAssertTrue(button("/thinking").waitForExistence(timeout: 5), "no commands")
        sleep(1)
        shot("05-commands-all")
        XCTAssertEqual(reply.frame.minY, before, accuracy: 1, "the commands pushed the chat")
        button("/thinking").click()
        XCTAssertEqual(composer.value as? String, "/thinking ")
        composer.click()
        app.typeKey("a", modifierFlags: .command)
        app.typeKey(.delete, modifierFlags: [])

        // Tab completes the command the list is on.
        app.typeText("/thinki")
        sleep(1)
        shot("05-commands")
        app.typeKey(.tab, modifierFlags: [])
        XCTAssertEqual(composer.value as? String, "/thinking ")
        app.typeKey("a", modifierFlags: .command)
        app.typeKey(.delete, modifierFlags: [])

        app.typeText("ASK_DIALOG")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 15))
        sleep(1)
        shot("06-dialog")
        app.typeKey(.escape, modifierFlags: [])
        waitForText("Question waiting", timeout: 5)
        shot("07-question-put-off")
    }

    /// A letter still being composed goes out with the message, and nothing
    /// of either stays in the field. A click on Send leaves it composing,
    /// where Return would have ended that first.
    func testSendWhileComposing() throws {
        try launch("COMPOSING")
        open("api")
        waitForText("Tests pass", timeout: 10)
        app.typeText("caf")
        // A dead key: the accent waits for its letter.
        app.typeKey("e", modifierFlags: .option)
        XCTAssertEqual(composer.value as? String, "caf\u{b4}")
        shot("08-composing")
        app.windows.buttons["send"].firstMatch.click()
        waitForText("echo: caf\u{b4}", timeout: 15)
        XCTAssertEqual(composer.value as? String, "")
        app.typeText("next")
        XCTAssertEqual(composer.value as? String, "next")
        shot("09-composing-sent")
    }

    func testVim() throws {
        try launch("VIM", ["-pios.composer.vimKeys", "YES"])
        open("api")
        waitForText("Tests pass", timeout: 10)
        func text() -> String { composer.value as? String ?? "" }
        let mode = app.staticTexts["vim-mode"]
        func waitForMode(_ name: String, line: UInt = #line) {
            let holds = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", name, name)
            let found = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: holds, object: mode)], timeout: 5)
            XCTAssertEqual(found, .completed, "no \(name)", line: line)
        }
        // Types as ever until Escape.
        app.typeText("first draft")
        XCTAssertFalse(mode.exists)
        app.typeKey(.escape, modifierFlags: [])
        waitForMode("normal")
        shot("80-vim-normal")
        app.typeText("0cwbetter")
        XCTAssertEqual(text(), "better draft")
        XCTAssertFalse(mode.exists, "inserting again")
        app.typeKey(.escape, modifierFlags: [])
        app.typeKey("z", modifierFlags: .command)
        XCTAssertEqual(text(), "first draft", "Command Z takes back a whole command")
        app.typeText("viw")
        waitForMode("visual")
        shot("81-vim-visual")
        app.typeKey(.escape, modifierFlags: [])

        // The Return that ends a line for vim sends nothing.
        app.typeText(":s/first/second/")
        waitForMode(":s/first/second/")
        shot("82-vim-command")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertEqual(text(), "second draft")
        app.typeText("o")
        app.typeText("one more line")
        app.typeKey(.escape, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        waitForText("echo: second draft", timeout: 15)
        XCTAssertEqual(text(), "")
        XCTAssertFalse(mode.exists, "ready to type the next one")

        // Return sends while inserting too, and Tab still completes.
        app.typeText("sent while inserting")
        app.typeKey(.return, modifierFlags: [])
        waitForText("echo: sent while inserting", timeout: 15)
        app.typeText("/thinki")
        sleep(1)
        app.typeKey(.tab, modifierFlags: [])
        XCTAssertEqual(text(), "/thinking ")
        app.typeKey(.escape, modifierFlags: [])
        app.typeText("dd")
        XCTAssertEqual(text(), "")
        waitForMode("normal")

        // One long line, which wraps: gj and gk go by its rows, j does not.
        let long = Array(repeating: "word", count: 50).joined(separator: " ")
        app.typeText("i" + long)
        app.typeKey(.escape, modifierFlags: [])
        app.typeText("0ji1")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertEqual(text(), "1" + long)
        app.typeText("gji2")
        app.typeKey(.escape, modifierFlags: [])
        let second = text().distance(from: text().startIndex, to: text().firstIndex(of: "2") ?? text().startIndex)
        XCTAssertTrue((20 ..< 200).contains(second), "gj went to \(second)")
        shot("84-vim-rows")
        app.typeText("gki3")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(text().hasPrefix("31word"), text())
        app.typeText("dd")
        XCTAssertEqual(text(), "")
        shot("83-vim-empty")
    }

    func testQuestions() throws {
        try launch("QUESTIONS")
        open("api")
        app.typeText("ASK_QUESTIONS 1")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(button("Don't answer").waitForExistence(timeout: 15))
        sleep(1)
        shot("40-question")
        button("Don't answer").click()
        waitForText("cancelled", timeout: 10)

        composer.click()
        app.typeText("ASK_QUESTIONS")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(button("SQLite").waitForExistence(timeout: 15))
        // A single choice moves on to the next question by itself.
        button("SQLite").click()
        XCTAssertTrue(button("macOS").waitForExistence(timeout: 5))
        button("macOS").click()
        button("Linux").click()
        shot("41-question-several")
        button("Next").click()
        button("Review").click()
        sleep(1)
        shot("42-question-check")
        button("Edit").click()
        XCTAssertTrue(button("Postgres").waitForExistence(timeout: 5), "Edit did not go back to the question")
        button("Check before sending").click()
        XCTAssertTrue(button("Send 2 of 3 answers").waitForExistence(timeout: 5))
        button("Send 2 of 3 answers").click()
        waitForText("SQLite", timeout: 10)
        XCTAssertFalse(button("Send 2 of 3 answers").exists)

        composer.click()
        app.typeText("ASK_QUESTIONS")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(button("SQLite").waitForExistence(timeout: 15))
        button("Check before sending").click()
        XCTAssertTrue(button("Don't answer").waitForExistence(timeout: 5))
        button("Don't answer").click()
        XCTAssertTrue(button("Don't answer").waitForNonExistence(timeout: 10), "Don't answer left the card open")
    }

    /// Pilot starts a session elsewhere, its question is answered in pilot's
    /// chat, and the session is one click away and back.
    func testReplies() throws {
        try launch("REPLIES")
        let pilot = segment("Pilot")
        XCTAssertTrue(pilot.waitForExistence(timeout: 30), "no switch to pilot")
        pilot.click()
        waitForText("I'd give paid keys 600 a minute", timeout: 15)
        XCTAssertFalse(app.windows.staticTexts["Thinking:"].exists, "the thinking is not part of the chat")
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        sleep(1)
        shot("70-replies-chat")

        let answer = app.windows.textViews.matching(NSPredicate(format: "value CONTAINS %@", "Nothing is waiting on you")).firstMatch
        answer.rightClick()
        let reply = app.menuItems["Reply"].firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 5), "no Reply in its menu")
        shot("71-replies-menu")
        reply.click()
        XCTAssertTrue(app.windows.buttons["Cancel reply"].firstMatch.waitForExistence(timeout: 5), "nothing says it is a reply")
        app.typeText("Not even on branch 3?")
        shot("72-replies-writing")
        app.typeKey(.return, modifierFlags: [])
        waitForText("echo: Not even on branch 3?", timeout: 20)
        XCTAssertFalse(app.windows.buttons["Cancel reply"].exists)
        shot("73-replies-sent")

        // The first quote answers a message a page further up than what is loaded.
        app.windows.buttons.matching(NSPredicate(format: "label CONTAINS %@", "60 requests a minute for each key")).firstMatch.click()
        waitForText("What should the public routes be limited to?", timeout: 15)
        usleep(500_000)
        shot("74-replies-found")
    }

    func testPilot() throws {
        try launch("PILOT")
        let pilot = segment("Pilot")
        XCTAssertTrue(pilot.waitForExistence(timeout: 30), "no switch to pilot")
        sleep(1)
        shot("60-pilot-switch")
        pilot.click()
        waitForText("Pilot starts sessions", timeout: 10)
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        shot("61-pilot-empty")

        app.typeText("LIST_SESSIONS")
        app.typeKey(.return, modifierFlags: [])
        waitForText("Nothing running or waiting", timeout: 30)
        shot("62-pilot-list")

        app.typeText("PILOT_START pios: cache store: ASK_QUESTIONS 1")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(button("SQLite").waitForExistence(timeout: 30), "its question is not in pilot's chat")
        waitForText("Your answer goes straight to cache store", timeout: 5)
        sleep(1)
        shot("63-pilot-question")
        button("SQLite").click()
        app.windows.buttons["Send"].firstMatch.click()
        waitForText("cache store finished", timeout: 30)
        shot("64-pilot-answered")

        let row = app.outlines.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "cache store")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "not listed as finished")
        row.click()
        waitForText("started this session", timeout: 10)
        sleep(1)
        shot("65-pilot-session")
        app.windows.toolbars.buttons["Back"].firstMatch.click()
        waitForText("cache store finished", timeout: 10)

        tab("todos").click()
        let field = app.windows.textFields["new-todo"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "nowhere to write a todo")
        field.click()
        app.typeText("pick a date\rtidy merged branches\r")
        let box = app.windows.buttons["Todo 1, pick a date"].firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 10), "the todo did not come back")
        XCTAssertTrue(app.windows.buttons["Todo 2, tidy merged branches"].firstMatch.waitForExistence(timeout: 10), "Return does not ask for the next")
        box.click()
        tab("chat").click()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.click()
        app.typeText("PILOT_START - #2: tidy up: ASK_QUESTIONS 1")
        app.typeKey(.return, modifierFlags: [])
        waitForText("Your answer goes straight to tidy up", timeout: 30)
        app.typeText("PILOT_TODOS")
        app.typeKey(.return, modifierFlags: [])
        waitForText("2 todos", timeout: 30)
        sleep(1)
        shot("67-pilot-todos-in-chat")
        tab("todos").click()
        XCTAssertTrue(button("asks a question · tidy up").waitForExistence(timeout: 10), "the todo does not say what became of it")
        shot("68-pilot-todos")
        tab("tasks").click()
        XCTAssertTrue(button("scratch folder · todo 2 · asks: Which store").waitForExistence(timeout: 10), "not under Tasks")
        shot("69-pilot-tasks")
        button("tidy up").click()
        waitForText("started this session", timeout: 10)
        app.windows.toolbars.buttons["Back"].firstMatch.click()
        XCTAssertTrue(button("todo 2 · asks: Which store").waitForExistence(timeout: 10), "back does not lead to Tasks")

        segment("Sessions").click()
        let tagged = app.outlines.buttons.matching(NSPredicate(format: "label CONTAINS %@", "from pilot")).firstMatch
        XCTAssertTrue(tagged.waitForExistence(timeout: 10), "not tagged in Sessions")
        shot("66-pilot-sessions")
    }

    /// A project of its own: its chat, a task it starts, its todos, and putting it away.
    func testProjects() throws {
        try launch("PROJECTS")
        let pilot = segment("Pilot")
        XCTAssertTrue(pilot.waitForExistence(timeout: 30), "no switch to pilot")
        pilot.click()
        tab("projects").click()
        XCTAssertTrue(button("New project").waitForExistence(timeout: 10))
        button("New project").click()
        let name = app.textFields["project-name"].firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10), "nowhere to name it")
        name.click()
        app.typeText("Garden")
        shot("70-project-new")
        app.buttons["Create"].firstMatch.click()
        waitForText("This chat runs Garden", timeout: 20)
        shot("71-project-empty")

        composer.click()
        app.typeText("PILOT_START -: beds: dig the beds")
        app.typeKey(.return, modifierFlags: [])
        let result = app.windows.buttons.matching(NSPredicate(format: "label BEGINSWITH 'beds' AND label CONTAINS 'finished'")).firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 30), "its task did not report to it")
        sleep(1)
        shot("72-project-chat")
        result.click()
        waitForText("started this session", timeout: 10)
        shot("73-project-task")
        app.windows.toolbars.buttons["Back"].firstMatch.click()
        XCTAssertTrue(result.waitForExistence(timeout: 10), "back does not lead to the project's chat")

        // What its sessions have going shows in the toolbar, with a list that stops them.
        composer.click()
        for prompt in ["PILOT_START -: watering: BACKGROUND sleep 611", "PILOT_START -: compost: ASK_QUESTIONS 1"] {
            app.typeText(prompt)
            app.typeKey(.return, modifierFlags: [])
            sleep(3)
        }
        XCTAssertTrue(app.windows.toolbars.buttons["1 background job running"].firstMatch.waitForExistence(timeout: 20), "no jobs glyph")
        let running = app.windows.toolbars.buttons["1 session running"].firstMatch
        XCTAssertTrue(running.waitForExistence(timeout: 20), "no sessions glyph")
        running.click()
        let stop = app.sheets.buttons["Stop compost"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 10), "not in the list")
        shot("79-project-running")
        stop.click()
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: stop)
        wait(for: [gone], timeout: 20)
        shot("79-project-stopped")
        app.typeKey(.escape, modifierFlags: [])
        sleep(1)
        tab("tasks").click()
        XCTAssertTrue(button("Garden · ").waitForExistence(timeout: 10), "not under Tasks by its project")
        shot("74-project-tasks")

        tab("todos").click()
        let add = app.windows.buttons["Add a todo to Garden"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 10), "no list for the project")
        add.click()
        app.typeText("water it\r")
        XCTAssertTrue(app.windows.buttons["Todo 1, water it"].firstMatch.waitForExistence(timeout: 10), "the todo did not come back")
        shot("75-project-todos")

        tab("chat").click()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.click()
        app.typeText("PILOT_TELL Garden: water the roses")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(button("Passed on to its chat").waitForExistence(timeout: 30), "pilot did not pass it on")
        shot("76-project-told")
        button("Passed on to its chat").click()
        waitForText("from pilot", timeout: 10)
        waitForText("water the roses", timeout: 10)
        sleep(1)
        shot("77-project-from-pilot")

        tab("projects").click()
        XCTAssertTrue(button("New project").waitForExistence(timeout: 10))
        shot("78-projects")
    }

    func testScreens() throws {
        try launch("GIT")
        open("feature/git-view")

        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(button("Stage all").waitForExistence(timeout: 10))
        shot("10-git-changes")
        for tab in ["History", "Branches", "Stashes"] {
            segment(tab).click()
            sleep(1)
            shot("11-git-\(tab.lowercased())")
        }

        app.typeKey("3", modifierFlags: .command)
        XCTAssertTrue(button("CHANGELOG.md").waitForExistence(timeout: 10))
        shot("12-files")
        button("CHANGELOG.md").click()
        XCTAssertTrue(app.textViews["editor"].waitForExistence(timeout: 10))
        app.buttons["Edit"].firstMatch.click()
        app.textViews["editor"].click()
        app.typeText("edited on the Mac ")
        XCTAssertTrue(app.buttons["Save"].firstMatch.isEnabled)
        app.typeKey("s", modifierFlags: .command)
        sleep(2)
        XCTAssertFalse(app.buttons["Save"].firstMatch.isEnabled, "still unsaved")
        shot("13-editor")

        app.typeKey("4", modifierFlags: .command)
        sleep(3)
        app.typeText("echo mac-$((40 + 2))\n")
        sleep(2)
        shot("14-terminal")

        app.typeKey("1", modifierFlags: .command)
        XCTAssertTrue(composer.waitForExistence(timeout: 5))

        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(app.buttons["Start here"].waitForExistence(timeout: 10))
        sleep(1)
        shot("15-new-session")
        app.buttons["Start here"].click()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        sleep(1)
        app.typeText("a session from the Mac")
        app.typeKey(.return, modifierFlags: [])
        waitForText("echo: a session from the Mac", timeout: 30)
        shot("17-created-session")

        app.typeKey(",", modifierFlags: .command)
        sleep(2)
        XCTAssertEqual(app.windows.count, 2, "settings is a window of its own")
        shot("16-settings")
    }

    func testFiles() throws {
        try launch("FILES")
        open("editor")
        // A file any Mac has, that is neither a picture nor in a sandbox.
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([NSURL(fileURLWithPath: "/etc/hosts")])
        app.typeKey("v", modifierFlags: .command)
        XCTAssertTrue(button("Remove hosts").waitForExistence(timeout: 10))
        sleep(2)
        app.typeText("read this")
        shot("50-attached")
        app.typeKey(.return, modifierFlags: [])
        waitForText("pios-upload-", timeout: 15)
        shot("51-sent")

        app.typeKey("3", modifierFlags: .command)
        // Shown first: the folder is hidden only once Show Hidden is off.
        XCTAssertTrue(button(".github").waitForExistence(timeout: 10))
        // Which of the two holds a menu's name depends on the macOS release.
        let folderActions = NSPredicate(format: "label == %@ OR title == %@", "Folder actions", "Folder actions")
        app.descendants(matching: .any).matching(folderActions).firstMatch.click()
        sleep(1)
        shot("52-folder-menu")
        app.menuItems["Show Hidden"].firstMatch.click()
        sleep(1)
        XCTAssertFalse(button(".github").exists, "still shows hidden files")
        shot("53-hidden-off")
    }

    func testArtifacts() throws {
        try launch("ARTIFACTS")
        open("checkout")
        XCTAssertTrue(button("Checkout mockup").waitForExistence(timeout: 15))
        sleep(1)
        shot("90-artifacts")

        // The document, then the page, which runs: its button counts.
        button("Checkout in one page").click()
        waitForText("Three steps become one", timeout: 10)
        shot("91-artifact-document")
        app.typeKey(.escape, modifierFlags: [])
        button("Checkout mockup").click()
        let more = app.webViews.buttons["+"].firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 15), "the page is not drawn")
        more.click()
        XCTAssertTrue(app.webViews.staticTexts["$54.00"].waitForExistence(timeout: 5), "its script doesn't run")
        shot("92-artifact-page")

        // A link asks first, with where it goes.
        app.webViews.links.firstMatch.click()
        XCTAssertTrue(waitForWords(["example.com/returns"], in: app.sheets.staticTexts, timeout: 10) != nil, "it doesn't ask")
        shot("93-artifact-link")
        // In the sheet: the Touch Bar has one of the same name, which no pointer reaches.
        app.sheets.buttons["Cancel"].firstMatch.click()
        sleep(1)
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(composer.waitForExistence(timeout: 5))

        composer.click()
        app.typeText("SHOW_ARTIFACT out/hostile.html: Hostile")
        app.typeKey(.return, modifierFlags: [])
        let hostile = app.windows.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Hostile")).firstMatch
        XCTAssertTrue(hostile.waitForExistence(timeout: 15))
        // The answer under it is still coming in, and moves it.
        waitForText("echo: SHOW_ARTIFACT out/hostile.html", timeout: 10)
        sleep(1)
        hostile.click()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 10), "it didn't open")
        let verdicts = ["Nothing got out", "Got out:"]
        XCTAssertNotNil(waitForWords(verdicts, in: app.webViews.staticTexts, timeout: 20), "it never said")
        // Its last try, to send its own window away, comes after that.
        sleep(2)
        shot("94-artifact-hostile")
        XCTAssertEqual(waitForWords(verdicts, in: app.webViews.staticTexts, timeout: 5), "Nothing got out")
    }

    /// The first of the texts with one of these in it. Read one by one: a web
    /// page's can have numbers for values, which no query for words gets past.
    /// That is slow, so only where they are, and not all of a chat's too.
    private func waitForWords(_ words: [String], in texts: XCUIElementQuery, timeout: TimeInterval) -> String? {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            for text in texts.allElementsBoundByIndex where text.exists {
                let said = [text.label, text.value as? String ?? ""]
                if let found = said.first(where: { said in words.contains { said.contains($0) } }) { return found }
            }
            usleep(300_000)
        } while Date() < deadline
        return nil
    }

    func testMarkdown() throws {
        try launch("MARKDOWN")
        open("markdown")
        shot("20-markdown")
        waitForText("deploy/k8s.yaml", timeout: 10)
        // One text view per table: a view per cell makes scrolling late.
        let table = NSPredicate(format: "value CONTAINS %@ AND value CONTAINS %@", "src/server.ts", "deploy/k8s.yaml")
        XCTAssertTrue(app.windows.textViews.matching(table).firstMatch.exists, "table is not one text")
    }

    /// A row with less thinking and a longer reply than the one before it
    /// keeps all of its thinking, and the chat ends where the reply does.
    func testThinkingKeepsItsHeight() throws {
        try launch("THINKING")
        open("short")
        for prompt in ["LONG_THINKING 6 1", "LONG_THINKING 3 3"] {
            app.typeText(prompt)
            app.typeKey(.return, modifierFlags: [])
            waitForText("echo: \(prompt)", timeout: 40)
        }
        sleep(2)
        shot("32-thinking")
        let thinking = app.windows.staticTexts.matching(NSPredicate(format: "value BEGINSWITH %@", "Thought 1:"))
        let heights = thinking.allElementsBoundByIndex.map(\.frame.height)
        let (three, six) = (try XCTUnwrap(heights.min()), try XCTUnwrap(heights.max()))
        XCTAssertLessThan(three, six, "found only one thinking text")
        XCTAssertGreaterThan(three, six * 0.4, "three paragraphs of thinking are cut short beside six")

        let transcript = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.4))
        for _ in 0 ..< 10 { transcript.scroll(byDeltaX: 0, deltaY: -30) }
        sleep(2)
        shot("33-thinking-end")
        let last = app.windows.textViews.matching(NSPredicate(format: "value == %@", "echo: LONG_THINKING 3 3")).firstMatch
        XCTAssertLessThan(composer.frame.minY - last.frame.maxY, 160, "blank space under the last reply")
    }

    /// Scrolled up with a wheel, which has no gesture phases, the transcript
    /// stays there instead of snapping back to its end.
    func testWheelScrollHolds() throws {
        try launch("LONG")
        open("paged")
        sleep(1)
        shot("30-long")
        XCTAssertFalse(button("Scroll to latest").exists, "did not open at the end")
        // One event moves a few lines at most, however large its delta.
        let transcript = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.4))
        for _ in 0 ..< 40 { transcript.scroll(byDeltaX: 0, deltaY: 30) }
        sleep(2)
        shot("31-long-scrolled")
        XCTAssertTrue(button("Scroll to latest").exists, "snapped back to the end")
        button("Scroll to latest").click()
        sleep(2)
        XCTAssertFalse(button("Scroll to latest").exists)
    }
}
