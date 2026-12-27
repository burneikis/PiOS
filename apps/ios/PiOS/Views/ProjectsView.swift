import PiOSCore
import SwiftUI

/// What a project wants, does or has said since it was last looked at.
struct ProjectMark: View {
    let project: PilotProject
    @Environment(AppModel.self) private var model

    var body: some View {
        let tasks = model.tasks(of: [project.projectId])
        if !tasks.needsYou.isEmpty || project.session.awaitingInput {
            NewsDot()
        } else if !tasks.working.isEmpty || project.session.status == .running {
            JobDot()
        } else if model.hasNews(project) {
            NewsDot().accessibilityLabel("Has news")
        }
    }
}

/// The user's projects, each a way into its chat, and the ones put away.
struct ProjectsScreen: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        let archived = (model.projects ?? []).filter(\.archived)
        Form {
            Section {
                ForEach(model.activeProjects) { project in
                    Button { model.open(project.projectId) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "folder").font(.system(size: 14)).foregroundStyle(Theme.muted).frame(width: 18)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(project.name).font(.system(size: 15)).foregroundStyle(Theme.text)
                                Text(model.line(of: project)).font(.system(size: 13)).foregroundStyle(Theme.muted)
                            }
                            .lineLimit(1)
                            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                            Spacer(minLength: 4)
                            ProjectMark(project: project)
                            Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
                        }
                        .contentShape(Rectangle())
                    }
                    .rowButton()
                    .accessibilityHint("Opens its chat")
                }
                Button { model.showNewProject = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "plus").font(.system(size: 14, weight: .medium)).frame(width: 18)
                        Text("New project").font(.system(size: 15))
                        Spacer(minLength: 4)
                    }
                    .foregroundStyle(Theme.muted)
                    .contentShape(Rectangle())
                }
                .rowButton()
            }
            .listRowBackground(Theme.panel)
            if !archived.isEmpty {
                Section("Archived") {
                    ForEach(archived) { project in
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(project.name).font(.system(size: 15)).foregroundStyle(Theme.muted)
                                Text(collapseHome(project.cwd)).font(.system(size: 13)).foregroundStyle(Theme.muted)
                            }
                            .lineLimit(1)
                            Spacer(minLength: 4)
                            Button("Restore") { model.archive(project: project.projectId, false) }
                                .buttonStyle(.plain)
                                .font(.system(size: 14))
                                .foregroundStyle(Theme.link)
                        }
                    }
                }
                .listRowBackground(Theme.panel)
            }
            Section {} footer: {
                Text("A project is a folder with a chat of its own, which starts its tasks and works through its todos. It sees nothing of your other projects.")
            }
        }
        .pilotPane("Projects", detail: "a chat, tasks and todos of their own", docked: docked)
    }
}

/// Naming a project and saying where it lives.
struct NewProjectView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    /// An existing folder to use. Without one, the machine makes a new one.
    @State private var folder: (cwd: String, trust: Bool)?
    @State private var picking = false
    @FocusState private var naming: Bool

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// A name in use would be refused.
    private var taken: Bool { model.activeProjects.contains { $0.name.lowercased() == trimmed.lowercased() } }

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $name, prompt: Text("Name"))
                    .textFieldStyle(.plain)
                    .labelsHidden()
                    .focused($naming)
                    .submitLabel(.done)
                    .accessibilityIdentifier("project-name")
                    .onChange(of: name) { _, now in if now.count > 60 { name = String(now.prefix(60)) } }
            } footer: {
                if taken { Text("There is already a project with that name.").foregroundStyle(Theme.error) }
            }
            .listRowBackground(Theme.panel)
            Section("Folder") {
                place("New folder", "An empty one, named after the project", chosen: folder == nil) { folder = nil }
                place("Existing folder", folder.map { collapseHome($0.cwd) } ?? "One with your code in it", chosen: folder != nil) { picking = true }
            }
            .listRowBackground(Theme.panel)
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .background(Theme.bg.ignoresSafeArea())
        .foregroundStyle(Theme.text)
        .navigationTitle("New project")
        .inlineTitle()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("Create") {
                    model.createProject(name: trimmed, cwd: folder?.cwd, trust: folder?.trust ?? false)
                    dismiss()
                }
                .disabled(trimmed.isEmpty || taken)
            }
        }
        .onAppear { naming = true }
        .sheet(isPresented: $picking) {
            NavigationStack {
                DirectoryPicker(start: folder?.cwd) { cwd, trust in
                    folder = (cwd, trust)
                    if trimmed.isEmpty { name = folderName(cwd) }
                }
            }
            .sheetSize(width: 520, height: 540)
        }
    }

    private func place(_ title: String, _ detail: String, chosen: Bool, choose: @escaping () -> Void) -> some View {
        Button(action: choose) {
            HStack(spacing: 10) {
                Image(systemName: "folder").font(.system(size: 14)).foregroundStyle(Theme.muted).frame(width: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.system(size: 15)).foregroundStyle(Theme.text)
                    Text(detail).font(.system(size: 13)).foregroundStyle(Theme.muted)
                }
                .lineLimit(1)
                Spacer(minLength: 4)
                if chosen { Image(systemName: "checkmark").font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text) }
            }
            .contentShape(Rectangle())
        }
        .rowButton()
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}
