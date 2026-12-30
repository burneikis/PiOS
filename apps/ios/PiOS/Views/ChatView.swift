import PiOSCore
import SwiftUI

/// One session's transcript, banners and composer.
///
/// Renders `client.view(sessionId)`, which already merges cached entries,
/// live events and the outbox; nothing here decides freshness or talks to a
/// socket.
struct ChatView: View {
    let sessionId: String
    /// Beside the list rather than under a drawer.
    let docked: Bool
    @Environment(AppModel.self) private var model
    @State private var renaming = false
    @State private var newName = ""
    @State private var compacting = false
    @State private var compactNote = ""
    @State private var allModels = false
    @State private var showInfo = false
    @State private var place = ReadingPlace()
    /// Bumped to ask the transcript to scroll to its tail.
    @State private var toBottom = 0
    /// Top of the composer and its status pill on screen. The tail is read
    /// against it, and the scroll button hangs from it.
    @State private var composerTop: CGFloat = .infinity
    @State private var tail = TailProbe()
    /// The first row before an older page was asked for, kept on screen
    /// when the page lands above it.
    @State private var olderAnchor: String?
    /// The question card has scrolled out of sight. Written only on a change,
    /// as the card reports every scroll frame.
    @State private var cardHidden = false
    /// The transcript's top edge on screen, to tell when the card has scrolled away.
    @State private var transcriptTop: CGFloat = 0
    @FocusState private var composing: Bool

    /// Pilot sits in no project, so the git, file and shell controls stay away.
    private var isPilot: Bool { model.isPilot(sessionId) }
    /// Set when this is a project's chat, which steers as pilot's does, but in a folder of its own.
    private var project: PilotProject? { model.pilotProject(sessionId) }

