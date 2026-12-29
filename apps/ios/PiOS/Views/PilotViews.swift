import PiOSCore
import SwiftUI

/// Pilot's mark: a compass.
struct CompassIcon: View {
    var size: CGFloat = 14

    var body: some View {
        ZStack {
            Circle().inset(by: size / 8).stroke(lineWidth: size / 12)
            Needle().stroke(style: StrokeStyle(lineWidth: size / 12, lineJoin: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private struct Needle: Shape {
        func path(in rect: CGRect) -> Path {
            let points = [(15.5, 8.5), (13.5, 13.5), (8.5, 15.5), (10.5, 10.5)]
            var path = Path()
            path.addLines(points.map { CGPoint(x: rect.minX + $0.0 / 24 * rect.width, y: rect.minY + $0.1 / 24 * rect.height) })
            path.closeSubpath()
            return path
        }
    }
}

/// The blue dot for something the user has not seen.
struct NewsDot: View {
    var body: some View {
        Circle().fill(Theme.link).frame(width: 7, height: 7)
    }
}

/// Sessions or Pilot, with a dot on Pilot while it has news and is not on screen.
struct ModeSwitch: View {
    /// As wide as it is offered, for a sidebar.
    var wide = false
    @Environment(AppModel.self) private var model

    var body: some View {
        let news = model.mode == .sessions && (model.pilotHasNews || model.projectsHaveNews)
        let selection = Binding(get: { model.mode }, set: { model.show($0) })
        Group {
            #if os(iOS)
            BarSegments(options: [(.sessions, "Sessions"), (.pilot, "Pilot")], selection: selection)
            #else
            Picker("Mode", selection: selection) {
                Text("Sessions").tag(AppMode.sessions)
                Text("Pilot").tag(AppMode.pilot)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize(horizontal: !wide, vertical: true)
            #endif
        }
        // A segment takes a word or a picture, not both, so the dot lies on its corner.
        .overlay(alignment: .topTrailing) {
            if news { NewsDot().padding(4).allowsHitTesting(false).accessibilityHidden(true) }
        }
        .accessibilityHint(news ? "Pilot has news" : "")
    }
}

/// Beside a session's name when pilot or a project's chat started it: it is
/// otherwise a session like any other.
struct StartedByTag: View {
    let by: StartedBy

    var body: some View {
        HStack(spacing: 4) {
            switch by {
            case .pilot:
                CompassIcon(size: 10)
                Text("from pilot")
            case let .project(name):
                Image(systemName: "folder").font(.system(size: 9))
                // The session's own name matters more than the rest of this one.
                Text(name.count > 18 ? "\(name.prefix(17))…" : name)
            }
        }
        .font(.system(size: 11))
        .foregroundStyle(Theme.muted)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .fixedSize()
    }
}

// MARK: Sidebar

/// Beside the pilot chat, or swiped in over it on a phone: the chat itself, the projects, then the
/// sessions that want something, run, or finished unread.
struct PilotSidebar: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        #if os(macOS)
        list.sidebarFrame()
        #else
        NavigationStack {
            list
                .listStyle(.plain)
                .themedList()
                .inlineTitle()
                .toolbar { ToolbarItem(placement: .principal) { MachineBar() } }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if docked { PilotTabBar().padding(.bottom, 4).background(Theme.bg.ignoresSafeArea()) }
                }
        }
        #endif
    }

    private var list: some View {
        let groups = model.pilotGroups
        return List {
            if let pilot = model.pilot {
                SidebarRow(id: pilot.sessionId) {
                    row("Pilot chat", detail: groups.line, icon: true) {
                        if model.pilotHasNews { NewsDot().accessibilityLabel("Has news") }
                    }
                }
            }
            if !model.activeProjects.isEmpty {
                SidebarGroupLabel(text: "Projects")
                ForEach(model.activeProjects) { project in
                    SidebarRow(id: project.projectId) {
                        row(project.name, detail: model.line(of: project)) { ProjectMark(project: project) }
                    }
                }
            }
            section("Needs you", groups.waiting) { _ in "asks a question" } mark: { NewsDot() }
            section("Running", groups.running) { model.subSession($0.sessionId)?.activity ?? "working" } mark: { JobDot() }
            section("Finished, unread", groups.finished) { listTime($0.updatedAt) } mark: {
                Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.ok)
            }
        }
        .animation(Motion.move, value: [groups.waiting, groups.running, groups.finished].map { $0.map(\.sessionId) })
    }

    @ViewBuilder
    private func section<Mark: View>(
        _ title: String, _ sessions: [SessionSummary], doing: @escaping (SessionSummary) -> String, @ViewBuilder mark: @escaping () -> Mark
    ) -> some View {
        if !sessions.isEmpty {
            SidebarGroupLabel(text: title)
            ForEach(sessions) { session in
                SidebarRow(id: session.sessionId) {
                    row(
                        model.label(session.sessionId) ?? "", detail: "\(model.subSession(session.sessionId)?.folder ?? folderName(session.cwd)) · \(doing(session))",
                        startedBy: model.startedBy(session.sessionId), mark: mark
                    )
                }
            }
        }
    }

    private func row<Mark: View>(
        _ title: String, detail: String, icon: Bool = false, startedBy: StartedBy? = nil, @ViewBuilder mark: () -> Mark
    ) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    if icon { CompassIcon() }
                    Text(title).font(.system(size: 15, weight: .medium)).lineLimit(1)
                    if let startedBy { StartedByTag(by: startedBy) }
                }
                .foregroundStyle(Theme.text)
                Text(detail).font(.system(size: 13)).foregroundStyle(Theme.muted).lineLimit(1)
            }
            Spacer(minLength: 4)
            mark()
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 6)
        .contentShape(Rectangle())
    }
}

