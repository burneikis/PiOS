import PiOSCore
import SwiftUI

/// Every task at a glance: what waits on the user, what moves, what came of
/// the rest. A row opens the task's own session.
struct TasksScreen: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        let tasks = model.tasks
        Form {
            section("Needs you", tasks.needsYou) { _ in NewsDot() } meta: { _ in
                Text("question").foregroundStyle(Theme.link)
            }
            section("Working", tasks.working) { _ in JobDot() } meta: { task in
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(clock(context.date.timeIntervalSince1970 * 1000 - task.session.startedAt)).monospacedDigit()
                }
            }
            section("Finished this week", tasks.finished) { task in
                Image(systemName: task.failed ? "xmark" : "checkmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(task.failed ? Theme.error : Theme.ok)
            } meta: { task in
                Text(dayOrTime(task.session.endedAt ?? task.session.startedAt))
            }
            Section {} footer: {
                Text(tasks.isEmpty
                    ? "No tasks yet. Ask pilot or a project to do something, and it shows up here."
                    : "Each task has a session of its own that does the work and can start more under it. Open one to see it.")
            }
        }
        .pilotPane("Tasks", detail: "what pilot and your projects started for you", docked: docked)
    }

    @ViewBuilder
    private func section<Mark: View, Meta: View>(
        _ title: String, _ tasks: [PilotTask], @ViewBuilder mark: @escaping (PilotTask) -> Mark, @ViewBuilder meta: @escaping (PilotTask) -> Meta
    ) -> some View {
        if !tasks.isEmpty {
            Section(title) {
                ForEach(tasks) { task in
                    Button { model.open(task.id) } label: {
                        HStack(spacing: 10) {
                            mark(task).frame(width: 16)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(task.session.name).font(.system(size: 15)).foregroundStyle(Theme.text)
                                Text(task.about(folder: model.pilotProject(task.session.parentId)?.name ?? task.session.folder ?? "scratch folder"))
                                    .font(.system(size: 13))
                                    .foregroundStyle(Theme.muted)
                            }
                            .lineLimit(1)
                            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                            Spacer(minLength: 4)
                            meta(task).font(.system(size: 12.5)).foregroundStyle(Theme.muted).fixedSize()
                            Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
                        }
                        .contentShape(Rectangle())
                    }
                    .rowButton()
                    .accessibilityHint("Opens its session")
                }
            }
            .listRowBackground(Theme.panel)
        }
    }
}

/// The time today, the date before that: when something ended, looked back on
/// over a week.
func dayOrTime(_ ms: Double) -> String {
    let date = Date(timeIntervalSince1970: ms / 1000)
    return Calendar.current.isDateInToday(date)
        ? date.formatted(date: .omitted, time: .shortened)
        : date.formatted(.dateTime.month(.abbreviated).day())
}

extension View {
    /// What Projects, Tasks and Todos sit in, with the same bar as pilot's chat.
    func pilotPane(_ title: String, detail: String, docked: Bool) -> some View {
        modifier(PilotPane(title: title, detail: detail, docked: docked))
    }
}

private struct PilotPane: ViewModifier {
    let title: String
    let detail: String
    let docked: Bool
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
            .background(Theme.bg.ignoresSafeArea())
            #if os(macOS)
            .navigationTitle(title)
            .navigationSubtitle(detail)
            #else
            .inlineTitle()
            .toolbar {
                if docked {
                    ToolbarItem(placement: .barLeading) {
                        Button { model.sidebarVisible.toggle() } label: { Image(systemName: "sidebar.left") }
                    }
                }
                ToolbarItem(placement: .principal) {
                    if docked {
                        HStack(spacing: 6) {
                            Text(title).font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.text)
                            Text(detail).font(.system(size: 13)).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                    } else {
                        MachineBar()
                    }
                }
            }
            #endif
    }
}
