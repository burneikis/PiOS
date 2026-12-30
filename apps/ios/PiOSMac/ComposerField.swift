import AppKit
import SwiftUI

/// Keys the suggestion list takes while it is up.
enum ComposerKey { case up, down, tab }

/// The message field. A text view rather than `TextField`, for the keys and
/// the clipboard: Return sends while Shift or Option Return breaks the line,
/// and a file or image pasted or dropped becomes an attachment.
struct ComposerField: NSViewRepresentable {
    let placeholder: String
    @Binding var text: String
    let monospaced: Bool
    /// A change puts the cursor in the field.
    let focusRequest: Int
    let onSubmit: () -> Void
    /// True when the key was used.
    let onKey: (ComposerKey) -> Bool
    let onImages: ([Data]) -> Void
    let onFiles: ([URL]) -> Void
    /// Set for vim keys, which say here what mode they are in.
    var vim: Binding<String?>? = nil

    private static let maxLines: CGFloat = 12

    private var font: NSFont {
        monospaced ? .monospacedSystemFont(ofSize: 13, weight: .regular) : .systemFont(ofSize: Theme.bodySize)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let view = ComposerTextView(frame: .zero)
        view.delegate = context.coordinator
        view.isRichText = false
        view.importsGraphics = false
        view.allowsUndo = true
        view.drawsBackground = false
        view.textColor = NSColor(Theme.text)
        view.insertionPointColor = NSColor(Theme.accent)
        view.textContainerInset = NSSize(width: 0, height: 4)
        view.textContainer?.lineFragmentPadding = 0
        view.textContainer?.widthTracksTextView = true
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.autoresizingMask = .width
        // Prompts carry code and paths, which these would rewrite.
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.setAccessibilityIdentifier("composer")
        view.setAccessibilityPlaceholderValue(placeholder)
        view.placeholder = placeholder

        let scroll = NSScrollView()
        scroll.documentView = view
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let view = scroll.documentView as? ComposerTextView else { return }
        view.onImages = onImages
        view.onFiles = onFiles
        if context.coordinator.focusRequest != focusRequest {
            context.coordinator.focusRequest = focusRequest
            DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        }
        if view.font != font { view.font = font }
        // What is still being composed is not in the binding, so then the two
        // differ anyway: only a text the app changed, as a send does, is news.
        let isNews = text != context.coordinator.synced
        context.coordinator.synced = text
        if view.string != text, isNews || !view.hasMarkedText() {
            context.coordinator.replacing = true
            view.endComposing()
            view.string = text
            context.coordinator.replacing = false
            view.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
            view.scrollRangeToVisible(view.selectedRange())
            view.needsDisplay = true
            view.vim?.compose(text)
        }
        view.useVim(vim)
    }

    /// As tall as the text, up to a limit past which it scrolls.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        let line = NSLayoutManager().defaultLineHeight(for: font)
        // A trailing line break has no glyphs of its own to measure.
        let content = text.isEmpty ? " " : text.hasSuffix("\n") ? text + " " : text
        let fitted = context.coordinator.measure.size(of: NSAttributedString(string: content, attributes: [.font: font]), width: width)
        return CGSize(width: width, height: ceil(min(max(fitted.height, line), line * Self.maxLines)) + 8)
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerField
        let measure = TextMeasure()
        var focusRequest: Int
        /// The text the view and the binding last agreed on.
        var synced = ""
        /// While the app's text goes in, what the view reports is on its way out.
        var replacing = false

        init(parent: ComposerField) {
            self.parent = parent
            focusRequest = parent.focusRequest
        }

        func textDidChange(_ notification: Notification) {
            guard !replacing, let view = notification.object as? NSTextView else { return }
            synced = view.string
            parent.text = synced
            // The placeholder comes and goes with the text.
            view.needsDisplay = true
            (view as? ComposerTextView)?.vim?.viewChanged()
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            // While typing, the text's own notice is still to come.
            guard let view = notification.object as? ComposerTextView, view.string == parent.text else { return }
            view.vim?.viewChanged()
        }

