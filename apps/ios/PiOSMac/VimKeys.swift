import AppKit
import PiOSCore
import SwiftUI

/// Vim keys for the message field. The vim itself is `VimEditor`; this turns
/// key presses into its keys, and shows its text, cursor and selection.
@MainActor
final class VimKeys {
    let editor: VimEditor
    /// The mode, a command being typed, or what one had to say. Nil while
    /// inserting, when the field is like any other.
    var note: Binding<String?>
    private unowned let view: NSTextView
    private let block = BlockCursor(frame: .zero)
    /// The text as the view last had it.
    private var shown: [UInt16]
    /// While the view is being told, what it says back is no news.
    private var showing = false

    init(view: NSTextView, note: Binding<String?>) {
        self.view = view
        self.note = note
        editor = VimEditor(view.string)
        shown = editor.units
        editor.perform = { _ in "There is no file here." }
        editor.readClipboard = { Clipboard.string }
        editor.writeClipboard = { Clipboard.copy($0) }
        editor.visibleRange = { [weak self] in self?.visibleRange() ?? 0 ..< 0 }
        editor.place = { [weak self] in
            self?.rect(at: $0).map { VimPlace(x: $0.minX, y: $0.minY, height: $0.height) }
        }
        view.addSubview(block)
        // Undo is vim's own: it takes back a whole command, not a key.
        view.allowsUndo = false
        compose(view.string)
    }

    func detach() {
        block.removeFromSuperview()
        view.allowsUndo = true
        view.insertionPointColor = NSColor(Theme.accent)
        view.setSelectedRange(NSRange(location: editor.cursor, length: 0))
        report(nil)
    }

    /// The app put this text in the view: a draft, a completion, or nothing
    /// once it is sent.
    func compose(_ text: String) {
        editor.compose(text)
        shown = editor.units
        show()
    }

    /// The text or selection changed in the view: typing, a click, a paste.
    func viewChanged() {
        guard !showing else { return }
        shown = units()
        editor.sync(units: shown, selection: Range(view.selectedRange()) ?? 0 ..< 0)
        // In insert mode the view is ahead, and showing would end a composition.
        if editor.isInserting { placeCursor() } else { show() }
        report()
    }

    /// False when the key is the view's own to handle.
    func press(_ event: NSEvent) -> Bool {
        guard !view.hasMarkedText(), !event.modifierFlags.contains(.command), let key = Self.key(for: event) else { return false }
        if !editor.isWaiting {
            // With no command begun Return sends, and Tab goes where it did.
            if key == .char("\t") { return false }
            let lineBreak = !event.modifierFlags.isDisjoint(with: [.shift, .option])
            if key == .enter, editor.isInserting || (editor.mode == .normal && !lineBreak) { return false }
        }
        guard editor.press(key) else { return false }
        show()
        reveal()
        return true
    }

    /// A paste into a `:` or `/` line. False when none is being typed.
    func paste() -> Bool {
        guard editor.isPrompting else { return false }
        if let text = Clipboard.string?.split(separator: "\n").first { editor.press(.text(String(text))) }
        report()
        return true
    }

    func undo(redo: Bool) {
        editor.undoFromMenu(redo: redo)
        show()
        reveal()
    }

    // MARK: Showing

    private func show() {
        showing = true
        if let edit = VimEdit(from: shown, to: editor.units) {
            // By the way typing goes, so the field knows of it.
            view.insertText(
                String(decoding: edit.new, as: UTF16.self),
                replacementRange: NSRange(location: edit.at, length: edit.old.count)
            )
            shown = editor.units
        }
        let selection = NSRange(editor.selection)
        if view.selectedRange() != selection { view.setSelectedRange(selection) }
        showing = false
        placeCursor()
        report()
    }

    private func report() { report(editor.note) }

    private func report(_ text: String?) {
        // Not inside the view update that may have asked.
        DispatchQueue.main.async { [note] in
            if note.wrappedValue != text { note.wrappedValue = text }
        }
    }

