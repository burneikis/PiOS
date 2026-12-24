import AppKit
import SwiftTerm
import SwiftUI

struct TerminalHost: NSViewRepresentable {
    let session: TerminalSession
    let fontSize: Double

    func makeNSView(context: Context) -> TerminalView {
        let view = TerminalView(frame: .zero)
        view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
        view.terminalDelegate = context.coordinator
        view.nativeBackgroundColor = NSColor(Theme.bg)
        view.nativeForegroundColor = NSColor(Theme.text)
        view.caretColor = NSColor(Theme.accent)
        view.optionAsMetaKey = true
        session.viewReady(view)
        // Once it is in the window: typing is why someone opened a shell.
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return view
    }

    func updateNSView(_ view: TerminalView, context: Context) {
        context.coordinator.session = session
        if view.font.pointSize != fontSize {
            view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
        }
    }

    func makeCoordinator() -> TerminalCoordinator { TerminalCoordinator(session: session) }
}
