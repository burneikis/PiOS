import SwiftUI
import AppKit

@main
struct PicodeMacApp: App {
    @StateObject private var model = AppModel()
    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .frame(minWidth: 900, minHeight: 560)
                .onAppear { KeyMonitor.install(model) }
        }
        .windowStyle(.hiddenTitleBar)
    }
}

enum Clipboard {
    static func copy(_ s: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(s, forType: .string)
    }
}

/// One local monitor sees every key before the focused view, so the keymap can claim
/// a key (return nil) or leave it to a text field or the terminal (return the event).
@MainActor
enum KeyMonitor {
    private static var token: Any?

    static func install(_ model: AppModel) {
        guard token == nil else { return }
        token = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
            // Cmd shortcuts (copy, paste, quit) stay with the system.
            if e.modifierFlags.contains(.command) { return e }
            guard let ev = keyEvent(e, typing: model.typing) else { return e }
            return MainActor.assumeIsolated { model.handleKey(ev) } ? nil : e
        }
    }

    static func keyEvent(_ e: NSEvent, typing: Bool) -> KeyEvent? {
        let f = e.modifierFlags
        let ctrl = f.contains(.control), alt = f.contains(.option), shift = f.contains(.shift)
        let named: String? = switch e.keyCode {
        case 49: "Space"
        case 36, 76: "Enter"
        case 53: "Escape"
        case 48: "Tab"
        case 51: "Backspace"
        case 117: "Delete"
        case 123: "Left"
        case 124: "Right"
        case 125: "Down"
        case 126: "Up"
        case 115: "Home"
        case 119: "End"
        case 116: "PageUp"
        case 121: "PageDown"
        default: nil
        }
        if let n = named {
            return KeyEvent(key: Key(name: n, ctrl: ctrl, alt: alt, shift: shift, cmd: false),
                            text: n == "Space" ? " " : nil, inTextInput: typing)
        }
        guard let c = e.charactersIgnoringModifiers, let first = c.first, !first.isNewline,
              first.unicodeScalars.allSatisfy({ $0.value >= 32 && !(0xF700...0xF8FF).contains($0.value) }) else { return nil }
        // Shift is implied by the character itself (J, not shift+j).
        return KeyEvent(key: Key(name: String(first), ctrl: ctrl, alt: alt, shift: false, cmd: false),
                        text: ctrl ? nil : (e.characters ?? String(first)), inTextInput: typing)
    }
}
