import PiOSCore
import SwiftUI

/// The menu bar. Everything here acts on the open session through the same
/// intents the views use.
struct SessionCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Session...") {
                model.pickerStart = model.selection.flatMap { model.cwd($0) } ?? ""
            }
            .keyboardShortcut("n")
            .disabled(!model.isPaired)
        }
        SidebarCommands()
        CommandGroup(after: .toolbar) {
            Button(model.mode == .pilot ? "Show Sessions" : "Show Pilot") { model.show(model.mode == .pilot ? .sessions : .pilot) }
                .keyboardShortcut("p", modifiers: [.command, .shift])
                .disabled(model.pilot == nil)
            Button("Refresh Sessions") { model.client.refreshSessions() }
                .keyboardShortcut("r")
                .disabled(!model.isPaired)
        }
        CommandMenu("Session") {
            Button("Chat") { model.path = [] }
                .keyboardShortcut("1")
                .disabled(model.selection == nil)
            Button("Git") { model.path = [.git] }
                .keyboardShortcut("2")
                .disabled(noProject)
            Button("Files") { model.path = [.files(nil)] }
                .keyboardShortcut("3")
                .disabled(noProject)
            Button("Terminal") { model.path = [.terminal] }
                .keyboardShortcut("4")
                .disabled(noProject || model.selection.flatMap { model.cwd($0) } == nil)
            Divider()
            Button("Stop") { if let id = model.selection { model.client.interrupt(id) } }
                .keyboardShortcut(".")
                .disabled(!running)
            Divider()
            Button("Previous Session") { step(-1) }
                .keyboardShortcut(.upArrow, modifiers: [.command, .option])
                .disabled(order.isEmpty)
            Button("Next Session") { step(1) }
                .keyboardShortcut(.downArrow, modifiers: [.command, .option])
                .disabled(order.isEmpty)
        }
    }

    /// Pilot's chat sits in no project.
    private var noProject: Bool { model.selection == nil || model.onPilotChat }

    private var running: Bool {
        guard let id = model.selection else { return false }
        return model.view(id).running
    }

    /// As the sidebar shows them: drafts, what needs you, then the rest; in
    /// pilot its chat, the projects, then the sessions it watches.
    private var order: [String] {
        if let pilot = model.pilot, model.mode == .pilot {
            return [pilot.sessionId] + model.activeProjects.map(\.projectId) + model.pilotGroups.all.map(\.sessionId)
        }
        let sessions = model.sessionList
        return model.drafts.keys.sorted(by: >)
            + (sessions.filter(\.needsYou) + sessions.filter { !$0.needsYou }).map(\.sessionId)
    }

    private func step(_ by: Int) {
        let ids = order
        guard !ids.isEmpty else { return }
        guard let selection = model.selection, let at = ids.firstIndex(of: selection) else { return model.jump(to: ids[0]) }
        let next = at + by
        if ids.indices.contains(next) { model.jump(to: ids[next]) }
    }
}
