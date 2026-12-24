import SwiftTerm
import SwiftUI
import UIKit

struct TerminalHost: UIViewRepresentable {
    let session: TerminalSession
    let fontSize: Double

    func makeUIView(context: Context) -> TerminalView {
        let view = TerminalView(frame: .zero, font: .monospacedSystemFont(ofSize: fontSize, weight: .regular))
        view.terminalDelegate = context.coordinator
        view.nativeBackgroundColor = UIColor(Theme.bg)
        view.nativeForegroundColor = UIColor(Theme.text)
        view.caretColor = UIColor(Theme.accent)
        view.keyboardAppearance = .dark
        view.optionAsMetaKey = true
        session.viewReady(view)
        // Focus once laid out: the keyboard is why someone opened a shell.
        DispatchQueue.main.async { _ = view.becomeFirstResponder() }
        return view
    }

    func updateUIView(_ view: TerminalView, context: Context) {
        context.coordinator.session = session
        if view.font.pointSize != fontSize {
            view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
        }
    }

    func makeCoordinator() -> TerminalCoordinator { TerminalCoordinator(session: session) }
}
