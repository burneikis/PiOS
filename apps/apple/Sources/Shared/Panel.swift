import Foundation
import SwiftUI
import WebKit

/// Awaitable wrapper over the callback-based `Client.http`.
extension Client {
    func request(_ method: String, _ path: String, body: String? = nil) async -> HttpResult {
        await withCheckedContinuation { (k: CheckedContinuation<HttpResult, Never>) in
            http(method: method, path: path, body: body, callback: HttpDone { k.resume(returning: $0) })
        }
    }
}

private final class HttpDone: HttpCallback {
    let f: (HttpResult) -> Void
    init(_ f: @escaping (HttpResult) -> Void) { self.f = f }
    func onDone(result: HttpResult) { f(result) }
}

/// The docked panel of one session: tab strip state plus the three tabs' models.
@MainActor
final class PanelModel: ObservableObject {
    unowned let app: AppModel
    private(set) var conn: HostConn?
    private(set) var sessionId = ""
    private(set) var cwd = ""

    @Published var tabs: [PanelTab] = []
    @Published var active: String?
    @Published var maximized = false
    /// Keys go to the terminal, lazygit or the page until Escape twice hands them back.
    @Published var termCaptured = true
    @Published var gitCaptured = false
    @Published var pageCaptured = false
    @Published var termSession: TermSession?
    /// The git tab on the Mac: lazygit in a terminal, as on Linux.
    @Published var gitTerm: TermSession?
    let git = GitModel()
    let browser = BrowserModel()

    init(app: AppModel) { self.app = app }

    func attach(conn: HostConn, sessionId: String, cwd: String) {
        guard self.sessionId != sessionId || self.conn == nil else { return }
        self.conn = conn
        self.sessionId = sessionId
        self.cwd = cwd
        git.attach(conn: conn, sessionId: sessionId)
        if let l = conn.layouts[sessionId], !l.tabs.isEmpty {
            tabs = l.tabs; active = l.active ?? l.tabs.first?.id; maximized = l.maximized
        } else {
            tabs = ["git", "terminal", "browser"].map { PanelTab(id: $0, kind: $0, stateJson: "{}") }
            active = "git"
        }
    }

    var activeKind: String { tabs.first { $0.id == active }?.kind ?? "" }
    var isVi: Bool { termSession?.isVi ?? false }
    var capturesKeys: Bool {
        (activeKind == "terminal" && termCaptured) || (activeKind == "browser" && pageCaptured)
            || (activeKind == "git" && Self.gitIsLazygit && gitCaptured)
    }

    #if os(macOS)
    static let gitIsLazygit = true
    #else
    static let gitIsLazygit = false
    #endif

    /// The terminal the keys go to: the shell, or lazygit on the Mac's git tab.
    var activeTerm: TermSession? {
        switch activeKind {
        case "terminal": return termSession
        case "git" where Self.gitIsLazygit: return gitTerm
        default: return nil
        }
    }

    func show(_ kind: String) {
        if !tabs.contains(where: { $0.kind == kind }) {
            tabs.append(PanelTab(id: kind, kind: kind, stateJson: "{}"))
        }
        active = tabs.first { $0.kind == kind }?.id
        takeKeys()
        persist()
    }

    func select(_ id: String) {
        active = id
        takeKeys()
        persist()
    }

    func nextTab(_ d: Int) {
        guard !tabs.isEmpty else { return }
        let i = tabs.firstIndex { $0.id == active } ?? 0
        browse(tabs[(i + d + tabs.count) % tabs.count].id)
    }

    /// Shows a tab without giving it the keyboard, so the next key still switches.
    private func browse(_ id: String) {
        releaseKeys()
        active = id
        persist()
    }

    /// The panel side, moving: nothing in it has the keyboard.
    func rest() { releaseKeys() }

    private func releaseKeys() {
        termCaptured = false
        gitCaptured = false
        pageCaptured = false
        git.committing = false
        browser.addressFocus = false
    }

    /// `i` on the panel side: the keyboard to the tab.
    func takeKeys() {
        switch activeKind {
        case "terminal": termCaptured = true
        case "git" where Self.gitIsLazygit: gitCaptured = true
        case "browser": pageCaptured = true
        default: break
        }
    }

