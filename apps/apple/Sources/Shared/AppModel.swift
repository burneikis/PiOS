import Foundation
import SwiftUI
import Combine

/// A key press from the platform layer, already mapped to picode-core's names.
struct KeyEvent {
    var key: Key
    /// Text the press would insert (nil for non-printing keys); the terminal wants it.
    var text: String?
    /// A text field (composer, address bar, commit message) owns the keyboard.
    var inTextInput: Bool
}

enum PickerKind: Equatable { case folder }

enum Pane: Equatable { case inbox, chat, composer, panel }

enum Screen: Equatable { case hosts, host(String) }

struct NewSession {
    var mode: SessionMode = .full
    var cwd = ""
    var worktree = false
    var prompt = ""
}

struct ConfirmRequest: Identifiable {
    let id = UUID()
    var title: String
    var detail: String
    var run: () -> Void
}

struct PairRequest: Identifiable {
    let id = UUID()
    var link = ""
}

struct WhichKeyState {
    var prefix: String
    var entries: [WhichKeyEntry]
}

@MainActor
final class AppModel: ObservableObject {
    let paths: Paths
    let themes: ThemeSet
    let resolver: KeyResolver
    private var watcher: ConfigWatcher?
    private var configHops: ConfigHop?

    @Published var theme: Theme
    @Published var colors: PicodeColors
    @Published var hosts: [HostConfig] = []
    @Published var warnings: [String] = []
    @Published var conns: [String: HostConn] = [:]
    @Published var screen: Screen = .hosts
    @Published var hostCursor = 0
    @Published var selected: String?
    @Published var cursor: String?
    @Published var pane: Pane = .inbox
    @Published var newSession: NewSession?
    @Published var whichKey: WhichKeyState?
    @Published var showKeys = false
    @Published var showHints = false
    @Published var confirm: ConfirmRequest?
    @Published var toast: String?
    @Published var askTyping = false
    @Published var askPicks: Set<Int> = []
    @Published var panels: [String: PanelModel] = [:]
    @Published var statusHint = ""
    @Published var drafts: [String: String] = [:]
    @Published var picker: PickerKind?
    /// The Add host sheet, and the link it opened with.
    @Published var pairing: PairRequest?

    private var connSubs: [AnyCancellable] = []
    private var whichKeyTask: Task<Void, Never>?
    private var lastKeyG = false

