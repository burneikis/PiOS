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
    private(set) var selection: String?
    /// Screens pushed over the open chat. One typed path for the whole
    /// stack: mixing item-bound and value-bound destinations leaves SwiftUI
    /// popping the wrong screen. Belongs to the selection, so it resets
    /// with it.
    var path: [ChatRoute] = []
    /// The session list over the chat, on a narrow screen.
    var drawerOpen = false
    /// The docked list beside the chat, on a wide one.
    var sidebarVisible = true
    var showSettings = false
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
    /// Last `updatedAt` seen per session, for the unread mark.
    private(set) var seen: [String: Double] = [:]
    var toast: String?
    /// A file fetched from the machine, waiting for the share sheet.
    var sharedFile: SharedFile?
    /// The image open full screen, if any.
    var viewedImage: ViewedImage?
    var showPairing = false
    var pairingNotice: String?
    /// A link that opened the app, waiting for the pairing sheet to claim it.
    var pendingPairingLink: String?

    #if os(macOS)
    /// The daemon behind "This Mac", which the app starts itself.
    @ObservationIgnored let localServer = LocalServer()
    #endif

    @ObservationIgnored private var gitModels: [Project: GitModel] = [:]
    @ObservationIgnored private var pendingRevisions: Set<String> = []
    @ObservationIgnored private var flushScheduled = false
    @ObservationIgnored private var subscriptions: [Cancel] = []
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var activityTask: Task<Void, Never>?
    @ObservationIgnored private var composerTexts: [String: String]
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
        connection = client.supervisor.state
        outbox = client.outbox.entries
        for id in drafts.keys { dropIfEmpty(id) }

        subscriptions.append(client.supervisor.stateChanged.add { [weak self] state in self?.onConnection(state) })
        subscriptions.append(client.outbox.changed.add { [weak self] entries in self?.outbox = entries })
        subscriptions.append(client.sessions.changed.add { [weak self] sessionId in self?.markChanged(sessionId) })
        subscriptions.append(client.metadataChanged.add { [weak self] _ in self?.metadataRevision += 1 })
        subscriptions.append(client.notices.add { [weak self] notice in self?.onNotice(notice) })
        subscriptions.append(client.terminals.liveChanged.add { [weak self] live in self?.liveTerminals = Set(live.keys) })
        subscriptions.append(client.jobs.changed.add { [weak self] jobs in self?.jobs = jobs })
        subscriptions.append(client.subSessions.changed.add { [weak self] list in self?.subSessions = list })

        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in self?.client.supervisor.setOnline(online) }
        }
        monitor.start(queue: DispatchQueue(label: "pios.network"))

        seen = readVersioned(storage, seenKey, version: 1, fallback: [String: Double]())
        connectActiveMachine()
        startActivityReports()
    }

    // MARK: Machines

    var activeMachine: Machine? { machines.active }

    var api: MachineAPI? { activeMachine.map(api(for:)) }

    func api(for machine: Machine) -> MachineAPI {
        MachineAPI(base: machine.url, token: Keychain.token(for: machine.id))
    }

    var isPaired: Bool { activeMachine != nil }

    /// Pairs and, unless told otherwise, switches to the machine.
    @discardableResult
    func pair(url: URL, pairingToken: String, label: String, activate: Bool = true) async throws -> Machine {
        let result = try await MachineAPI(base: url, token: nil).pair(pairingToken: pairingToken, label: label)
        Keychain.setToken(result.deviceToken, for: result.deviceId)
        let machine = Machine(id: result.deviceId, label: url.host ?? url.absoluteString, url: url)
        // Pairing again at an address replaces the machine, the open one too.
        let replaced = machines.machines.filter { $0.url == url && $0.id != machine.id }
        for old in replaced { Keychain.removeToken(for: old.id) }
        let wasActive = replaced.contains { $0.id == machines.activeId }
        machines.machines.removeAll { $0.url == url }
        machines.machines.append(machine)
        if activate || wasActive || machines.active == nil { machines.activeId = machine.id }
        saveMachines()
        pairingNotice = nil
        showPairing = false
        if machines.activeId == machine.id { connectActiveMachine() }
        return machine
    }

    #if os(macOS)
    /// "This Mac": starts the daemon here if nothing answers, and pairs with
    /// it the first time, or again if it no longer knows this app.
    func startLocalMachine() async throws -> Machine {
        try await localServer.ensureRunning()
        if let machine = machines.machines.first(where: \.isLocal) {
            let revoked = await api(for: machine).isRevoked()
            if !revoked { return machine }
        }
        let link = try await localServer.pairingLink()
        guard let parsed = MachineAPI.parsePairingLink(link) else { throw MachineAPIError.badURL }
        return try await pair(url: parsed.origin, pairingToken: parsed.token, label: "mac app", activate: false)
    }
    #endif

    /// Where a new session runs is the machine the app is on, so a session
    /// started on another one switches to it, list and all.
    func newDraft(on machine: Machine, cwd: String, trustProject: Bool, mode: SessionMode?) {
        if machine.id != activeMachine?.id { activate(machine) }
        newDraft(cwd: cwd, trustProject: trustProject, mode: mode)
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
        leaveSelection()
        seen = readVersioned(storage, seenKey, version: 1, fallback: [String: Double]())
        connectActiveMachine()
    }

    /// Forgets a machine on this phone. The daemon keeps its device record
    /// until `pios-server revoke`, which is the side that matters.
    func forget(_ machine: Machine) {
        Keychain.removeToken(for: machine.id)
        machines.machines.removeAll { $0.id == machine.id }
        if machines.activeId == machine.id { machines.activeId = machines.machines.first?.id }
        saveMachines()
        leaveSelection()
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
        #if os(macOS)
        // The app's own daemon stops when the app does, so coming back to
        // This Mac starts it again rather than showing it offline.
        if machine.isLocal {
            Task {
                do {
                    try await localServer.ensureRunning()
                    client.supervisor.wake("local-server")
                } catch {
                    toast = error.localizedDescription
                }
            }
        }
        #endif
    }

    // MARK: Sessions

    /// Newest user activity first.
    var sessionList: [SessionSummary] {
        connection.sessions.sorted { $0.sortKey > $1.sortKey }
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
        connection.sessions.first { $0.sessionId == sessionId }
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

    /// Opens a session; on a phone that also puts the list away.
    func open(_ sessionId: String?) {
        if sessionId != selection {
            path = []
            if let previous = selection { dropIfEmpty(previous) }
        }
        selection = sessionId
        drawerOpen = false
        if let sessionId, let summary = summary(sessionId) { markSeen(summary) }
        reportActivity()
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

    func forgetQuestionDraft(_ id: String) { questionDrafts[id] = nil }

    // MARK: Unread

    private var seenKey: String { "pios.seen.\(activeMachine?.id ?? "none")" }

    /// Finished while the user was elsewhere. A session never seen on this
    /// device is not unread: the first sync seeds every row as read.
    func isUnseen(_ summary: SessionSummary) -> Bool {
        guard let at = seen[summary.sessionId] else { return false }
        return at < summary.updatedAt
    }

    private func markSeen(_ summary: SessionSummary) {
        guard seen[summary.sessionId] != summary.updatedAt else { return }
        seen[summary.sessionId] = summary.updatedAt
        writeVersioned(storage, seenKey, version: 1, seen)
    }

    private func seedSeen(_ sessions: [SessionSummary]) {
        var changed = false
        for summary in sessions where seen[summary.sessionId] == nil {
            seen[summary.sessionId] = summary.updatedAt
            changed = true
        }
        if changed { writeVersioned(storage, seenKey, version: 1, seen) }
    }

    func draft(_ sessionId: String) -> Draft? { drafts[sessionId] }

    /// The draft's first prompt carries `create`; after that it is a session.
    func create(for sessionId: String) -> SessionCreate? {
        guard let draft = drafts[sessionId], summary(sessionId) == nil else { return nil }
        return SessionCreate(cwd: draft.cwd, trustProject: draft.trustProject, mode: draft.mode)
    }

    private func leaveSelection() {
        if let previous = selection { dropIfEmpty(previous) }
        selection = nil
        path = []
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

    func send(sessionId: String, text: String, images: [ImageContent], behavior: StreamingBehavior?) {
        // The draft stays until the daemon lists the session: subscribing
        // before the outbox has delivered the creating prompt would fail.
        client.prompt(sessionId: sessionId, text: text, images: images, streamingBehavior: behavior, create: create(for: sessionId))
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
            open(branch)
            client.refreshSessions()
        case let .exported(sessionId, path):
            toast = "Exported to \(collapseHome(path))"
            fetchExport(sessionId: sessionId, path: path)
        case let .dequeued(sessionId, texts) where !texts.isEmpty:
            // In front of whatever is typed, to edit and send again.
            let typed = composerText(sessionId)
            let taken = texts.joined(separator: "\n\n")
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
