import Foundation
import SwiftUI

extension Block: Identifiable {}
extension InboxRow: Identifiable {}
extension HostConfig: Identifiable {}

/// One connected host: the Rust client plus everything the views read from it.
/// Events arrive on the client's thread and are applied here on the main thread.
@MainActor
final class HostConn: ObservableObject, Identifiable {
    let config: HostConfig
    var id: String { config.id }
    private(set) var client: Client!

    @Published var state: ConnectionState = .connecting
    @Published var inbox = InboxSnapshot(
        groups: [], counts: InboxCounts(needsYou: 0, running: 0, doneUnread: 0, idle: 0))
    @Published var welcome: (name: String, platform: String, local: Bool, pi: String)?
    @Published var blocks: [String: [Block]] = [:]
    @Published var infos: [String: SessionInfo] = [:]
    @Published var asks: [String: [UiRequest]] = [:]
    @Published var layouts: [String: PanelLayout] = [:]
    @Published var outbox: UInt32 = 0
    @Published var lastError: String?
    /// Milliseconds the last full block fetch took, for the 2,000-message measurement.
    @Published var lastLoadMs: Double?
    @Published var showArchived = false

    var terminals: [String: TermSession] = [:]
    var onCreated: ((String, String) -> Void)?

    private var dirty: [String: (full: Bool, from: Int)] = [:]
    private var flushScheduled = false

    init(config: HostConfig, paths: Paths) {
        self.config = config
        let listener = Listener(owner: self)
        client = Client.connect(host: config, paths: paths, listener: listener)
        refreshInbox()
    }

    var rows: [InboxRow] { inbox.groups.flatMap { $0.rows } }

    /// Same machine: the unix socket host, or a Direct host on loopback.
    var isLocal: Bool {
        switch config.kind {
        case .local: return true
        case .direct(let url, _):
            let h = URL(string: url)?.host ?? ""
            return h == "127.0.0.1" || h == "localhost" || h == "::1"
        case .relay: return false
        }
    }

    var connectedLabel: String {
        switch state {
        case .connecting: return "connecting"
        case .connected: return isLocal && config.id == "local" ? "local socket" : "online"
        case .offline: return "offline"
        case .unsupported: return "unsupported"
        }
    }

    var isConnected: Bool { if case .connected = state { return true } else { return false } }

    /// The numbers on inbox rows, which stay with their session.
    let numbers = SessionNumbers()
    private var renumberQueued = false

    func refreshInbox() {
        let snap = client.inbox(showArchived: showArchived)
        let shown = snap.groups.flatMap { $0.rows.map(\.id) }
        let now = UInt64(ProcessInfo.processInfo.systemUptime * 1000)
        _ = numbers.update(shown: shown, nowMs: now)
        inbox = snap
        // A freed number waits before another session gets it; look again then.
        if let wait = numbers.nextReadyIn(nowMs: now), !renumberQueued {
            renumberQueued = true
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(wait) + 20)) { [weak self] in
                self?.renumberQueued = false
                self?.refreshInbox()
            }
        }
    }

    func handle(_ e: ClientEvent) {
        switch e {
        case .connection(let s): state = s
        case .welcome(let n, let p, let l, let v): welcome = (n, p, l, v)
        case .inbox: refreshInbox()
        case .session(let sid, let change): sessionChanged(sid, change)
        case .sessionInfo(let info): infos[info.id] = info
        case .uiRequest(let r): asks[r.sessionId, default: []].removeAll { $0.requestId == r.requestId }; asks[r.sessionId, default: []].append(r)
        case .uiClosed(let sid, let rid): asks[sid]?.removeAll { $0.requestId == rid }
        case .queue: break
        case .panelLayout(let sid, let l): layouts[sid] = l
        case .sessionCreated(let sid, let cwd): onCreated?(sid, cwd)
        case .terminalOutput(let tid, let data, let reset): terminals[tid]?.output(data, reset: reset)
        case .terminalExit(let tid, let code): terminals[tid]?.exited(code)
        case .outbox(let n): outbox = n
        case .error(_, let m): lastError = m
        }
    }

    // MARK: sessions

    func open(_ sid: String) {
        client.openSession(sessionId: sid)
        infos[sid] = client.sessionInfo(sessionId: sid)
        asks[sid] = client.pendingUi(sessionId: sid)
        loadAll(sid)
    }

    func close(_ sid: String) { client.closeSession(sessionId: sid) }

    private func loadAll(_ sid: String) {
        let t0 = CFAbsoluteTimeGetCurrent()
        let b = client.blocks(sessionId: sid)
        lastLoadMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        blocks[sid] = b
    }

    /// Streaming only touches the tail, so a flush re-reads from the first changed
    /// index; Reset and head inserts (history paging) re-read everything.
    private func sessionChanged(_ sid: String, _ c: SessionChange) {
        var d = dirty[sid] ?? (false, Int.max)
        switch c {
        case .reset, .remove: d.full = true
        case .insert(let i, _): if i == 0 { d.full = true } else { d.from = min(d.from, Int(i)) }
        case .update(let i): d.from = min(d.from, Int(i))
        }
        dirty[sid] = d
        guard !flushScheduled else { return }
        flushScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) { [weak self] in self?.flush() }
    }

    private func flush() {
        flushScheduled = false
        let work = dirty
        dirty = [:]
        for (sid, d) in work where blocks[sid] != nil || d.full {
            let cached = blocks[sid]?.count ?? 0
            if d.full || d.from > cached {
                loadAll(sid)
            } else {
                let tail = client.blocksRange(sessionId: sid, start: UInt32(d.from), count: UInt32.max)
                var b = blocks[sid] ?? []
                b.replaceSubrange(d.from..<b.count, with: tail)
                blocks[sid] = b
            }
        }
    }

    func terminal(id: String, cwd: String, theme: Theme, lazygit: Bool = false) -> TermSession {
        if let t = terminals[id] { return t }
        let t = TermSession(id: id, cwd: cwd, client: client, theme: theme, lazygit: lazygit)
        terminals[id] = t
        return t
    }

    private final class Listener: ClientListener {
        weak var owner: HostConn?
        init(owner: HostConn) { self.owner = owner }
        func onEvent(event: ClientEvent) {
            DispatchQueue.main.async { [weak owner] in owner?.handle(event) }
        }
    }
}

