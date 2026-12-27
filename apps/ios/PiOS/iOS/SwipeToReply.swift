import SwiftUI
import UIKit

/// Drags a message to the right to reply to it, as Messages does.
struct SwipeToReply: ViewModifier {
    let reply: (() -> Void)?
    @State private var pulled: CGFloat = 0

    /// How far it is dragged before letting go replies.
    private static let fires: CGFloat = 56

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), ProcessInfo.processInfo.environment["NOSWIPE"] == nil {
            content
                .offset(x: pulled)
                .overlay(alignment: .leading) {
                    Image(systemName: "arrowshape.turn.up.left.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(pulled >= Self.fires ? Theme.text : Theme.muted)
                        .opacity(min(pulled / Self.fires, 1))
                        .accessibilityHidden(true)
                }
                .gesture(ReplyPan(enabled: reply != nil) { x in
                    // It gives less the further it goes, so it feels held.
                    pulled = x <= Self.fires ? max(x, 0) : Self.fires + (x - Self.fires) / 4
                } ended: { finished in
                    if finished, pulled >= Self.fires { reply?() }
                    withAnimation(.snappy(duration: 0.25)) { pulled = 0 }
                })
                .sensoryFeedback(.impact(weight: .medium), trigger: pulled >= Self.fires) { _, armed in armed }
        } else {
            // "Reply" is in the message's menu there.
            content
        }
    }
}

/// A pan that starts only on a sideways drag, so the transcript keeps the
/// others. SwiftUI's own drag gesture would hold up the scrolling.
@available(iOS 18.0, *)
private struct ReplyPan: UIGestureRecognizerRepresentable {
    let enabled: Bool
    let moved: (CGFloat) -> Void
    let ended: (Bool) -> Void

    init(enabled: Bool, moved: @escaping (CGFloat) -> Void, ended: @escaping (Bool) -> Void) {
        self.enabled = enabled
        self.moved = moved
        self.ended = ended
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Judge { Judge() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        pan.isEnabled = enabled
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        if pan.isEnabled != enabled { pan.isEnabled = enabled }
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        switch pan.state {
        case .began, .changed: moved(pan.translation(in: pan.view).x)
        case .ended: ended(true)
        case .cancelled, .failed: ended(false)
        default: break
        }
    }

    final class Judge: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view else { return false }
            let speed = pan.velocity(in: view)
            guard speed.x > 0, speed.x > abs(speed.y) * 1.5 else { return false }
            // The screen's edge leads back, or brings the list in.
            guard pan.location(in: nil).x - pan.translation(in: nil).x > 24 else { return false }
            // Code and tables scroll sideways themselves.
            var under = view.hitTest(pan.location(in: view), with: nil)
            while let current = under, current !== view {
                if let scroll = current as? UIScrollView, scroll.isScrollEnabled, scroll.contentSize.width > scroll.bounds.width + 1 { return false }
                under = current.superview
            }
            return true
        }

        /// Swiping back works from anywhere on a pushed screen, and would
        /// otherwise take the drag before a message does.
        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UIPanGestureRecognizer && !(other.view is UIScrollView)
        }
    }
}
