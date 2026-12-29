import PiOSCore
import SwiftUI

/// The list beside or under the chat: sessions, or in pilot what it watches.
struct Sidebar: View {
    /// Beside the chat rather than over it.
    var docked = false
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.mode == .pilot { PilotSidebar(docked: docked) } else { SessionSidebar() }
    }
}

/// Every session in pi's store, the TUI's included, newest user activity
/// first. Paged and searched on the daemon: past the first page the rows are
/// not on this phone to filter.
struct SessionSidebar: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var renaming: SessionSummary?
    @State private var newName = ""
    /// Parents whose sub-sessions are unfolded.
    @State private var expanded: Set<String> = []

    private static let page = 50

    var body: some View {
        #if os(macOS)
        list
            .sidebarFrame()
            .toolbar {
                ToolbarItem {
                    Button(action: newSession) { Label("New session", systemImage: "square.and.pencil") }
                        .help("New session")
                }
            }
        #else
        NavigationStack {
            list
                .listStyle(.plain)
                .themedList()
                .navigationTitle("Sessions")
                // Beside the switch the list has a heading of its own.
                .navigationBarTitleDisplayMode(model.pilot == nil ? .automatic : .inline)
                .toolbar { toolbar }
        }
        #endif
    }

    #if os(iOS)
    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) { MachineBar() }
        if model.pilot == nil {
            ToolbarItem(placement: .barTrailing) { newButton }
        }
    }
    #endif

    private var newButton: some View {
        Button(action: newSession) { Image(systemName: "square.and.pencil") }
            .accessibilityLabel("New session")
    }

    private var list: some View {
        List {
            #if os(iOS)
            // The switch takes this button's place in the bar.
            if model.pilot != nil {
                HStack {
                    Text("Sessions").font(.system(size: 17, weight: .semibold)).foregroundStyle(Theme.text)
                    Spacer()
                    newButton.buttonStyle(.borderless).font(.system(size: 17)).foregroundStyle(Theme.text)
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 18, bottom: 2, trailing: 18))
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }
            #endif
            let drafts = model.drafts.values.sorted { $0.sessionId > $1.sessionId }
            if query.isEmpty {
                ForEach(drafts, id: \.sessionId) { draft in
                    SidebarRow(id: draft.sessionId) {
                        SessionRow(
                            title: "New session", subtitle: shortPath(draft.cwd), state: SessionState(tone: .cold, label: "draft"),
                            shell: model.liveTerminals.contains(draft.sessionId)
                        )
                    }
                    .swipeActions { Button("Discard", role: .destructive) { model.discardDraft(draft.sessionId) } }
                    .pointerMenu { Button("Discard", role: .destructive) { model.discardDraft(draft.sessionId) } }
                }
            }

            // Only when something waits: otherwise the list looks as it
            // always has.
            let waiting = model.sessionList.filter(\.needsYou)
            if !waiting.isEmpty {
                SidebarGroupLabel(text: "Needs you")
                ForEach(waiting) { session in sessionRow(session, grouped: true) }
                if waiting.count < model.sessionList.count { SidebarGroupLabel(text: "Recent") }
            }
            // Sub-sessions sit folded under the session that started them,
            // when that one is listed; one that needs the user also shows
            // in that group above.
            let listed = Set(model.sessionList.map(\.sessionId))
            let parentOf = Dictionary(model.subSessions.map { ($0.sessionId, $0.parentId) }, uniquingKeysWith: { a, _ in a })
            let top = (waiting.isEmpty ? model.sessionList : model.sessionList.filter { !$0.needsYou })
                .filter { !listed.contains(parentOf[$0.sessionId] ?? "") }
            ForEach(top) { session in
                sessionRow(session)
                let kids = model.sessionList.filter { parentOf[$0.sessionId] == session.sessionId }
                if !kids.isEmpty {
                    foldRow(parent: session.sessionId, count: kids.count)
                    if expanded.contains(session.sessionId) {
                        ForEach(kids) { kid in sessionRow(kid, child: true) }
                    }
                }
            }

            if model.connection.hasMoreSessions {
                Text("Loading more…")
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.muted)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .onAppear { loadMore() }
            } else if model.sessionList.isEmpty, model.drafts.isEmpty || !query.isEmpty {
                if model.connection.transport == .connected {
                    Text(query.isEmpty ? "No sessions yet." : "No matches.")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.muted)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                } else {
                    // Rows shaped like the ones on their way, greyed, so the
                    // list fills in place instead of swapping a line of text
                    // for rows.
                    ForEach(0..<4, id: \.self) { _ in
                        SessionRow(title: "Session name", subtitle: "~/projects/name · 12:00", state: .init(tone: .idle, label: "idle"))
                            .redacted(reason: .placeholder)
                            .listRowInsets(EdgeInsets(top: 3, leading: 12, bottom: 3, trailing: 12))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                    }
                    .accessibilityHidden(true)
                }
            }
        }
        // Rows slide to their new places as sessions come up the list.
        .animation(Motion.move, value: model.sessionList.map(\.sessionId))
        .searchable(text: $query, placement: .sessionList, prompt: "Search sessions")
        .refreshable { model.client.refreshSessions() }
        .task(id: query) {
            // Debounced: a keystroke per round trip over a relay is wasteful.
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled else { return }
            model.client.listSessions(ListQuery(query: query.isEmpty ? nil : query, limit: Self.page))
        }
        .alert("Rename session", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newName)
            Button("Rename") {
                let name = newName.trimmingCharacters(in: .whitespaces)
                if let session = renaming, !name.isEmpty { model.client.setSessionName(session.sessionId, name) }
                renaming = nil
            }
            Button("Cancel", role: .cancel) { renaming = nil }
        }
    }

    /// Starts in the open session's directory, as the chat menu does: a
    /// second agent on the same project is the common case.
    private func newSession() {
        model.pickerStart = model.selection.flatMap { model.cwd($0) } ?? ""
    }

    /// One stored session: the same row in the Needs you group and below
    /// it, where the group's label stands in for the waiting badge.
    private func sessionRow(_ session: SessionSummary, child: Bool = false, grouped: Bool = false) -> some View {
        let startedBy = model.startedBy(session.sessionId)
        let parent = child || startedBy != nil ? nil : model.parentLabel(session.sessionId)
        return SidebarRow(id: session.sessionId, indent: child) {
            SessionRow(
                title: session.name ?? session.preview.map(previewText) ?? shortPath(session.cwd),
                subtitle: parent.map { "in \($0)" } ?? "\(shortPath(session.cwd)) · \(listTime(session.sortKey))",
                state: .of(session, unseen: model.isUnseen(session)),
                shell: model.liveTerminals.contains(session.sessionId),
                jobs: model.jobs.filter { $0.sessionId == session.sessionId && $0.isRunning }.count,
                grouped: grouped,
                startedBy: startedBy
            )
        }
        .contextMenu {
            Button { newName = session.name ?? ""; renaming = session } label: { Label("Rename", systemImage: "pencil") }
            Button { model.pickerStart = session.cwd } label: { Label("New session here", systemImage: "plus") }
            Button { Clipboard.copy(session.cwd) } label: { Label("Copy path", systemImage: "doc.on.doc") }
        }
        .onAppear { loadMoreIfLast(session) }
    }

    /// "2 sessions" under a parent, opening the fold its sub-sessions sit in.
    private func foldRow(parent: String, count: Int) -> some View {
        let open = expanded.contains(parent)
        return Button {
            withAnimation(Motion.move) {
                if open { expanded.remove(parent) } else { expanded.insert(parent) }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(open ? 90 : 0))
                Text(count == 1 ? "1 session" : "\(count) sessions").font(.system(size: 12))
            }
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Theme.hover, in: RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(open ? "Hide \(count) sub-sessions" : "Show \(count) sub-sessions")
        .listRowInsets(EdgeInsets(top: 0, leading: 18, bottom: 4, trailing: 12))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
    }

    private func loadMoreIfLast(_ session: SessionSummary) {
        if session.sessionId == model.sessionList.last?.sessionId { loadMore() }
    }

    private func loadMore() {
        guard model.connection.hasMoreSessions else { return }
        model.client.listSessions(
            ListQuery(query: query.isEmpty ? nil : query, limit: Self.page, offset: model.sessionList.count)
        )
    }
}

