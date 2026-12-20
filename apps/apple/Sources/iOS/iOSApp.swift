import SwiftUI
import UIKit
import Combine

@main
struct PicodeApp: App {
    @StateObject private var model = AppModel()
    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .background(KeyInstaller(model: model))
        }
    }
}

enum Clipboard {
    static func copy(_ s: String) { UIPasteboard.general.string = s }
}

/// Hardware-keyboard layer. `.onKeyPress` never fired in the simulator, so keys are
/// UIKeyCommands on the root controller: they sit above any focused text field in the
/// responder chain. While a field has the keyboard only Escape and Ctrl/Alt combos are
/// registered, so typing is never intercepted.
struct KeyInstaller: UIViewControllerRepresentable {
    let model: AppModel
    func makeUIViewController(context: Context) -> InstallerVC { InstallerVC(model: model) }
    func updateUIViewController(_ vc: InstallerVC, context: Context) { vc.refresh() }
}

final class InstallerVC: UIViewController {
    let model: AppModel
    private var installed: [UIKeyCommand] = []
    private var installedTyping: Bool?
    private var sub: AnyCancellable?
    init(model: AppModel) { self.model = model; super.init(nibName: nil, bundle: nil); view.isUserInteractionEnabled = false }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        KeyRouter.model = model
        // The app struct never reads the model, so SwiftUI would not call update on its own.
        sub = model.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] _ in
            DispatchQueue.main.async { self?.refresh() }
        }
        refresh()
    }

    func refresh() {
        guard let root = view.window?.rootViewController else { return }
        let typing = MainActor.assumeIsolated { model.typing }
        guard typing != installedTyping else { return }
        installedTyping = typing
        installed.forEach { root.removeKeyCommand($0) }
        installed = KeyRouter.commands(typing: typing)
        installed.forEach { root.addKeyCommand($0) }
    }
}

extension UIViewController {
    @objc func picodeKey(_ c: UIKeyCommand) { KeyRouter.handle(c) }
}

enum KeyRouter {
    nonisolated(unsafe) static var model: AppModel?

    static func commands(typing: Bool) -> [UIKeyCommand] {
        var out: [UIKeyCommand] = []
        func add(_ input: String, _ mods: UIKeyModifierFlags, priority: Bool = false) {
            let c = UIKeyCommand(input: input, modifierFlags: mods, action: #selector(UIViewController.picodeKey(_:)))
            c.wantsPriorityOverSystemBehavior = priority
            out.append(c)
        }
        let letters = (97...122).map { String(UnicodeScalar($0)!) }
        let digits = (0...9).map(String.init)
        let punct = Array("[]\\;',./-=`").map(String.init)
        let named = [UIKeyCommand.inputEscape, UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow,
                     UIKeyCommand.inputLeftArrow, UIKeyCommand.inputRightArrow]
        for n in named { add(n, [], priority: true) }
        for ch in letters + digits + punct + [" ", "\t"] {
            for mods: UIKeyModifierFlags in [.control, .alternate, [.control, .shift]] { add(ch, mods, priority: true) }
        }
        if typing { return out }
        for n in named.dropFirst() { for m: UIKeyModifierFlags in [.control, .alternate] { add(n, m) } }
        add("\r", []); add(UIKeyCommand.inputDelete, []); add("\u{8}", [])
        for ch in letters + digits + punct + [" ", "\t"] { add(ch, []) }
        // Printable shifted characters arrive as their own input.
        for ch in letters.map({ $0.uppercased() }) + Array("!@#$%^&*()_+{}|:\"<>?~").map(String.init) { add(ch, []) }
        return out
    }

    static func handle(_ c: UIKeyCommand) {
        guard let input = c.input, let model else { return }
        let m = c.modifierFlags
        let ctrl = m.contains(.control), alt = m.contains(.alternate)
        var shift = m.contains(.shift)
        let name: String
        switch input {
        case UIKeyCommand.inputEscape: name = "Escape"
        case UIKeyCommand.inputUpArrow: name = "Up"
        case UIKeyCommand.inputDownArrow: name = "Down"
        case UIKeyCommand.inputLeftArrow: name = "Left"
        case UIKeyCommand.inputRightArrow: name = "Right"
        case "\r": name = "Enter"
        case "\t": name = "Tab"
        case " ": name = "Space"
        case "\u{8}": name = "Backspace"
        default:
            name = input
            if input.count == 1 { shift = false }
        }
        let text: String? = (name.count == 1 || name == "Space") && !ctrl && !alt ? input : nil
        MainActor.assumeIsolated {
            let ev = KeyEvent(key: Key(name: name, ctrl: ctrl, alt: alt, shift: shift, cmd: false), text: text, inTextInput: model.typing)
            _ = model.handleKey(ev)
        }
    }
}