/// Pilot's tabs at the foot of the sidebar, where there is one beside the chat.
struct PilotTabBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            Divider().overlay(Theme.line)
            HStack(spacing: 0) {
                tab(.chat, "Chat", "bubble.left") {
                    if model.pilotHasNews { NewsDot().accessibilityLabel("Has news") }
                }
                if model.projects != nil {
                    tab(.projects, "Projects", "folder") {
                        if model.projectsHaveNews { NewsDot().accessibilityLabel("Has news") }
                    }
                }
                tab(.tasks, "Tasks", "checklist") {
                    let waiting = model.tasks.needsYou.count
                    if waiting > 0 {
                        Text("\(waiting)")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(Theme.onAccent)
                            .padding(.horizontal, 5)
                            .frame(minWidth: 16, minHeight: 16)
                            .background(Theme.link, in: Capsule())
                            .accessibilityLabel("\(waiting) waiting on you")
                    }
                }
                tab(.todos, "Todos", "checkmark.square") { EmptyView() }
            }
            .padding(4)
        }
    }

    private func tab<Mark: View>(_ tab: PilotTab, _ title: String, _ icon: String, @ViewBuilder mark: () -> Mark) -> some View {
        let current = model.pilotTab == tab
        return Button { model.show(tab: tab) } label: {
            VStack(spacing: 3) {
                Image(systemName: icon)
                    .font(.system(size: 16))
                    .frame(height: 20)
                    .overlay(alignment: .topTrailing) { mark().fixedSize().offset(x: 11, y: -4) }
                Text(title).font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(current ? Theme.text : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(current ? .isSelected : [])
        .accessibilityIdentifier("pilot-tab-\(title.lowercased())")
    }
}

// MARK: In the chat

/// An empty chat that steers says what it is for, in the things it answers.
struct SteeringIntro: View {
    /// Nil for pilot's own chat.
    let project: String?

    var body: some View {
        VStack(spacing: 14) {
            Group {
                if project == nil { CompassIcon(size: 26) } else { Image(systemName: "folder").font(.system(size: 22)) }
            }
            .foregroundStyle(Theme.text)
            Text(project.map { "This chat runs \($0): it starts its tasks, works through its todos and tells you what came of them." }
                ?? "Pilot starts sessions, watches them and tells you what came of them.")
                .font(Theme.body)
                .foregroundStyle(Theme.text)
            VStack(spacing: 8) {
                if project == nil {
                    Text("“What’s waiting on me?”")
                    Text("“Start a session in pios to fix the flaky test.”")
                    Text("“Tell the api session to go with SQLite.”")
                } else {
                    Text("“Start on todo 1 in a worktree.”")
                    Text("“What’s left to do here?”")
                }
            }
            .font(.system(size: 14))
            .foregroundStyle(Theme.muted)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 320)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 120)
    }
}

/// What `sessions_list` found when it ran. Idle sessions only stand in when
/// there is nothing else.
struct SessionListCard: View {
    let sessions: [ListedSession]
    @Environment(AppModel.self) private var model

    private static let groups: [(ListedSession.State, String)] = [
        (.needsYou, "Needs you"), (.running, "Running"), (.unread, "Finished"), (.idle, "Recent"),
    ]

    var body: some View {
        let busy = sessions.filter { $0.state != .idle }
        let shown = busy.isEmpty ? Array(sessions.prefix(5)) : busy
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "list.bullet").font(.system(size: 12))
                Text(heading(busy: busy, shown: shown))
            }
            .font(.system(size: 12.5))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 12)
            .frame(height: 32)
            ForEach(Self.groups, id: \.0) { state, title in
                let rows = shown.filter { $0.state == state }
                if !rows.isEmpty {
                    Divider().overlay(Theme.line)
                    Text(title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                    ForEach(rows) { session in
                        if session.id != rows.first?.id { Divider().overlay(Theme.line) }
                        row(session)
                    }
                }
            }
        }
        .cardSurface()
    }

    private func heading(busy: [ListedSession], shown: [ListedSession]) -> String {
        guard !busy.isEmpty else { return shown.isEmpty ? "No sessions yet" : "Nothing running or waiting" }
        let folders = Set(shown.map(\.cwd)).count
        return "\(shown.count) session\(shown.count == 1 ? "" : "s") in \(folders) folder\(folders == 1 ? "" : "s")"
    }

    private func row(_ session: ListedSession) -> some View {
        Button { model.open(session.sessionId) } label: {
            HStack(spacing: 10) {
                mark(session.state).frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.name).font(.system(size: 14.5)).foregroundStyle(Theme.text)
                    Text(detail(session)).font(.system(size: 12.5)).foregroundStyle(Theme.muted)
                }
                .lineLimit(1)
                Spacer(minLength: 4)
                Text(meta(session.state))
                    .font(.system(size: 12))
                    .foregroundStyle(session.state == .needsYou ? Theme.link : Theme.muted)
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.leading, 12)
            .padding(.trailing, 10)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the session")
    }

    @ViewBuilder
    private func mark(_ state: ListedSession.State) -> some View {
        switch state {
        case .needsYou: NewsDot()
        case .running: JobDot()
        case .unread: Image(systemName: "checkmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.ok)
        case .idle: Circle().fill(Theme.line).frame(width: 7, height: 7)
        }
    }

    private func detail(_ session: ListedSession) -> String {
        let place = session.project ?? folderName(session.cwd)
        guard let detail = session.detail else { return place }
        return "\(place) · \(session.state == .needsYou ? "asks: " : "")\(detail)"
    }

    private func meta(_ state: ListedSession.State) -> String {
        switch state {
        case .needsYou: return "question"
        case .running: return "running"
        case .unread: return "unread"
        case .idle: return ""
        }
    }
}

