import SwiftUI
import UIKit

/// A plain-text code view: monospaced, no autocorrect or smart punctuation,
/// optional wrapping, and the keys a phone keyboard lacks on the row above it.
struct CodeTextView: UIViewRepresentable {
    @Binding var text: String
    let editable: Bool
    let wrap: Bool
    let fontSize: Double
    let onEdit: () -> Void

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.backgroundColor = UIColor(Theme.bg)
        view.textColor = UIColor(Theme.text)
        view.tintColor = UIColor(Theme.accent)
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.spellCheckingType = .no
        view.keyboardAppearance = .dark
        view.alwaysBounceVertical = true
        view.textContainerInset = UIEdgeInsets(top: 8, left: 12, bottom: 24, right: 12)
        view.keyboardDismissMode = .interactive
        view.inputAccessoryView = context.coordinator.keyRow(for: view)
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        if view.text != text { view.text = text }
        view.isEditable = editable
        view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
        // Unwrapped, the container is wider than any line and the view
        // scrolls sideways: code is columnar.
        view.textContainer.widthTracksTextView = wrap
        if !wrap { view.textContainer.size = CGSize(width: 100_000, height: CGFloat.greatestFiniteMagnitude) }
        view.alwaysBounceHorizontal = !wrap
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: CodeTextView
        private weak var view: UITextView?

        init(parent: CodeTextView) { self.parent = parent }

        func textViewDidChange(_ textView: UITextView) {
            parent.text = textView.text
            parent.onEdit()
        }

        func keyRow(for view: UITextView) -> UIView {
            self.view = view
            let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
            bar.barStyle = .black
            bar.items = [
                UIBarButtonItem(image: UIImage(systemName: "increase.indent"), style: .plain, target: self, action: #selector(indent)),
                UIBarButtonItem(image: UIImage(systemName: "decrease.indent"), style: .plain, target: self, action: #selector(outdent)),
                UIBarButtonItem(image: UIImage(systemName: "arrow.uturn.backward"), style: .plain, target: self, action: #selector(undo)),
                UIBarButtonItem(image: UIImage(systemName: "arrow.uturn.forward"), style: .plain, target: self, action: #selector(redo)),
                UIBarButtonItem(systemItem: .flexibleSpace),
                UIBarButtonItem(image: UIImage(systemName: "keyboard.chevron.compact.down"), style: .plain, target: self, action: #selector(done)),
            ]
            bar.tintColor = UIColor(Theme.text)
            return bar
        }

        @objc private func indent() { shiftLines(by: 1) }
        @objc private func outdent() { shiftLines(by: -1) }
        @objc private func undo() { view?.undoManager?.undo() }
        @objc private func redo() { view?.undoManager?.redo() }
        @objc private func done() { view?.resignFirstResponder() }

        /// Indents or outdents every line the selection touches, two spaces
        /// at a time, through the text view so undo covers it.
        private func shiftLines(by direction: Int) {
            guard let view, view.isEditable else { return }
            let text = view.text as NSString
            let lines = text.lineRange(for: view.selectedRange)
            let block = text.substring(with: lines)
            let shifted = block.components(separatedBy: "\n").enumerated().map { index, line -> String in
                // The last element after a trailing newline is not a line.
                if index > 0, line.isEmpty, block.hasSuffix("\n") { return line }
                if direction > 0 { return "  " + line }
                let spaces = line.prefix(2).prefix { $0 == " " }.count
                return String(line.dropFirst(spaces))
            }.joined(separator: "\n")
            guard let start = view.position(from: view.beginningOfDocument, offset: lines.location),
                  let end = view.position(from: start, offset: lines.length),
                  let range = view.textRange(from: start, to: end)
            else { return }
            view.replace(range, withText: shifted)
            view.selectedRange = NSRange(location: lines.location, length: (shifted as NSString).length)
        }
    }
}
