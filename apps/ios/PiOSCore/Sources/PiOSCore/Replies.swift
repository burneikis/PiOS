import Foundation

// Replies: a message of the user's that answers one particular message of a
// chat that steers, however old. Matches `protocol/src/replies.ts`.

/// Who a message in a steering chat is from: `pilot` is pilot speaking for the user in a project's chat.
public enum Speaker: String, Codable, Sendable {
    case user, agent, session, pilot
}

/// A message that can be replied to, as it is held before the reply is sent.
public struct ReplyTarget: Hashable, Codable, Sendable {
    public var entryId: String
    public var from: Speaker
    public var text: String

    public init(entryId: String, from: Speaker, text: String) {
        self.entryId = entryId
        self.from = from
        self.text = text
    }

    /// Nil when there is nothing to reply to: it has no words, or is not on disk yet.
    public init?(_ message: AgentMessage, entryId: String?) {
        guard let entryId, let said = spoken(message) else { return nil }
        self.init(entryId: entryId, from: said.from, text: said.text)
    }

    /// The text as a line without its markup, for showing small.
    public var line: String {
        text.replacingOccurrences(of: #"(?m)^\s*(#+|>|```.*$)\s*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\*\*|`"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }
}

/// What a message replies to, and the user's own words.
public struct MessageReply: Hashable, Sendable {
    static let tag = "pios-reply"

    public var to: ReplyTarget
    /// The place of what it answers in the whole chat, as the agent counts it.
    public var number: Int
    public var text: String

    public init?(text: String) {
        guard text.hasPrefix("<\(Self.tag) "), let end = text.range(of: "\n</\(Self.tag)>"),
              let tagged = TaggedMessage(tag: Self.tag, text: String(text[..<end.upperBound])),
              let entryId = tagged.attrs["entry"], let number = tagged.attrs["number"].flatMap(Int.init)
        else { return nil }
        to = ReplyTarget(
            entryId: entryId, from: tagged.attrs["from"].flatMap(Speaker.init(rawValue:)) ?? .agent,
            text: tagged.text(after: "It said:")
        )
        self.number = number
        self.text = String(text[end.upperBound...].drop(while: \.isWhitespace))
    }
}

/// The words the user typed, without what they reply to.
public func typedText(_ text: String) -> String { MessageReply(text: text)?.text ?? text }

/// What a message in a steering chat says and who says it, or nil when there are no words in it.
public func spoken(_ message: AgentMessage) -> (from: Speaker, text: String)? {
    guard message.role == .user || message.role == .assistant else { return nil }
    let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    if message.role == .assistant { return (.agent, text) }
    if let result = SubSessionResult(text: text) {
        return (.session, "\(result.handle) \"\(result.name)\" \(result.status.rawValue): \(result.answer)")
    }
    if let question = SessionQuestion(text: text) {
        return (.session, "\(question.handle) \"\(question.name)\" asked: \(question.text)")
    }
    if let passedOn = pilotMessage(text) { return (.pilot, passedOn) }
    return (.user, typedText(text))
}

extension ContentPart {
    /// Whether a chat that steers shows this part of a turn. The thinking and
    /// what was looked up are not an answer, but words and cards are, and so
    /// is what the user was asked.
    public func showsInSteeringChat(_ tools: [String: ToolExecution]) -> Bool {
        switch self {
        case let .text(text): return !text.allSatisfy(\.isWhitespace)
        case .thinking: return false
        case .image: return true
        case let .toolCall(call):
            switch call.name {
            case "session_start", "ask_user": return true
            case "sessions_list": return tools[call.id]?.listedSessions != nil
            case "todos": return tools[call.id]?.shownTodos != nil
            default: return tools[call.id]?.messagedProject != nil
            }
        }
    }
}

extension SessionView {
    /// A chat that steers as a conversation: without the turns that show
    /// nothing there, which would each leave a gap.
    public var conversation: SessionView {
        var view = self
        view.items = items.filter { item in
            switch item {
            case let .streaming(partial):
                return partial.content.contains { part in
                    if case let .text(text, _) = part { return !text.allSatisfy(\.isWhitespace) }
                    return false
                }
            case let .message(_, message, _, failedAttempts):
                return message.role != .assistant || message.turnFailure != nil || message.stopReason == "aborted"
                    || failedAttempts > 0 || message.content.contains { $0.showsInSteeringChat(tools) }
            case .compaction, .pending:
                return true
            }
        }
        return view
    }
}