/// Where pilot sent the user's words: a project's chat, and the way into it.
struct PassedOnCard: View {
    let projectId: String
    let name: String
    @Environment(AppModel.self) private var model

    var body: some View {
        Button { model.open(projectId) } label: {
            HStack(spacing: 10) {
                Image(systemName: "folder").font(.system(size: 13)).foregroundStyle(Theme.muted).frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.system(size: 14.5)).foregroundStyle(Theme.text)
                    Text("Passed on to its chat").font(.system(size: 12.5)).foregroundStyle(Theme.muted)
                }
                .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.leading, 12)
            .padding(.trailing, 10)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .cardSurface()
        .accessibilityHint("Opens the project")
    }
}

/// A question from a session this chat started. While it is open the card takes
/// the answer, which goes straight to that session; once it is settled, here
/// or anywhere else, the card keeps the question.
struct SessionQuestionCard: View {
    let question: SessionQuestion
    /// The chat it is in, whose session the handle names.
    let chatId: String?
    @Environment(AppModel.self) private var model

    var body: some View {
        let session = chatId.flatMap { parent in
            model.subSessions.first { $0.parentId == parent && $0.handle == question.handle }
        }
        let settled = model.settledQuestions[question.requestId]
        let dialog = settled == nil && session?.dialog?.id == question.requestId ? session?.dialog : nil
        let asked = session == nil || dialog?.questions == nil ? nil : dialog
        // One folds away as the other opens, so an answered card shrinks to its row.
        VStack(spacing: 0) {
            Fold(item: asked) { dialog in
                QuestionCardView(
                    request: dialog, questions: dialog.questions ?? [],
                    asker: QuestionCardView.Asker(name: question.name) { if let session { model.open(session.sessionId) } }
                ) { value in
                    if let session { model.settle(dialog.id, of: session.sessionId, answer: value) }
                } decline: {
                    if let session { model.settle(dialog.id, of: session.sessionId, answer: nil) }
                }
                .id(dialog.id)
            }
            Fold(open: asked == nil) { row(session: session, dialog: dialog, settled: settled) }
        }
    }

    private func row(session: SubSession?, dialog: ExtensionUiRequest?, settled: String?) -> some View {
        Button { if let session { model.open(session.sessionId) } } label: {
            HStack(spacing: 10) {
                Group {
                    if dialog != nil {
                        NewsDot()
                    } else {
                        Image(systemName: "checkmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.muted)
                    }
                }
                .frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(question.name) \(dialog == nil ? "asked" : "asks")")
                        .font(.system(size: 14.5))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                    Text(question.text)
                        .font(.system(size: 12.5))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 4)
                // Another kind of dialog, a permission say, is answered in the session itself.
                Text(dialog == nil ? settled ?? "settled" : "Open to answer")
                    .font(.system(size: 12))
                    .foregroundStyle(dialog == nil ? Theme.muted : Theme.link)
                    .fixedSize()
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.leading, 12)
            .padding(.trailing, 10)
            .padding(.vertical, 9)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(session == nil)
        .cardSurface()
    }
}

extension View {
    /// The outlined panel cards in the chat sit on.
    func cardSurface() -> some View {
        background(Theme.panel, in: RoundedRectangle(cornerRadius: Theme.radius))
            .clipShape(RoundedRectangle(cornerRadius: Theme.radius))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.line))
    }
}

/// The folder a path ends in.
func folderName(_ path: String) -> String {
    path.split(separator: "/").last.map(String.init) ?? path
}
