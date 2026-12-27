import PiOSCore
import SwiftUI

/// Where a message is: an entry of one chat.
struct EntryPlace: Equatable {
    var sessionId: String
    var entryId: String
}

extension EnvironmentValues {
    /// Replies to the message this is part of, where there is one to reply to.
    @Entry var replyAction: (() -> Void)?
    /// A text as wide as its words rather than as the space it is given.
    @Entry var hugsText = false
}

/// A message in a chat that steers, with the ways to reply to it: a swipe on a
/// phone, a button beside it on a Mac, and "Reply" in the menus of both.
struct ReplyRow<Content: View>: View {
    let target: ReplyTarget?
    let sessionId: String
    @ViewBuilder let content: Content
    @Environment(AppModel.self) private var model

    var body: some View {
        let found = target != nil && model.foundEntry == target.map { EntryPlace(sessionId: sessionId, entryId: $0.entryId) }
        content
            .environment(\.replyAction, reply)
            // Lit for a moment when a quote led here, so the eye finds it.
            .background {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(Theme.link.opacity(found ? 0.16 : 0))
                    .padding(-6)
                    .animation(.easeOut(duration: 0.4), value: found)
            }
            .modifier(SwipeToReply(reply: reply))
            .accessibilityActions {
                if let reply { Button("Reply", action: reply) }
            }
    }

    private var reply: (() -> Void)? {
        guard let target else { return nil }
        return { model.startReply(to: target, in: sessionId) }
    }
}

/// What a reply answers, and how to name who said it.
struct QuotedMessage: Hashable {
    var to: ReplyTarget
    /// Who the agent goes by: pilot, or its project.
    var agent: String
    var sessionId: String

    var speaker: String {
        switch to.from {
        case .user: return "You"
        case .agent: return agent
        case .session: return "Session"
        case .pilot: return "pilot"
        }
    }
}

/// The message a reply answers, over the reply's words. A tap goes to it.
struct ReplyQuote: View {
    let quote: QuotedMessage
    var lines = 2
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.seekingEntry = EntryPlace(sessionId: quote.sessionId, entryId: quote.to.entryId)
        } label: {
            VStack(alignment: .leading, spacing: 1) {
                Text(quote.speaker).fontWeight(.semibold).foregroundStyle(Theme.text)
                Text(quote.to.line).foregroundStyle(Theme.muted).lineLimit(lines).multilineTextAlignment(.leading)
                    // A bubble measures both lines, then squeezes them into one.
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 13))
            .padding(.leading, 10)
            .overlay(alignment: .leading) { Capsule().fill(Theme.muted).frame(width: 2) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows the message")
        .accessibilityIdentifier("reply-quote")
    }
}

/// The same over the field, while the reply is being written.
struct ReplyBar: View {
    let quote: QuotedMessage
    let onCancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            ReplyQuote(quote: quote, lines: 1).frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onCancel) {
                Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).frame(width: 36, height: 36)
            }
            .iconButton()
            .foregroundStyle(Theme.muted)
            .accessibilityLabel("Cancel reply")
        }
        .padding(.leading, 8)
    }
}

/// In a chat that steers the agent is someone to talk to, so its words get a
/// surface as the user's do, on the other side.
struct AgentBubble: View {
    let text: String

    var body: some View {
        MarkdownText(text: text)
            .environment(\.hugsText, true)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Theme.panel))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.line))
            .modifier(HoverReply(edge: .trailing, reserved: true))
            .padding(.trailing, bubbleMargin)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A reply button beside a message while the pointer is on it. Mac only: a
/// phone has the swipe.
struct HoverReply: ViewModifier {
    let edge: HorizontalEdge
    /// Keeps its room before there is something to reply to, so nothing moves then.
    let reserved: Bool
    #if os(macOS)
    @Environment(\.replyAction) private var reply
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .padding(edge == .leading ? .leading : .trailing, reserved ? 36 : 0)
            .overlay(alignment: edge == .leading ? .leading : .trailing) {
                if let reply {
                    Button(action: reply) {
                        Image(systemName: "arrowshape.turn.up.left")
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 32, height: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Reply")
                    .accessibilityLabel("Reply")
                    .opacity(hovering ? 1 : 0)
                }
            }
            .contentShape(Rectangle())
            .onHover { hovering = $0 }
    }
    #else
    func body(content: Content) -> some View { content }
    #endif
}

#if os(macOS)
private let bubbleMargin: CGFloat = 12
#else
private let bubbleMargin: CGFloat = 48
#endif
