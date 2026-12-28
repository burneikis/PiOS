import PiOSCore
import SwiftUI

/// Where a new session runs. Rooted at home on the daemon, ordered by the
/// most recent pi work below each directory; opens on the current session's
/// directory, since a second agent on the same project is the common case.
/// With `onChoose` it picks a folder for something else, which has no mode.
struct DirectoryPicker: View {
    let start: String?
    var onChoose: ((_ cwd: String, _ trust: Bool) -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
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

    var body: some View {
        List {
            if let listing {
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
                if onChoose == nil {
                    Section {
                        ModeRow(selection: Binding(get: { mode }, set: { mode = $0; picked = true }))
                            .listRowBackground(Theme.panel)
                    } footer: {
                        Text(mode.blurb).foregroundStyle(Theme.muted)
                    }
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
        .navigationTitle(listing?.name ?? (onChoose == nil ? "New session" : "Project folder"))
        .inlineTitle()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button(onChoose == nil ? "Start here" : "Use this") {
                    guard let listing else { return }
                    if let onChoose {
                        onChoose(listing.path, trust)
                    } else {
                        model.newDraft(cwd: listing.path, trustProject: trust, mode: mode)
                    }
                    dismiss()
                }
                .disabled(listing == nil)
            }
        }
        .task(id: path) { await load() }
        .task {
            guard let api = model.api, let settings = try? await api.daemonSettings(), !picked else { return }
            mode = settings.defaultMode
        }
    }

    /// The daemon orders by recent pi work; alphabetical is a setting.
    private func sorted(_ entries: [DirectoryListing.Entry]) -> [DirectoryListing.Entry] {
        guard directorySort == "alphabetical" else { return entries }
        return entries.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            listing = try await api.directories(path: path ?? start)
            error = nil
        } catch {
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
