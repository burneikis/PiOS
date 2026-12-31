import Foundation
import PiOSCore

/// The two ways of using the app: your sessions, or pilot, which runs them for you.
enum AppMode: String, Codable {
    case sessions, pilot
}

/// Pilot's own screens.
enum PilotTab: Hashable {
    case chat, projects, tasks, todos
}

/// Whose chat started a session: pilot's, or that of the project named.
enum StartedBy: Hashable {
    case pilot
    case project(String)
}

extension AppModel {
    /// A machine without pilot has only its sessions.
    var mode: AppMode { pilot == nil ? .sessions : wantedMode }

    func isPilot(_ sessionId: String?) -> Bool { sessionId != nil && sessionId == pilot?.sessionId }

    /// Pilot's own chat is the one on screen.
    var onPilotChat: Bool { isPilot(selection) }

    /// A session opened from pilot is on screen, with one of its tabs under it.
    var overPilot: Bool { mode == .pilot && !pilotStack.isEmpty }

    /// Pilot has something new, and its chat is not on screen to show it.
    var pilotHasNews: Bool {
        guard let pilot, !onPilotChat else { return false }
        return pilot.hasNews(unseen: isUnseen(pilot.session))
    }

    /// The projects in use.
    var activeProjects: [PilotProject] { (projects ?? []).filter { !$0.archived } }

    func pilotProject(_ id: String?) -> PilotProject? { projects?.first { $0.projectId == id } }

    /// Pilot's chat or a project's, which start sessions and do no work themselves.
    func steers(_ sessionId: String?) -> Bool { isPilot(sessionId) || pilotProject(sessionId) != nil }

    /// Who the agent of a chat that steers goes by, or nil in any other session.
    func agentName(_ sessionId: String?) -> String? { isPilot(sessionId) ? "pilot" : pilotProject(sessionId)?.name }

    func hasNews(_ project: PilotProject) -> Bool {
        project.projectId != selection && project.hasNews(unseen: isUnseen(project.session))
    }

    var projectsHaveNews: Bool { activeProjects.contains(where: hasNews) }

    /// Pilot's tasks and every project's, or those of one.
    var tasks: PilotTasks { tasks(of: [pilot?.sessionId].compactMap { $0 } + activeProjects.map(\.projectId)) }

    func tasks(of chatIds: [String]) -> PilotTasks {
        PilotTasks(subSessions, chatIds: chatIds, now: Date().timeIntervalSince1970 * 1000)
    }

    /// A session's own jobs, or in a project's chat those of the project's sessions.
    func jobs(shownIn sessionId: String) -> [ListedJob] {
        pilotProject(sessionId) == nil
            ? ListedJob.of(sessionId, in: jobs)
            : ListedJob.under(sessionId, in: jobs, sessions: subSessions)
    }

    /// What a project's row says under its name: what there is, not what there isn't.
    func line(of project: PilotProject) -> String {
        let tasks = tasks(of: [project.projectId])
        let parts = [
            tasks.needsYou.isEmpty ? nil : "\(tasks.needsYou.count) waiting on you",
            tasks.working.isEmpty ? nil : "\(tasks.working.count) working",
        ].compactMap { $0 }
        return parts.isEmpty ? collapseHome(project.cwd) : parts.joined(separator: ", ")
    }

    var pilotGroups: PilotGroups {
        PilotGroups(sessionList) { $0.sessionId != selection && isUnseen($0) }
    }

    func subSession(_ sessionId: String) -> SubSession? {
        subSessions.first { $0.sessionId == sessionId }
    }

    /// Set for a task, which is a top-level session, tagged rather than nested.
    func startedBy(_ sessionId: String) -> StartedBy? {
        guard let parent = subSession(sessionId)?.parentId else { return nil }
        return isPilot(parent) ? .pilot : pilotProject(parent).map { .project($0.name) }
    }
}