    var body: some View {
        let agent = model.agentName(sessionId)
        let steers = agent != nil
        // Without the turns a chat that steers would show nothing of.
        let view = steers ? model.view(sessionId).conversation : model.view(sessionId)
        let summary = model.summary(sessionId)
        let cwd = model.cwd(sessionId)
        let isDraft = model.draft(sessionId) != nil && summary == nil
        let named = sessionTitle(name: summary?.name, cwd: cwd)
        let title: (String, Bool) = view.presentation.title.map { ($0, false) } ?? (named.text, named.isPath)
        let state = SessionState.of(summary, running: view.running, interrupting: view.interrupting, blocked: !view.dialogs.isEmpty)

        // A sub-session's first prompt came from the session that started it.
        let parent = model.parentLabel(sessionId)
        let firstPrompt = parent == nil || view.hasOlder ? nil : view.items.first(where: isUserMessage)?.id
        let from = { (item: ViewItem) in item.id == firstPrompt ? parent : nil }
        let gaps = steers ? pauses(view.items) : [:]
        let row = { (item: ViewItem) in
            TranscriptItem(
                item: item, view: view, sessionId: sessionId, cwd: cwd, from: from(item), gap: gaps[item.id], agent: agent
            )
        }

        ScrollViewReader { proxy in
            ScrollView {
                let split = tailSplit(view.items)
                VStack(alignment: .leading, spacing: Theme.turnGap) {
                    ParentBanner(sessionId: sessionId)
                    if steers, view.empty, !view.running {
                        SteeringIntro(project: project?.name)
                    }
                    if view.hasOlder || split > 0 {
                        HistoryStack(
                            rows: view.items[..<split].map(row),
                            hasOlder: view.hasOlder
                        ) {
                            olderAnchor = view.items.first?.id
                            model.client.loadOlderEntries(sessionId)
                        }
                        .equatable()
                    }
                    // The tail, always laid out. A lazy stack only estimates
                    // the rows it has not measured, and with long replies the
                    // estimate is off by screens: the transcript opened in
                    // blank space past its end, "scroll to latest" stopped
                    // short, and a finished reply moved the reader. Measured
                    // rows put the end where it really is.
                    ForEach(view.items[split...]) { item in
                        row(item).equatable()
                            .modifier(AnchorReport(id: item.id))
                    }
                    if let bash = view.bash {
                        BashRunView(run: bash) { model.client.abortBash(sessionId) }
                    }
                    // One row of the stack, with the space between them inside
                    // the folds: closed they take none, spacing included.
                    VStack(alignment: .leading, spacing: 0) {
                        let ask = view.dialogs.first { $0.questions != nil }
                        // ask_user's questions are a card in the chat, not a sheet over it.
                        Fold(item: ask) { ask in
                            QuestionCardView(request: ask, questions: ask.questions ?? []) { value in
                                model.client.answerDialog(sessionId, requestId: ask.id, value: value)
                            } decline: {
                                model.client.answerDialog(sessionId, requestId: ask.id, cancelled: true)
                            }
                            .id(ask.id)
                            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
                                let hidden = frame.maxY < transcriptTop + 72 || frame.minY > composerTop - 72
                                if hidden != cardHidden { cardHidden = hidden }
                            }
                            .onDisappear { cardHidden = false }
                            .padding(.bottom, Theme.turnGap)
                        }
                        Fold(open: ask == nil && isIdle(view)) {
                            WorkingIndicator(interrupting: view.interrupting, blocked: !view.dialogs.isEmpty)
                                .padding(.bottom, Theme.turnGap)
                        }
                        // Also the bottom padding, so its bottom edge is the
                        // content's end and scrolling to it reaches the end.
                        Color.clear.frame(height: 8).id(bottomId)
                            // Measured on screen against the dock rather than
                            // from scroll geometry, so the dock's inset and the
                            // keyboard need no accounting.
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { y in
                                place.update(atBottom: y <= composerTop + bottomSlack, items: view.items)
                            }
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: { tail.update(bottom: $0) }
                    }
                }
                .coordinateSpace(.named(transcriptSpace))
                .background(ScrollViewFinder(onUserScroll: { tail.userScrolled() }) { tail.scrollView = $0 })
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
                .fillsScrollView()
            }
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { tail.top = $0; transcriptTop = $0 }
            .onChange(of: model.seekingEntry) { seek(in: view, proxy: proxy) }
            .onChange(of: view.items.first?.id) { _, first in
                if model.seekingEntry?.sessionId == sessionId { return seek(in: view, proxy: proxy) }
                guard let anchor = olderAnchor, first != anchor else { return }
                olderAnchor = nil
                proxy.scrollTo(anchor, anchor: .top)
            }
            .scrollsToBottom(on: toBottom, proxy: proxy, id: bottomId, tail: tail)
            .environment(\.transcriptReader, tail)
            .scrollDismissesKeyboard(.interactively)
            .background(Theme.bg)
            // The dock floats over the transcript, which reads through it.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Dock(
                    sessionId: sessionId, view: view, summary: summary, isDraft: isDraft, composing: $composing,
                    onAllModels: { allModels = true },
                    onInfo: { showInfo = true },
                    onSent: { toBottom += 1 },
                    onComposerTop: { composerTop = $0 }
                )
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { tail.update(edge: $0) }
            }
            // Over the whole chat rather than hung off the dock: outside the
            // dock's bounds it would not take taps, and inside them it would
            // resize the dock and so move the transcript.
            .overlay {
                ScrollButton(place: place, questionsLeft: questionsLeft(view), composerTop: composerTop) { toBottom += 1 }
            }
        }
        #if os(macOS)
        .navigationTitle(title.0)
        .navigationSubtitle(state.tone == .idle || state.tone == .cold ? (isPilot ? pilotMotto : "") : state.label)
        #else
        .inlineTitle()
        #endif
        .toolbar { toolbar(view: view, summary: summary, isDraft: isDraft, title: title, state: state) }
        .task(id: view.running) {
            // A turn that settled has stopped writing files.
            if !view.running, !isPilot { await model.git(sessionId).refresh(fresh: false) }
        }
        .sheet(item: dialogBinding(view)) { request in
            DialogSheet(request: request) { answer in
                model.client.answerDialog(
                    sessionId, requestId: request.id, value: answer.value, confirmed: answer.confirmed,
                    cancelled: answer.cancelled
                )
            } later: {
                model.putOff(dialog: request.id)
            }
        }
        .sheet(isPresented: $allModels) {
            NavigationStack { ModelPicker(sessionId: sessionId) }
                .presentationDetents([.medium, .large]).sheetSize(width: 460, height: 520)
        }
        .sheet(isPresented: $showInfo) {
            NavigationStack { SessionInfoView(sessionId: sessionId) }
                .presentationDetents([.medium, .large]).sheetSize(width: 460, height: 560)
        }
        .alert(project == nil ? "Rename session" : "Rename project", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Rename") {
                let name = newName.trimmingCharacters(in: .whitespaces)
                if !name.isEmpty { model.client.setSessionName(sessionId, name) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Compact context", isPresented: $compacting) {
            TextField("Optional instructions", text: $compactNote)
            Button("Compact") { model.client.compact(sessionId, instructions: compactNote) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Summarises the history for the model. The transcript keeps everything.")
        }
        .task(id: isDraft) {
            // A draft has no session to subscribe to until its first prompt.
            guard !isDraft else { return }
            model.client.watch(sessionId)
            model.client.listCommands(sessionId)
            // The composer's model menu reads this; a draft asks on demand,
            // because asking starts its agent.
            model.client.listModels(sessionId)
            model.client.requestStats(sessionId)
        }
        // Anything laid over the chat takes the keyboard down first. Left up,
        // SwiftUI restores focus on the way back while the bar is still
        // animating, and the keyboard lands over the composer instead of
        // pushing it up.
        .onChange(of: covered) { _, covered in
            if covered { dismissKeyboard() }
        }
        .onDisappear {
            dismissKeyboard()
        }
        #if os(iOS)
        .onChange(of: model.composerFocus[sessionId]) { composing = true }
        #endif
        .onChange(of: view.running) { _, running in
            if !running, !isDraft { model.client.requestStats(sessionId) }
        }
    }

    private let bottomId = "bottom"
    private let pilotMotto = "steers your sessions, never edits"

    /// The pauses worth marking, by the row that follows each.
    private func pauses(_ items: [ViewItem]) -> [String: String] {
        func stamp(_ item: ViewItem) -> Double? {
            if case let .message(_, message, _, _) = item { return message.timestamp }
            return nil
        }
        var gaps: [String: String] = [:]
        for (before, item) in zip(items, items.dropFirst()) { gaps[item.id] = gapText(from: stamp(before), to: stamp(item)) }
        return gaps
    }

    /// Where the laid-out tail starts. It moves on only while the reader is
    /// at the end, where the bottom anchor holds the screen still: rows that
    /// move into the history are estimated rather than measured, and with
    /// the reader below them that estimate threw the screen by thousands of
    /// points, or to the end.
    private func tailSplit(_ items: [ViewItem]) -> Int {
        let natural = tailStart(items.count)
        guard let tailHead = place.tailHead, let held = items.firstIndex(where: { $0.id == tailHead }) else { return natural }
        return min(held, natural)
    }

    /// Scrolls to the message a quote leads to, loading the pages up to it
    /// first, one at a time, as a scroll up to it would.
    private func seek(in view: SessionView, proxy: ScrollViewProxy) {
        guard let place = model.seekingEntry, place.sessionId == sessionId else { return }
        let row = view.items.first {
            if case let .message(_, _, entryId, _) = $0 { entryId == place.entryId } else { false }
        }
        guard let id = row?.id else {
            if !model.client.loadOlderEntries(sessionId) { model.seekingEntry = nil }
            return
        }
        model.seekingEntry = nil
        olderAnchor = nil
        TranscriptReader.toggle(tail) { proxy.scrollTo(id, anchor: .center) }
        Task {
            // Rows far up are only estimated until they are near, so where
            // it lands is put right once they have been laid out.
            for wait in [80, 160] {
                try? await Task.sleep(for: .milliseconds(wait))
                proxy.scrollTo(id, anchor: .center)
            }
            model.foundEntry = place
            try? await Task.sleep(for: .milliseconds(1400))
            if model.foundEntry == place { model.foundEntry = nil }
        }
    }

    private var covered: Bool {
        !model.path.isEmpty || model.selection != sessionId || model.drawerOpen || model.showSettings || model.pickerStart != nil
            || allModels || showInfo || model.viewedImage != nil
    }

    private func dismissKeyboard() {
        composing = false
        resignKeyboard()
    }

    /// At work with nothing on screen to show for it. A tool that runs says
    /// so on its own row, and a line under it would come and go with each.
    private func isIdle(_ view: SessionView) -> Bool {
        guard view.running, let last = view.items.last else { return view.running }
        switch last {
        case .streaming: return false
        case let .message(_, message, _, _) where message.role == .assistant && !view.interrupting && view.dialogs.isEmpty:
            return !message.content.contains {
                if case let .toolCall(call) = $0 { view.tools[call.id]?.status == .running } else { false }
            }
        default: return true
        }
    }

    /// The chip's words while the question card is scrolled out of sight, else nil.
    private func questionsLeft(_ view: SessionView) -> String? {
        guard cardHidden, let ask = view.dialogs.first(where: { $0.questions != nil }), let count = ask.questions?.count
        else { return nil }
        if count == 1 { return "A question is waiting ↓" }
        let left = count - model.questionDraft(ask.id, count: count).answeredCount
        return left == 0 ? "Answers ready to send ↓" : "\(left) of \(count) questions left ↓"
    }

    /// The question to open over the chat: the oldest, unless it was put off
    /// here, when it waits behind a banner and the ones after it wait too.
    private func dialogBinding(_ view: SessionView) -> Binding<ExtensionUiRequest?> {
        let first = view.dialogs.first(where: { $0.questions == nil })
        let shown = first.flatMap { model.laterDialogs.contains($0.id) ? nil : $0 }
        return Binding(
            get: { shown },
            // Swiping the sheet down puts the question off rather than
            // declining it. Read live, not from the snapshot: an answered
            // question is already closed and needs nothing on the way out.
            set: { value in
                if value == nil, let shown,
                   model.client.sessions.openDialogs(sessionId).contains(where: { $0.id == shown.id }) {
                    model.putOff(dialog: shown.id)
                }
            }
        )
    }

    @ToolbarContentBuilder
    private func toolbar(view: SessionView, summary: SessionSummary?, isDraft: Bool, title: (String, Bool), state: SessionState) -> some ToolbarContent {
        #if os(iOS)
        if docked {
            ToolbarItem(placement: .barLeading) {
                Button { model.sidebarVisible.toggle() } label: { Image(systemName: "sidebar.left") }
            }
        } else if model.mode == .sessions {
            ToolbarItem(placement: .barLeading) {
                // Not a pop: the list slides over the chat, which stays put.
                Button { model.drawerOpen = true } label: { Image(systemName: "chevron.left") }
            }
        }
        #endif
        #if os(iOS)
        ToolbarItem(placement: .principal) {
            let heading = Text(title.0)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(Theme.text)
                .lineLimit(1)
                // A path is cut at the front: its end tells two apart.
                .truncationMode(title.1 ? .head : .tail)
                // The mark hangs into the bar's own gap, so the name does not
                // move as turns come and go. All its room, kept on both sides,
                // would put short names off centre and cut others that fit.
                .padding(.horizontal, 8)
                .overlay(alignment: .trailing) {
                    StatusMark(state: state).font(.system(size: 13)).frame(width: 16)
                        .offset(x: 11)
                        .transition(.opacity)
                        .animation(Motion.fade, value: state.tone)
                }
            if isPilot, !docked {
                MachineBar()
            } else if isPilot {
                HStack(spacing: 6) {
                    CompassIcon(size: 15).foregroundStyle(Theme.text)
                    heading
                    Text(pilotMotto).font(.system(size: 13)).foregroundStyle(Theme.muted).lineLimit(1)
                }
            } else if isDraft {
                heading
            } else {
                // A tap on the name renames the session.
                Button { newName = summary?.name ?? ""; renaming = true } label: { heading }
                    .buttonStyle(.plain)
                    .accessibilityHint(project == nil ? "Renames the session" : "Renames the project")
            }
        }
        #endif
        if !isPilot { projectToolbar(view: view, summary: summary, isDraft: isDraft) }
    }

    @ToolbarContentBuilder
    private func projectToolbar(view: SessionView, summary: SessionSummary?, isDraft: Bool) -> some ToolbarContent {
        if project != nil {
            ToolbarItem(placement: .barTrailing) {
                SessionsChip(chatId: sessionId)
            }
        }
        ToolbarItem(placement: .barTrailing) {
            JobsChip(sessionId: sessionId)
        }
        ToolbarItem(placement: .barTrailing) {
            GitChip(git: model.git(sessionId)) { model.path.append(.git) }
        }
        #if os(macOS)
        // The Mac's bar has room for both; a phone keeps them in the menu.
        ToolbarItem(placement: .barTrailing) {
            Button { model.path.append(.files(nil)) } label: { Label("Files", systemImage: "doc") }
                .help("Files")
        }
        if model.cwd(sessionId) != nil {
            ToolbarItem(placement: .barTrailing) {
                Button { model.path.append(.terminal) } label: { Label("Terminal", systemImage: "terminal") }
                    .help("Terminal")
            }
        }
        #endif
        ToolbarItem(placement: .barTrailing) {
            Menu {
                #if os(iOS)
                Section {
                    Button { model.path.append(.files(nil)) } label: { Label("Files", systemImage: "doc") }
                    if model.cwd(sessionId) != nil {
                        Button { model.path.append(.terminal) } label: { Label("Terminal", systemImage: "terminal") }
                    }
                }
                #endif
                if !isDraft {
                    Section {
                        #if os(macOS)
                        Button { newName = summary?.name ?? ""; renaming = true } label: { Label("Rename", systemImage: "pencil") }
                        #endif
                        Button { compactNote = ""; compacting = true } label: {
                            Label("Compact", systemImage: "rectangle.compress.vertical")
                        }
                        Button { model.client.reload(sessionId) } label: {
                            Label("Reload", systemImage: "arrow.clockwise")
                        }
                        .disabled(view.running)
                        Button { model.client.exportSession(sessionId) } label: {
                            Label("Export HTML", systemImage: "square.and.arrow.up")
                        }
                    }
                    if project != nil {
                        Section {
                            #if os(iOS)
                            Button { newName = summary?.name ?? ""; renaming = true } label: { Label("Rename", systemImage: "pencil") }
                            #endif
                            Button { model.archive(project: sessionId, true) } label: { Label("Archive project", systemImage: "archivebox") }
                        }
                    }
                    Section {
                        if let text = view.lastAssistantText {
                            Button { Clipboard.copy(text); model.toast = "Copied last reply" } label: {
                                Label("Copy last reply", systemImage: "doc.on.doc")
                            }
                        }
                        Button { showInfo = true } label: { Label("Session info", systemImage: "info.circle") }
                        if let summary, !summary.trusted {
                            Button { model.client.setSessionTrust(sessionId, true) } label: {
                                Label("Trust this directory", systemImage: "checkmark.shield")
                            }
                        }
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
            }
            .menuIndicator(.hidden)
        }
    }
}

/// Whether the reader is at the end of the transcript.
///
/// An object rather than state of the chat: leaving the end must not render
/// the chat again. That lays the transcript out mid-scroll, and the lazy
/// history can come out shorter and clamp the offset back to the end.
@MainActor
@Observable
final class ReadingPlace {
    private(set) var atBottom = true
    /// The first row of the laid-out tail, held while the reader is away
    /// from the end.
    @ObservationIgnored private(set) var tailHead: String?

    /// Written only on a change, as the sentinel reports every scroll frame.
    func update(atBottom value: Bool, items: [ViewItem]) {
        guard atBottom != value else { return }
        let split = tailStart(items.count)
        tailHead = value || split >= items.count ? nil : items[split].id
        atBottom = value
    }
}

/// Back to the end of the chat, hung from the status pill's or composer's top edge: a
/// chevron, or a chip while a question card is scrolled out of sight.
private struct ScrollButton: View {
    let place: ReadingPlace
    let questionsLeft: String?
    let composerTop: CGFloat
    let action: () -> Void

    var body: some View {
        GeometryReader { geometry in
            let position = CGPoint(
                x: geometry.size.width / 2,
                y: composerTop - geometry.frame(in: .global).minY - 10 - 18
            )
            if let questionsLeft, composerTop.isFinite {
                Button(action: action) {
                    Text(questionsLeft)
                        .font(.system(size: 14))
                        .foregroundStyle(Theme.warn)
                        .padding(.horizontal, 14)
                        .frame(height: 36)
                        .glassSurface(cornerRadius: 18, interactive: true)
                }
                .buttonStyle(.plain)
                .position(position)
                .transition(.opacity)
            } else if !place.atBottom, composerTop.isFinite {
                Button(action: action) {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .frame(width: 36, height: 36)
                        .glassSurface(cornerRadius: 18, interactive: true)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Scroll to latest")
                .position(position)
                .transition(Motion.pop)
            }
        }
        .animation(Motion.fade, value: place.atBottom)
        .animation(Motion.fade, value: questionsLeft)
    }
}

extension View {
    /// Scrolls to the content's bottom edge on each new request. iOS 18's
    /// scroll position does it directly; scrolling to the tail sentinel by
    /// id can stall in a lazy stack anchored at the bottom.
    @ViewBuilder
    func scrollsToBottom(on request: Int, proxy: ScrollViewProxy, id: String, tail: TailProbe) -> some View {
        if #available(iOS 18.0, macOS 15.0, *) {
            modifier(EdgeScroll(request: request, tail: tail, target: id))
        } else {
            defaultScrollAnchor(.bottom)
                .onChange(of: request) { withAnimation(Motion.scroll) { proxy.scrollTo(id, anchor: .bottom) } }
        }
    }
}

/// A row opening or closing at the reader's hand grows or shrinks below its
/// header, which stays under the finger, rather than pushing the transcript
/// up from the end.
enum TranscriptReader {
    /// The transcript stops holding the end first, and the row changes on
    /// the next turn of the run loop, once the scroll view anchors at the
    /// top: changed together, the size change still anchored at the end.
    @MainActor
    static func toggle(_ reader: TailProbe?, _ change: @escaping @MainActor () -> Void) {
        guard let reader else { return change() }
        reader.rowToggling()
        DispatchQueue.main.async { change() }
    }
}

extension EnvironmentValues {
    /// Rows tell the transcript they are opening or closing through this.
    @Entry var transcriptReader: TailProbe?
}

/// Where the transcript's last line is against the dock's top edge, both
/// measured on screen.
///
/// The scroll view's own content size cannot answer this: a lazy stack
/// estimates the rows it has not laid out, and with long replies the
/// estimate is off by thousands of points in either direction. Only a row
/// that is actually on screen has a real position. Scroll geometry is no
/// ruler either: whether its container size leaves out the bar and dock
/// insets changes between iOS releases, and reading it the wrong way put
/// the tail a dock's height away from where it was.
///
/// A plain class, not observed: the sentinel moves on every scroll frame,
/// and re-rendering the transcript for each one would be the cost of reading
/// it.
@MainActor
final class TailProbe {
    private var bottom: CGFloat?
    private var edge: CGFloat?
    /// The scroll view's top edge on screen.
    var top: CGFloat = 0
    var changed: () -> Void = {}
    /// Whether the anchor is held now; not while the bottom anchor holds
    /// the end.
    var holdsAnchor: () -> Bool = { false }
    /// The scroll view itself: a correction made on it lands in the same
    /// frame and leaves a fling running, where moving the scroll position
    /// shows the jump for a frame and stops the fling dead.
    weak var scrollView: PlatformScrollView?
    /// A row is about to open or close at the reader's hand.
    var rowToggling: () -> Void = {}

    private var userScrolledAt: TimeInterval = -.infinity
    /// A mouse wheel or a dragged scroll bar, which go through no scroll
    /// phase and would otherwise pass for a layout shift to be undone.
    var userScrolling: Bool { ProcessInfo.processInfo.systemUptime - userScrolledAt < 0.3 }

    func userScrolled() {
        userScrolledAt = ProcessInfo.processInfo.systemUptime
        changed()
    }

    /// Content below the visible area; negative is blank space past the
    /// end. Nil before both have been laid out.
    var below: CGFloat? {
        guard let bottom, let edge else { return nil }
        return bottom - edge
    }

    func update(bottom: CGFloat) {
        guard bottom != self.bottom else { return }
        self.bottom = bottom
        changed()
    }

    private var anchor: (id: String, spot: RowSpot, at: TimeInterval)?
    /// The scroll's speed at the anchor's last report, in points a second:
    /// a guess at how far a pass that also changes the content scrolled.
    private var velocity: CGFloat = 0
    /// A correction made since the anchor last reported.
    private var corrected: CGFloat = 0

    /// Holds the row at the top of the screen where it is when the content
    /// above it changes height. A lazy stack re-estimates the rows it has
    /// not laid out as it is laid out again, and moves the scroll offset
    /// with that estimate only some of the time: with the history above a
    /// laid-out tail, or while a fresh transcript is flung through, the
    /// reader saw each new estimate as a jump of up to a screen.
    func report(_ id: String, _ spot: RowSpot) {
        let now = ProcessInfo.processInfo.systemUptime
        guard let anchor, anchor.id == id else {
            if spot.straddles(top), anchor.map({ !$0.spot.straddles(top) }) ?? true { self.anchor = (id, spot, now) }
            return
        }
        self.anchor = spot.straddles(top) ? (id, spot, now) : nil
        // How far the scroll moved, read off this row alone so that both
        // values come from the same layout pass.
        let scrolled = (spot.content - spot.screen) - (anchor.spot.content - anchor.spot.screen) - corrected
        corrected = 0
        let shift = spot.content - anchor.spot.content
        let elapsed = now - anchor.at
        guard abs(shift) >= 1 else {
            if abs(scrolled) > 0.01, elapsed > 0 { velocity = scrolled / elapsed }
            return
        }
        // A pass that only lays out moves the offset by exactly the shift
        // when the scroll view took care of it, and not at all when it did
        // not. A pass that also scrolls is judged on a guess at the scroll.
        let tolerance = abs(shift) / 2
        let guess = abs(scrolled) < 0.01 || abs(scrolled - shift) < 0.01 ? 0 : velocity * elapsed
        let held = abs(scrolled - guess - shift) < tolerance
        let missed = abs(scrolled - guess) < tolerance
        guard missed, !held, holdsAnchor(), let scrollView else { return }
        corrected = shift
        scrollView.shiftContent(by: shift)
    }

    func update(edge: CGFloat) {
        guard edge != self.edge else { return }
        self.edge = edge
        changed()
    }
}

/// Also holds the tail in place: follows it while the reader is there, and
/// takes back blank space left past the end when the last row is
/// re-measured. Never moves a reader who scrolled away.
@available(iOS 18.0, macOS 15.0, *)
private struct EdgeScroll: ViewModifier {
    let request: Int
    let tail: TailProbe
    /// The sentinel. Scrolling to a row places it exactly; scrolling to the
    /// content's edge lands on the lazy history's estimated height, which
    /// can be past the real end.
    let target: String
    // No initial target, so the bottom default anchor still places the
    // transcript when it opens.
    @State private var position = ScrollPosition(idType: String.self)
    @State private var phase: ScrollPhase = .idle
    /// Only the user's own scrolling changes this; layout shifts do not.
    @State private var following = true
    @State private var pending = false
    @State private var retrying = false
    @State private var burst = Burst()
    @State private var toggledAt = Date.distantPast
    /// The last scroll offset seen. A plain box: it changes on every frame
    /// of a scroll, and is only read when the history resizes.
    @State private var offsetBox = OffsetBox()
    private var offset: CGFloat {
        get { offsetBox.value }
        nonmutating set { offsetBox.value = newValue }
    }

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .alignment)
            // Held at the end only while following it: anywhere else, a
            // row that opens grows down from where it is.
            .defaultScrollAnchor(following ? .bottom : .top, for: .sizeChanges)
            .scrollPosition($position)
            .onScrollPhaseChange { _, new in
                phase = new
                schedule()
            }
            .onScrollGeometryChange(for: Viewport.self, of: Viewport.init) { _, viewport in
                // Scrolling to a point counts from the top inset; the
                // geometry's offset counts from the content's top.
                offset = viewport.offset + viewport.insetTop
                schedule()
            }
            .onChange(of: request) {
                following = true
                burst = Burst()
                withAnimation(Motion.scroll) { position.scrollTo(id: target, anchor: .bottom) }
            }
            .onAppear {
                tail.changed = { schedule() }
                // Held at the end, the bottom anchor keeps the rows where
                // they are.
                tail.holdsAnchor = { !(following && phase == .idle) }
                tail.rowToggling = { stayPut() }
            }
    }

    /// Settles after layout rather than inside it: a correction made from a
    /// geometry callback moves the geometry it was called for, and the lazy
    /// stack re-estimating under it can turn that into a loop that never
    /// yields the main thread.
    private func schedule() {
        guard !pending else { return }
        pending = true
        DispatchQueue.main.async {
            pending = false
            hold()
        }
    }

    private func hold() {
        let below = tail.below
        if tail.userScrolling {
            follow(near: below)
            // The last scroll step may be the last change there is.
            retry()
            return
        }
        switch phase {
        case .tracking, .interacting, .decelerating:
            follow(near: below)
            return
        case .animating:
            return
        default:
            break
        }
        // Back at the end on its own, as when a row the reader opened there
        // closes again: follow from here. Not while a toggle is still
        // landing, or it would follow before the row has grown.
        if !following, let below, abs(below) <= 1, Date().timeIntervalSince(toggledAt) > 0.6 {
            following = true
        }
        let astray: Bool
        if let below {
            astray = below < -1 || (following && below > 1)
        } else {
            astray = following
        }
        guard astray else { return }
        // Each correction is checked again once it has laid out; one that
        // never converges stops here instead of spinning.
        guard burst.allow() else {
            // Looked at again once the budget is back, or a burst that ran
            // out on the last change of a turn would leave the tail short.
            retry()
            return
        }
        position.scrollTo(id: target, anchor: .bottom)
    }

    /// The reader's own scrolling decides whether the end is followed.
    private func follow(near below: CGFloat?) {
        let near = below.map { $0 <= bottomSlack } ?? false
        if following != near { following = near }
        burst = Burst()
    }

    /// The reader is reading a row, not the end any more. The position's
    /// target is dropped too: one left on the tail by a scroll to the end
    /// keeps the tail where it is through any size change.
    private func stayPut() {
        if following { following = false }
        toggledAt = Date()
        position.scrollTo(y: offset)
    }

    private func retry() {
        guard !retrying else { return }
        retrying = true
        DispatchQueue.main.asyncAfter(deadline: .now() + Burst.window) {
            retrying = false
            schedule()
        }
    }
}

