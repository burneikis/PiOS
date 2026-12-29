import XCTest

/// Takes the README's Mac screenshots, of the window alone. The rows it opens
/// are named in the sandbox scenario `showcase`; `scripts/readme-shots.sh mac`
/// fetches what CI took.
@MainActor
final class ReadmeTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
    }

    override func tearDown() async throws {
        app?.terminate()
    }

    func testReadme() throws {
        let name = "PIOS_LINK_SHOWCASE"
        guard let link = ProcessInfo.processInfo.environment[name] else { throw XCTSkip("\(name) is not set") }
        app = XCUIApplication()
        app.launchEnvironment["PIOS_PAIR_LINK"] = link.replacingOccurrences(of: "127.0.0.1", with: "localhost")
        app.launchEnvironment["PIOS_STORAGE"] = "pios-uitest-\(UUID().uuidString)"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        app.activate()

        open("offline maps", until: "Every path")
        shot("readme-chat")

        app.typeKey("2", modifierFlags: .command)
        let stage = app.windows.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Stage all")).firstMatch
        XCTAssertTrue(stage.waitForExistence(timeout: 15), "no changes to show")
        shot("readme-git")
        app.typeKey("1", modifierFlags: .command)

        open("elevation cache", until: "Which store should the cache use?")
        shot("readme-question")
    }

    private func open(_ session: String, until text: String) {
        let row = app.outlines.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", session)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "no session \(session)")
        row.click()
        let match = NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", text, text)
        let deadline = Date().addingTimeInterval(20)
        repeat {
            // A label, or a reply, whose text view holds it as its value.
            if app.windows.staticTexts.matching(match).firstMatch.exists || app.windows.textViews.matching(match).firstMatch.exists { return }
            usleep(300_000)
        } while Date() < deadline
        XCTFail("\(session) does not show \(text)")
    }

    private func shot(_ name: String) {
        // Past the end of any animation, and of the scroll bar's fade.
        sleep(3)
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
