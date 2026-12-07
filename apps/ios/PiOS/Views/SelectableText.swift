import SwiftUI
import UIKit

/// Read-only text with real range selection. SwiftUI's `Text` on iOS can
/// only copy itself whole, which is useless for picking a line out of an
/// answer.
struct SelectableText: UIViewRepresentable {
    let text: NSAttributedString

    func makeUIView(context: Context) -> UITextView {
        // TextKit 1. TextKit 2 sizes a text view by walking the caret
        // positions of its whole text whenever the text is set, which takes
        // seconds for a long reply.
        let view = UITextView(usingTextLayoutManager: false)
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

    func updateUIView(_ view: UITextView, context: Context) {
        // Reassigning identical text would drop a selection mid-stream.
        if !view.attributedText.isEqual(to: text) {
            view.attributedText = text
        }
    }

    /// Measured with the typesetter and cached per width, rather than by
    /// asking the view: a layout pass asks several times, and the view lays
    /// its whole text out for each answer, which for a long reply is a frame
    /// or more every time.
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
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
            // Same geometry as the view: no container inset, no line padding.
            let size = text.boundingRect(
                with: CGSize(width: width, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                context: nil
            ).size
            sizes[width] = size
            return size
        }
    }
}
