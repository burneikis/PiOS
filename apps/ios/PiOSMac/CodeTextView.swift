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
    /// Set for vim keys.
    var vim: VimHost? = nil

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
        let replaced = view.string != text
        if replaced { view.string = text }
        view.isEditable = editable
        view.useVim(vim)
        view.vim?.editor.readOnly = !editable
        if replaced { view.vim?.load(text) }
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
            (view as? CodeEditorView)?.vim?.viewChanged()
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let view = notification.object as? CodeEditorView, view.string == parent.text else { return }
            view.vim?.viewChanged()
        }
    }
}

final class CodeEditorView: NSTextView {
    private(set) var vim: VimKeys?

    func useVim(_ host: VimHost?) {
        if let host, let vim {
            vim.host = host
        } else if let host {
            vim = VimKeys(view: self, host: host)
            focusForVim()
        } else if let vim {
            vim.detach()
            self.vim = nil
        }
    }

    /// One edit from vim, by the way typing goes, so the file knows of it.
    func replace(_ range: NSRange, with text: String) {
        insertText(text, replacementRange: range)
    }

    /// Where the character at `index` is drawn, in the view's coordinates. A
    /// line's end gets the width of a space.
    func rect(at index: Int) -> NSRect? {
        guard let window, let font else { return nil }
        let text = string as NSString
        let atEnd = index >= text.length || text.character(at: index) == 10
        let range = atEnd ? NSRange(location: min(index, text.length), length: 0) : text.rangeOfComposedCharacterSequence(at: index)
        let onScreen = firstRect(forCharacterRange: range, actualRange: nil)
        guard onScreen.height > 0 else { return nil }
        var rect = convert(window.convertFromScreen(onScreen), from: nil)
        if atEnd || rect.width < 1 { rect.size.width = (" " as NSString).size(withAttributes: [.font: font]).width }
        return rect
    }

    /// Vim is all keyboard, so the file has it from the start.
    private func focusForVim() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            window.makeFirstResponder(self)
            self.vim?.placeCursor()
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if vim != nil { focusForVim() }
    }

    override func keyDown(with event: NSEvent) {
        if vim?.press(event) != true { super.keyDown(with: event) }
    }

    override func paste(_ sender: Any?) {
        if vim?.paste() != true { super.paste(sender) }
    }

    override func becomeFirstResponder() -> Bool { focusChanged(super.becomeFirstResponder()) }

    override func resignFirstResponder() -> Bool { focusChanged(super.resignFirstResponder()) }

    private func focusChanged(_ did: Bool) -> Bool {
        // The window names its new first responder only after this returns.
        DispatchQueue.main.async { [weak self] in self?.vim?.placeCursor() }
        return did
    }

    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        guard vim != nil else { return }
        DispatchQueue.main.async { [weak self] in self?.vim?.placeCursor() }
    }

    // The menu's Undo, which without vim goes on to the window as it always did.
    @objc func undo(_ sender: Any?) { vim?.undo(redo: false) }
    @objc func redo(_ sender: Any?) { vim?.undo(redo: true) }

    override func responds(to selector: Selector!) -> Bool {
        if selector == #selector(undo(_:)) || selector == #selector(redo(_:)) { return vim != nil }
        return super.responds(to: selector)
    }

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if vim != nil, item.action == #selector(undo(_:)) || item.action == #selector(redo(_:)) { return isEditable }
        return super.validateUserInterfaceItem(item)
    }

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
