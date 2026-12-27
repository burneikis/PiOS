/// How far this device has read each session: the `updatedAt` it last showed.
///
/// A session that finished while the user was elsewhere looks exactly like
/// one they read and left, both idle, and this tells them apart.
public struct ReadMarks: Equatable, Sendable {
    public private(set) var at: [String: Double]

    public init(_ at: [String: Double] = [:]) {
        self.at = at
    }

    /// Finished while the user was elsewhere. A session never met on this
    /// device is not unread: it is `meet` that first gives it a mark.
    public func isUnseen(_ session: SessionSummary) -> Bool {
        guard let mark = at[session.sessionId] else { return false }
        return mark < session.updatedAt
    }

    /// Never backwards: before the daemon has read a chat's file it says 0.
    /// Returns whether anything changed.
    public mutating func read(_ session: SessionSummary) -> Bool {
        if let mark = at[session.sessionId], mark >= session.updatedAt { return false }
        at[session.sessionId] = session.updatedAt
        return true
    }

    /// Takes sessions not met before as read up to here, so first contact
    /// with a machine doesn't mark its whole history. A chat nothing was said
    /// in stands at 0, so the first answer in it is news.
    public mutating func meet(_ sessions: [SessionSummary]) -> Bool {
        let new = sessions.filter { at[$0.sessionId] == nil }
        for session in new { at[session.sessionId] = session.updatedAt }
        return !new.isEmpty
    }
}