/// A short budget of corrections, so one that keeps missing gives up for a
/// moment rather than spinning.
private struct Burst {
    static let window: TimeInterval = 0.5
    var start = Date()
    var count = 0

    mutating func allow() -> Bool {
        if Date().timeIntervalSince(start) > Self.window { self = Burst() }
        count += 1
        return count <= 12
    }
}

/// The transcript's own coordinates, in which a row moves only when the
/// content above it changes.
let transcriptSpace = "transcript"

/// A row's top on screen and in the transcript, read in one layout pass.
struct RowSpot: Equatable {
    var screen: CGFloat
    var content: CGFloat
    var height: CGFloat

    func straddles(_ top: CGFloat) -> Bool { screen <= top + 1 && screen + height > top + 1 }
}

/// Tells the transcript where a row is, so the row at the top of the
/// screen can be held there.
struct AnchorReport: ViewModifier {
    let id: String
    @Environment(\.transcriptReader) private var reader

    func body(content: Content) -> some View {
        content.onGeometryChange(for: RowSpot.self) { proxy in
            RowSpot(
                screen: proxy.frame(in: .global).minY,
                content: proxy.frame(in: .named(transcriptSpace)).minY,
                height: proxy.size.height
            )
        } action: { reader?.report(id, $0) }
    }
}