        func textView(_ textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.insertNewline(_:)):
                if NSApp.currentEvent?.modifierFlags.contains(.shift) == true {
                    textView.insertNewlineIgnoringFieldEditor(nil)
                } else {
                    parent.onSubmit()
                }
                return true
            case #selector(NSResponder.moveUp(_:)): return parent.onKey(.up)
            case #selector(NSResponder.moveDown(_:)): return parent.onKey(.down)
            case #selector(NSResponder.insertTab(_:)):
                // Never a tab in a prompt; without a suggestion it moves on.
                if !parent.onKey(.tab) { textView.window?.selectNextKeyView(nil) }
                return true
            default: return false
            }
        }
    }
}

final class ComposerTextView: NSTextView {
    var placeholder = ""
    var onImages: ([Data]) -> Void = { _ in }
    var onFiles: ([URL]) -> Void = { _ in }
    private(set) var vim: VimKeys?

    func useVim(_ note: Binding<String?>?) {
        if let note, let vim {
            vim.note = note
        } else if let note {
            vim = VimKeys(view: self, note: note)
        } else if let vim {
            vim.detach()
            self.vim = nil
        }
    }

    override func keyDown(with event: NSEvent) {
        if vim?.press(event) != true { super.keyDown(with: event) }
    }

    /// Takes what an input method is still composing as typed. An inline
    /// prediction is marked text too, but nobody typed it, so it goes.
    func endComposing() {
        guard hasMarkedText() else { return }
        // Told of a change, AppKit withdraws a prediction by itself. Unmarking
        // it instead can throw, over a range that is no longer there.
        didChangeText()
        if hasMarkedText() {
            unmarkText()
            // Or the input method carries on with the text it had.
            inputContext?.discardMarkedText()
        }
        didChangeText()
    }

    override func becomeFirstResponder() -> Bool { focusChanged(super.becomeFirstResponder()) }

    override func resignFirstResponder() -> Bool { focusChanged(super.resignFirstResponder()) }

    private func focusChanged(_ did: Bool) -> Bool {
        // The window names its new first responder only after this returns.
        placeCursorSoon()
        return did
    }

    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        placeCursorSoon()
    }

    private func placeCursorSoon() {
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

    /// An opened session is there to be written to.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            window.makeFirstResponder(self)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, !hasMarkedText(), let font else { return }
        (placeholder as NSString).draw(
            at: NSPoint(x: textContainerInset.width, y: textContainerInset.height),
            withAttributes: [.font: font, .foregroundColor: NSColor(Theme.muted)]
        )
    }

    override func paste(_ sender: Any?) {
        if vim?.paste() == true { return }
        let pasteboard = NSPasteboard.general
        // Files first: the text beside them is only their names.
        let files = Clipboard.files(on: pasteboard)
        guard files.isEmpty else { return onFiles(files) }
        // A copied selection may carry a picture of itself: the text wins.
        if pasteboard.string(forType: .string) != nil {
            pasteAsPlainText(sender)
            return
        }
        let images = Clipboard.images(on: pasteboard)
        if images.isEmpty { pasteAsPlainText(sender) } else { onImages(images) }
    }

    /// Paste is off in a plain text view when only an image is there.
    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), Clipboard.hasImages || !Clipboard.files(on: .general).isEmpty { return true }
        if vim != nil, item.action == #selector(undo(_:)) || item.action == #selector(redo(_:)) { return true }
        return super.validateUserInterfaceItem(item)
    }

    override var acceptableDragTypes: [NSPasteboard.PasteboardType] {
        super.acceptableDragTypes + [.fileURL, .png, .tiff]
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        takes(sender) ? .copy : super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        takes(sender) ? .copy : super.draggingUpdated(sender)
    }

    /// Asked on every move, so it looks at types and never reads an image.
    private func takes(_ sender: NSDraggingInfo) -> Bool {
        let pasteboard = sender.draggingPasteboard
        return !Clipboard.files(on: pasteboard).isEmpty || pasteboard.availableType(from: [.png, .tiff]) != nil
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let files = Clipboard.files(on: sender.draggingPasteboard)
        if !files.isEmpty {
            onFiles(files)
            return true
        }
        let images = Clipboard.images(on: sender.draggingPasteboard)
        guard !images.isEmpty else { return super.performDragOperation(sender) }
        onImages(images)
        return true
    }
}
