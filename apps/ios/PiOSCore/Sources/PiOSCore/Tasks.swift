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
            let worker = family.first(where: \.atWork)
            var task = PilotTask(session: session, under: children.count, detail: nil, failed: false)
            if let asker = family.first(where: \.waiting) {
                let who = asker.sessionId == session.sessionId ? "" : "\(asker.name) "
                task.detail = asker.asks ?? "\(who)asks a question"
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

/// A session under a chat that works now, or waits on the user in the middle of it.
public struct RunningSession: Hashable, Sendable, Identifiable {
    public var session: SubSession
    /// The task that started it, when it is not a task itself.
    public var under: String?

    public var id: String { session.sessionId }

    /// The second line of its row. `elapsed` is how long it has been going.
    public func about(elapsed: String) -> String {
        let now = session.waiting ? [session.asks ?? "asks a question"] : [elapsed, session.activity ?? "working"]
        return ([under].compactMap { $0 } + now).joined(separator: " · ")
    }

    /// What runs under a chat: its tasks, each followed by the sessions it started.
    public static func under(_ chatId: String, in sessions: [SubSession]) -> [RunningSession] {
        sessionsUnder(chatId, in: sessions).filter { $0.session.waiting || $0.session.atWork }
    }
}

/// A job in a list of them.
public struct ListedJob: Hashable, Sendable, Identifiable {
    public var job: BackgroundJob
    /// The session that runs it, where the list is of several sessions' jobs.
    public var session: String?

    public var id: String { job.jobId }

    /// One session's own.
    public static func of(_ sessionId: String, in jobs: [BackgroundJob]) -> [ListedJob] {
        jobs.filter { $0.sessionId == sessionId }.map { ListedJob(job: $0, session: nil) }
    }

    /// Those of a chat's tasks and of the sessions they started.
    public static func under(_ chatId: String, in jobs: [BackgroundJob], sessions: [SubSession]) -> [ListedJob] {
        let names = sessionsUnder(chatId, in: sessions).reduce(into: [:]) { $0[$1.id] = $1.session.name }
        return jobs.compactMap { job in names[job.sessionId].map { ListedJob(job: job, session: $0) } }
    }

    /// Every running job, and after those the latest ended ones there is room for.
    public static func shown(_ jobs: [ListedJob], limit: Int = 12) -> [ListedJob] {
        let newest = jobs.sorted { $0.job.startedAt > $1.job.startedAt }
        let running = newest.filter(\.job.isRunning)
        return running + newest.filter { !$0.job.isRunning }.prefix(max(0, limit - running.count))
    }
}

/// A chat's tasks, newest first, each followed by the sessions it started.
private func sessionsUnder(_ chatId: String, in sessions: [SubSession]) -> [RunningSession] {
    sessions.filter { $0.parentId == chatId }.sorted { $0.startedAt > $1.startedAt }.flatMap { task in
        [RunningSession(session: task, under: nil)]
            + sessions.filter { $0.parentId == task.sessionId }.map { RunningSession(session: $0, under: task.name) }
    }
}

private extension SubSession {
    var atWork: Bool { busy ?? isRunning }

    var asks: String? {
        dialog.flatMap { $0.questions?.first?.question ?? $0.title }.map { "asks: \($0)" }
    }
}
