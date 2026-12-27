/// A session changing in a way worth telling the user about.
public struct SessionAlert: Equatable, Sendable {
    public var sessionId: String
    public var title: String
    public var body: String
    /// What it replaces an earlier notification by. A session's own, unless
    /// the daemon says otherwise: a question stays up beside later news.
    public var tag: String?

    public var id: String { tag ?? sessionId }
}

/// The notifications a change in the session list is worth, as
/// `desktopAlerts` decides them in the web app.
///
/// Only transitions count: a session seen for the first time says nothing
/// new, so opening the app never floods the desktop with old work.
public struct SessionAlerts {
    private struct Seen {
        var status: SessionSummary.Status
        var awaitingInput: Bool
    }

    private var last: [String: Seen] = [:]

    public init() {}

    /// `watching` is the session on screen in a focused window, which is
    /// never announced. Sessions `spokenFor` by pilot are not either: it says
    /// itself what came of them.
    public mutating func update(
        _ sessions: [SessionSummary], watching: String?, spokenFor: (String) -> Bool = { _ in false }
    ) -> [SessionAlert] {
        var alerts: [SessionAlert] = []
        for session in sessions {
            // Kept for sessions that leave the page or the search, so coming
            // back to one is not a transition.
            let before = last.updateValue(Seen(status: session.status, awaitingInput: session.awaitingInput), forKey: session.sessionId)
            guard let before, session.sessionId != watching, !spokenFor(session.sessionId), let body = Self.change(before, session) else { continue }
            alerts.append(SessionAlert(
                sessionId: session.sessionId, title: session.name ?? session.preview ?? collapseHome(session.cwd), body: body
            ))
        }
        return alerts
    }

    private static func change(_ before: Seen, _ now: SessionSummary) -> String? {
        if now.awaitingInput, !before.awaitingInput { return "is asking you" }
        guard before.status == .running, now.status != .running else { return nil }
        if now.status == .crashed { return "stopped with an error" }
        // A turn that ended on a question is announced as the question.
        return now.awaitingInput ? nil : "finished"
    }
}
