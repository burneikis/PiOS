import PiOSCore
import SwiftUI

/// One row of the transcript.
///
/// Takes only what the row shows, and compares equal while that is
/// unchanged, so a streaming turn re-renders the rows it touches rather
/// than every row on screen. Re-measuring the history's rows on every event
/// also shifted the lazy stack's estimate of the rows above, which moved
/// the reader.
struct TranscriptItem: View, Equatable {
    let item: ViewItem
    /// The tool state of this row's calls only.
    let tools: [String: ToolExecution]
    let blocked: Bool
    let running: Bool
    let sessionId: String
    let cwd: String?
    /// The session that sent this prompt, on a sub-session's first one.
    let from: String?
    /// The pause before this row, where it says something.
    let gap: String?
    /// Who the agent goes by in pilot's one chat, or a project's. Those show
    /// what was said and not the work behind it, their messages can be replied
    /// to, and they are never branched into another.
    let agent: String?
    @Environment(AppModel.self) private var model

    init(
        item: ViewItem, view: SessionView, sessionId: String, cwd: String?, from: String? = nil, gap: String? = nil, agent: String? = nil
    ) {
        self.item = item
        self.from = from
        self.gap = gap
        self.agent = agent
        tools = rowTools(item, view.tools)
        blocked = !view.dialogs.isEmpty
        // Only a queued prompt shows what the turn is doing.
        if case .pending = item { running = view.running } else { running = false }
        self.sessionId = sessionId
        self.cwd = cwd
    }

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.item == b.item && a.tools == b.tools && a.blocked == b.blocked && a.running == b.running
            && a.sessionId == b.sessionId && a.cwd == b.cwd && a.from == b.from && a.gap == b.gap
            && a.agent == b.agent
    }

    var body: some View {
        if let gap {
            VStack(alignment: .leading, spacing: Theme.turnGap) {
                TextDivider(text: gap)
                row
            }
        } else {
            row
        }
    }

    @ViewBuilder
    private var row: some View {
        switch item {
        case let .message(_, message, entryId, failedAttempts):
            if agent != nil {
                ReplyRow(target: ReplyTarget(message, entryId: entryId), sessionId: sessionId) {
                    messageRow(message, entryId: entryId, failedAttempts: failedAttempts)
                }
            } else {
                messageRow(message, entryId: entryId, failedAttempts: failedAttempts)
            }
        case let .compaction(_, tokens):
            TextDivider(text: tokens.map { "Context compacted from \(compactNumber($0)) tokens" } ?? "Context compacted")
        case let .streaming(partial):
            StreamingView(partial: partial, tools: tools, cwd: cwd, blocked: blocked, steers: agent != nil)
        case let .pending(entry):
            PendingView(entry: entry, running: running, agent: agent)
        }
    }

    @ViewBuilder
    private func messageRow(_ message: AgentMessage, entryId: String?, failedAttempts: Int) -> some View {
        if message.role == .assistant {
            // A context menu would claim the long press that starts a
            // text selection; `/copy` covers copying the whole reply.
            MessageView(message: message, tools: tools, cwd: cwd, failedAttempts: failedAttempts, blocked: blocked, sessionId: sessionId, agent: agent)
        } else {
            MessageView(message: message, tools: tools, cwd: cwd, failedAttempts: failedAttempts, blocked: blocked, from: from, sessionId: sessionId, agent: agent)
                .contextMenu { menu(message: message, entryId: entryId) }
        }
    }

    @ViewBuilder
    private func menu(message: AgentMessage, entryId: String?) -> some View {
        let text = message.role == .bashExecution ? (message.output ?? "") : typedText(message.text)
        if agent != nil, let target = ReplyTarget(message, entryId: entryId) {
            Button { model.startReply(to: target, in: sessionId) } label: { Label("Reply", systemImage: "arrowshape.turn.up.left") }
        }
        if !text.isEmpty {
            Button { Clipboard.copy(text) } label: { Label("Copy", systemImage: "doc.on.doc") }
        }
        if agent == nil, message.role == .user, let entryId {
            // Branches into a new session; this one is never rewritten.
            Button { model.client.rewind(sessionId, entryId: entryId) } label: {
                Label("Rewind to here", systemImage: "arrow.uturn.backward")
            }
        }
    }
}