/// A PTY on the daemon mirrored in a local terminal emulator.
@MainActor
final class TermSession: ObservableObject {
    let id: String
    let cwd: String
    let client: Client
    private(set) var term: Terminal
    @Published var snapshot: TermSnapshot?
    @Published var exitCode: Int32?
    @Published var vi: ViState?
    @Published var opened = false
    private var cols: UInt16 = 80
    private var rows: UInt16 = 24
    private var redrawScheduled = false

    /// lazygit instead of a shell.
    let lazygit: Bool

    init(id: String, cwd: String, client: Client, theme: Theme, lazygit: Bool = false) {
        self.id = id
        self.cwd = cwd
        self.client = client
        self.lazygit = lazygit
        term = Terminal(cols: 80, rows: 24, theme: theme)
    }

    func fit(cols c: UInt16, rows r: UInt16) {
        guard c >= 2, r >= 1, (c, r) != (cols, rows) || !opened else { return }
        cols = c; rows = r
        term.resize(cols: c, rows: r)
        if opened { client.terminalResize(terminalId: id, cols: c, rows: r) }
        else if lazygit { client.lazygitOpen(terminalId: id, cwd: cwd, cols: c, rows: r); opened = true }
        else { client.terminalOpen(terminalId: id, cwd: cwd, cols: c, rows: r); opened = true }
        scheduleRedraw()
    }

    func output(_ data: Data, reset: Bool) {
        if reset { term.resize(cols: cols, rows: rows) }
        term.feed(data: data)
        let replies = term.takePtyReplies()
        if !replies.isEmpty { client.terminalInput(terminalId: id, data: replies) }
        scheduleRedraw()
    }

    func exited(_ code: Int32) { exitCode = code; scheduleRedraw() }

    func setTheme(_ t: Theme) { term.setTheme(theme: t); scheduleRedraw() }

    func send(_ key: TermKey) {
        client.terminalInput(terminalId: id, data: term.encodeKey(key: key))
    }

    func paste(_ s: String) { client.terminalInput(terminalId: id, data: term.paste(text: s)) }

    func scroll(_ rows: Int32) { term.scrollViewport(deltaRows: rows); scheduleRedraw() }

    func toggleVi() { _ = term.toggleVi(); scheduleRedraw() }

    /// Returns text to copy, if the vi key yanked.
    func viKey(_ key: TermKey) -> String? {
        var copied: String?
        switch term.viKey(key: key) {
        case .copy(let t): copied = t
        case .exit, .none: break
        }
        scheduleRedraw()
        return copied
    }

    var isVi: Bool { term.isVi() }

    private func scheduleRedraw() {
        guard !redrawScheduled else { return }
        redrawScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) { [weak self] in
            guard let self else { return }
            self.redrawScheduled = false
            self.snapshot = self.term.snapshot()
            self.vi = self.term.viState()
        }
    }
}
