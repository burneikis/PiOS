import Foundation

/// Background jobs: commands an agent in a Full session runs on the machine
/// while it carries on, whose result comes back to the session as a message.
/// Matches `protocol/src/jobs.ts`.
public enum JobStatus: String, Hashable, Sendable {
    case running, done, failed, stopped
    case timedOut = "timed_out"
    case interrupted
}

public struct BackgroundJob: Hashable, Sendable, Identifiable {
    public var jobId: String
    public var sessionId: String
    public var command: String
    public var status: JobStatus
    /// Epoch ms on this device's clock, moved from the daemon's on arrival.
    public var startedAt: Double
    public var endedAt: Double?
    public var exitCode: Int?
    /// The last lines of output while it runs; empty once it has ended.
    public var tail: [String]

    public var id: String { jobId }
    public var isRunning: Bool { status == .running }

    init?(json: JSON, skew: Double) {
        guard let id = json["jobId"]?.string, let session = json["sessionId"]?.string,
              let status = json["status"]?.string.flatMap(JobStatus.init(rawValue:))
        else { return nil }
        jobId = id
        sessionId = session
        command = json["command"]?.string ?? ""
        self.status = status
        startedAt = (json["startedAt"]?.double ?? 0) + skew
        endedAt = json["endedAt"]?.double.map { $0 + skew }
        exitCode = json["exitCode"]?.double.map { Int($0) }
        tail = json["tail"]?.array?.compactMap(\.string) ?? []
    }
}

/// The result a job's message carries: the daemon writes it into the session
/// as a prompt, so the app shows it as a result rather than as typed text.
public struct JobResult: Hashable, Sendable {
    public static let tag = "pios-job"

    public var jobId: String
    public var status: JobStatus
    public var exitCode: Int?
    /// "4m 12s", as the daemon wrote it.
    public var duration: String
    public var command: String
    public var tail: [String]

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
        guard let id = attrs["id"], let status = attrs["status"].flatMap(JobStatus.init(rawValue:)) else { return nil }
        let bodyText = trimmed[trimmed.index(after: headEnd) ..< trimmed.index(trimmed.endIndex, offsetBy: -close.count)]
        var body = bodyText.components(separatedBy: "\n")
        if body.last == "" { body.removeLast() }
        let headline = body.first ?? ""
        jobId = id
        self.status = status
        exitCode = attrs["exit"].flatMap(Int.init)
        duration = attrs["duration"] ?? ""
        // A command can run over several lines (a heredoc, a loop): it ends
        // where the daemon's "Full log:" line starts. Only the output's header
        // or the end follows that line, which tells it from the same words in
        // the command.
        let isTailHeader = { (line: String) -> Bool in
            line.range(of: #"^Last [0-9]+ lines:$"#, options: .regularExpression) != nil
        }
        let first = headline.range(of: ": ").map { String(headline[$0.upperBound...]) } ?? headline
        let logLine = body.indices.first { index in
            body[index].hasPrefix("Full log: ") && (index == body.count - 1 || isTailHeader(body[index + 1]))
        }
        command = ([first] + body[1 ..< max(logLine ?? 1, 1)]).joined(separator: "\n")
        if let start = body.indices.first(where: { $0 > (logLine ?? -1) && isTailHeader(body[$0]) }) {
            tail = Array(body[(start + 1)...])
        } else {
            tail = []
        }
    }

    /// "job done · 4m 12s", as the card's status reads.
    public var statusText: String {
        switch status {
        case .done: return "job done · \(duration)"
        case .failed: return "job failed · exit \(exitCode.map(String.init) ?? "?")"
        case .stopped: return "job stopped · \(duration)"
        case .timedOut: return "job timed out"
        case .interrupted: return "stopped by a restart"
        case .running: return "running"
        }
    }
}

extension ToolExecution {
    /// The job a `bash_background` call started, once its result says which.
    /// A result read back from the transcript may have lost its details, but
    /// the text the model got always names the job.
    public var startedJobId: String? {
        if let id = result?["details"]?["jobId"]?.string { return id }
        let text = resultText
        guard let range = text.range(of: #"background job (\w+)"#, options: .regularExpression) else { return nil }
        return text[range].split(separator: " ").last.map(String.init)
    }
}

/// Background jobs on the machine, as the daemon last reported them. The
/// daemon sends the whole list on every change, so this only replaces it.
@MainActor
public final class JobStore {
    public private(set) var all: [BackgroundJob] = []
    public let changed = Listeners<[BackgroundJob]>()
    private let sendStop: (String) -> Bool

    init(sendStop: @escaping (String) -> Bool) {
        self.sendStop = sendStop
    }

    /// A session's jobs, running ones first, then the newest.
    public func forSession(_ sessionId: String) -> [BackgroundJob] {
        all.filter { $0.sessionId == sessionId }.sorted {
            $0.isRunning != $1.isRunning ? $0.isRunning : $0.startedAt > $1.startedAt
        }
    }

    public func running(_ sessionId: String) -> Int {
        all.filter { $0.sessionId == sessionId && $0.isRunning }.count
    }

    /// Stops a job for every device; the agent is told the user stopped it.
    @discardableResult
    public func stop(_ jobId: String) -> Bool { sendStop(jobId) }

    func onFrame(_ frame: ServerFrame) -> Bool {
        guard case let .jobs(list) = frame.body else { return false }
        all = list
        changed.emit(all)
        return true
    }
}