private final class OffsetBox {
    var value: CGFloat = 0
}

/// What the hold is re-checked on: any scroll, resize, or change in content
/// height.
@available(iOS 18.0, macOS 15.0, *)
private struct Viewport: Equatable {
    var container: CGSize
    var insetTop: CGFloat
    var offset: CGFloat
    var height: CGFloat

    init(_ geometry: ScrollGeometry) {
        container = geometry.containerSize
        insetTop = geometry.contentInsets.top
        offset = geometry.contentOffset.y
        height = geometry.contentSize.height.rounded()
    }
}

/// The history above the tail, laid out only as it scrolls into view.
///
/// Equal while its rows are, so events at the tail do not rebuild it: each
/// rebuild has the lazy stack re-estimate the rows it has not laid out, and
/// re-render every row it holds.
private struct HistoryStack: View, Equatable {
    let rows: [TranscriptItem]
    let hasOlder: Bool
    let loadOlder: () -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.hasOlder == b.hasOlder && a.rows == b.rows
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: Theme.turnGap) {
            if hasOlder {
                Button("Load earlier messages", action: loadOlder)
                    .buttonStyle(GhostButtonStyle())
                    .frame(maxWidth: .infinity)
            }
            ForEach(rows, id: \.item.id) { $0.modifier(AnchorReport(id: $0.item.id)) }
        }
    }
}

