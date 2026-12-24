import SwiftUI
import UIKit

/// Hands over the UIKit scroll view a SwiftUI one is drawn with.
struct ScrollViewFinder: UIViewRepresentable {
    /// Unused: every scroll here is a touch, which has a scroll phase.
    var onUserScroll: () -> Void = {}
    let found: (UIScrollView) -> Void

    func makeUIView(context: Context) -> Finder {
        let view = Finder()
        view.found = found
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Finder, context: Context) {
        view.found = found
    }

    final class Finder: UIView {
        var found: (UIScrollView) -> Void = { _ in }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            var view = superview
            while let current = view, !(current is UIScrollView) { view = current.superview }
            if let scrollView = view as? UIScrollView { found(scrollView) }
        }
    }
}