/// Quiet on purpose: the rows under it carry the state, this only groups them.
struct SidebarGroupLabel: View {
    let text: String

    var body: some View {
        Text(text.uppercased())
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.6)
            .foregroundStyle(Theme.muted)
            .padding(.top, 6)
            #if os(macOS)
            // In line with the text of the rows, which pad themselves.
            .padding(.leading, 6)
            #else
            .listRowInsets(EdgeInsets(top: 2, leading: 18, bottom: 0, trailing: 12))
            #endif
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
}

/// A row that opens a session, marked while that one is on screen.
struct SidebarRow<Content: View>: View {
    let id: String
    var indent = false
    @ViewBuilder var content: Content
    @Environment(AppModel.self) private var model

    var body: some View {
        let active = model.selection == id
        // A sub-session sits in, behind a rail, under the session that started it.
        let framed = HStack(spacing: 0) {
            if indent {
                Rectangle().fill(Theme.line).frame(width: 1.5).padding(.trailing, 12)
            }
            content
        }
        .padding(.leading, indent ? 14 : 0)
        #if os(macOS)
        // The sidebar draws no row backgrounds of ours, so the row does.
        Button { model.jump(to: id) } label: {
            framed.background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(active ? Theme.hover : .clear))
        }
        .buttonStyle(.plain)
        .listRowSeparator(.hidden)
        #else
        Button { model.jump(to: id) } label: { framed }
            .buttonStyle(.plain)
            .listRowInsets(EdgeInsets(top: 3, leading: 12, bottom: 3, trailing: 12))
            .listRowSeparator(.hidden)
            .listRowBackground(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(active ? Theme.raised : .clear)
                    .padding(.horizontal, 6)
            )
        #endif
    }
}

