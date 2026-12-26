import XCTest
@testable import PiOSCore

final class LocalServerTests: XCTestCase {
    func testFindsTheLinkAmongShellNoise() {
        let output = """
        Last login: Sat Dec 26 on ttys001
        nvm: using node v24

        Pair this device within 10 minutes:

          http://127.0.0.1:4111/#pt=abc_DEF-123

          confirmation code: 042117
          expires: 5:12:03 PM

          endpoint key: local
        """
        XCTAssertEqual(LocalServerCommand.pairingLink(in: output), "http://127.0.0.1:4111/#pt=abc_DEF-123")
    }

    func testNoLinkWhenPairFailed() {
        XCTAssertNil(LocalServerCommand.pairingLink(in: "zsh: command not found: node\n"))
        // Only the loopback link the app can reach; a relay link is not one.
        XCTAssertNil(LocalServerCommand.pairingLink(in: "https://relay.example/#pt=abc"))
    }

    func testRunsInAnShShellOnly() {
        XCTAssertEqual(LocalServerCommand.shell(from: ["SHELL": "/opt/homebrew/bin/bash"]), "/opt/homebrew/bin/bash")
        XCTAssertEqual(LocalServerCommand.shell(from: ["SHELL": "/opt/homebrew/bin/fish"]), "/bin/zsh")
        XCTAssertEqual(LocalServerCommand.shell(from: [:]), "/bin/zsh")
    }

    func testPassesTheSubcommandAfterTheScript() {
        let arguments = LocalServerCommand.arguments(["pair", "--local"])
        XCTAssertEqual(arguments.first, "-ilc")
        XCTAssertEqual(Array(arguments.suffix(3)), ["pios-server", "pair", "--local"])
        XCTAssertTrue(arguments[1].contains("unset PIOS_RELAY_URL PIOS_PUBLIC_URL"))
    }
}
