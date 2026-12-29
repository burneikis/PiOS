import PiOSCore
import SwiftUI

/// The user's lists: pilot's and each project's, whose chats read and work
/// from them too.
struct TodosScreen: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        Form {
            TodoSection(title: "Main chat", todos: model.todos, projectId: nil)
            ForEach(model.activeProjects) { project in
                TodoSection(title: project.name, todos: project.todos, projectId: project.projectId)
            }
            Section {} footer: {
                Text("Name a todo in the chat, like “todo 2”, and pilot can read it, start on it and tick it off.")
            }
        }
        .animation(Motion.move, value: [model.todos.map(\.number)] + model.activeProjects.map { $0.todos.map(\.number) })
        .pilotPane("Todos", detail: "for you and pilot", docked: docked)
    }
}

private struct TodoSection: View {
    let title: String
    let todos: [Todo]
    /// Nil for pilot's own list.
    let projectId: String?
    @Environment(AppModel.self) private var model
    @State private var adding = false
    @FocusState private var writing: Bool

    var body: some View {
        Section {
            ForEach(todos) { todo in
                TodoRow(todo: todo, projectId: projectId)
                    .swipeActions { Button("Delete", role: .destructive) { model.change(.remove(todo.number), in: projectId) } }
                    .pointerMenu { Button("Delete", role: .destructive) { model.change(.remove(todo.number), in: projectId) } }
            }
            if adding || todos.isEmpty {
                NewTodoRow(projectId: projectId, adding: $adding, writing: $writing)
            }
        } header: {
            HStack(spacing: 8) {
                if projectId == nil { CompassIcon() } else { Image(systemName: "folder").font(.system(size: 12)) }
                Text(title).lineLimit(1)
                Spacer()
                Button {
                    adding = true
                    writing = true
                } label: {
                    Image(systemName: "plus").font(.system(size: 15, weight: .medium)).frame(width: 32, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.text)
                .accessibilityLabel("Add a todo to \(title)")
            }
            .textCase(nil)
        }
        .listRowBackground(Theme.panel)
    }
}

private struct TodoRow: View {
    let todo: Todo
    let projectId: String?
    @Environment(AppModel.self) private var model
    @State private var text: String
    @FocusState private var editing: Bool

    init(todo: Todo, projectId: String?) {
        self.todo = todo
        self.projectId = projectId
        _text = State(initialValue: todo.text)
    }

    var body: some View {
        HStack(spacing: 12) {
            TodoBox(todo: todo) { model.change(.tick(todo.number, done: !todo.done), in: projectId) }
            VStack(alignment: .leading, spacing: 3) {
                if todo.done {
                    TodoText(todo: todo)
                } else {
                    TextField("Todo", text: $text, axis: .vertical)
                        .textFieldStyle(.plain)
                        .labelsHidden()
                        .font(.system(size: 15))
                        .foregroundStyle(Theme.text)
                        .focused($editing)
                        .submitLabel(.done)
                        .accessibilityLabel("Todo \(todo.number)")
                }
                TodoSession(todo: todo)
            }
            // The rule between rows starts at the last text in them otherwise: the number.
            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
            Spacer(minLength: 4)
            TodoNumber(todo: todo)
        }
        .padding(.vertical, 2)
        // A field that wraps takes Return as a line of its own; here it is Done.
        .onChange(of: text) { _, now in
            guard now.contains("\n") else { return }
            text = now.replacingOccurrences(of: "\n", with: "")
            editing = false
        }
        .onChange(of: editing) { _, now in if !now { save() } }
        .onChange(of: todo.text) { _, now in if !editing { text = now } }
    }

    private func save() {
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty else { return text = todo.text }
        if next != todo.text { model.change(.edit(todo.number, text: next), in: projectId) }
    }
}

/// Return adds what is written and asks for the next one.
private struct NewTodoRow: View {
    let projectId: String?
    @Binding var adding: Bool
    var writing: FocusState<Bool>.Binding
    @Environment(AppModel.self) private var model
    @State private var text = ""

