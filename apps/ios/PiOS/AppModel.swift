import Foundation
import Network
import Observation
import PiOSCore
import SwiftUI

/// A session that exists only on this phone: a composer with no prompt sent.
/// Its id is the one the first prompt will create the session under.
struct Draft: Codable, Hashable {
    var sessionId: String
    var cwd: String
    var trustProject: Bool
    /// Nil on drafts saved before modes, which start in the machine's default.
    var mode: SessionMode?
}

/// The one object views observe.
///
/// It owns the single `PiosClient` for the app's lifetime, because the client
/// owns the only retry ladder and the outbox; rebuilding it on a machine
/// switch would drop queued prompts. Views read state here and call intents
/// on the client; they never see a socket.
@Observable
@MainActor
final class AppModel {
    let client: PiosClient
    @ObservationIgnored let storage: FileStorage

    private(set) var machines: MachineStore
    private(set) var connection: SupervisorState
    private(set) var outbox: [OutboxEntry]
    /// Bumped per session on any change; views read it to depend on it.
    private(set) var revisions: [String: Int] = [:]
    /// Models, commands and stats arrived.
    private(set) var metadataRevision = 0
    private(set) var drafts: [String: Draft] = [:]
    /// Sessions with a shell running on the machine, from any device.
    private(set) var liveTerminals: Set<String> = []
    /// Background jobs on the machine, running and recently ended.
    private(set) var jobs: [BackgroundJob] = []
    /// Sessions other sessions started, and what each is doing.
    private(set) var subSessions: [SubSession] = []
    /// The machine's pilot chat, when it has one.
    private(set) var pilot: Pilot?
    /// The user's todo list on the machine.
    private(set) var todos: [Todo] = []
    /// The machine's projects; nil when it keeps none.
    private(set) var projects: [PilotProject]?
    /// A project asked for, whose chat opens once the machine has it.
    private var awaitedProject: String?
    /// Sessions or Pilot, as last chosen on this machine.
    private(set) var wantedMode: AppMode = .sessions
    /// Pilot's own screen, under any session opened from it.
    private(set) var pilotTab: PilotTab = .chat
    /// How often each of pilot's tabs was left with something open over it, or gone back to with it.
    private(set) var tabsLeftOpen: [PilotTab: Int] = [:]
    @ObservationIgnored private var projectLeftOpen = ProjectLeftOpen()
    /// The session open in Sessions, and what was opened over pilot's tab,
    /// one on another: a project, a task of it, a session under that.
    /// Apart, so switching back finds the first where it was.
    private var sessionOpen: String?
    private(set) var pilotStack: [String] = []
    /// What became of questions pilot's chat showed, by request id. In
    /// memory: after a relaunch such a card only says it is settled.
    private(set) var settledQuestions: [String: String] = [:]
    /// The session on screen; none while that is one of the tabs without a chat.
    var selection: String? {
        guard mode == .pilot else { return sessionOpen }
        return pilotStack.last ?? (pilotTab == .chat ? pilot?.sessionId : nil)
    }
    /// Screens pushed over the open chat. One typed path for the whole
    /// stack: mixing item-bound and value-bound destinations leaves SwiftUI
    /// popping the wrong screen. Belongs to the selection, so it resets
    /// with it.
    var path: [ChatRoute] = []
    /// What the navigation stack holds over its root: sessions opened from
    /// pilot are screens of their own, and the last one's screens lie over that.
    var stack: [ChatRoute] {
        get {
            overPilot ? pilotStack.map(ChatRoute.session) + path : path
        }
        set {
            guard overPilot else { return path = newValue }
            var sessions: [String] = []
            for case let .session(id) in newValue { sessions.append(id) }
            if sessions != pilotStack { setPilotStack(sessions) }
            path = Array(newValue.dropFirst(sessions.count))
        }
    }
    /// The session list over the chat, on a narrow screen.
    var drawerOpen = false
    /// The docked list beside the chat, on a wide one.
    var sidebarVisible = true
    var showSettings = false
    /// Naming a new project and saying where it lives.
    var showNewProject = false
    /// Where the directory picker starts; non-nil shows it.
    var pickerStart: String?
    /// Questions put off on this device. Putting one off answers nothing:
    /// the agent stays stopped on it and the session stays under Needs you.
    /// It only keeps the sheet closed here until the reader brings it back.
    /// In memory, so a relaunch shows it again.
    private(set) var laterDialogs: Set<String> = []
    /// Answers being written on question cards, by request id. In memory, so
    /// leaving the chat keeps them until Send; a relaunch starts over.
    private(set) var questionDrafts: [String: QuestionDraft] = [:]
    private(set) var seen = ReadMarks()
    var toast: String?
    /// A file fetched from the machine, waiting for the share sheet.
    var sharedFile: SharedFile?
    /// The image open full screen, if any.
    var viewedImage: ViewedImage?
    /// The artifact open over the chat. In memory: a page that hangs must not
    /// be what the next launch opens on.
    var openArtifact: OpenArtifact?
    var showPairing = false
    var pairingNotice: String?
    /// A link that opened the app, waiting for the pairing sheet to claim it.
    var pendingPairingLink: String?