    init() {
        let env = ProcessInfo.processInfo.environment
        var root: String? = env["PICODE_HOME"]
        #if os(iOS)
        if root == nil {
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            root = base.appendingPathComponent("picode").path
        }
        #endif
        if let root { try? FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true) }
        paths = Paths(root: root)
        themes = ThemeSet.load(paths: paths)
        resolver = KeyResolver.load(paths: paths)
        let cfg = loadConfig(paths: paths)
        let t = themes.resolve(id: env["PICODE_THEME"] ?? cfg.theme)
        theme = t
        colors = PicodeColors(theme: t)
        reloadHosts()
        configHops = ConfigHop(owner: self)
        watcher = ConfigWatcher(paths: paths, listener: configHops!)
        if let h = env["PICODE_TEST_OPEN"], let i = hosts.firstIndex(where: { $0.id == h }) {
            hostCursor = i
            openHost(hosts[i])
        }
    }

    /// Screenshot and test hooks driven by environment variables; waits for the first inbox.
    func runTestHooks() async {
        let env = ProcessInfo.processInfo.environment
        guard env["PICODE_TEST_SELECT"] != nil || env["PICODE_TEST_NEW"] != nil || env["PICODE_TEST_PANEL"] != nil else { return }
        for _ in 0..<100 {
            if conn?.rows.isEmpty == false { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        if let t = env["PICODE_TEST_SELECT"], let r = conn?.rows.first(where: { $0.title.localizedCaseInsensitiveContains(t) }) {
            select(r.id)
        }
        if env["PICODE_TEST_NEW"] != nil { startNew() }
        if let k = env["PICODE_TEST_PANEL"], panel != nil { showPanel(k) }
    }

    // MARK: config and hosts

    func reloadHosts() {
        let list = loadHosts(paths: paths)
        var hs = list.hosts
        #if os(iOS)
        hs.removeAll { if case .local = $0.kind { return true } else { return false } }
        #endif
        // Test hook: "name|url|token" adds a Direct host without writing hosts.toml.
        if let spec = ProcessInfo.processInfo.environment["PICODE_TEST_HOST"] {
            let p = spec.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
            if p.count == 3 {
                hs.append(HostConfig(id: "test", name: p[0], group: "Personal", kind: .direct(url: p[1], token: p[2])))
            }
        }
        hosts = hs
        warnings = list.warnings
        for h in hs where conns[h.id] == nil {
            if case .relay = h.kind { continue }
            let c = HostConn(config: h, paths: paths)
            conns[h.id] = c
            // Derived state (mode badge, counts, ask) reads the connection, so its changes redraw the shell too.
            connSubs.append(c.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() })
        }
    }

    /// Trades a link from `picode-daemon pair` for a saved host, and opens it.
    func pair(link: String, label: String) async throws {
        let paths = self.paths
        let host = try await Task.detached { try pairHost(paths: paths, link: link, label: label) }.value
        // Paired again: the old connection holds the old token.
        conns[host.id] = nil
        reloadHosts()
        pairing = nil
        if let i = hosts.firstIndex(where: { $0.id == host.id }) {
            hostCursor = i
            openHost(hosts[i])
        }
    }

    /// `picode://machine:4141/#pt=...`, from the camera or a tapped link.
    /// Only fills in the sheet: a link must not add a machine by itself.
    func openLink(_ url: URL) {
        guard isPairLink(link: url.absoluteString) else { toast = "Not a pairing link"; return }
        pairing = PairRequest(link: url.absoluteString)
    }

    func forget(_ host: HostConfig) {
        do {
            try forgetHost(paths: paths, id: host.id)
            conns[host.id] = nil
            reloadHosts()
            hostCursor = min(hostCursor, max(0, hosts.count - 1))
        } catch { toast = error.localizedDescription }
    }

    func applyConfig(_ c: Config) {
        guard let id = Optional(c.theme), id != theme.id else { return }
        let t = themes.resolve(id: id)
        theme = t
        colors = PicodeColors(theme: t)
        for conn in conns.values { for ts in conn.terminals.values { ts.setTheme(t) } }
    }

    private final class ConfigHop: ConfigListener {
        weak var owner: AppModel?
        init(owner: AppModel) { self.owner = owner }
        func onConfig(config: Config) {
            DispatchQueue.main.async { [weak owner] in owner?.applyConfig(config) }
        }
    }

    // MARK: navigation

    var conn: HostConn? {
        if case .host(let id) = screen { return conns[id] }
        return nil
    }

    func openHost(_ h: HostConfig) {
        guard conns[h.id] != nil else { toast = "relay: use the web app for now"; return }
        screen = .host(h.id)
        pane = .inbox
        selected = nil
        cursor = conns[h.id]?.rows.first?.id
    }

    func showHosts() {
        if let c = conn, let s = selected { c.close(s) }
        screen = .hosts
        selected = nil
        newSession = nil
    }

    func select(_ id: String) {
        guard let c = conn else { return }
        if let old = selected, old != id { c.close(old) }
        selected = id
        cursor = id
        newSession = nil
        c.open(id)
        askPicks = []
        askTyping = false
        pane = .chat
        panelModel(for: id).attach(conn: c, sessionId: id, cwd: c.rows.first { $0.id == id }?.cwd ?? "")
    }

    func panelModel(for sid: String) -> PanelModel {
        if let p = panels[sid] { return p }
        let p = PanelModel(app: self)
        panels[sid] = p
        return p
    }

    var panel: PanelModel? { selected.flatMap { panels[$0] } }

    /// In the folder of the session one comes from: the open one, else the one under the cursor.
    func startNew() {
        guard let c = conn else { return }
        var n = NewSession()
        n.cwd = c.rows.first { $0.id == selected ?? cursor }?.cwd ?? c.rows.first?.cwd ?? ""
        if let s = selected { c.close(s) }
        selected = nil
        newSession = n
        pane = .composer
    }

    func cycleMode() {
        guard let m = newSession?.mode else { return }
        newSession?.mode = m == .full ? .plain : (m == .plain ? .bare : .full)
    }

    /// The first key bound to an action, for the few places that name one.
    func key(_ context: KeyContext, _ action: String) -> String {
        resolver.bindsFor(context: context).first { $0.action == action }?.keys ?? ""
    }

    func create() {
        guard let c = conn, let n = newSession, !n.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let params = CreateSession(cwd: n.cwd, branch: nil, worktree: n.worktree, mode: n.mode, prompt: n.prompt, title: nil)
        let sid = c.client.createSession(params: params)
        newSession = nil
        // The row arrives with the next inbox snapshot; opening now shows the sent prompt.
        selected = sid
        cursor = sid
        c.open(sid)
        pane = .chat
        panelModel(for: sid).attach(conn: c, sessionId: sid, cwd: n.cwd)
    }

    /// Enter in the composer: the first prompt creates the session, later ones are sent.
    func send() {
        if newSession != nil { create(); return }
        guard let c = conn, let s = selected else { return }
        let t = (drafts[s] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        drafts[s] = ""
        c.client.prompt(sessionId: s, text: t)
    }

    func step(_ d: Int) {
        guard let c = conn else { return }
        let rows = c.rows
        guard !rows.isEmpty else { return }
        let from = cursor ?? selected ?? ""
        let next = d > 0 ? c.client.inboxNext(id: from, showArchived: c.showArchived)
                         : c.client.inboxPrev(id: from, showArchived: c.showArchived)
        if let n = next { cursor = n }
    }

    // MARK: asks

    var pendingAsk: UiRequest? {
        guard let c = conn, let s = selected else { return nil }
        return c.asks[s]?.first
    }

    func answer(_ r: UiRequest, _ resp: UiResponse) {
        conn?.client.respondUi(sessionId: r.sessionId, requestId: r.requestId, response: resp)
        conn?.asks[r.sessionId]?.removeAll { $0.requestId == r.requestId }
        askPicks = []
        askTyping = false
    }

    func pick(_ r: UiRequest, _ index: Int) {
        guard index >= 1, index <= r.options.count else { return }
        if r.multi {
            if askPicks.contains(index) { askPicks.remove(index) } else { askPicks.insert(index) }
        } else {
            answer(r, .value(value: r.options[index - 1]))
        }
    }

    func submitMulti(_ r: UiRequest) {
        let v = askPicks.sorted().map { r.options[$0 - 1] }.joined(separator: ", ")
        answer(r, .value(value: v))
    }

    // MARK: keys

    /// Moving, or typing: a text box, the terminal or lazygit has the keyboard.
    var mode: KeyMode { typing ? .typing : .normal }

    /// A text box, the terminal or lazygit owns the keyboard.
    var typing: Bool {
        if inTextBox { return true }
        if pane == .panel, let p = panel { return p.capturesKeys }
        return false
    }

    /// A text box picode draws has the keyboard: Enter and Escape are its own.
    private var inTextBox: Bool {
        if pane == .composer || askTyping { return true }
        if pane == .panel, let p = panel { return p.git.committing || p.browser.addressFocus }
        return false
    }

    /// Two sides, chat and panel. The inbox is never focused: the chat side does what it did.
    func contexts() -> [KeyContext] {
        switch screen {
        case .hosts: return [.hosts]
        case .host:
            if inTextBox {
                if pane == .panel { return [.text] + (panel?.contexts() ?? []) }
                return newSession != nil && pane == .composer ? [.newText, .text] : [.text]
            }
            if pane == .panel { return panel?.contexts() ?? [.panel] }
            if newSession != nil { return [.new] }
            return pendingAsk != nil ? [.ask, .chat] : [.chat]
        }
    }

    private var lastEscape: Date?

    /// Returns true when the key was consumed; false lets the focused widget have it.
    func handleKey(_ ev: KeyEvent) -> Bool {
        whichKeyTask?.cancel()
        whichKey = nil
        if showKeys {
            switch resolver.feed(key: ev.key, focus: Focus(contexts: [.help], mode: .normal)) {
            case .action("help.close"): showKeys = false
            case .action("keys.cycle"): showKeys = false; showHints = false
            default: break
            }
            return true
        }
        if let c = confirm {
            switch resolver.feed(key: ev.key, focus: Focus(contexts: [.confirm], mode: .normal)) {
            case .action("confirm.yes"): confirm = nil; c.run()
            case .action("confirm.no"): confirm = nil
            default: break
            }
            return true
        }
        let mode = self.mode
        // A shell or lazygit doesn't say when it is done with Escape: a second one soon after leaves it.
        let plainEscape = ev.key.name == "Escape" && !ev.key.ctrl && !ev.key.alt && !ev.key.shift
        if plainEscape, mode == .typing, !inTextBox, pane == .panel, !resolver.hasPending(), let p = panel {
            let now = Date()
            if let t = lastEscape, now.timeIntervalSince(t) < 0.3 {
                lastEscape = nil
                _ = p.handle("keys.release")
                return true
            }
            lastEscape = now
            return p.passKey(ev)
        }
        switch resolver.feed(key: ev.key, focus: Focus(contexts: contexts(), mode: mode)) {
        case .action(let a):
            return perform(a)
        case .pending(let prefix, let next):
            let p = prefix.joined(separator: " ")
            statusHint = p
            whichKeyTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(300) * 1_000_000)
                guard !Task.isCancelled else { return }
                self?.whichKey = WhichKeyState(prefix: p, entries: next)
            }
            return true
        case .cancelled:
            statusHint = ""
            return true
        case .unhandled:
            statusHint = ""
            if mode == .typing, pane == .panel, !inTextBox, let p = panel { return p.passKey(ev) }
            if mode == .typing { return false }
            // Swallow bare printable keys while moving so they never leak into a focused list.
            return ev.key.name.count == 1 && !ev.key.ctrl && !ev.key.cmd
        }
    }

    func perform(_ a: String) -> Bool {
        statusHint = ""
        switch a {
        case "side.toggle": toggleSide()
        case "type": startTyping()
        case "session.next": stepAndOpen(1)
        case "session.prev": stepAndOpen(-1)
        case "tab.next": panel?.nextTab(1)
        case "tab.prev": panel?.nextTab(-1)
        // Already writing one: starting over would lose what is typed.
        case "session.new": if newSession == nil { startNew() }
        case "new.folder": if newSession != nil { picker = .folder }
        case "new.branch": newSession?.worktree.toggle(); pane = .composer
        case "new.mode": cycleMode(); pane = .composer
        case "hosts.show": showHosts()
        case "panel.git": showPanel("git")
        case "panel.terminal": showPanel("terminal")
        case "panel.browser": showPanel("browser")
        case "panel.maximize": if ensureSession() { panel?.toggleMaximized() }
        case "terminal.vi_toggle":
            if ensureSession(), let p = panel { p.show("terminal"); _ = p.handle(a); pane = .panel }
        case "view.back":
            if newSession != nil { newSession = nil; pane = .inbox }
            else if case .host = screen, selected == nil { showHosts() }
        case "keys.cycle": if showHints { showKeys = true } else { showHints = true }
        case "list.down": listMove(1)
        case "list.up": listMove(-1)
        case "list.top": listJump(top: true)
        case "list.bottom": listJump(top: false)
        case "list.half_down": listMove(8)
        case "list.half_up": listMove(-8)
        case "hosts.open": if hosts.indices.contains(hostCursor) { openHost(hosts[hostCursor]) }
        case "hosts.pair": pairing = PairRequest()
        case "inbox.next_needs_you":
            if let n = conn?.client.inboxNextNeedsYou(after: selected) { select(n) }
        case "inbox.prev_needs_you":
            if let n = conn?.client.inboxPrevNeedsYou(before: selected) { select(n) }
        case "inbox.toggle_agents":
            if let s = selected, conn?.client.toggleAgents(sessionId: s) == true { conn?.refreshInbox() }
        case "session.resolve": if let s = selected { conn?.client.resolve(sessionId: s) }
        case "session.archive":
            if let s = selected { conn?.client.archive(sessionId: s) }
            else if newSession != nil { newSession = nil; pane = .inbox }
        case "session.mark_unread": if let s = selected { conn?.client.markUnread(sessionId: s) }
        case "chat.abort":
            if let s = selected, conn?.infos[s]?.running == true {
                confirm = ConfirmRequest(title: "Abort the run?", detail: "y to abort, n to keep going") { [weak self] in
                    self?.conn?.client.abort(sessionId: s)
                }
            }
        case "keys.release" where askTyping: askTyping = false
        case "keys.release" where pane == .composer: pane = .chat
        case "keys.release" where pane == .panel: _ = panel?.handle(a)
        case "ask.yes", "ask.no":
            if let r = pendingAsk {
                if r.method == "confirm" { answer(r, .confirmed(yes: a == "ask.yes")) }
                else if let o = r.options.first(where: { $0.lowercased() == (a == "ask.yes" ? "yes" : "no") }) { answer(r, .value(value: o)) }
                else if r.options.isEmpty { answer(r, .value(value: a == "ask.yes" ? "yes" : "no")) }
            }
        case "ask.submit":
            guard let r = pendingAsk, r.multi else { return false }
            submitMulti(r)
        case "ask.later": pane = .inbox
        default:
            if a.hasPrefix("session.pick_"), let n = UInt8(a.dropFirst(13)) { pickSession(n) }
            else if a.hasPrefix("hosts.pick_"), let n = Int(a.dropFirst(11)), hosts.indices.contains(n - 1) { hostCursor = n - 1; openHost(hosts[n - 1]) }
            else if a.hasPrefix("ask.pick_"), let n = Int(a.dropFirst(9)), let r = pendingAsk { pick(r, n) }
            else if let p = panel, p.handle(a) { /* handled */ }
            else { return false }
        }
        return true
    }

    private func stepAndOpen(_ d: Int) {
        if let s = selected { cursor = s }
        step(d)
        if let c = cursor, c != selected { select(c) }
    }

    /// The session with this number on its inbox row.
    private func pickSession(_ n: UInt8) {
        guard let id = conn?.numbers.session(number: n) else { toast = "No session has number \(n)"; return }
        if id != selected { select(id) } else { pane = .chat }
    }

    /// An open session for a key that needs one: the open one, else the most recent.
    private func ensureSession() -> Bool {
        if selected != nil { return true }
        guard let first = conn?.rows.first?.id else { toast = "No session yet: Space n starts one"; return false }
        select(first)
        return true
    }

    func showPanel(_ kind: String) {
        guard ensureSession(), let p = panel else { return }
        p.show(kind)
        pane = .panel
    }

    /// Tab: chat side to panel side and back. The panel side starts out moving.
    private func toggleSide() {
        if pane == .panel { pane = .chat; return }
        guard selected != nil, let p = panel else { return }
        p.rest()
        pane = .panel
    }

    /// `i`: typing on the side one is on.
    private func startTyping() {
        switch pane {
        case .panel: panel?.takeKeys()
        case .inbox, .chat:
            if pendingAsk != nil { askTyping = true }
            else if selected != nil || newSession != nil { pane = .composer }
        case .composer: break
        }
    }

    private func listMove(_ d: Int) {
        switch (screen, pane) {
        case (.hosts, _):
            hostCursor = max(0, min(hosts.count - 1, hostCursor + d))
        case (_, .panel): panel?.listMove(d)
        case (_, .chat), (_, .inbox): scrollRequest = ScrollRequest(kind: d > 0 ? .down : .up, amount: abs(d))
        default: break
        }
    }

    private func listJump(top: Bool) {
        switch (screen, pane) {
        case (.hosts, _): hostCursor = top ? 0 : max(0, hosts.count - 1)
        case (_, .panel): panel?.listJump(top: top)
        case (_, .chat), (_, .inbox): scrollRequest = ScrollRequest(kind: top ? .top : .bottom, amount: 0)
        default: break
        }
    }

    struct ScrollRequest: Equatable {
        enum Kind { case up, down, top, bottom }
        var kind: Kind
        var amount: Int
        let id = UUID()
    }
    @Published var scrollRequest: ScrollRequest?

    // MARK: status

    var modeBadge: String {
        if showKeys { return "KEYS" }
        if panel?.isVi == true && pane == .panel { return "VI" }
        if statusHint != "" { return "SPACE" }
        if inTextBox { return "INSERT" }
        if pane == .chat, pendingAsk != nil { return "ASK" }
        if typing { return "TERM" }
        return "NORMAL"
    }

    var paneLabel: String {
        switch screen {
        case .hosts: return "hosts"
        case .host:
            switch pane {
            case .inbox: return "inbox"
            case .chat: return newSession != nil ? "new session" : "chat"
            case .composer: return "composer"
            case .panel: return "panel · \(panel?.activeKind ?? "")"
            }
        }
    }
}