    func toggleMaximized() { maximized.toggle(); persist() }

    func persist() {
        conn?.client.setPanelLayout(sessionId: sessionId,
                                    layout: PanelLayout(active: active, maximized: maximized, tabs: tabs))
    }

    func ensureTerminal(theme: Theme) -> TermSession? {
        guard let conn else { return nil }
        if let t = termSession { return t }
        let t = conn.terminal(id: "\(sessionId):term:1", cwd: cwd, theme: theme)
        termSession = t
        return t
    }

    func ensureLazygit(theme: Theme) -> TermSession? {
        guard let conn else { return nil }
        if let t = gitTerm { return t }
        let t = conn.terminal(id: "\(sessionId):git:1", cwd: cwd, theme: theme, lazygit: true)
        gitTerm = t
        return t
    }

    func contexts() -> [KeyContext] {
        switch activeKind {
        case "git": return Self.gitIsLazygit ? [.panelTerminal, .panel] : [.panel]
        case "terminal": return [.panelTerminal, .panel]
        case "browser": return [.panelBrowser, .panel]
        default: return [.panel]
        }
    }

    func listMove(_ d: Int) { if activeKind == "git" { git.move(d) } }
    func listJump(top: Bool) { if activeKind == "git" { git.jump(top: top) } }

    func handle(_ a: String) -> Bool {
        if a.hasPrefix("panel.tab_"), let n = Int(a.dropFirst(10)) {
            if tabs.indices.contains(n - 1) { browse(tabs[n - 1].id) }
            return true
        }
        if a.hasPrefix("git.") { show("git"); return git.handle(a, app: app) }
        switch a {
        case "keys.release":
            releaseKeys()
            return true
        case "terminal.vi_toggle":
            termSession?.toggleVi(); termCaptured = true; return true
        case "browser.address": browser.addressFocus.toggle(); return true
        case "browser.reload": browser.reload(); return true
        case "browser.back": browser.back(); return true
        default: return false
        }
    }

    /// A key while the terminal or page has the keyboard and no escape action matched.
    func passKey(_ ev: KeyEvent) -> Bool {
        guard let t = activeTerm else { return false }
        let k = TermKey(name: ev.key.name, text: ev.text, ctrl: ev.key.ctrl, alt: ev.key.alt, shift: ev.key.shift, cmd: ev.key.cmd)
        if t.isVi {
            if let copied = t.viKey(k) { Clipboard.copy(copied) }
        } else {
            t.send(k)
        }
        return true
    }

    var statusText: String? {
        guard let v = activeTerm?.vi else { return nil }
        if let s = v.search {
            if let i = s.input { return "\(s.forward ? "/" : "?")\(i)" }
            if s.total > 0 { return "\(v.mode)  \(s.current ?? 0)/\(s.total)" }
        }
        return "-- \(v.mode) --"
    }
}

@MainActor
final class BrowserModel: ObservableObject {
    @Published var urlText = ProcessInfo.processInfo.environment["PICODE_TEST_URL"] ?? "http://localhost:5173"
    @Published var addressFocus = false
    @Published var title = ""
    @Published var canGoBack = false
    @Published var inspectable = false
    weak var web: WKWebView?
    var pendingLoad: String?

    func go() {
        var s = urlText.trimmingCharacters(in: .whitespaces)
        if !s.contains("://") { s = "http://" + s }
        urlText = s
        if let u = URL(string: s) { web?.load(URLRequest(url: u)) }
    }
    func reload() { web?.reload() }
    func back() { web?.goBack() }
    func toggleInspector() {
        inspectable.toggle()
        web?.isInspectable = inspectable
    }
}

// MARK: git