    @ObservationIgnored private var gitModels: [Project: GitModel] = [:]
    @ObservationIgnored private var pendingRevisions: Set<String> = []
    @ObservationIgnored private var flushScheduled = false
    @ObservationIgnored private var subscriptions: [Cancel] = []
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var activityTask: Task<Void, Never>?
    @ObservationIgnored private var composerTexts: [String: String]
    /// What the message being written in a chat replies to, kept with its text.
    private(set) var replies: [String: ReplyTarget]
    /// The message a tapped quote leads to, until its chat has scrolled there.
    var seekingEntry: EntryPlace?
    /// The message a quote led to, for as long as it is lit.
    var foundEntry: EntryPlace?
    @ObservationIgnored private var scenePhase: ScenePhase = .active

    static let clientVersion: String = {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
        return "\(clientPlatform)-\(version)"
    }()

    init() {
        #if DEBUG
        // A test run keeps its machines and drafts apart from the user's.
        let storage = FileStorage(name: ProcessInfo.processInfo.environment["PIOS_STORAGE"] ?? storageName)
        #else
        let storage = FileStorage()
        #endif
        self.storage = storage
        client = PiosClient(createTransport: WebSocketTransport.factory, storage: storage, clientVersion: Self.clientVersion)
        machines = readVersioned(storage, MachineStore.key, version: MachineStore.version, fallback: MachineStore())
        drafts = readVersioned(storage, "pios.drafts", version: 1, fallback: [String: Draft]())
        composerTexts = readVersioned(storage, "pios.composer", version: 1, fallback: [String: String]())
        replies = readVersioned(storage, "pios.replies", version: 1, fallback: [String: ReplyTarget]())
        connection = client.supervisor.state
        outbox = client.outbox.entries
        pilot = client.pilot.pilot
        subSessions = client.subSessions.all
        todos = client.todos.all
        projects = client.projects.all
        for id in drafts.keys { dropIfEmpty(id) }

        subscriptions.append(client.supervisor.stateChanged.add { [weak self] state in self?.onConnection(state) })
        subscriptions.append(client.outbox.changed.add { [weak self] entries in self?.outbox = entries })
        subscriptions.append(client.sessions.changed.add { [weak self] sessionId in self?.markChanged(sessionId) })
        subscriptions.append(client.metadataChanged.add { [weak self] _ in self?.metadataRevision += 1 })
        subscriptions.append(client.notices.add { [weak self] notice in self?.onNotice(notice) })
        subscriptions.append(client.terminals.liveChanged.add { [weak self] live in self?.liveTerminals = Set(live.keys) })
        subscriptions.append(client.jobs.changed.add { [weak self] jobs in self?.jobs = jobs })
        subscriptions.append(client.subSessions.changed.add { [weak self] list in self?.subSessions = list })
        subscriptions.append(client.todos.changed.add { [weak self] list in self?.todos = list })
        subscriptions.append(client.projects.changed.add { [weak self] list in self?.onProjects(list) })
        subscriptions.append(client.pilot.changed.add { [weak self] pilot in self?.onPilot(pilot) })

        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in self?.client.supervisor.setOnline(online) }
        }
        monitor.start(queue: DispatchQueue(label: "pios.network"))

        loadMachineState()
        connectActiveMachine()
        startActivityReports()
    }

    // MARK: Machines

    var activeMachine: Machine? { machines.active }

    var api: MachineAPI? {
        guard let machine = activeMachine else { return nil }
        return MachineAPI(base: machine.url, token: Keychain.token(for: machine.id))
    }

    var isPaired: Bool { activeMachine != nil }

    func pair(url: URL, pairingToken: String, label: String) async throws {
        let result = try await MachineAPI(base: url, token: nil).pair(pairingToken: pairingToken, label: label)
        Keychain.setToken(result.deviceToken, for: result.deviceId)
        let machine = Machine(id: result.deviceId, label: url.host ?? url.absoluteString, url: url)
        machines.machines.removeAll { $0.url == url }
        machines.machines.append(machine)
        machines.activeId = machine.id
        saveMachines()
        pairingNotice = nil
        showPairing = false
        // Pilot is the machine's, and so is what this device remembers of it.
        pilotStack = []
        pilotTab = .chat
        projectLeftOpen = ProjectLeftOpen()
        client.forgetMachine()
        loadMachineState()
        connectActiveMachine()
    }

    /// `pios://host/#pt=...` is the printed link with its scheme swapped, so
    /// a QR code or a tapped link lands straight in the pairing sheet.
    func openPairingLink(_ url: URL) {
        guard MachineAPI.parsePairingLink(url.absoluteString) != nil else { return }
        pendingPairingLink = url.absoluteString
        showPairing = true
    }

    func activate(_ machine: Machine) {
        machines.activeId = machine.id
        saveMachines()
        leaveMachine()
        connectActiveMachine()
    }

    /// Forgets a machine on this phone. The daemon keeps its device record
    /// until `pios-server revoke`, which is the side that matters.
    func forget(_ machine: Machine) {
        Keychain.removeToken(for: machine.id)
        ArtifactFiles.forget()
        let wasActive = machines.activeId == machine.id
        machines.machines.removeAll { $0.id == machine.id }
        if wasActive { machines.activeId = machines.machines.first?.id }
        saveMachines()
        guard wasActive else { return }
        leaveMachine()
        connectActiveMachine()
    }

    private func saveMachines() {
        writeVersioned(storage, MachineStore.key, version: MachineStore.version, machines)
    }

    private func connectActiveMachine() {
        guard let machine = activeMachine, let url = machine.socketURL, let token = Keychain.token(for: machine.id) else {
            client.supervisor.setCredentials(nil)
            return
        }
        client.start(Credentials(url: url, deviceToken: token))
    }

    // MARK: Sessions

    /// Newest user activity first. The chats that steer are not among them,
    /// though having one open puts it among the connection's.
    var sessionList: [SessionSummary] {
        connection.sessions.filter { !steers($0.sessionId) }.sorted { $0.sortKey > $1.sortKey }
    }

    /// A session's name as the list shows it, when the list has it.
    func label(_ sessionId: String) -> String? {
        summary(sessionId).map { $0.name ?? $0.preview.map(previewText) ?? shortPath($0.cwd) }
    }

    /// The session that started this one, by name, when another did.
    func parentLabel(_ sessionId: String) -> String? {
        guard let parent = subSessions.first(where: { $0.sessionId == sessionId })?.parentId else { return nil }
        return label(parent) ?? "another session"
    }

    func summary(_ sessionId: String) -> SessionSummary? {
        isPilot(sessionId) ? pilot?.session : pilotProject(sessionId)?.session ?? connection.sessions.first { $0.sessionId == sessionId }
    }

    func revision(_ sessionId: String) -> Int { revisions[sessionId] ?? 0 }

    func view(_ sessionId: String) -> SessionView {
        _ = revision(sessionId)
        _ = outbox
        return client.view(sessionId)
    }

    func newDraft(cwd: String, trustProject: Bool, mode: SessionMode? = nil) {
        let id = client.newSessionId()
        drafts[id] = Draft(sessionId: id, cwd: cwd, trustProject: trustProject, mode: mode)
        saveDrafts()
        show(.sessions)
        open(id)
    }

    #if DEBUG
    /// A sandbox link in the environment pairs the app with it at launch.
    /// Its links are plain http and so cannot travel as a `pios://` URL.
    func pairFromEnvironment(label: String) async {
        guard !isPaired, let link = ProcessInfo.processInfo.environment["PIOS_PAIR_LINK"],
              let parsed = MachineAPI.parsePairingLink(link) else { return }
        try? await pair(url: parsed.origin, pairingToken: parsed.token, label: label)
    }
    #endif

    /// Pops the terminal, if it is the screen on top.
    func leaveTerminal() {
        if path.last == .terminal { path.removeLast() }
    }

    /// Opens a session where the user is: from the list, or over what pilot
    /// shows. On a phone that also puts the list away.
    func open(_ sessionId: String?) {
        if isPilot(sessionId) {
            show(.pilot)
            show(tab: .chat)
            drawerOpen = false
            return
        }
        if let sessionId, mode == .pilot {
            // One already under this is gone back to, not opened again on top.
            let at = pilotStack.firstIndex(of: sessionId)
            setPilotStack(at.map { Array(pilotStack[...$0]) } ?? pilotStack + [sessionId])
            return
        }
        if let project = pilotProject(sessionId) { return open(project: project.projectId) }
        let before = openChats
        if sessionId != selection {
            path = []
            if let previous = selection { dropIfEmpty(previous) }
        }
        sessionOpen = sessionId
        landed(from: before)
    }

    /// From the list beside or under the chat, which goes straight there.
    func jump(to sessionId: String) {
        guard mode == .pilot, !isPilot(sessionId) else { return open(sessionId) }
        if let project = pilotProject(sessionId) { return open(project: project.projectId) }
        setPilotStack([sessionId])
    }

    func open(project id: String) {
        show(.pilot)
        show(tab: .projects)
        setPilotStack([id])
    }

    /// Puts these over pilot's tab.
    private func setPilotStack(_ next: [String]) {
        let before = openChats
        let left = selection
        path = []
        pilotStack = next
        if let left, left != selection { dropIfEmpty(left) }
        landed(from: before)
    }

    /// Sessions or Pilot. Pilot opens on the tab it was left on; a phone gets
    /// the list of sessions, which is what the switch names.
    func show(_ next: AppMode) {
        guard next != mode, pilot != nil else { return }
        let before = openChats
        wantedMode = next
        writeVersioned(storage, modeKey, version: 1, next)
        path = []
        pilotStack = []
        landed(from: before)
        drawerOpen = next == .sessions
    }

    /// One of pilot's tabs, over which nothing is open yet, unless `returning`:
    /// then Projects has the chat it was left on. Chosen again, it shows its list.
    func show(tab: PilotTab, returning: Bool = false) {
        guard mode == .pilot, tab != pilotTab || !pilotStack.isEmpty else { return }
        let before = openChats
        let closed = pilotStack.last
        var next: [String] = []
        if tab != pilotTab {
            if pilotTab == .projects { projectLeftOpen.leave(returning ? pilotStack : []) }
            if tab == .projects {
                let left = projectLeftOpen.comeBack(to: projects)
                if returning { next = left }
            }
            if closed != nil { tabsLeftOpen[pilotTab, default: 0] += 1 }
            if !next.isEmpty { tabsLeftOpen[tab, default: 0] += 1 }
        }
        path = []
        pilotStack = next
        pilotTab = tab
        if let closed { dropIfEmpty(closed) }
        landed(from: before)
    }

    /// The chats in the navigation stack. Pilot's stays under what
    /// is opened from it and beside its other tabs, and up to date.
    private var openChats: [String] {
        mode == .pilot ? [pilot?.sessionId].compactMap { $0 } + pilotStack : [sessionOpen].compactMap { $0 }
    }

    private func landed(from before: [String]) {
        drawerOpen = false
        // Here rather than as its view goes: a chat under another screen has
        // no view to say so. A draft was never watched.
        for id in before where !openChats.contains(id) && drafts[id] == nil { client.unwatch(id) }
        if let selection, let summary = summary(selection) { markSeen(summary) }
        reportActivity()
    }

    // MARK: Todos

    /// Not queued for later: a tick made offline could undo what someone else
    /// did to the list meanwhile. Without a project it is pilot's list.
    @discardableResult
    func change(_ todos: TodoChange, in projectId: String? = nil) -> Bool {
        let sent = projectId.map { client.projects.change(todos, in: $0) } ?? client.todos.change(todos)
        if !sent { toast = "Not connected. Your todos were not changed." }
        return sent
    }

    // MARK: Projects

    /// Without a folder the machine makes a new one.
    func createProject(name: String, cwd: String?, trust: Bool) {
        let id = client.newSessionId()
        guard client.projects.create(id, name: name, cwd: cwd, trust: trust) else {
            toast = "Not connected. The project was not made."
            return
        }
        awaitedProject = id
    }

    /// Put away or taken back up. Its folder and its chat stay either way.
    func archive(project id: String, _ archived: Bool) {
        guard client.projects.setArchived(id, archived) else {
            toast = "Not connected. The project was not changed."
            return
        }
        if archived { show(tab: .projects) }
    }

    // MARK: Questions

    func putOff(dialog id: String) { laterDialogs.insert(id) }

    func bringBack(dialog id: String) { laterDialogs.remove(id) }

    func questionDraft(_ id: String, count: Int) -> QuestionDraft {
        questionDrafts[id] ?? QuestionDraft(count: count)
    }

    func updateQuestionDraft(_ id: String, count: Int, _ change: (inout QuestionDraft) -> Void) {
        var draft = questionDraft(id, count: count)
        change(&draft)
        questionDrafts[id] = draft
    }

    /// Not at once: the card is still on screen as it folds away, and would
    /// do so with its answers cleared.
    func forgetQuestionDraft(_ id: String) {
        Task {
            try? await Task.sleep(for: .seconds(1))
            questionDrafts[id] = nil
        }
    }

    /// Answers a question pilot's chat shows for another session, or turns it
    /// down when there is no answer. It goes straight to that session.
    func settle(_ requestId: String, of sessionId: String, answer: String?) {
        guard client.answerDialog(sessionId, requestId: requestId, value: answer, cancelled: answer == nil ? true : nil) else {
            toast = "Not connected. The answer was not sent."
            return
        }
        settledQuestions[requestId] = answer == nil ? "Not answered" : "Answered"
    }

    // MARK: Unread

    private var seenKey: String { "pios.seen.\(activeMachine?.id ?? "none")" }
    private var modeKey: String { "pios.mode.\(activeMachine?.id ?? "none")" }

    /// What this device remembers per machine.
    private func loadMachineState() {
        seen = ReadMarks(readVersioned(storage, seenKey, version: 1, fallback: [:]))
        wantedMode = readVersioned(storage, modeKey, version: 1, fallback: AppMode.sessions)
    }

    func isUnseen(_ summary: SessionSummary) -> Bool { seen.isUnseen(summary) }

    private func markSeen(_ summary: SessionSummary) {
        if seen.read(summary) { writeVersioned(storage, seenKey, version: 1, seen.at) }
    }

    private func seedSeen(_ sessions: [SessionSummary]) {
        if seen.meet(sessions) { writeVersioned(storage, seenKey, version: 1, seen.at) }
    }

    func draft(_ sessionId: String) -> Draft? { drafts[sessionId] }

    /// The draft's first prompt carries `create`; after that it is a session.
    func create(for sessionId: String) -> SessionCreate? {
        guard let draft = drafts[sessionId], summary(sessionId) == nil else { return nil }
        return SessionCreate(cwd: draft.cwd, trustProject: draft.trustProject, mode: draft.mode)
    }

    private func leaveMachine() {
        for id in [sessionOpen, pilotStack.last].compactMap({ $0 }) { dropIfEmpty(id) }
        sessionOpen = nil
        pilotStack = []
        awaitedProject = nil
        pilotTab = .chat
        projectLeftOpen = ProjectLeftOpen()
        path = []
        openArtifact = nil
        client.forgetMachine()
        loadMachineState()
    }

    /// A draft left with nothing typed and nothing queued holds no work, so
    /// keeping it would only pile up "New session" rows.
    private func dropIfEmpty(_ sessionId: String) {
        guard drafts[sessionId] != nil, summary(sessionId) == nil,
              composerText(sessionId).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !client.outbox.entries.contains(where: { $0.sessionId == sessionId })
        else { return }
        discardDraft(sessionId)
    }

    func discardDraft(_ sessionId: String) {
        drafts[sessionId] = nil
        saveDrafts()
    }

    private func saveDrafts() {
        writeVersioned(storage, "pios.drafts", version: 1, drafts)
    }

    func composerText(_ sessionId: String) -> String { composerTexts[sessionId] ?? "" }

    /// Bumped when text is put in a session's composer from outside it, so
    /// an open composer reads it again.
    var composerRefills: [String: Int] = [:]

    // MARK: Status line

    /// The machine's choice of parts for the status pill over the composer.
    var statusLineItems: [StatusLineItem] = StatusLineItem.defaults
    /// Plan usage, shared by every chat; the daemon caches it for five minutes.
    var planUsage: UsageReport? = nil
    @ObservationIgnored private var statusLineLoaded: URL? = nil
    @ObservationIgnored private var planUsageAt: Date = .distantPast
    @ObservationIgnored private var planUsageLoading = false

    /// Read once per machine, and asked again until it answers; Settings
    /// writes it back through `saveStatusLine`.
    func loadStatusLine() async {
        guard let api, statusLineLoaded != api.base else { return }
        guard let settings = try? await api.daemonSettings() else { return }
        // A save that landed meanwhile is newer than this answer.
        guard statusLineLoaded != api.base else { return }
        statusLineLoaded = api.base
        statusLineItems = settings.statusLineItems
    }

    func saveStatusLine(_ items: [StatusLineItem]) async throws {
        guard let api else { return }
        let before = statusLineItems
        statusLineItems = StatusLineItem.normalised(items.map(\.rawValue))
        do {
            statusLineItems = try await api.saveDaemonSettings(statusLine: statusLineItems).statusLineItems
            statusLineLoaded = api.base
        } catch {
            statusLineItems = before
            throw error
        }
    }

    /// Asked when a chat opens, when a turn ends and once a minute; more often
    /// would only reread the daemon's cache.
    func refreshPlanUsage(force: Bool = false) async {
        guard let api, !planUsageLoading else { return }
        guard force || Date().timeIntervalSince(planUsageAt) >= 60 else { return }
        planUsageLoading = true
        defer { planUsageLoading = false }
        if let report = try? await api.usage() {
            planUsage = report
            planUsageAt = Date()
        }
    }

    func setComposerText(_ sessionId: String, _ text: String) {
        composerTexts[sessionId] = text.isEmpty ? nil : text
        writeVersioned(storage, "pios.composer", version: 1, composerTexts)
    }

    func setReply(_ sessionId: String, _ target: ReplyTarget?) {
        guard replies[sessionId] != target else { return }
        replies[sessionId] = target
        writeVersioned(storage, "pios.replies", version: 1, replies)
    }

    /// Bumped to put the cursor in a chat's composer.
    var composerFocus: [String: Int] = [:]

    /// The next message sent in the chat answers this one.
    func startReply(to target: ReplyTarget, in sessionId: String) {
        setReply(sessionId, target)
        composerFocus[sessionId, default: 0] += 1
    }

    func send(sessionId: String, text: String, images: [ImageContent], behavior: StreamingBehavior?) {
        // The draft stays until the daemon lists the session: subscribing
        // before the outbox has delivered the creating prompt would fail.
        client.prompt(sessionId: sessionId, text: text, images: images, replyTo: replies[sessionId], streamingBehavior: behavior, create: create(for: sessionId))
        setReply(sessionId, nil)
    }

    func cwd(_ sessionId: String) -> String? {
        summary(sessionId)?.cwd ?? drafts[sessionId]?.cwd
    }

    /// How HTTP routes address a session. A draft has no session the daemon
    /// knows yet, so it names its directory instead.
    func project(_ sessionId: String) -> Project {
        let isDraft = summary(sessionId) == nil && drafts[sessionId] != nil
        return Project(sessionId: sessionId, cwd: isDraft ? drafts[sessionId]?.cwd : nil)
    }

    /// Git state per project, kept while the app runs so the chip does not
    /// blank on every visit.
    func git(_ sessionId: String) -> GitModel {
        let key = project(sessionId)
        if let existing = gitModels[key] { return existing }
        let created = GitModel(project: key) { [weak self] in self?.api }
        gitModels[key] = created
        return created
    }

    /// Hands bytes from the machine to the system share sheet.
    func share(data: Data, named name: String) {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name.isEmpty ? "download" : name)
        do {
            try data.write(to: url, options: .atomic)
            sharedFile = SharedFile(url: url)
        } catch {
            toast = "Could not save \(name): \(error.localizedDescription)"
        }
    }

    func share(file url: URL) { sharedFile = SharedFile(url: url) }

    /// pi wrote an export on the machine; one inside the project is fetched
    /// to this device, since this device asked for it.
    private func fetchExport(sessionId: String, path: String) {
        guard let cwd = cwd(sessionId), path.hasPrefix(cwd + "/"), let api else { return }
        Task {
            do {
                share(data: try await api.file(project(sessionId), path: path), named: (path as NSString).lastPathComponent)
            } catch {
                toast = "The export could not be downloaded: \(error.localizedDescription)"
            }
        }
    }

    // MARK: Lifecycle

    func setScenePhase(_ phase: ScenePhase) {
        scenePhase = phase
        switch phase {
        case .active: client.appState.set(.active)
        case .inactive: client.appState.set(.inactive)
        case .background: client.appState.set(.background)
        @unknown default: break
        }
        reportActivity()
    }

    func reportActivity() {
        let appState: AppState = scenePhase == .active ? .active : scenePhase == .inactive ? .inactive : .background
        client.reportActivity(
            visible: scenePhase != .background, focused: scenePhase == .active, appState: appState,
            sessionIds: selection.map { [$0] } ?? []
        )
    }

    /// The daemon skips a push for a session someone is already watching,
    /// which it learns from these. 25s against its 45s lease.
    private func startActivityReports() {
        activityTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 25_000_000_000)
                self?.reportActivity()
            }
        }
    }

    // MARK: Events

    private func onConnection(_ state: SupervisorState) {
        let wasConnected = connection.transport == .connected
        connection = state
        let created = drafts.keys.filter { id in state.sessions.contains { $0.sessionId == id } }
        if !created.isEmpty {
            for id in created { drafts[id] = nil }
            saveDrafts()
        }
        if state.transport == .connected, !wasConnected { reportActivity() }
        if state.transport == .connected, state.sync != .syncing { seedSeen(state.sessions) }
        // The open session is being read, so whatever it did is seen.
        if let selection, let open = state.sessions.first(where: { $0.sessionId == selection }) { markSeen(open) }
        if state.transport == .blocked, state.reason == "unauthorized" { Task { await checkRevoked() } }
    }

    private func onPilot(_ next: Pilot?) {
        pilot = next
        guard let session = next?.session else { return }
        if onPilotChat { markSeen(session) } else { seedSeen([session]) }
    }

    private func onProjects(_ next: [PilotProject]?) {
        projects = next
        for project in next ?? [] {
            if project.projectId == selection { markSeen(project.session) } else { seedSeen([project.session]) }
        }
        if let awaitedProject, pilotProject(awaitedProject) != nil {
            self.awaitedProject = nil
            open(project: awaitedProject)
        }
    }

    /// A refused socket alone does not prove revocation; an authenticated
    /// HTTP route answering 401 does.
    private func checkRevoked() async {
        guard let api, await api.isRevoked() else { return }
        pairingNotice = "This machine no longer accepts this device. Pair it again."
        showPairing = true
    }

    private func onNotice(_ notice: ClientNotice) {
        switch notice {
        case let .commandError(message):
            toast = message
        case let .rewound(branch, _):
            // In place of the session it was cut from.
            if overPilot { setPilotStack(pilotStack.dropLast() + [branch]) } else { open(branch) }
            client.refreshSessions()
        case let .exported(sessionId, path):
            toast = "Exported to \(collapseHome(path))"
            fetchExport(sessionId: sessionId, path: path)
        case let .dequeued(sessionId, texts) where !texts.isEmpty:
            // In front of whatever is typed, to edit and send again.
            let typed = composerText(sessionId)
            let taken = texts.map(typedText).joined(separator: "\n\n")
            if let reply = texts.compactMap(MessageReply.init(text:)).last { setReply(sessionId, reply.to) }
            setComposerText(sessionId, typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? taken : taken + "\n\n" + typed)
            composerRefills[sessionId, default: 0] += 1
        case .dequeued:
            break
        case .sessionsChanged:
            client.refreshSessions()
        }
    }

    /// Coalesced to one bump per session per frame: opening a running session
    /// replays its whole turn as hundreds of deltas.
    private func markChanged(_ sessionId: String) {
        pendingRevisions.insert(sessionId)
        guard !flushScheduled else { return }
        flushScheduled = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 33_000_000)
            guard let self else { return }
            self.flushScheduled = false
            for id in self.pendingRevisions { self.revisions[id, default: 0] += 1 }
            self.pendingRevisions.removeAll()
        }
    }
}

struct SharedFile: Identifiable {
    var url: URL
    var id: URL { url }
}
