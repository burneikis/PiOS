import AppKit
import SwiftUI

/// Hands over the AppKit scroll view a SwiftUI one is drawn with.
struct ScrollViewFinder: NSViewRepresentable {
    /// Each step of a scroll by hand, a wheel without gestures included.
    var onUserScroll: () -> Void = {}
    let found: (NSScrollView) -> Void

    func makeNSView(context: Context) -> Finder {
        let view = Finder()
        view.found = found
        view.onUserScroll = onUserScroll
        return view
    }

    func updateNSView(_ view: Finder, context: Context) {
        view.found = found
        view.onUserScroll = onUserScroll
    }

    final class Finder: NSView {
        var found: (NSScrollView) -> Void = { _ in }
        var onUserScroll: () -> Void = {}

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            NotificationCenter.default.removeObserver(self)
            guard window != nil, let scrollView = enclosingScrollView else { return }
            found(scrollView)
            NotificationCenter.default.addObserver(
                self, selector: #selector(scrolled), name: NSScrollView.didLiveScrollNotification, object: scrollView
            )
        }

        @objc private func scrolled() { onUserScroll() }
    }
}