/// Where the always-measured tail starts: the last 40 to 59 rows. It moves
/// in steps of 20 so that rows rarely change stack, which rebuilds them.
private func tailStart(_ count: Int) -> Int {
    max(0, (count - 40) / 20 * 20)
}

private func isUserMessage(_ item: ViewItem) -> Bool {
    if case let .message(_, message, _, _) = item { return message.role == .user }
    return false
}

/// Within this much of the tail still counts as reading it.
private let bottomSlack: CGFloat = 48

/// A screen over the chat. `files(nil)` is the project root.
/// The open chat and the screens pushed over it. Every one is declared
/// here, at the stack's root, so no destination depends on a pushed view
/// staying alive.
struct ChatStack: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        #if os(iOS)
        // Beside the chat, the tabs are at the foot of the sidebar instead.
        if model.mode == .pilot, !docked { PilotTabView(tab: stack) } else { stack(model.pilotTab) }
        #else
        stack(model.pilotTab)
        #endif
    }

    /// The open chat, or one of pilot's tabs, and what is pushed over it.
    private func stack(_ tab: PilotTab) -> some View {
        NavigationStack(path: Binding(
            // A tab that is not on screen has nothing over it.
            get: { tab == model.pilotTab ? model.stack : [] },
            set: { if tab == model.pilotTab { model.stack = $0 } }
        )) {
            root(tab)
                .navigationDestination(for: ChatRoute.self) { route in
                    Group {
                        if case let .session(id) = route {
                            ChatView(sessionId: id, docked: docked).id(id)
                        } else if let id = model.selection {
                            screen(route, of: id)
                        }
                    }
                    // A project's chat is one of pilot's own places; the rest take the whole screen.
                    .hidesTabBar(!isProject(route))
                }
        }
    }

    private func isProject(_ route: ChatRoute) -> Bool {
        if case let .session(id) = route { model.pilotProject(id) != nil } else { false }
    }

    @ViewBuilder
    private func root(_ tab: PilotTab) -> some View {
        if model.mode == .pilot, tab == .projects {
            ProjectsScreen(docked: docked)
        } else if model.mode == .pilot, tab == .tasks {
            TasksScreen(docked: docked)
        } else if model.mode == .pilot, tab == .todos {
            TodosScreen(docked: docked)
        } else if let chat = model.mode == .pilot ? model.pilot?.sessionId : model.selection {
            ChatView(sessionId: chat, docked: docked).id(chat)
        } else {
            EmptyDetail(docked: docked)
        }
    }

    @ViewBuilder
    private func screen(_ route: ChatRoute, of sessionId: String) -> some View {
        switch route {
        case .session:
            EmptyView()
        case .git:
            GitView(git: model.git(sessionId))
        case let .gitDetail(subject):
            GitDetailView(git: model.git(sessionId), subject: subject)
        case let .files(path):
            FilesView(project: model.project(sessionId), root: model.cwd(sessionId) ?? "", path: path)
        case let .file(path):
            FileEditorView(project: model.project(sessionId), path: path)
        case .terminal:
            // One shell per session, shared by every device.
            TerminalScreen(terminalId: sessionId, cwd: model.cwd(sessionId) ?? "")
        }
    }
}

