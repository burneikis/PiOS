import PiOSCore
import SwiftUI

// Sub-sessions in the chat: the sessions an agent started, with what each
// is doing now, and the answer each sent back. A row opens its session.

/// One or more `session_start` calls in a row, as one card. A call that
/// failed, or has not answered yet, keeps its plain tool row.
struct SessionStartGroup: View {
    let tools: [ToolExecution]
    let cwd: String?
    /// The chat these calls are in, whose sub-sessions their handles name.
    let parentId: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        let rows = tools.map { tool in (tool, subSession(startedBy: tool)) }
        let started = rows.compactMap { $0.1 }
        VStack(alignment: .leading, spacing: 12) {
            if !started.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.triangle.branch").font(.system(size: 12))
                        Text(started.count == 1 ? "1 session started" : "\(started.count) sessions started")
                    }
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 12)
                    .frame(height: 32)
                    ForEach(started) { sub in
                        Divider().overlay(Theme.line)
                        SubSessionRow(sub: sub, here: cwd)
                    }
                }
                .cardSurface()
            }
            ForEach(rows.filter { $0.1 == nil }.map { $0.0 }, id: \.toolCallId) { tool in
                ToolCardView(tool: tool, cwd: cwd)
            }
        }
    }

    private func subSession(startedBy tool: ToolExecution) -> SubSession? {
        if let id = tool.startedSessionId { return model.subSessions.first { $0.sessionId == id } }
        guard let handle = tool.startedHandle, let parentId else { return nil }
        return model.subSessions.first { $0.parentId == parentId && $0.handle == handle }
    }
}

extension SubSession {
    /// The folder it works in, when that is not the one the chat showing it is in.
    func elsewhere(from here: String?) -> String? {
        cwd == here ? nil : folder
    }

    /// A folder made for one task has no name worth reading.
    var folder: String? { scratch == true ? "scratch folder" : cwd.map(folderName) }
}

struct SubSessionRow: View {
    let sub: SubSession
    /// The folder of the chat this row is in.
    let here: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { model.open(sub.sessionId) } label: {
            HStack(spacing: 10) {
                icon.frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(sub.name).font(.system(size: 14.5)).foregroundStyle(Theme.text).lineLimit(1)
                    Text([sub.elsewhere(from: here), sub.nowText].compactMap { $0 }.joined(separator: " · ")).font(.system(size: 12.5)).foregroundStyle(Theme.muted).lineLimit(1)
                }
                Spacer(minLength: 4)
                if sub.waiting {
                    Text("waiting on you").font(.system(size: 12)).foregroundStyle(Theme.link)
                } else if sub.isRunning {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text("running \(clock(context.date.timeIntervalSince1970 * 1000 - sub.startedAt))")
                            .font(.system(size: 12).monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                } else if let end = sub.endedAt {
                    Text(clock(end - sub.startedAt)).font(.system(size: 12).monospacedDigit()).foregroundStyle(Theme.muted)
                }
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.leading, 12)
            .padding(.trailing, 10)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the session")
    }

    @ViewBuilder private var icon: some View {
        if sub.waiting {
            Circle().fill(Theme.link).frame(width: 7, height: 7)
        } else if sub.isRunning {
            JobDot()
        } else {
            Image(systemName: sub.status == .done ? "checkmark" : "xmark")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(sub.status == .done ? Theme.ok : Theme.error)
        }
    }
}

/// A sub-session's answer, where it came back into the parent.
struct SessionResultCard: View {
    let result: SubSessionResult
    /// The chat the answer came back to, whose sub-session the handle names.
    let parentId: String?
    /// The folder that chat is in.
    let cwd: String?
    @Environment(AppModel.self) private var model
    @Environment(\.transcriptReader) private var reader
    @State private var open = false

    var body: some View {
        let ok = result.status == .done
        let session = parentId.flatMap { parent in
            model.subSessions.first { $0.parentId == parent && $0.handle == result.handle }
        }
        let long = result.answer.count > 280 || result.answer.split(separator: "\n").count > 4
        VStack(alignment: .leading, spacing: 0) {
            Button { if let session { model.open(session.sessionId) } } label: {
                HStack(spacing: 8) {
                    Image(systemName: ok ? "checkmark" : "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ok ? Theme.ok : Theme.error)
                        .frame(width: 16)
                    (Text(result.name).foregroundColor(Theme.text)
                        + Text(session?.elsewhere(from: cwd).map { " · \($0)" } ?? "").foregroundColor(Theme.muted))
                        .font(.system(size: 14))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(result.statusText).font(.system(size: 12)).foregroundStyle(ok ? Theme.ok : Theme.error).fixedSize()
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(session == nil)
            Divider().overlay(Theme.line)
            VStack(alignment: .leading, spacing: 6) {
                Text(result.answer.isEmpty ? "No answer." : result.answer)
                    .font(.system(size: 14))
                    .foregroundStyle(Theme.text)
                    .lineLimit(open || !long ? nil : 4)
                    .textSelection(.enabled)
                if long {
                    Button(open ? "Show less" : "Show all") { TranscriptReader.toggle(reader) { withAnimation(Motion.move) { open.toggle() } } }
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.link)
                        .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            ForEach(result.artifacts) { artifact in
                Divider().overlay(Theme.line)
                ArtifactRow(artifact: artifact, sessionId: parentId)
            }
        }
        .cardSurface()
    }
}

/// At the top of a sub-session: which session started it, and that its
/// answer goes back there, with a way back.
struct ParentBanner: View {
    let sessionId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        if let sub = model.subSessions.first(where: { $0.sessionId == sessionId }) {
            let parent = model.label(sub.parentId) ?? "Another session"
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Button(parent) { model.open(sub.parentId) }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.link)
                Text(sub.isRunning
                    ? " started this session. When it finishes, its last answer goes back there."
                    : " started this session. Its answer went back there.")
                    .foregroundStyle(Theme.muted)
            }
            .font(.system(size: 13))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(Theme.raised, in: RoundedRectangle(cornerRadius: 10))
        }
    }
}

/// Runs of `session_start` calls in a turn are drawn as one card; every
/// other part as itself.
enum AssistantSegment: Identifiable {
    case part(Int, ContentPart)
    case sessions(Int, [ToolExecution])

    var id: Int {
        switch self {
        case let .part(index, _), let .sessions(index, _): return index
        }
    }

    static func of(_ content: [ContentPart], tools: [String: ToolExecution]) -> [AssistantSegment] {
        var out: [AssistantSegment] = []
        for (index, part) in content.enumerated() {
            if case let .toolCall(call) = part, call.name == "session_start" {
                let tool = tools[call.id] ?? ToolExecution(toolCallId: call.id, toolName: call.name, args: call.arguments)
                if case let .sessions(start, run)? = out.last {
                    out[out.count - 1] = .sessions(start, run + [tool])
                } else {
                    out.append(.sessions(index, [tool]))
                }
            } else {
                out.append(.part(index, part))
            }
        }
        return out
    }
}
