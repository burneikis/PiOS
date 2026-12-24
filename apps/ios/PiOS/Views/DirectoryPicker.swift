import PiOSCore
import SwiftUI

/// Where a new session runs. Rooted at home on the daemon, ordered by the
/// most recent pi work below each directory; opens on the current session's
/// directory, since a second agent on the same project is the common case.
struct DirectoryPicker: View {
    let start: String?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var listing: DirectoryListing? = nil
    /// Nil until the user walks somewhere; `start` applies until then.
    @State private var path: String? = nil
    @State private var error: String? = nil
    @State private var trust = false
    /// pios's own tools (ask_user), on unless asked otherwise.
    @State private var tools = true
    /// The model alone, which has none of those tools either.
    @State private var bare = false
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
                Section {
                    Toggle("Agent tools", isOn: Binding(get: { tools && !bare }, set: { tools = $0 }))
                        .disabled(bare)
                        .listRowBackground(Theme.panel)
                    Toggle("Bare", isOn: $bare)
                        .listRowBackground(Theme.panel)
                } footer: {
                    Text(bare
                        ? "Just the model: no AGENTS.md, extensions, skills or tools."
                        : "Agent tools let the agent ask you questions.")
                        .foregroundStyle(Theme.muted)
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
                    guard let listing else { return }
                    model.newDraft(cwd: listing.path, trustProject: trust, mode: bare ? .bare : tools ? .full : .plain)
                    dismiss()
                }
                .disabled(listing == nil)
            }
        }
        .task(id: path) { await load() }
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