struct GitFile: Decodable, Hashable { var path: String; var index: String; var work: String; var untracked: Bool?; var unmerged: Bool? }
struct GitUpstream: Decodable { var name: String; var ahead: Int; var behind: Int }
struct GitStatus: Decodable {
    var root: String; var branch: String?; var head: String?; var upstream: GitUpstream?
    var staged: Int; var unstaged: Int; var untracked: Int; var conflicted: Int
    var files: [GitFile]; var operation: String?; var stashes: Int
}
struct GitBranch: Decodable, Hashable { var name: String; var current: Bool; var sha: String; var subject: String; var ahead: Int; var behind: Int }
struct GitBranches: Decodable { var current: String?; var local: [GitBranch] }
struct GitCommit: Decodable, Hashable { var sha: String; var subject: String; var author: String; var refs: [String] }
struct GitStash: Decodable, Hashable { var ref: String; var message: String; var branch: String? }
private struct StatusBody: Decodable { var status: GitStatus? }
private struct BranchesBody: Decodable { var branches: GitBranches }
private struct LogBody: Decodable { var commits: [GitCommit] }
private struct StashBody: Decodable { var stashes: [GitStash] }
private struct DiffBody: Decodable { var diff: String? }

struct DiffLine: Identifiable {
    enum Kind { case hunk, add, del, ctx, meta }
    let id: Int
    let kind: Kind
    let text: String
}

enum GitSection: Int, CaseIterable {
    case status = 1, files, branches, commits, stash
    var title: String {
        switch self { case .status: "Status"; case .files: "Files"; case .branches: "Branches"; case .commits: "Commits"; case .stash: "Stash" }
    }
}

@MainActor
final class GitModel: ObservableObject {
    private var conn: HostConn?
    private var sid = ""
    @Published var section: GitSection = .files
    @Published var status: GitStatus?
    @Published var notRepo = false
    @Published var branches: [GitBranch] = []
    @Published var commits: [GitCommit] = []
    @Published var stashes: [GitStash] = []
    @Published var selection: [GitSection: Int] = [:]
    @Published var diff: [DiffLine] = []
    @Published var diffTitle = ""
    @Published var mergeBase = false
    @Published var hunkTarget: Int?
    @Published var committing = false
    @Published var commitMessage = ""
    @Published var message: String?
    private var diffSpec: [String: String]?

    func attach(conn: HostConn, sessionId: String) {
        self.conn = conn
        sid = sessionId
        Task { await refresh() }
    }

    private func get<T: Decodable>(_ path: String, as: T.Type) async -> T? {
        guard let conn else { return nil }
        let r = await conn.client.request("GET", "\(path)\(path.contains("?") ? "&" : "?")session=\(sid)")
        guard r.status == 200 else { message = r.error ?? "HTTP \(r.status)"; return nil }
        return try? JSONDecoder().decode(T.self, from: r.body)
    }

    func refresh() async {
        if let s = await get("/git/status", as: StatusBody.self) {
            status = s.status
            notRepo = s.status == nil
        }
        if let b = await get("/git/branches", as: BranchesBody.self) { branches = b.branches.local }
        if let l = await get("/git/log?limit=30", as: LogBody.self) { commits = l.commits }
        if let s = await get("/git/stashes", as: StashBody.self) { stashes = s.stashes }
        if diffSpec == nil, let f = status?.files.first { await openFile(f) }
    }

    func count(_ s: GitSection) -> Int {
        switch s {
        case .status: return 0
        case .files: return status?.files.count ?? 0
        case .branches: return branches.count
        case .commits: return commits.count
        case .stash: return stashes.count
        }
    }

    var cursor: Int { selection[section] ?? 0 }

    func move(_ d: Int) {
        let n = count(section)
        guard n > 0 else { return }
        selection[section] = max(0, min(n - 1, cursor + d))
    }

    func jump(top: Bool) {
        let n = count(section)
        if n > 0 { selection[section] = top ? 0 : n - 1 }
    }

    func openFile(_ f: GitFile) async {
        diffTitle = f.path
        var q = "path=\(f.path.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? f.path)"
        if f.work == "." && f.index != "." { q += "&staged=1" }
        if mergeBase { q += "&mergeBase=1" }
        diffSpec = ["q": q]
        await loadDiff(q)
    }

    func openCommit(_ c: GitCommit) async {
        diffTitle = String(c.sha.prefix(7)) + " " + c.subject
        let q = "commit=\(c.sha)"
        diffSpec = ["q": q]
        await loadDiff(q)
    }

