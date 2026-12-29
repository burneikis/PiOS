import Foundation

// Pilot: one pinned chat per machine that starts, watches and reports on
// sessions, and never edits anything itself. Matches `protocol/src/pilot.ts`.

/// A question one of pilot's sessions asked, as its message in pilot's chat carries it.
public struct SessionQuestion: Hashable, Sendable {
    public static let tag = "pios-session-question"

    /// The session's handle under pilot: "s1".
    public var handle: String
    public var name: String
    /// The dialog's id. The open question is on the session's row in
    /// `sub_sessions` under this id; once it is not there, it is settled.
    public var requestId: String
    public var text: String

    public init?(text: String) {
        guard let message = TaggedMessage(tag: Self.tag, text: text),
              let handle = message.attrs["handle"], let request = message.attrs["request"]
        else { return nil }
        self.handle = handle
        name = message.attrs["name"] ?? ""
        requestId = request
        self.text = message.text(after: "It asks:")
    }
}

/// One row of what `sessions_list` found.
public struct ListedSession: Hashable, Sendable, Identifiable {
    public enum State: String, Hashable, Sendable {
        case needsYou = "needs_you"
        case running, unread, idle
    }

    public var sessionId: String
    /// Set when pilot started it.
    public var handle: String?
    /// The project whose task it is, when that isn't the chat that asked.
    public var project: String?
    public var name: String
    public var cwd: String
    public var state: State
    /// What it asks, what it is doing, or the last thing it said.
    public var detail: String?

    public var id: String { sessionId }

    init?(json: JSON) {
        guard let id = json["sessionId"]?.string, let name = json["name"]?.string, let cwd = json["cwd"]?.string,
              let state = json["state"]?.string.flatMap(State.init(rawValue:))
        else { return nil }
        sessionId = id
        handle = json["handle"]?.string
        project = json["project"]?.string
        self.name = name
        self.cwd = cwd
        self.state = state
        detail = json["detail"]?.string
    }
}

extension ToolExecution {
    /// The rows a `sessions_list` result carries, or nil when it has none this
    /// build can read, when the call shows as any other.
    public var listedSessions: [ListedSession]? {
        guard let rows = result?["details"]?["sessions"]?.array else { return nil }
        let listed = rows.compactMap(ListedSession.init(json:))
        return listed.count == rows.count ? listed : nil
    }
}

public struct Pilot: Equatable, Sendable {
    /// The last thing worth a notification, on the daemon's clock.
    public struct Alert: Hashable, Sendable, Codable {
        public var text: String
        public var at: Double
        /// What the daemon's own push of it is replaced by. An older daemon sends none.
        public var tag: String?

        init(text: String, at: Double, tag: String? = nil) {
            self.text = text
            self.at = at
            self.tag = tag
        }

        init?(json: JSON?) {
            guard let text = json?["text"]?.string, let at = json?["at"]?.double else { return nil }
            self.init(text: text, at: at, tag: json?["tag"]?.string)
        }
    }

    public var sessionId: String
    public var cwd: String
    /// The chat's state, worded like any session's.
    public var session: SessionSummary
    public var alert: Alert?
    /// False while all there is of it is what the last run remembered.
    public var live: Bool

    init(sessionId: String, cwd: String, summary: SessionSummary? = nil, alert: Alert? = nil, live: Bool = true) {
        self.sessionId = sessionId
        self.cwd = cwd
        session = Self.named(summary ?? SessionSummary(json: ["sessionId": .string(sessionId), "cwd": .string(cwd)])!)
        self.alert = alert
        self.live = live
    }

    init?(json: JSON) {
        guard let id = json["sessionId"]?.string, let cwd = json["cwd"]?.string else { return nil }
        self.init(
            sessionId: id, cwd: cwd, summary: json["summary"].flatMap(SessionSummary.init(json:)), alert: Alert(json: json["alert"])
        )
    }

    /// Pilot loads no project's files, so whether its folder is trusted is no
    /// question to put to anyone.
    static func named(_ summary: SessionSummary) -> SessionSummary {
        var summary = summary
        summary.name = "pilot"
        summary.trusted = true
        return summary
    }

    /// Whether it has something the user has not seen: an answer that came
    /// back, or a question.
    public func hasNews(unseen: Bool) -> Bool {
        session.hasNews(unseen: unseen)
    }
}

extension SessionSummary {
    func hasNews(unseen: Bool) -> Bool {
        awaitingInput || (unseen && status != .running)
    }
}

/// The machine's pilot chat, or nil while it is not known to have one.
///
/// Remembered across launches, so the way in is there before the socket is. A
/// daemon that has no pilot sends nothing about it, so one that connected and
/// then answered for its sessions without a word of pilot has none.
@MainActor
public final class PilotStore {
    private struct Saved: Codable {
        var sessionId: String
        var cwd: String
        /// Nil in what an older build wrote.
        var summary: SessionSummary?
    }

    private static let key = "pios.pilot"
    private static let version = 1

