import PiOSCore
import SwiftUI

/// Where a new session runs: which machine, then which directory. Rooted at
/// home on the daemon, ordered by the most recent pi work below each
/// directory; opens on the current session's directory, since a second agent
/// on the same project is the common case.
struct DirectoryPicker: View {
    let start: String?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The machine the session runs on, by id, or `RunOnRow.thisMac` before
    /// this Mac's daemon has been paired. Starts on the open machine.
    @State private var target: String? = nil
    @State private var starting = false
    /// Why this Mac couldn't be started; the last machine stays picked.
    @State private var startError: String? = nil
    @State private var listing: DirectoryListing? = nil
    /// Nil until the user walks somewhere; `start` applies until then.
    @State private var path: String? = nil
    @State private var error: String? = nil
    @State private var trust = false
    /// Starts on the machine's default, set in Settings and shared by every
    /// device; a pick here is for this session alone.
    @State private var mode: SessionMode = .fallback
    /// A pick made before the machine answered is the one that counts.
    @State private var picked = false
    @AppStorage("pios.directorySort") private var directorySort = "recent"

    private var machine: Machine? {
        let id = target ?? model.activeMachine?.id
        return model.machines.machines.first { $0.id == id }
    }

    var body: some View {
        List {
            if RunOnRow.isShown(model) {
                Section {
                    RunOnRow(selection: Binding(get: { target ?? model.activeMachine?.id ?? "" }, set: pick))
                        .disabled(starting)
                        .listRowBackground(Theme.panel)
                } footer: {
                    if let startError {
                        Text(startError).foregroundStyle(Theme.error)
                    } else if let note = RunOnRow.note(for: machine) {
                        Text(note).foregroundStyle(Theme.muted)
                    }
                }
            }
            if starting {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Starting pios-server on this Mac").foregroundStyle(Theme.muted)
                }
                .listRowBackground(Color.clear)
            } else if let listing {
                Section {
                    Text(collapseHome(listing.path))
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.muted)
                        .listRowBackground(Color.clear)
                    Toggle("Trust this directory", isOn: $trust)
                        .listRowBackground(Theme.panel)
                } footer: {
                    Text("Trusted projects load their own extensions, settings and packages.")
                        .foregroundStyle(Theme.muted)
                }
                Section {
                    ModeRow(selection: Binding(get: { mode }, set: { mode = $0; picked = true }))
                        .listRowBackground(Theme.panel)
                } footer: {
                    Text(mode.blurb).foregroundStyle(Theme.muted)
                }
                Section {
                    if let parent = listing.parent {
                        Button { path = parent } label: { Label("..", systemImage: "arrow.up") }
                            .rowButton()
                            .listRowBackground(Theme.panel)
                    }
                    ForEach(sorted(listing.entries)) { entry in
                        Button { path = entry.path } label: {
                            HStack {
                                Label(entry.name, systemImage: "folder").foregroundStyle(Theme.text)
                                Spacer()
                                if let at = entry.lastSessionAt {
                                    Text(listTime(at)).font(.system(size: 12)).foregroundStyle(Theme.muted)
                                }
                            }
                        }
                        .rowButton()
                        .listRowBackground(Theme.panel)
                    }
                }
            } else if let error {
                Text(error).foregroundStyle(Theme.error).listRowBackground(Color.clear)
            } else {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
        }
        .themedList()
        .foregroundStyle(Theme.text)
        .navigationTitle(listing?.name ?? "New session")
        .inlineTitle()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("Start here") {
                    guard let listing, let machine else { return }
                    model.newDraft(on: machine, cwd: listing.path, trustProject: trust, mode: mode)
                    dismiss()
                }
                .disabled(listing == nil || machine == nil)
            }
        }
        .task(id: LoadKey(machine: machine?.id, path: path)) { await load() }
        .task(id: machine?.id) {
            guard let machine, let settings = try? await model.api(for: machine).daemonSettings(), !picked else { return }
            mode = settings.defaultMode
        }
    }

    private struct LoadKey: Equatable {
        var machine: String?
        var path: String?
    }

    /// Another machine has other directories, so the walk starts over at its
    /// home; this Mac's daemon is started and paired on the way.
    private func pick(_ id: String) {
        guard id != (target ?? model.activeMachine?.id) else { return }
        startError = nil
        #if os(macOS)
        if id == RunOnRow.thisMac {
            starting = true
            Task {
                do {
                    let machine = try await model.startLocalMachine()
                    show(machine.id)
                } catch {
                    startError = error.localizedDescription
                }
                starting = false
            }
            return
        }
        #endif
        show(id)
    }

    private func show(_ id: String) {
        path = nil
        listing = nil
        error = nil
        target = id
    }

    /// The daemon orders by recent pi work; alphabetical is a setting.
    private func sorted(_ entries: [DirectoryListing.Entry]) -> [DirectoryListing.Entry] {
        guard directorySort == "alphabetical" else { return entries }
        return entries.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private func load() async {
        guard let machine else { return }
        // The directory the sheet was opened on is the open machine's.
        let from = path ?? (machine.id == model.activeMachine?.id ? start : nil)
        do {
            #if os(macOS)
            if machine.isLocal { try await model.localServer.ensureRunning() }
            #endif
            listing = try await model.api(for: machine).directories(path: from)
            error = nil
        } catch {
            listing = nil
            self.error = error.localizedDescription
        }
    }
}

/// Bare, Normal and Full as one segmented control: three steps of the same
/// question, how much of the setup a session starts with.
struct ModeRow: View {
    @Binding var selection: SessionMode

    var body: some View {
        Picker("Session mode", selection: $selection) {
            ForEach(SessionMode.row) { Text($0.label).tag($0) }
        }
        .pickerStyle(.segmented)
    }
}

/// Where the session runs: this Mac, or a machine that stays on. One menu of
/// the paired machines, with the ones that don't answer marked off.
struct RunOnRow: View {
    @Binding var selection: String
    @Environment(AppModel.self) private var model
    /// Which machines answered, asked once per sheet.
    @State private var up: [String: Bool] = [:]

    /// Stands for this Mac until its daemon is paired and has an id.
    static let thisMac = "this-mac"

    /// A choice needs two places to run; a Mac always has itself as one.
    static func isShown(_ model: AppModel) -> Bool {
        #if os(macOS)
        return !model.machines.machines.isEmpty
        #else
        return model.machines.machines.count > 1
        #endif
    }

    static func note(for machine: Machine?) -> String? {
        guard let machine else { return nil }
        if machine.isLocal { return "Runs on this Mac, and stops while it sleeps." }
        return nil
    }

    var body: some View {
        Picker("Run on", selection: $selection) {
            #if os(macOS)
            if !model.machines.machines.contains(where: \.isLocal) {
                Text("This Mac").tag(Self.thisMac)
            }
            #endif
            ForEach(model.machines.machines) { machine in
                Text(name(machine)).tag(machine.id)
            }
        }
        .task {
            await withTaskGroup(of: (String, Bool).self) { group in
                for machine in model.machines.machines where !machine.isLocal {
                    let api = model.api(for: machine)
                    group.addTask { (machine.id, await api.isUp()) }
                }
                for await (id, answered) in group { up[id] = answered }
            }
        }
    }

    /// This Mac is never off: picking it starts it.
    private func name(_ machine: Machine) -> String {
        up[machine.id] == false ? "\(machine.displayName) (off)" : machine.displayName
    }
}