enum ChatRoute: Hashable {
    /// A session, or a project's chat, over one of pilot's tabs.
    case session(String)
    case git
    case gitDetail(GitDetailView.Subject)
    case files(String?)
    case file(String)
    case terminal
}

extension AppModel {
    func statsFor(_ sessionId: String) -> SessionStats? {
        _ = metadataRevision
        return client.stats(sessionId)
    }

    func modelsFor(_ sessionId: String) -> ModelListing {
        _ = metadataRevision
        return client.models(sessionId)
    }

    func commandsFor(_ sessionId: String) -> [CommandOption] {
        _ = metadataRevision
        return client.commands(sessionId)
    }
}

/// Everything that floats over the bottom of the transcript: status lines,
/// extension chips and widgets, and the composer. Ambient parts fold away
/// while typing, as in the PWA.
struct Dock: View {
    let sessionId: String
    let view: SessionView
    let summary: SessionSummary?
    let isDraft: Bool
    var composing: FocusState<Bool>.Binding
    var onAllModels: () -> Void
    var onInfo: () -> Void
    var onSent: () -> Void
    var onComposerTop: (CGFloat) -> Void = { _ in }

    var body: some View {
        VStack(spacing: 8) {
            SessionBanners(sessionId: sessionId, view: view, summary: summary)
            if !composing.wrappedValue {
                ExtensionStatus(presentation: view.presentation, placement: "aboveEditor")
            }
            VStack(spacing: 0) {
                // Folded away with the keyboard up, when the room goes to the text.
                if !composing.wrappedValue {
                    StatusPill(sessionId: sessionId, running: view.running, isDraft: isDraft)
                }
                ComposerView(
                    sessionId: sessionId, view: view, summary: summary, isDraft: isDraft, focused: composing,
                    onAllModels: onAllModels, onInfo: onInfo, onSent: onSent
                )
            }
            // With the pill, so the scroll button hangs clear of it.
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { onComposerTop($0) }
            if !composing.wrappedValue {
                ExtensionStatus(presentation: view.presentation, placement: "belowEditor", chips: false)
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, dockBottomPadding)
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        #if os(macOS)
        // The transcript ends at the composer: a line showing in the gap
        // under it reads as a stray one.
        .background(alignment: .bottom) { Theme.bg.frame(height: dockBottomPadding + 24) }
        #endif
        .animation(Motion.move, value: composing.wrappedValue)
    }
}

/// Extension status chips and widgets for one slot. pi defaults an unplaced
/// widget above the editor.
struct ExtensionStatus: View {
    let presentation: SessionPresentation
    let placement: String
    var chips = true

