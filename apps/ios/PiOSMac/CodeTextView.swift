import AppKit
import SwiftUI

/// A plain-text code view: monospaced, no smart punctuation, optional
/// wrapping, find with Command F, and Tab to indent the selected lines.
struct CodeTextView: NSViewRepresentable {
    @Binding var text: String
    let editable: Bool
    let wrap: Bool
    let fontSize: Double
    let onEdit: () -> Void

    func makeNSView(context: Context) -> NSScrollView {
        let view = CodeEditorView(frame: .zero)
        view.delegate = context.coordinator
        view.isRichText = false
        view.allowsUndo = true
        view.usesFindBar = true
        view.isIncrementalSearchingEnabled = true
        view.backgroundColor = NSColor(Theme.bg)
        view.textColor = NSColor(Theme.text)
        view.insertionPointColor = NSColor(Theme.accent)
        view.textContainerInset = NSSize(width: 12, height: 8)
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.isContinuousSpellCheckingEnabled = false
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        view.isVerticallyResizable = true
        view.setAccessibilityIdentifier("editor")
        // Before the text, and whatever the size: the default font is as big.
        view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
        view.string = text

        let scroll = NSScrollView()
        scroll.documentView = view
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.backgroundColor = NSColor(Theme.bg)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? CodeEditorView, let container = view.textContainer else { return }
        if view.string != text { view.string = text }
        view.isEditable = editable
        if view.font?.pointSize != CGFloat(fontSize) { view.font = .monospacedSystemFont(ofSize: fontSize, weight: .regular) }
        guard container.widthTracksTextView != wrap || view.isHorizontallyResizable == wrap else { return }
        // Unwrapped, the container is wider than any line and the view
        // scrolls sideways: code is columnar.
        container.widthTracksTextView = wrap
        container.size = NSSize(width: wrap ? scroll.contentSize.width : .greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        view.isHorizontallyResizable = !wrap
        view.autoresizingMask = wrap ? .width : []
        scroll.hasHorizontalScroller = !wrap
        if wrap { view.setFrameSize(NSSize(width: scroll.contentSize.width, height: view.frame.height)) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: CodeTextView

        init(parent: CodeTextView) { self.parent = parent }

        func textDidChange(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.text = view.string
            parent.onEdit()
        }
    }
}

final class CodeEditorView: NSTextView {
    override func insertTab(_ sender: Any?) {
        if selectedRange().length > 0 { shiftLines(by: 1) } else { insertText("  ", replacementRange: selectedRange()) }
    }

    override func insertBacktab(_ sender: Any?) { shiftLines(by: -1) }

    /// Indents or outdents every line the selection touches, two spaces at a
    /// time, as one edit so undo covers it.
    private func shiftLines(by direction: Int) {
        guard isEditable else { return }
        let text = string as NSString
        let lines = text.lineRange(for: selectedRange())
        let block = text.substring(with: lines)
        let shifted = block.components(separatedBy: "\n").enumerated().map { index, line -> String in
            // The last element after a trailing newline is not a line.
            if index > 0, line.isEmpty, block.hasSuffix("\n") { return line }
            if direction > 0 { return "  " + line }
            return String(line.dropFirst(line.prefix(2).prefix { $0 == " " }.count))
        }.joined(separator: "\n")
        insertText(shifted, replacementRange: lines)
        setSelectedRange(NSRange(location: lines.location, length: (shifted as NSString).length))
    }
}
