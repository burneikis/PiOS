import SwiftUI
import UIKit

extension NSAttributedString.Key {
    /// Marks a block drawn behind the text: a `MarkdownDecoration` raw value.
    static let piosBlock = NSAttributedString.Key("pios.block")
    /// The source of a code block, which its copy button puts on the clipboard.
    static let piosCode = NSAttributedString.Key("pios.code")
}

enum MarkdownDecoration: String {
    case code, quote, rule
}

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
        return view
    }

    func updateUIView(_ view: DecoratedTextView, context: Context) {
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
        return CGSize(width: proposed.isFinite ? proposed : ceil(fitted.width), height: ceil(fitted.height))
    }

    func makeCoordinator() -> Measure { Measure() }

    final class Measure {
        private var text: NSAttributedString?
        private var sizes: [CGFloat: CGSize] = [:]

        func size(of text: NSAttributedString, width: CGFloat) -> CGSize {
            if self.text !== text, !(self.text?.isEqual(to: text) ?? false) {
                self.text = text
                sizes = [:]
            }
            if let size = sizes[width] { return size }
            // The view's own stack, so block padding and paragraph spacing
            // come out the same as on screen.
            let storage = NSTextStorage(attributedString: text)
            let layout = DecorationLayoutManager()
            storage.addLayoutManager(layout)
            let container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = 0
            layout.addTextContainer(container)
            layout.ensureLayout(for: container)
            let used = layout.usedRect(for: container)
            let bottom = max(used.maxY, layout.decorationBottom(in: container))
            let size = CGSize(width: used.width, height: bottom)
            sizes[width] = size
            return size
        }
    }
}

/// Draws code wells, quote bars and rules behind the glyphs.
final class DecorationLayoutManager: NSLayoutManager {
    static let codePadding: CGFloat = 10

    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage, let container = textContainers.first,
              let context = UIGraphicsGetCurrentContext() else { return }
        let characters = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        storage.enumerateAttribute(.piosBlock, in: characters) { value, range, _ in
            guard let raw = value as? String, let kind = MarkdownDecoration(rawValue: raw) else { return }
            let rect = blockRect(kind, characterRange: range, in: container).offsetBy(dx: origin.x, dy: origin.y)
            switch kind {
            case .code:
                context.saveGState()
                UIColor(Theme.well).setFill()
                UIBezierPath(roundedRect: rect, cornerRadius: 8).fill()
                context.restoreGState()
            case .quote:
                UIColor.white.withAlphaComponent(0.15).setFill()
                context.fill(CGRect(x: rect.minX, y: rect.minY, width: 2, height: rect.height))
            case .rule:
                UIColor.white.withAlphaComponent(0.15).setFill()
                context.fill(CGRect(x: rect.minX, y: rect.midY.rounded(), width: rect.width, height: 1))
            }
        }
    }

    /// The whole block, edge to edge across the container, in container
    /// coordinates. A code well reaches its padding past the glyphs.
    func blockRect(_ kind: MarkdownDecoration, characterRange: NSRange, in container: NSTextContainer) -> CGRect {
        let glyphs = glyphRange(forCharacterRange: characterRange, actualCharacterRange: nil)
        var used = CGRect.null
        enumerateLineFragments(forGlyphRange: glyphs) { _, usedRect, _, _, _ in used = used.union(usedRect) }
        guard !used.isNull else { return .zero }
        let pad = kind == .code ? Self.codePadding : 0
        return CGRect(x: 0, y: max(0, used.minY - pad), width: container.size.width, height: used.height + pad * 2)
    }

    /// Where the last code well ends: a reply that ends in code needs its
    /// bottom padding counted in its height.
    func decorationBottom(in container: NSTextContainer) -> CGFloat {
        guard let storage = textStorage else { return 0 }
        var bottom: CGFloat = 0
        storage.enumerateAttribute(.piosBlock, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard value as? String == MarkdownDecoration.code.rawValue else { return }
            bottom = max(bottom, blockRect(.code, characterRange: range, in: container).maxY)
        }
        return bottom
    }
}

/// A text view on TextKit 1 with block decorations and a copy button on
/// every code block. TextKit 2 sizes a text view by walking the caret
/// positions of its whole text whenever the text is set, which takes
/// seconds for a long reply.
final class DecoratedTextView: UITextView {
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