/// Two lines and, when it wants something, a badge in the corner, so no row
/// grows a third line.
struct SessionRow: View {
    let title: String
    let subtitle: String
    let state: SessionState
    /// A shell is still running here, whether or not anyone is looking at it.
    var shell = false
    /// Background jobs still running: a finished turn can leave one going.
    var jobs = 0
    /// In the Needs you group, whose label already says it waits.
    var grouped = false
    /// Set when it is a task of pilot's or of a project's.
    var startedBy: StartedBy?

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                    if let startedBy { StartedByTag(by: startedBy) }
                }
                Text(subtitle)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 6) {
                // Running shows the header's spinner; a resting row shows
                // nothing, so the ones that want something stand out.
                if state.tone == .running {
                    ProgressView().controlSize(.mini).tint(Theme.ok).accessibilityLabel(state.label)
                } else if state.needsBadge && !(grouped && state.tone == .waiting) {
                    Badge(state: state)
                }
                if jobs > 0 {
                    HStack(spacing: 4) {
                        JobDot()
                        Text(jobs == 1 ? "1 job" : "\(jobs) jobs").font(.system(size: 11))
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 1)
                    .background(Theme.hover, in: Capsule())
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(jobs == 1 ? "1 background job running" : "\(jobs) background jobs running")
                }
                if shell {
                    Image(systemName: "terminal")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.ok)
                        .accessibilityLabel("Shell running")
                }
            }
            .padding(.top, 2)
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 6)
        .contentShape(Rectangle())
    }
}

/// Transport health as a status line. Never inferred from cached rows.
struct ConnectionBanner: View {
    /// Under it, while it shows.
    var spacing: CGFloat = 0
    @Environment(AppModel.self) private var model

    var body: some View {
        let state = model.connection
        Fold(item: describe(state)) { info in
            StatusLine(text: info.text, tone: info.tone) {
                if state.transport == .blocked {
                    Button("Pair") { model.showPairing = true }
                } else if state.transport == .waiting {
                    Button("Retry") { model.client.supervisor.wake("manual retry") }
                }
            }
            .padding(.bottom, spacing)
        }
    }

    private func describe(_ state: SupervisorState) -> (text: String, tone: StatusTone)? {
        if state.settling, state.transport == .connecting || state.transport == .waiting { return nil }
        switch state.transport {
        case .connected: return state.sync == .error ? ("Connected, but out of sync.", .warn) : nil
        case .offline: return ("Offline. Prompts wait in the outbox.", .warn)
        case .connecting: return ("Connecting…", .muted)
        case .waiting:
            return state.hostOffline ? ("Machine offline.", .warn) : ("Reconnecting (\(state.reason ?? "lost")).", .warn)
        case .blocked: return ("Blocked: \(state.reason ?? "unknown").", .error)
        case .idle: return nil
        }
    }
}

/// How loud a status line is. Outside `StatusLine`, which is generic.
enum StatusTone { case muted, warn, error }

/// The PWA's `.banner`: a status line, not a panel. The tone is in the text.
struct StatusLine<Actions: View>: View {
    let text: String
    var tone: StatusTone = .muted
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(spacing: 8) {
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(color)
                .lineLimit(4)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            actions
                .font(.system(size: 13))
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.text)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .glassSurface(cornerRadius: 10)
    }

    private var color: Color {
        switch tone {
        case .muted: return Theme.muted
        case .warn: return Theme.warn
        case .error: return Theme.error
        }
    }
}

extension StatusLine where Actions == EmptyView {
    init(text: String, tone: StatusTone = .muted) {
        self.init(text: text, tone: tone) { EmptyView() }
    }
}

extension TransportHealth {
    /// The link to the machine as the one dot beside its name.
    var color: Color {
        switch self {
        case .connected: return Theme.ok
        case .connecting, .waiting: return Theme.warn
        case .blocked, .offline: return Theme.error
        case .idle: return Theme.muted
        }
    }
}
