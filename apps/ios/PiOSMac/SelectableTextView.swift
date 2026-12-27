import AppKit
import SwiftUI

/// Read-only text with real range selection, as on iOS: a whole reply is one
/// of these, so a selection can run across its paragraphs, headings and code.
struct SelectableText: NSViewRepresentable {
    let text: NSAttributedString

    func makeNSView(context: Context) -> DecoratedTextView {
        let view = DecoratedTextView.make()
        view.isEditable = false
        view.isSelectable = true
        view.drawsBackground = false
        view.textContainerInset = .zero
        view.textContainer?.lineFragmentPadding = 0
        view.isVerticallyResizable = false
        view.isHorizontallyResizable = false
        view.linkTextAttributes = [
            .foregroundColor: NSColor(Theme.text),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
            .cursor: NSCursor.pointingHand,
        ]
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.textStorage?.setAttributedString(text)
        view.onReply = context.environment.replyAction
        return view
    }

    func updateNSView(_ view: DecoratedTextView, context: Context) {
        view.onReply = context.environment.replyAction
        // Reassigning identical text would drop a selection mid-stream.
        guard let storage = view.textStorage, !storage.isEqual(to: text) else { return }
        storage.setAttributedString(text)
        view.needsLayout = true
        view.needsDisplay = true
    }

    /// Measured off-screen and cached per width: a layout pass asks several
    /// times, and laying a long reply out for each answer costs frames.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: DecoratedTextView, context: Context) -> CGSize? {
        let proposed = proposal.width ?? .infinity
        let width = proposed.isFinite ? proposed : CGFloat.greatestFiniteMagnitude
        let fitted = context.coordinator.size(of: text, width: width)
        // A point over, or the rounding can wrap the last word.
        let hugged = min(ceil(fitted.width) + 1, width)
        return CGSize(width: proposed.isFinite && !context.environment.hugsText ? proposed : hugged, height: ceil(fitted.height))
    }

    func makeCoordinator() -> TextMeasure { TextMeasure() }
}

/// A text view on TextKit 1 with block decorations and a copy button on
/// every code block.
final class DecoratedTextView: NSTextView {
    /// Replies to the message this is, in a chat where that can be done.
    var onReply: (() -> Void)?
    private var copyButtons: [CopyButton] = []
    /// A text view built on a container does not own the storage behind it.
    private var ownedStorage: NSTextStorage?

    static func make() -> DecoratedTextView {
        let storage = NSTextStorage()
        let layout = DecorationLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        let view = DecoratedTextView(frame: .zero, textContainer: container)
        view.ownedStorage = storage
        return view
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard onReply != nil else { return super.menu(for: event) }
        let menu = super.menu(for: event)?.copy() as? NSMenu ?? NSMenu()
        let item = NSMenuItem(title: "Reply", action: #selector(replyFromMenu), keyEquivalent: "")
        item.target = self
        menu.insertItem(item, at: 0)
        menu.insertItem(.separator(), at: 1)
        return menu
    }

    @objc private func replyFromMenu() { onReply?() }

    override func layout() {
        super.layout()
        guard let layout = layoutManager as? DecorationLayoutManager, let container = textContainer, let storage = textStorage else { return }
        var blocks: [(rect: CGRect, code: String)] = []
        storage.enumerateAttribute(.piosCode, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let code = value as? String else { return }
            blocks.append((layout.blockRect(.code, characterRange: range, in: container), code))
        }
        while copyButtons.count < blocks.count {
            let button = CopyButton()
            addSubview(button)
            copyButtons.append(button)
        }
        for (index, button) in copyButtons.enumerated() {
            guard index < blocks.count else {
                button.isHidden = true
                continue
            }
            let block = blocks[index]
            button.isHidden = false
            button.code = block.code
            button.frame = CGRect(x: block.rect.maxX - 34, y: block.rect.minY + 2, width: 30, height: 28)
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }
}

/// Answers on the clipboard, then says so in place for a moment.
final class CopyButton: NSButton {
    var code = ""
    private var reset: DispatchWorkItem?

    init() {
        super.init(frame: .zero)
        isBordered = false
        imagePosition = .imageOnly
        contentTintColor = NSColor(Theme.muted)
        show("doc.on.doc")
        setAccessibilityLabel("Copy code")
        toolTip = "Copy code"
        target = self
        action = #selector(copyCode)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// Not the text's I-beam.
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }

    @objc private func copyCode() {
        Clipboard.copy(code)
        show("checkmark")
        reset?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.show("doc.on.doc") }
        reset = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    private func show(_ symbol: String) {
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 12, weight: .regular))
    }
}