    var body: some View {
        let widgets = presentation.widgets.filter { ($0.placement ?? "aboveEditor") == placement }
        if chips, !presentation.status.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(presentation.status, id: \.key) { item in
                        Text(item.text)
                            .font(.system(size: 12))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .glassSurface(cornerRadius: 999)
                    }
                }
                .padding(.horizontal, 4)
            }
        }
        ForEach(widgets, id: \.key) { widget in
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(widget.lines.enumerated()), id: \.offset) { _, line in
                    Text(line).lineLimit(1)
                }
            }
            .font(.system(size: 12))
            .foregroundStyle(Theme.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .glassSurface(cornerRadius: Theme.radius)
        }
    }
}

struct WorkingIndicator: View {
    let interrupting: Bool
    let blocked: Bool

    var body: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.mini).tint(Theme.muted)
            Text(blocked ? "Waiting for your answer" : interrupting ? "Stopping…" : "Working…")
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
        }
    }
}

/// The status line as a glass pill over the composer: session cost, context
/// used, and plan usage with its resets. Which parts show is the machine's
/// setting.
struct StatusPill: View {
    let sessionId: String
    let running: Bool
    let isDraft: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        // A draft has no session to account for yet; plan usage still applies.
        let parts = statusLineParts(
            model.statusLineItems,
            stats: isDraft ? nil : model.statsFor(sessionId),
            usage: model.planUsage
        )
        // The stack stays when there is nothing to show: its tasks load the parts.
        VStack(spacing: 0) {
            if !parts.isEmpty {
                HStack(spacing: 8) {
                    ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                        if index > 0 { Capsule().fill(Theme.muted.opacity(0.35)).frame(width: 1, height: 11) }
                        Text(part.text)
                            .foregroundStyle(part.tone == .danger ? Theme.error : part.tone == .warn ? Theme.warn : Theme.muted)
                    }
                }
                .font(.system(size: 12, weight: .medium).monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .padding(.horizontal, 12)
                .frame(height: 28)
                .glassSurface(cornerRadius: 14)
                .accessibilityElement(children: .combine)
                .padding(.bottom, 8)
                .transition(.opacity)
            } else if !model.statusLineItems.isEmpty, !isDraft {
                // Its place until the numbers are in, or the chat would move up then.
                Color.clear.frame(height: 36)
            }
        }
        .animation(Motion.fade, value: parts.isEmpty)
        .task { await model.loadStatusLine() }
        .task(id: running) { await model.refreshPlanUsage(force: !running) }
        .task {
            // Once a minute, so the reset countdown moves.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                await model.loadStatusLine()
                await model.refreshPlanUsage()
            }
        }
    }
}
