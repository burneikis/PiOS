import PiOSCore

/// The two ways of using the app: your sessions, or pilot, which runs them for you.
enum AppMode: String, Codable {
    case sessions, pilot
}

extension AppModel {
    /// A machine without pilot has only its sessions.
    var mode: AppMode { pilot == nil ? .sessions : wantedMode }

    func isPilot(_ sessionId: String?) -> Bool { sessionId != nil && sessionId == pilot?.sessionId }

    /// Pilot's own chat is the one on screen.
    var onPilotChat: Bool { isPilot(selection) }

    /// A session opened from pilot is on screen, with pilot's chat under it.
    var overPilot: Bool { mode == .pilot && !onPilotChat }

    /// Pilot has something new, and its chat is not on screen to show it.
    var pilotHasNews: Bool {
        guard let pilot, !onPilotChat else { return false }
        return pilot.hasNews(unseen: isUnseen(pilot.session))
    }

    var pilotGroups: PilotGroups {
        PilotGroups(sessionList) { $0.sessionId != selection && isUnseen($0) }
    }

    func subSession(_ sessionId: String) -> SubSession? {
        subSessions.first { $0.sessionId == sessionId }
    }

    /// Its sessions are top-level ones, tagged rather than nested.
    func startedByPilot(_ sessionId: String) -> Bool {
        isPilot(subSession(sessionId)?.parentId)
    }
}
