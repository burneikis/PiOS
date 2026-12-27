import Foundation

// The user's todo list on a machine, which pilot reads and works from too.
// Matches `protocol/src/todos.ts`.

public struct Todo: Hashable, Sendable, Codable, Identifiable {
    /// What it is called in a chat: "todo 2".
    public var number: Int
    public var text: String
    public var done: Bool
    /// The session pilot started for it.
    public var sessionId: String?

    public var id: Int { number }

    init?(json: JSON) {
        guard let number = json["number"]?.int, let text = json["text"]?.string else { return nil }
        self.number = number
        self.text = text
        done = json["done"]?.bool ?? false
        sessionId = json["sessionId"]?.string
    }

    init(number: Int, text: String) {
        self.number = number
        self.text = text
        done = false
    }
}

public enum TodoChange: Hashable, Sendable {
    case add(String)
    case edit(Int, text: String)
    case tick(Int, done: Bool)
    case remove(Int)

    var json: JSON {
        switch self {
        case let .add(text): return .object(["add": .array([.string(text)])])
        case let .edit(number, text): return update(number, "text", .string(text))
        case let .tick(number, done): return update(number, "done", .bool(done))
        case let .remove(number): return .object(["remove": .array([.number(Double(number))])])
        }
    }

    private func update(_ number: Int, _ field: String, _ value: JSON) -> JSON {
        .object(["update": .array([.object(["number": .number(Double(number)), field: value])])])
    }

    /// What the daemon will make of it, near enough to show until it says.
    func applied(to todos: [Todo]) -> [Todo] {
        var next = todos
        switch self {
        case let .add(text):
            next.append(Todo(number: (todos.map(\.number).max() ?? 0) + 1, text: text))
        case let .edit(number, text):
            if let at = next.firstIndex(where: { $0.number == number }) { next[at].text = text }
        case let .tick(number, done):
            if let at = next.firstIndex(where: { $0.number == number }) { next[at].done = done }
        case let .remove(number):
            next.removeAll { $0.number == number }
        }
        return next
    }
}

extension ToolExecution {
    /// The todos a `todos` call changed, or all of them when it was asked to
    /// show the list. Nil when there is nothing to show but the call itself.
    public var shownTodos: [Todo]? {
        guard let rows = result?["details"]?["todos"]?.array else { return nil }
        let todos = rows.compactMap(Todo.init(json:))
        return todos.count == rows.count ? todos : nil
    }
}

/// The list as the daemon last sent it with this app's own changes already in
/// it, so a tick shows at once. The daemon's next list replaces it, which is
/// also what undoes a change that was refused.
@MainActor
public final class TodoStore {
    private static let key = "pios.todos"
    private static let version = 1

    public private(set) var all: [Todo]
    public let changed = Listeners<[Todo]>()
    private let storage: StorageAdapter
    private let send: (TodoChange) -> Bool

    init(storage: StorageAdapter, send: @escaping (TodoChange) -> Bool) {
        self.storage = storage
        self.send = send
        all = readVersioned(storage, Self.key, version: Self.version, fallback: [])
    }

    /// False when it could not be sent; then nothing changed.
    @discardableResult
    public func change(_ change: TodoChange) -> Bool {
        guard send(change) else { return false }
        all = change.applied(to: all)
        changed.emit(all)
        return true
    }

    func forget() { set([]) }

    func onFrame(_ frame: ServerFrame) -> Bool {
        guard case let .todos(todos) = frame.body else { return false }
        set(todos)
        return true
    }

    private func set(_ todos: [Todo]) {
        all = todos
        writeVersioned(storage, Self.key, version: Self.version, todos)
        changed.emit(todos)
    }
}