    private func loadDiff(_ q: String) async {
        let d = await get("/git/diff?\(q)", as: DiffBody.self)
        diff = Self.parse(d?.diff ?? "")
        hunkTarget = nil
    }

    static func parse(_ text: String) -> [DiffLine] {
        text.split(separator: "\n", omittingEmptySubsequences: false).enumerated().map { i, l in
            let s = String(l)
            let kind: DiffLine.Kind
            if s.hasPrefix("@@") { kind = .hunk }
            else if s.hasPrefix("+++") || s.hasPrefix("---") || s.hasPrefix("diff ") || s.hasPrefix("index ") { kind = .meta }
            else if s.hasPrefix("+") { kind = .add }
            else if s.hasPrefix("-") { kind = .del }
            else { kind = .ctx }
            return DiffLine(id: i, kind: kind, text: s)
        }
    }

    private func action(_ json: String, then: (() -> Void)? = nil) {
        guard let conn else { return }
        Task {
            let r = await conn.client.request("POST", "/git/action?session=\(sid)", body: json)
            if r.status != 200 {
                message = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any])?["message"] as? String ?? r.error ?? "git failed"
            } else { message = nil }
            await refresh()
            then?()
        }
    }

    private func jsonString(_ o: [String: Any]) -> String {
        String(data: (try? JSONSerialization.data(withJSONObject: o)) ?? Data(), encoding: .utf8) ?? "{}"
    }

    func stageToggle(_ f: GitFile) {
        let staged = f.index != "." && f.work == "."
        action(jsonString(["type": staged ? "unstage" : "stage", "paths": [f.path]]))
    }

    func commit() {
        let m = commitMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !m.isEmpty else { return }
        commitMessage = ""
        committing = false
        action(jsonString(["type": "commit", "message": m]))
    }

    func handle(_ a: String, app: AppModel) -> Bool {
        switch a {
        case "git.status": section = .status
        case "git.files": section = .files
        case "git.branches": section = .branches
        case "git.commits": section = .commits
        case "git.stash": section = .stash
        case "git.open":
            Task {
                switch section {
                case .files: if let f = status?.files[safe: cursor] { await openFile(f) }
                case .commits: if let c = commits[safe: cursor] { await openCommit(c) }
                case .branches:
                    if let b = branches[safe: cursor], !b.current {
                        action(jsonString(["type": "checkout", "branch": b.name]))
                    }
                default: break
                }
            }
        case "git.stage": if section == .files, let f = status?.files[safe: cursor] { stageToggle(f) }
        case "git.stage_all": action(jsonString(["type": "stage_all"]))
        case "git.commit": committing = true
        case "git.pull": action(jsonString(["type": "pull"]))
        case "git.push":
            app.confirm = ConfirmRequest(title: "Push to \(status?.upstream?.name ?? "origin")?", detail: "y to push, n to cancel") { [weak self] in
                guard let self else { return }
                self.action(self.jsonString(["type": "push"]))
            }
        case "git.discard":
            if section == .files, let f = status?.files[safe: cursor] {
                app.confirm = ConfirmRequest(title: "Discard changes to \(f.path)?", detail: "y to discard, n to cancel") { [weak self] in
                    guard let self else { return }
                    self.action(self.jsonString(["type": "discard", "paths": [f.path]]))
                }
            }
        case "git.next_hunk", "git.prev_hunk":
            let hunks = diff.filter { $0.kind == .hunk }.map(\.id)
            guard !hunks.isEmpty else { return true }
            let cur = hunkTarget ?? -1
            hunkTarget = a == "git.next_hunk" ? (hunks.first { $0 > cur } ?? hunks.last) : (hunks.last { $0 < cur } ?? hunks.first)
        case "git.merge_base":
            mergeBase.toggle()
            if let f = status?.files[safe: cursor], section == .files { Task { await openFile(f) } }
        case "list.down", "list.up", "list.top", "list.bottom": return false
        default: return false
        }
        return true
    }
}

extension Array {
    subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil }
}