    var body: some View {
        HStack(spacing: 12) {
            TodoBox(todo: nil) {}
            TextField("Add a todo", text: $text, prompt: Text("Add a todo"))
                .textFieldStyle(.plain)
                .labelsHidden()
                .font(.system(size: 15))
                .focused(writing)
                .submitLabel(.done)
                .accessibilityIdentifier("new-todo")
                .onSubmit {
                    let more = !text.isEmpty
                    save()
                    adding = more
                    writing.wrappedValue = more
                }
        }
        .padding(.vertical, 2)
        .onAppear { if adding { writing.wrappedValue = true } }
        .onChange(of: writing.wrappedValue) { _, now in
            guard !now else { return }
            // Return lets go of the field for a moment before it takes it back.
            Task {
                try? await Task.sleep(nanoseconds: 200_000_000)
                guard !writing.wrappedValue else { return }
                save()
                if text.isEmpty { adding = false }
            }
        }
    }

    private func save() {
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if next.isEmpty || model.change(.add(next), in: projectId) { text = "" }
    }
}

/// The todos a chat read out or changed, tickable while they still say the same.
struct TodosCard: View {
    let todos: [Todo]
    /// The chat it is in, whose list they are on.
    let chatId: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        let project = model.pilotProject(chatId)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.square").font(.system(size: 12))
                Text(todos.isEmpty ? "No todos" : todos.count == 1 ? "Todo \(todos[0].number)" : "\(todos.count) todos")
            }
            .font(.system(size: 12.5))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 12)
            .frame(height: 32)
            ForEach(todos) { shown in
                let live = (project?.todos ?? model.todos).first { $0.number == shown.number && $0.text == shown.text }
                let todo = live ?? shown
                Divider().overlay(Theme.line)
                HStack(spacing: 12) {
                    TodoBox(todo: todo) { model.change(.tick(todo.number, done: !todo.done), in: project?.projectId) }
                        .disabled(live == nil)
                    VStack(alignment: .leading, spacing: 3) {
                        TodoText(todo: todo)
                        TodoSession(todo: todo)
                    }
                    Spacer(minLength: 4)
                    TodoNumber(todo: todo)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(minHeight: 46)
            }
        }
        .cardSurface()
    }
}

// MARK: Parts of a row

private struct TodoBox: View {
    /// Nil for one still being written.
    let todo: Todo?
    let toggle: () -> Void

    var body: some View {
        let done = todo?.done == true
        Button(action: toggle) {
            Image(systemName: done ? "checkmark.square.fill" : "square")
                .font(.system(size: 20))
                .foregroundStyle(done ? Theme.ok : Theme.muted)
                .contentTransition(.opacity)
                .animation(Motion.fade, value: done)
                .contentShape(Rectangle().inset(by: -10))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(todo.map { "Todo \($0.number), \($0.text)" } ?? "")
        .accessibilityValue(done ? "Done" : "Not done")
        .accessibilityHidden(todo == nil)
    }
}

private struct TodoText: View {
    let todo: Todo

    var body: some View {
        Text(todo.text)
            .font(.system(size: 15))
            .strikethrough(todo.done)
            .foregroundStyle(todo.done ? Theme.muted : Theme.text)
            .fixedSize(horizontal: false, vertical: true)
    }
}

private struct TodoNumber: View {
    let todo: Todo

    var body: some View {
        Text("\(todo.number)").font(.system(size: 13).monospacedDigit()).foregroundStyle(Theme.muted)
    }
}

/// The session working on a todo, and the way into it.
private struct TodoSession: View {
    let todo: Todo
    @Environment(AppModel.self) private var model

    var body: some View {
        if !todo.done, let id = todo.sessionId, let session = model.subSession(id) {
            Button { model.open(id) } label: {
                HStack(spacing: 6) {
                    if session.waiting {
                        NewsDot()
                    } else if session.busy == true {
                        JobDot()
                    } else {
                        Image(systemName: "checkmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.ok)
                    }
                    Text("\(session.waiting ? "asks a question" : session.busy == true ? "working" : "finished") · \(session.name)").lineLimit(1)
                }
                .font(.system(size: 13))
                .foregroundStyle(session.waiting ? Theme.link : session.busy == true ? Theme.warn : Theme.muted)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens its session")
        }
    }
}
