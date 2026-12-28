import Foundation

// Projects: folders with a name, and with a chat, tasks and todos of their
// own. Matches the `projects` frame in `protocol/src/wire.ts`.

public struct PilotProject: Hashable, Sendable, Codable, Identifiable {
    /// Also the session id of its chat.
    public var projectId: String
    public var name: String
    public var cwd: String
    public var archived: Bool
    public var todos: [Todo]
    /// Its chat's state, worded like any session's.
    public var session: SessionSummary
    public var alert: Pilot.Alert?
    /// False while all there is of it is what the last run remembered.
    public var live: Bool

    public var id: String { projectId }

    init?(json: JSON) {
        guard let id = json["projectId"]?.string, let name = json["name"]?.string, let cwd = json["cwd"]?.string else { return nil }
        projectId = id
        self.name = name
        self.cwd = cwd
        archived = json["archived"]?.bool ?? false
        todos = json["todos"]?.array?.compactMap(Todo.init(json:)) ?? []
        session = json["summary"].flatMap(SessionSummary.init(json:))
            ?? SessionSummary(json: ["sessionId": .string(id), "cwd": .string(cwd)])!
        alert = Pilot.Alert(json: json["alert"])
        live = true
        session = named(session)
    }

    /// Its chat goes by the project's name. It loads none of the project's
    /// files, so whether the folder is trusted is no question to put to anyone.
    func named(_ summary: SessionSummary) -> SessionSummary {
        var summary = summary
        summary.name = name
        summary.trusted = true
        return summary
    }

    /// Whether its chat has something the user has not seen, as for pilot's.
    public func hasNews(unseen: Bool) -> Bool {
        session.awaitingInput || (unseen && session.status != .running)
    }
}

/// The machine's projects, as the daemon last sent them with this app's own
/// changes already in them. The daemon's next list replaces it, which is also
/// what undoes a change that was refused.
@MainActor
public final class ProjectStore {
    private static let key = "pios.projects"
    private static let version = 1

    /// Nil until a daemon that keeps projects has said so.
    public private(set) var all: [PilotProject]?
    public let changed = Listeners<[PilotProject]?>()
    private let storage: StorageAdapter
    private let send: (ClientCommand) -> Bool

    init(storage: StorageAdapter, send: @escaping (ClientCommand) -> Bool) {
        self.storage = storage
        self.send = send
        // What a chat was doing then says nothing of now.
        all = readVersioned(storage, Self.key, version: Self.version, fallback: [PilotProject]?.none)?.map { saved -> PilotProject in
            var project = saved
            project.session = saved.named(saved.session)
            project.session.status = .cold
            project.session.awaitingInput = false
            project.live = false
            return project
        }
    }

    public func project(_ id: String) -> PilotProject? { all?.first { $0.projectId == id } }

    /// Makes one under the id given. Without a folder it gets a new one.
    /// False when it could not be sent, as for the changes below; then
    /// nothing changed.
    public func create(_ projectId: String, name: String, cwd: String?, trust: Bool) -> Bool {
        send(.projectCreate(projectId: projectId, name: name, cwd: cwd, trust: trust))
    }

    public func setArchived(_ projectId: String, _ archived: Bool) -> Bool {
        guard send(.projectUpdate(projectId: projectId, name: nil, archived: archived)) else { return false }
        patch(projectId) { $0.archived = archived }
        return true
    }

    public func change(_ change: TodoChange, in projectId: String) -> Bool {
        guard send(.todosChange(change, projectId: projectId)) else { return false }
        patch(projectId) { $0.todos = change.applied(to: $0.todos) }
        return true
    }

    func forget() { set(nil) }

    func onFrame(_ frame: ServerFrame) {
        switch frame.body {
        case let .projects(list):
            set(list)
        case let .sessionState(summary):
            patch(summary.sessionId) { $0.session = $0.named(summary) }
        default:
            break
        }
    }

    private func patch(_ projectId: String, _ change: (inout PilotProject) -> Void) {
        guard var next = all, let at = next.firstIndex(where: { $0.projectId == projectId }) else { return }
        change(&next[at])
        set(next)
    }

    private func set(_ next: [PilotProject]?) {
        if next != all { writeVersioned(storage, Self.key, version: Self.version, next) }
        all = next
        changed.emit(next)
    }
}

/// The project whose chat a phone's Projects tab was left on, to go back to.
/// Only its id: the chat itself is closed meanwhile, as any left one is.
public struct ProjectLeftOpen {
    private var projectId: String?

    public init() {}

    /// What was open over the tab, the project's chat first; empty for its list.
    public mutating func leave(_ open: [String]) { projectId = open.first }

    /// What to open over the tab again, once. Nothing when the project was
    /// put away or is gone, which leaves the list.
    public mutating func comeBack(to projects: [PilotProject]?) -> [String] {
        defer { projectId = nil }
        return (projects ?? []).filter { $0.projectId == projectId && !$0.archived }.map(\.projectId)
    }
}

/// What pilot passed on from the user to a project's chat, when a message is that.
public func pilotMessage(_ text: String) -> String? {
    TaggedMessage(tag: "pios-pilot-message", text: text)?.body.trimmingCharacters(in: .whitespacesAndNewlines)
}

extension ToolExecution {
    /// Which project a `project_message` call wrote to, once it has.
    public var messagedProject: (id: String, name: String)? {
        guard toolName == "project_message", let details = result?["details"],
              let id = details["projectId"]?.string, let name = details["name"]?.string
        else { return nil }
        return (id, name)
    }
}
