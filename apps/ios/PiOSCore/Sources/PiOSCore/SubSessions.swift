import Foundation

/// Sub-sessions: sessions an agent in a Full session starts to work beside
/// it, one level deep. Matches `protocol/src/sub-sessions.ts`.
public enum SubSessionStatus: String, Hashable, Sendable {
    case running, done, failed, stopped, interrupted
}

public struct SubSession: Hashable, Sendable, Identifiable {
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

    public init?(text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let close = "</\(Self.tag)>"
        guard trimmed.hasPrefix("<\(Self.tag) "), trimmed.hasSuffix(close),
              let headEnd = trimmed.firstIndex(of: "\n")
        else { return nil }
        let head = String(trimmed[trimmed.startIndex ..< headEnd])
        var attrs: [String: String] = [:]
        let pattern = try! NSRegularExpression(pattern: #"(\w+)="([^"]*)""#)
        for match in pattern.matches(in: head, range: NSRange(head.startIndex..., in: head)) {
            guard let key = Range(match.range(at: 1), in: head), let value = Range(match.range(at: 2), in: head) else { continue }
            attrs[String(head[key])] = String(head[value])
        }
        guard let handle = attrs["handle"], let status = attrs["status"].flatMap(SubSessionStatus.init(rawValue:)) else { return nil }
        let body = String(trimmed[trimmed.index(after: headEnd) ..< trimmed.index(trimmed.endIndex, offsetBy: -close.count)])
        self.handle = handle
        name = (attrs["name"] ?? "").replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&amp;", with: "&")
        self.status = status
        duration = attrs["duration"] ?? ""
        if let range = body.range(of: "\n\(Self.answerMark)\n") {
            answer = String(body[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            answer = ""
        }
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
    public private(set) var all: [SubSession] = []
    public let changed = Listeners<[SubSession]>()

    init() {}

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
        all = list
        changed.emit(all)
        return true
    }
}
