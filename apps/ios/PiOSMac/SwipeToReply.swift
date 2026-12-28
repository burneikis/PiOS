import SwiftUI

/// A Mac has a button beside the message instead: see `HoverReply`.
struct SwipeToReply: ViewModifier {
    let reply: (() -> Void)?

    func body(content: Content) -> some View { content }
}