/// The tool executions a row's calls refer to.
private func rowTools(_ item: ViewItem, _ all: [String: ToolExecution]) -> [String: ToolExecution] {
    var ids: [String] = []
    switch item {
    case let .message(_, message, _, _):
        for case let .toolCall(call) in message.content { ids.append(call.id) }
    case let .streaming(partial):
        for case let .toolCall(id?, _, _, _, _) in partial.content { ids.append(id) }
    case .compaction, .pending:
        break
    }
    var tools: [String: ToolExecution] = [:]
    for id in ids { tools[id] = all[id] }
    return tools
}

/// An assistant turn is the page, not an object on it: no border, no fill.
/// Only the user's own words get a surface.
struct MessageView: View {
    let message: AgentMessage
    let tools: [String: ToolExecution]
    let cwd: String?
    var failedAttempts = 0
    var blocked = false
    /// Set on a sub-session's first prompt: the session that sent it.
    var from: String? = nil
    /// The chat this is in, for the sub-sessions its cards name by handle.
    var sessionId: String? = nil
    /// Who the agent goes by, in a chat that steers.
    var agent: String? = nil

    private var parts: [ContentPart] {
        agent == nil ? message.content : message.content.filter { $0.showsInSteeringChat(tools) }
    }

    var body: some View {
        switch message.role {
        case .user:
            // The daemon's word that a background job ended, not something typed.
            if let job = JobResult(text: message.text) {
                JobResultCard(result: job)
            } else if let answer = SubSessionResult(text: message.text) {
                SessionResultCard(result: answer, parentId: sessionId, cwd: cwd)
            } else if let question = SessionQuestion(text: message.text) {
                SessionQuestionCard(question: question, chatId: sessionId)
            } else {
                let passedOn = pilotMessage(message.text)
                let sender = passedOn == nil ? from : "pilot"
                let reply = agent == nil ? nil : MessageReply(text: message.text)
                VStack(alignment: .trailing, spacing: 4) {
                    if let sender { Text("from \(sender)").font(.system(size: 12)).foregroundStyle(Theme.muted) }
                    UserBubble(
                        text: passedOn ?? reply?.text ?? message.text, images: message.images,
                        quote: quote(reply?.to, agent: agent, sessionId: sessionId), steers: agent != nil
                    )
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
        case .assistant:
            VStack(alignment: .leading, spacing: 12) {
                ForEach(AssistantSegment.of(parts, tools: tools)) { segment in
                    switch segment {
                    case let .part(_, part):
                        if agent != nil, case let .text(text) = part {
                            AgentBubble(text: text)
                        } else {
                            AssistantPart(part: part, tools: tools, cwd: cwd, blocked: blocked, sessionId: sessionId)
                        }
                    case let .sessions(_, run):
                        SessionStartGroup(tools: run, cwd: cwd, parentId: sessionId)
                    }
                }
                if let failure = message.turnFailure {
                    Text(failure)
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.error)
                        .textSelection(.enabled)
                }
                if message.stopReason == "aborted" {
                    Text("Stopped").font(.system(size: 13)).foregroundStyle(Theme.muted)
                }
                if failedAttempts > 0 {
                    Text("Retried after \(failedAttempts) failed attempt\(failedAttempts == 1 ? "" : "s")")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .bashExecution:
            BashEntryView(message: message)
        case .toolResult, .system:
            EmptyView()
        }
    }
}

private func quote(_ to: ReplyTarget?, agent: String?, sessionId: String?) -> QuotedMessage? {
    guard let to, let agent, let sessionId else { return nil }
    return QuotedMessage(to: to, agent: agent, sessionId: sessionId)
}

struct AssistantPart: View {
    let part: ContentPart
    let tools: [String: ToolExecution]
    let cwd: String?
    let blocked: Bool
    let sessionId: String?

    var body: some View {
        switch part {
        case let .text(text):
            MarkdownText(text: text)
        case let .thinking(text):
            ThinkingView(text: text)
        case let .image(image):
            ImageContentView(image: image)
        case let .toolCall(call):
            let tool = tools[call.id] ?? ToolExecution(toolCallId: call.id, toolName: call.name, args: call.arguments)
            if tool.toolName == "bash_background" {
                BackgroundToolCard(tool: tool, cwd: cwd)
            } else if tool.toolName == "sessions_list", let sessions = tool.listedSessions {
                SessionListCard(sessions: sessions)
            } else if tool.toolName == "todos", let todos = tool.shownTodos {
                TodosCard(todos: todos, chatId: sessionId)
            } else if let project = tool.messagedProject {
                PassedOnCard(projectId: project.id, name: project.name)
            } else {
                ToolCardView(tool: tool, cwd: cwd, blocked: blocked)
            }
        }
    }
}

struct StreamingView: View {
    let partial: PartialMessage
    let tools: [String: ToolExecution]
    let cwd: String?
    let blocked: Bool
    /// A chat that steers, which shows the words of the answer alone.
    var steers = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(partial.content.enumerated()), id: \.offset) { _, part in
                switch part {
                case let .text(text, _) where steers:
                    if !text.allSatisfy(\.isWhitespace) { AgentBubble(text: text) }
                case _ where steers:
                    EmptyView()
                case let .text(text, _):
                    MarkdownText(text: text)
                case let .thinking(text, _):
                    ThinkingView(text: text)
                case let .toolCall(id, name, argsText, arguments, _):
                    if let id, let tool = tools[id] {
                        ToolCardView(tool: tool, cwd: cwd, blocked: blocked)
                    } else {
                        ToolCardView(
                            tool: ToolExecution(toolCallId: id ?? "pending", toolName: name ?? "tool", args: arguments ?? .string(argsText)),
                            cwd: cwd, blocked: blocked
                        )
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct UserBubble: View {
    let text: String
    var images: [ImageContent] = []
    /// Edge drawn round the bubble: a failed prompt is outlined in red.
    var outline: Color?
    /// The message this one replies to.
    var quote: QuotedMessage?
    /// In a chat that steers, where there is a way to reply beside it.
    var steers = false

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                ForEach(Array(images.enumerated()), id: \.offset) { _, image in
                    ImageContentView(image: image, maxHeight: 220)
                }
                if !text.isEmpty || quote != nil {
                    VStack(alignment: .leading, spacing: 8) {
                        if let quote { ReplyQuote(quote: quote) }
                        if !text.isEmpty {
                            Text(text)
                                .font(Theme.body)
                                .lineSpacing(Theme.bodySpacing)
                                .foregroundStyle(Theme.text)
                                .modifier(MaybeSelect())
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Theme.raised))
                    .overlay {
                        if let outline {
                            RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(outline)
                        }
                    }
                    .modifier(HoverReply(edge: .leading, reserved: steers))
                }
            }
        }
    }
}

/// Reasoning reads as an aside: a rule in the margin, dimmer than the
/// answer. Shown by default; a tap folds it to a one-line trace.
struct ThinkingView: View {
    let text: String
    @AppStorage("pios.showThinking") private var showByDefault = true
    @State private var shown: Bool?
    @Environment(\.transcriptReader) private var reader

    var body: some View {
        let isShown = shown ?? showByDefault
        VStack(alignment: .leading, spacing: 4) {
            Text(isShown ? "Thinking:" : "Thinking\u{2026}")
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
            if isShown {
                Text(text)
                    .font(.system(size: 14))
                    .lineSpacing(4)
                    .foregroundStyle(Theme.muted)
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 14)
        .overlay(alignment: .leading) {
            Rectangle().fill(isShown ? Theme.line : .clear).frame(width: 2)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            let shown = !isShown
            TranscriptReader.toggle(reader) {
                withAnimation(.snappy) { self.shown = shown }
            }
        }
    }
}

/// A line with words in it, for boundaries in the history.
struct TextDivider: View {
    let text: String

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(Theme.line).frame(height: 1)
            Text(text).font(.system(size: 13)).foregroundStyle(Theme.muted).fixedSize()
            Rectangle().fill(Theme.line).frame(height: 1)
        }
    }
}

/// A prompt the daemon has not acknowledged yet.
struct PendingView: View {
    let entry: OutboxEntry
    let running: Bool
    var agent: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        let failed = entry.status == .failed
        VStack(alignment: .trailing, spacing: 6) {
            UserBubble(
                text: entry.text, images: entry.images, outline: failed ? Theme.error : nil,
                quote: quote(entry.replyTo, agent: agent, sessionId: entry.sessionId), steers: agent != nil
            )
            .opacity(failed ? 1 : 0.6)
            Text(statusText)
                .font(.system(size: 13))
                .foregroundStyle(failed ? Theme.error : Theme.muted)
                .lineLimit(3)
            if failed {
                HStack(spacing: 6) {
                    if running {
                        Button("Steer") { model.client.outbox.requeue(entry.commandId, streamingBehavior: .steer) }
                        Button("Follow up") { model.client.outbox.requeue(entry.commandId, streamingBehavior: .followUp) }
                    } else {
                        Button("Retry") { model.client.outbox.requeue(entry.commandId) }
                    }
                    Button("Discard", role: .destructive) { model.client.outbox.discard(entry.commandId) }
                }
                .font(.system(size: 13))
                .glassButton()
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var statusText: String {
        switch entry.status {
        case .queued: return "queued"
        case .sending: return entry.streamingBehavior.map { $0 == .steer ? "steering" : "follow-up" } ?? "sending"
        case .failed: return entry.lastError ?? "failed"
        }
    }
}

/// A persisted `!` command.
struct BashEntryView: View {
    let message: AgentMessage

    var body: some View {
        BashCard(
            command: message.command ?? "", output: message.output ?? "", running: false,
            exitCode: message.exitCode, cancelled: message.cancelled, truncated: message.truncated,
            excluded: message.excludeFromContext, onAbort: nil
        )
    }
}

/// The live `!` command, until pi's own entry for it lands.
struct BashRunView: View {
    let run: BashRun
    let onAbort: () -> Void

    var body: some View {
        BashCard(
            command: run.command, output: run.output, running: run.running,
            exitCode: run.result?.exitCode, cancelled: run.result?.cancelled ?? false,
            truncated: run.result?.truncated ?? false, excluded: run.excludeFromContext,
            onAbort: run.running ? onAbort : nil
        )
    }
}

/// A `!` run is the user's own command, so it sits on their side; `!!`
/// never reaches the model, and the dashed edge says so without a label.
struct BashCard: View {
    let command: String
    let output: String
    let running: Bool
    let exitCode: Int?
    let cancelled: Bool
    let truncated: Bool
    let excluded: Bool
    let onAbort: (() -> Void)?

    var body: some View {
        HStack {
            Spacer(minLength: 16)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text("$ \(command)")
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(3)
                    Spacer(minLength: 4)
                    if running {
                        ProgressView().controlSize(.mini).tint(Theme.muted)
                        if let onAbort { Button("Stop", action: onAbort).font(.system(size: 13)).buttonStyle(GhostButtonStyle()) }
                    } else if cancelled {
                        Text("cancelled").font(.system(size: 11)).foregroundStyle(Theme.muted)
                    } else if let exitCode, exitCode != 0 {
                        Text("exit \(exitCode)").font(.system(size: 11)).foregroundStyle(Theme.error)
                    }
                }
                if !output.isEmpty { OutputWell(text: clip(output)) }
                if truncated {
                    Text("Output truncated").font(.system(size: 11)).foregroundStyle(Theme.muted)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: excluded ? [4, 3] : []))
            )
            .opacity(excluded ? 0.75 : 1)
        }
    }
}

/// Program output: columnar, so it scrolls sideways instead of wrapping.
struct OutputWell: View {
    let text: String
    var color: Color = Theme.text

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(text)
                .font(Theme.mono(11.5))
                .lineSpacing(2)
                .foregroundStyle(color)
                .textSelection(.enabled)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.well))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line))
    }
}

/// Long output costs layout time on every frame of a stream.
func clip(_ text: String, limit: Int = 6_000) -> String {
    guard text.count > limit else { return text }
    return String(text.prefix(limit)) + "\n... (\(text.count - limit) more characters)"
}

/// The last `count` lines, under a line saying how many came before.
func lastLines(_ text: String, _ count: Int) -> String {
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
    guard lines.count > count else { return text }
    return "... \(lines.count - count) earlier lines\n" + lines.suffix(count).joined(separator: "\n")
}

struct MaybeSelect: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if ProcessInfo.processInfo.environment["NOSELECT"] == nil { content.textSelection(.enabled) } else { content }
    }
}
