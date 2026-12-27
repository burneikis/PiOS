import Foundation

/// A task: a session pilot or a project's chat started, with the sessions under it.
/// How it stands is worked out from what they are doing. Matches
/// `client-core/src/tasks.ts`.
public struct PilotTask: Hashable, Sendable, Identifiable {
    public var session: SubSession
    /// How many sessions it started itself.
    public var under: Int
    /// What it asks, does or said last.
    public var detail: String?
    public var failed: Bool

    public var id: String { session.sessionId }

    /// The second line of its row, with where it works as the app names it: the project, or else the folder.
    public func about(folder: String) -> String {
        [
            folder,
            session.branch,
            under == 0 ? nil : "\(under) more session\(under == 1 ? "" : "s")",
            session.todo.map { "todo \($0)" },
            detail,
        ].compactMap { $0 }.joined(separator: " · ")
    }
}

public struct PilotTasks: Equatable, Sendable {
    public var needsYou: [PilotTask] = []
    public var working: [PilotTask] = []
    /// The last week's, newest first.
    public var finished: [PilotTask] = []

    public var isEmpty: Bool { needsYou.isEmpty && working.isEmpty && finished.isEmpty }

    /// `chatIds` says whose tasks: pilot's own id, the projects', or both.
    /// `now` is epoch ms.
    public init(_ sessions: [SubSession], chatIds: [String], now: Double) {
        for session in sessions.filter({ chatIds.contains($0.parentId) }).sorted(by: { $0.startedAt > $1.startedAt }) {
            let children = sessions.filter { $0.parentId == session.sessionId }
            let family = [session] + children
            let worker = family.first { $0.busy ?? $0.isRunning }
            var task = PilotTask(session: session, under: children.count, detail: nil, failed: false)
            if let asker = family.first(where: \.waiting) {
                let question = asker.dialog.flatMap { $0.questions?.first?.question ?? $0.title }
                let who = asker.sessionId == session.sessionId ? "" : "\(asker.name) "
                task.detail = question.map { "asks: \($0)" } ?? "\(who)asks a question"
                needsYou.append(task)
            } else if let worker {
                task.detail = worker.activity
                working.append(task)
            } else if now - (session.endedAt ?? session.startedAt) < 7 * 24 * 60 * 60_000 {
                task.failed = session.status != .done && session.status != .running
                task.detail = task.failed ? session.nowText : session.outcome
                finished.append(task)
            }
        }
        finished.sort { ($0.session.endedAt ?? 0) > ($1.session.endedAt ?? 0) }
    }
}
