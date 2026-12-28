import Foundation

/// Sub-sessions: sessions an agent in a Full session starts to work beside
/// it, one level deep. Pilot and a project's chat start sessions the same way;
/// those are tasks, top-level ones that may start sub-sessions. Matches
/// `protocol/src/sub-sessions.ts`.
public enum SubSessionStatus: String, Hashable, Sendable, Codable {
    case running, done, failed, stopped, interrupted
}

public struct SubSession: Hashable, Sendable, Codable, Identifiable {
    public var sessionId: String
    public var parentId: String
    /// What the agent calls it: "s1", "s2", numbered per parent.
    public var handle: String
    public var name: String
    public var status: SubSessionStatus
    /// Stopped on a question for the user.
    public var waiting: Bool
    /// Epoch ms on this device's clock, moved from the daemon's on arrival.
    public var startedAt: Double
    public var endedAt: Double?
    /// What it is doing now, as "edit GitTabs.swift", while it runs.
    public var activity: String?
    public var cwd: String?
    /// The question it is stopped on. Only for tasks, whose questions their
    /// chat shows.
    public var dialog: ExtensionUiRequest?
    /// At work now, on a later message too. Only for tasks, as are the ones
    /// below.
    public var busy: Bool?
    /// In a folder made for it alone, as the work was for no project.
    public var scratch: Bool?
    /// The branch it is on, when it was started in a git worktree.
    public var branch: String?
    /// The todo it was started for.
    public var todo: Int?
    /// The first line of its last answer.
    public var outcome: String?

    public var id: String { sessionId }
    public var isRunning: Bool { status == .running }

    init?(json: JSON, skew: Double) {
        guard let id = json["sessionId"]?.string, let parent = json["parentId"]?.string,
              let status = json["status"]?.string.flatMap(SubSessionStatus.init(rawValue:))
        else { return nil }
        sessionId = id
        parentId = parent
        handle = json["handle"]?.string ?? ""
        name = json["name"]?.string ?? ""
        self.status = status
        waiting = json["waiting"]?.bool ?? false
        startedAt = (json["startedAt"]?.double ?? 0) + skew
        endedAt = json["endedAt"]?.double.map { $0 + skew }
        activity = json["activity"]?.string
        cwd = json["cwd"]?.string
        dialog = json["dialog"].flatMap(ExtensionUiRequest.init(json:))
        busy = json["busy"]?.bool
        scratch = json["scratch"]?.bool
        branch = json["branch"]?.string
        todo = json["todo"]?.int
        outcome = json["outcome"]?.string
    }

    /// The second line of its row: what it is doing, or how it ended.
    public var nowText: String {
        if waiting { return "asked you a question" }
        switch status {
        case .running: return activity ?? "starting"
        case .done: return "finished"
        case .failed: return "stopped on an error"
        case .stopped: return "stopped by you"
        case .interrupted: return "stopped by a restart"
        }
    }
}

/// The answer a sub-session sent back: the daemon writes it into the parent
/// as a prompt, so the app shows it as an answer rather than as typed text.
public struct SubSessionResult: Hashable, Sendable {
    public static let tag = "pios-session"
    static let answerMark = "Its last answer:"

    /// The sub-session's handle under the session the message is in.
    public var handle: String
    public var name: String
    public var status: SubSessionStatus
    /// "6m 10s", as the daemon wrote it.
    public var duration: String
    public var answer: String
    /// What it made for the user to look at, each at its latest version.
    public var artifacts: [ArtifactRef]

    public init?(text: String) {
        guard let message = TaggedMessage(tag: Self.tag, text: text), let handle = message.attrs["handle"],
              let status = message.attrs["status"].flatMap(SubSessionStatus.init(rawValue:))
        else { return nil }
        self.handle = handle
        name = message.attrs["name"] ?? ""
        self.status = status
        duration = message.attrs["duration"] ?? ""
        answer = message.text(after: Self.answerMark)
        artifacts = ArtifactRef.list(message.attrs["artifacts"])
    }

    /// "done · 6m 10s", as the card's status reads.
    public var statusText: String {
        switch status {
        case .done: return "done · \(duration)"
        case .failed: return "error · \(duration)"
        case .stopped: return "stopped · \(duration)"
        case .interrupted: return "stopped by a restart"
        case .running: return "running"
        }
    }
}

extension ToolExecution {
    /// The session a `session_start` call started, once its result says which.
    public var startedSessionId: String? { result?["details"]?["sessionId"]?.string }

    /// The handle ("s1") its text gave the model, which is all a call read
    /// back without its details has.
    public var startedHandle: String? {
        let text = resultText
        guard text.hasPrefix("Started session s") else { return nil }
        return text.dropFirst("Started session ".count).split(separator: " ").first.map(String.init)
    }
}

/// Sessions that other sessions started, as the daemon last reported them.
@MainActor
public final class SubSessionStore {
    private static let key = "pios.subSessions"
    private static let version = 1

    public private(set) var all: [SubSession]
    public let changed = Listeners<[SubSession]>()

    private let storage: StorageAdapter

    /// Remembered across launches: the cards in a chat are drawn from these,
    /// and without them it opens on other rows and jumps once the socket is up.
    init(storage: StorageAdapter) {
        self.storage = storage
        all = readVersioned(storage, Self.key, version: Self.version, fallback: [])
    }

    func forget() { set([]) }

    private func set(_ list: [SubSession]) {
        if list != all { writeVersioned(storage, Self.key, version: Self.version, list) }
        all = list
        changed.emit(all)
    }

    /// One of a parent's sub-sessions, by the handle its agent knows it by.
    public func child(of parentId: String, handle: String) -> SubSession? {
        all.first { $0.parentId == parentId && $0.handle == handle }
    }

    public func parent(of sessionId: String) -> String? {
        all.first { $0.sessionId == sessionId }?.parentId
    }

    /// The sessions one session started, in the order it started them.
    public func children(of parentId: String) -> [SubSession] {
        all.filter { $0.parentId == parentId }.sorted { $0.startedAt < $1.startedAt }
    }

    func onFrame(_ frame: ServerFrame) -> Bool {
        guard case let .subSessions(list) = frame.body else { return false }
        set(list)
        return true
    }
}