    /// Brings the cursor into view, at the height a command asked for.
    private func reveal() {
        let scroll = editor.scroll
        editor.scroll = nil
        view.scrollRangeToVisible(NSRange(location: editor.cursor, length: 0))
        guard let scroll, let clip = view.enclosingScrollView?.contentView, let line = rect(at: editor.cursor) else { return }
        let slack = clip.bounds.height - line.height
        let above = scroll == .top ? 0 : scroll == .center ? slack / 2 : slack
        let y = min(max(0, line.minY - above), max(0, view.frame.height - clip.bounds.height))
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: y))
        view.enclosingScrollView?.reflectScrolledClipView(clip)
    }

    /// The block vim shows on the character it is on; a bar when inserting.
    func placeCursor() {
        let inserting = editor.isInserting
        view.insertionPointColor = inserting ? NSColor(Theme.accent) : .clear
        guard !inserting, let rect = rect(at: editor.cursor) else {
            block.isHidden = true
            return
        }
        block.isHidden = false
        block.hollow = view.window?.firstResponder !== view
        block.frame = rect
    }

    /// Where the character at `index` is drawn, in the view's coordinates. A
    /// line's end gets the width of a space.
    private func rect(at index: Int) -> NSRect? {
        guard let window = view.window, let font = view.font else { return nil }
        let text = view.string as NSString
        let space = (" " as NSString).size(withAttributes: [.font: font])
        // An empty text has no glyph to ask about.
        if text.length == 0 {
            let origin = view.textContainerOrigin
            return NSRect(origin: NSPoint(x: origin.x + (view.textContainer?.lineFragmentPadding ?? 0), y: origin.y), size: space)
        }
        let atEnd = index >= text.length || text.character(at: index) == 10
        let range = atEnd ? NSRange(location: min(index, text.length), length: 0) : text.rangeOfComposedCharacterSequence(at: index)
        let onScreen = view.firstRect(forCharacterRange: range, actualRange: nil)
        guard onScreen.height > 0 else { return nil }
        var rect = view.convert(window.convertFromScreen(onScreen), from: nil)
        if atEnd || rect.width < 1 { rect.size.width = space.width }
        return rect
    }

    /// Copied in one go: a view's text is slow to read a character at a time.
    private func units() -> [UInt16] {
        let text = view.string as NSString
        var units = [UInt16](repeating: 0, count: text.length)
        if !units.isEmpty { text.getCharacters(&units, range: NSRange(location: 0, length: units.count)) }
        return units
    }

    private func visibleRange() -> Range<Int> {
        let page = view.visibleRect
        let first = view.characterIndexForInsertion(at: NSPoint(x: page.minX, y: page.minY + 1))
        let last = view.characterIndexForInsertion(at: NSPoint(x: page.minX, y: max(page.minY, page.maxY - 1)))
        return first ..< max(first, last)
    }

    private static func key(for event: NSEvent) -> VimKey? {
        // Before the special keys: Control H and J type Backspace and Return.
        if event.modifierFlags.contains(.control), let letter = event.charactersIgnoringModifiers?.lowercased().first,
           letter.isASCII, letter.isLetter || letter == "[" {
            return .ctrl(letter)
        }
        switch event.specialKey {
        case .leftArrow?: return .left
        case .rightArrow?: return .right
        case .upArrow?: return .up
        case .downArrow?: return .down
        case .home?: return .home
        case .end?: return .end
        case .pageUp?: return .pageUp
        case .pageDown?: return .pageDown
        case .carriageReturn?, .enter?, .newline?: return .enter
        case .delete?, .backspace?: return .backspace
        case .deleteForward?: return .delete
        default: break
        }
        if event.keyCode == 53 { return .escape }
        // A dead key types nothing yet, but vim wants the ^ or ` it is.
        let typed = event.characters.flatMap { $0.isEmpty ? nil : $0 } ?? event.charactersIgnoringModifiers
        guard let character = typed?.first, let scalar = character.unicodeScalars.first else { return nil }
        // F1 and its like come as characters of Apple's own.
        guard !character.isNewline, !(0xF700 ... 0xF8FF).contains(scalar.value) else { return nil }
        return .char(character)
    }
}

/// Drawn over the character, which stays readable through it.
private final class BlockCursor: NSView {
    var hollow = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        let color = NSColor(Theme.accent)
        if hollow {
            color.setStroke()
            NSBezierPath(rect: bounds.insetBy(dx: 0.5, dy: 0.5)).stroke()
        } else {
            color.withAlphaComponent(0.55).setFill()
            bounds.fill()
        }
    }

    /// Clicks are the text's.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
