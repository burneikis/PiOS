import SwiftUI
import UIKit

/// Read-only text with real range selection. SwiftUI's `Text` on iOS can
/// only copy itself whole, which is useless for picking a line out of an
/// answer. A whole reply is one of these, so a selection can run across its
/// paragraphs, headings and code.
struct SelectableText: UIViewRepresentable {
    let text: NSAttributedString

    func makeUIView(context: Context) -> DecoratedTextView {
        let view = DecoratedTextView.make()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.dataDetectorTypes = []
        view.linkTextAttributes = [
            .foregroundColor: UIColor(Theme.text),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        view.tintColor = UIColor(Theme.link)
        // Let SwiftUI decide the width; the text wraps to whatever it gets.
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.attributedText = text
        view.delegate = view
        view.onReply = context.environment.replyAction
        return view
    }

    func updateUIView(_ view: DecoratedTextView, context: Context) {
        view.onReply = context.environment.replyAction
        // Reassigning identical text would drop a selection mid-stream.
        if !view.attributedText.isEqual(to: text) {
            view.attributedText = text
            view.setNeedsLayout()
        }
    }

    /// Measured off-screen and cached per width, rather than by asking the
    /// view: a layout pass asks several times, and the view lays its whole
    /// text out for each answer, which for a long reply is a frame or more
    /// every time.
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: DecoratedTextView, context: Context) -> CGSize? {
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
/// every code block. TextKit 2 sizes a text view by walking the caret
/// positions of its whole text whenever the text is set, which takes
/// seconds for a long reply.
final class DecoratedTextView: UITextView, UITextViewDelegate {
    /// Replies to the message this is, in a chat where that can be done.
    var onReply: (() -> Void)?
    private var copyButtons: [CopyButton] = []

    static func make() -> DecoratedTextView {
        let storage = NSTextStorage()
        let layout = DecorationLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        return DecoratedTextView(frame: .zero, textContainer: container)
    }

    /// A long press selects, so replying is in the menu that comes with it.
    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard let onReply else { return nil }
        let reply = UIAction(title: "Reply", image: UIImage(systemName: "arrowshape.turn.up.left")) { [weak self] _ in
            self?.selectedTextRange = nil
            onReply()
        }
        return UIMenu(children: [reply] + suggestedActions)
    }

    /// The buttons sit inside the text view so that a tap reaches them
    /// before the selection gestures, and they scroll with the text.
    override func layoutSubviews() {
        super.layoutSubviews()
        guard let layout = layoutManager as? DecorationLayoutManager else { return }
        var blocks: [(rect: CGRect, code: String)] = []
        let storage = textStorage
        storage.enumerateAttribute(.piosCode, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let code = value as? String else { return }
            blocks.append((layout.blockRect(.code, characterRange: range, in: textContainer), code))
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
            button.frame = CGRect(x: block.rect.maxX - 36, y: block.rect.minY, width: 36, height: 32)
        }
    }
}

/// Answers on the clipboard, then says so in place for a moment.
final class CopyButton: UIButton {
    var code = ""
    private var reset: DispatchWorkItem?

    init() {
        super.init(frame: .zero)
        tintColor = UIColor(Theme.muted)
        setImage(Self.glyph("doc.on.doc"), for: .normal)
        accessibilityLabel = "Copy code"
        addAction(UIAction { [weak self] _ in self?.copy() }, for: .primaryActionTriggered)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// A larger target than the glyph, so the corner of the well takes taps.
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        bounds.insetBy(dx: -8, dy: -8).contains(point)
    }

    private func copy() {
        UIPasteboard.general.string = code
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        setImage(Self.glyph("checkmark"), for: .normal)
        reset?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.setImage(Self.glyph("doc.on.doc"), for: .normal) }
        reset = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    private static func glyph(_ name: String) -> UIImage? {
        UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: 12))
    }
}
