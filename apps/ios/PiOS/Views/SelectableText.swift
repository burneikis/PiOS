import SwiftUI

extension NSAttributedString.Key {
    /// Marks a block drawn behind the text: a `MarkdownDecoration` raw value.
    static let piosBlock = NSAttributedString.Key("pios.block")
    /// The source of a code block, which its copy button puts on the clipboard.
    static let piosCode = NSAttributedString.Key("pios.code")
}

enum MarkdownDecoration: String {
    case code, quote, rule
}

/// Draws code wells, quote bars and rules behind the glyphs.
final class DecorationLayoutManager: NSLayoutManager {
    static let codePadding: CGFloat = 10

    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage, let container = textContainers.first,
              let context = currentGraphicsContext() else { return }
        let characters = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        storage.enumerateAttribute(.piosBlock, in: characters) { value, range, _ in
            guard let raw = value as? String, let kind = MarkdownDecoration(rawValue: raw) else { return }
            let rect = blockRect(kind, characterRange: range, in: container).offsetBy(dx: origin.x, dy: origin.y)
            switch kind {
            case .code:
                context.saveGState()
                context.setFillColor(PlatformColor(Theme.well).cgColor)
                context.addPath(CGPath(roundedRect: rect, cornerWidth: 8, cornerHeight: 8, transform: nil))
                context.fillPath()
                context.restoreGState()
            case .quote:
                context.setFillColor(CGColor(gray: 1, alpha: 0.15))
                context.fill(CGRect(x: rect.minX, y: rect.minY, width: 2, height: rect.height))
            case .rule:
                context.setFillColor(CGColor(gray: 1, alpha: 0.15))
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

/// Measures a text off-screen, once per width.
final class TextMeasure {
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