    public private(set) var pilot: Pilot?
    public let changed = Listeners<Pilot?>()
    private var confirmed = true
    private let storage: StorageAdapter

    init(storage: StorageAdapter) {
        self.storage = storage
        let saved = readVersioned(storage, Self.key, version: Self.version, fallback: Saved?.none)
        pilot = saved.map {
            // Its model with it, so the composer reads the same from the
            // start. Not what it was doing, which nobody knows yet.
            var summary = $0.summary
            summary?.status = .cold
            summary?.awaitingInput = false
            return Pilot(sessionId: $0.sessionId, cwd: $0.cwd, summary: summary, live: false)
        }
    }

    /// Another machine has another pilot, or none.
    public func forget() { set(nil) }

    func onFrame(_ frame: ServerFrame) {
        switch frame.body {
        case .welcome:
            confirmed = false
        case .sessions:
            if !confirmed, pilot != nil { set(nil) }
            confirmed = true
        case let .pilot(next):
            confirmed = true
            set(next)
        case let .sessionState(summary):
            guard var next = pilot, summary.sessionId == next.sessionId else { return }
            next.session = Pilot.named(summary)
            set(next)
        default:
            break
        }
    }

    private func set(_ next: Pilot?) {
        if next?.session != pilot?.session || next?.cwd != pilot?.cwd {
            writeVersioned(storage, Self.key, version: Self.version, next.map {
                Saved(sessionId: $0.sessionId, cwd: $0.cwd, summary: $0.session)
            })
        }
        pilot = next
        changed.emit(next)
    }
}

/// What pilot's sidebar lists: only sessions that want something, move, or
/// have news. The rest is in Sessions.
public struct PilotGroups: Equatable, Sendable {
    public var waiting: [SessionSummary] = []
    public var running: [SessionSummary] = []
    public var finished: [SessionSummary] = []

    public init(_ sessions: [SessionSummary], unseen: (SessionSummary) -> Bool) {
        for session in sessions.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            if session.needsYou {
                waiting.append(session)
            } else if session.status == .running {
                running.append(session)
            } else if unseen(session) {
                finished.append(session)
            }
        }
    }

    /// In the order they are shown.
    public var all: [SessionSummary] { waiting + running + finished }

    /// One line for the pilot row: what there is, not what there isn't.
    public var line: String {
        let parts = [
            waiting.isEmpty ? nil : "\(waiting.count) waiting on you",
            running.isEmpty ? nil : "\(running.count) running",
            finished.isEmpty ? nil : "\(finished.count) finished",
        ].compactMap { $0 }
        return parts.isEmpty ? "nothing running" : parts.joined(separator: ", ")
    }
}

/// "8 minutes later", between two messages far enough apart that the pause
/// says something. Times are epoch ms.
public func gapText(from before: Double?, to after: Double?) -> String? {
    guard let before, let after, after - before >= 5 * 60_000 else { return nil }
    let minutes = Int(((after - before) / 60_000).rounded())
    if minutes < 60 { return "\(minutes) minutes later" }
    let hours = Int((Double(minutes) / 60).rounded())
    if hours < 24 { return hours == 1 ? "an hour later" : "\(hours) hours later" }
    let days = Int((Double(hours) / 24).rounded())
    return days == 1 ? "a day later" : "\(days) days later"
}

/// Notifications from pilot's chat, or from a project's, for an app that
/// raises its own. The daemon words them, so a push and this say the same thing.
public struct PilotAlerts {
    private var announced: Double?
    private var chatId: String?

    public init() {}

    /// What was there on arrival is old: only what comes after it is announced.
    public mutating func update(_ pilot: Pilot?, watching: String?) -> SessionAlert? {
        guard let pilot, pilot.live else { return nil }
        return update(pilot.sessionId, title: "pilot", alert: pilot.alert, watching: watching)
    }

    public mutating func update(_ project: PilotProject, watching: String?) -> SessionAlert? {
        guard project.live else { return nil }
        return update(project.projectId, title: project.name, alert: project.alert, watching: watching)
    }

    private mutating func update(_ id: String, title: String, alert: Pilot.Alert?, watching: String?) -> SessionAlert? {
        let at = alert?.at ?? 0
        let known = chatId == id ? announced : nil
        chatId = id
        announced = max(known ?? 0, at)
        guard let known, at > known, let alert, watching != id else { return nil }
        return SessionAlert(sessionId: id, title: title, body: alert.text, tag: alert.tag)
    }
}

/// Whether pilot or a project's chat started this session and still owes the user word of it. The
/// daemon's two reports of one ending can arrive either way round, so one that
/// has only just ended counts. `now` is epoch ms.
public func pilotSpeaks(for sessionId: String, chatIds: [String], subs: [SubSession], now: Double) -> Bool {
    guard let sub = subs.first(where: { $0.sessionId == sessionId }), chatIds.contains(sub.parentId) else { return false }
    return sub.isRunning || now - (sub.endedAt ?? 0) < 5_000
}
