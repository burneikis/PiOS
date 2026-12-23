import SwiftUI
import WebKit

struct PanelView: View {
    @ObservedObject var panel: PanelModel
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                ForEach(panel.tabs, id: \.id) { t in
                    Button(t.kind.capitalized) { panel.select(t.id); model.pane = .panel }
                        .buttonStyle(.plain).font(Fonts.ui(12.5, t.id == panel.active ? .semibold : .regular))
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .background(t.id == panel.active ? p.raised : Color.clear, in: RoundedRectangle(cornerRadius: 5))
                        .foregroundStyle(t.id == panel.active ? p.text : p.text2)
                        .accessibilityIdentifier("tab-\(t.kind)")
                }
                Spacer()
                Button { panel.toggleMaximized() } label: {
                    Image(systemName: panel.maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }.buttonStyle(.plain).foregroundStyle(p.muted)
            }
            .padding(.horizontal, 12).frame(height: 44)
            Divider1()
            Group {
                switch panel.activeKind {
                case "terminal": TerminalPane(panel: panel, conn: conn)
                case "git":
                    if PanelModel.gitIsLazygit { LazygitPane(panel: panel) } else { GitPane(git: panel.git) }
                case "browser": BrowserPane(panel: panel, browser: panel.browser, local: conn.isLocal)
                default: Text("This app cannot show this tab yet.").frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(p.panel)
        .overlay(RoundedRectangle(cornerRadius: 0).stroke(model.pane == .panel ? p.accent.opacity(0.6) : .clear, lineWidth: 1))
    }
}

// MARK: terminal

let F_BOLD: UInt16 = 1, F_ITALIC: UInt16 = 2, F_FAINT: UInt16 = 4, F_UNDERLINE: UInt16 = 8
let F_STRIKE: UInt16 = 16, F_SELECTED: UInt16 = 32, F_SEARCH: UInt16 = 64, F_VI_CURSOR: UInt16 = 128

struct TerminalPane: View {
    @ObservedObject var panel: PanelModel
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p

    var body: some View {
        if let t = panel.ensureTerminal(theme: model.theme) {
            TerminalCanvas(term: t, active: model.pane == .panel && panel.termCaptured)
        }
    }
}

/// The git tab on the Mac: lazygit in a terminal of its own.
struct LazygitPane: View {
    @ObservedObject var panel: PanelModel
    @EnvironmentObject var model: AppModel

    var body: some View {
        if let t = panel.ensureLazygit(theme: model.theme) {
            TerminalCanvas(term: t, active: model.pane == .panel && panel.gitCaptured)
        }
    }
}

/// Draws picode-core's cell grid with SwiftUI Canvas: backgrounds as merged rects,
/// text as per-row runs. The spec asks for Metal; Canvas is the M1 stand-in (the grid
/// is plain data, so a Metal glyph-atlas renderer replaces only this view).
struct TerminalCanvas: View {
    @ObservedObject var term: TermSession
    let active: Bool
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p

    static let fontSize: CGFloat = 12
    static var cell: CGSize {
        #if os(macOS)
        let f = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let w = ("M" as NSString).size(withAttributes: [.font: f]).width
        return CGSize(width: w, height: ceil(f.ascender - f.descender + f.leading) + 2)
        #else
        let f = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let w = ("M" as NSString).size(withAttributes: [.font: f]).width
        return CGSize(width: w, height: ceil(f.lineHeight) + 2)
        #endif
    }

    var body: some View {
        let cell = Self.cell
        GeometryReader { geo in
            Canvas { ctx, size in
                guard let s = term.snapshot else { return }
                draw(ctx, s, cell)
            }
            .background(p.termBg)
            .onChange(of: geo.size, initial: true) { _, sz in
                let c = UInt16(max(2, min(500, Int((sz.width - 12) / cell.width))))
                let r = UInt16(max(1, min(300, Int((sz.height - 8) / cell.height))))
                term.fit(cols: c, rows: r)
            }
            .gesture(DragGesture(minimumDistance: 6).onChanged { v in
                let rows = Int32(-v.translation.height / cell.height)
                if rows != 0 { term.scroll(rows) }
            })
            .overlay(alignment: .bottomTrailing) {
                if let c = term.exitCode { Text("exited \(c)").font(Fonts.mono(11)).padding(6).foregroundStyle(p.muted) }
            }
            .opacity(active ? 1 : 0.92)
        }
        .padding(.leading, 6).padding(.top, 4)
        .background(p.termBg)
        .accessibilityIdentifier("terminal")
    }

    func color(_ v: UInt32) -> Color { Color(rgb: v) }

    func draw(_ ctx: GraphicsContext, _ s: TermSnapshot, _ cell: CGSize) {
        let cols = Int(s.cols), rows = Int(s.rows)
        guard s.cells.count >= cols * rows else { return }
        for y in 0..<rows {
            // Backgrounds: merge equal neighbours.
            var x = 0
            while x < cols {
                let c = s.cells[y * cols + x]
                let bg = bgOf(c)
                var e = x + 1
                while e < cols, bgOf(s.cells[y * cols + e]) == bg { e += 1 }
                if bg != termBgValue {
                    ctx.fill(Path(CGRect(x: CGFloat(x) * cell.width, y: CGFloat(y) * cell.height,
                                         width: CGFloat(e - x) * cell.width, height: cell.height)), with: .color(color(bg)))
                }
                x = e
            }
            // Text runs of equal style, split at wide cells so columns stay aligned.
            x = 0
            while x < cols {
                let c = s.cells[y * cols + x]
                if c.text.isEmpty || c.text == " " || c.width == 0 { x += 1; continue }
                var run = c.text
                var e = x + 1
                if c.width == 1 {
                    while e < cols {
                        let n = s.cells[y * cols + e]
                        if n.width != 1 || n.fg != c.fg || n.flags & ~(F_SELECTED|F_SEARCH|F_VI_CURSOR) != c.flags & ~(F_SELECTED|F_SEARCH|F_VI_CURSOR) { break }
                        run += n.text.isEmpty ? " " : n.text
                        e += 1
                    }
                } else { e = x + Int(c.width) }
                var t = Text(run).font(Fonts.mono(Self.fontSize, c.flags & F_BOLD != 0 ? .bold : .regular))
                if c.flags & F_ITALIC != 0 { t = t.italic() }
                if c.flags & F_UNDERLINE != 0 { t = t.underline() }
                if c.flags & F_STRIKE != 0 { t = t.strikethrough() }
                var fg = color(c.fg)
                if c.flags & F_FAINT != 0 { fg = fg.opacity(0.6) }
                ctx.draw(ctx.resolve(t.foregroundColor(fg)), at: CGPoint(x: CGFloat(x) * cell.width, y: CGFloat(y) * cell.height + 1), anchor: .topLeading)
                x = e
            }
        }
        if let cur = s.cursor, cur.visible {
            let r = CGRect(x: CGFloat(cur.col) * cell.width, y: CGFloat(cur.row) * cell.height, width: cell.width, height: cell.height)
            switch cur.shape {
            case .block: ctx.fill(Path(r), with: .color(p.text.opacity(active ? 0.75 : 0.35)))
            case .blockHollow: ctx.stroke(Path(r), with: .color(p.text), lineWidth: 1)
            case .bar: ctx.fill(Path(CGRect(x: r.minX, y: r.minY, width: 2, height: r.height)), with: .color(p.text))
            case .underline: ctx.fill(Path(CGRect(x: r.minX, y: r.maxY - 2, width: r.width, height: 2)), with: .color(p.text))
            }
            if cur.shape == .block, cur.col < s.cols, cur.row < s.rows {
                let c = s.cells[Int(cur.row) * cols + Int(cur.col)]
                if !c.text.isEmpty && c.text != " " {
                    ctx.draw(ctx.resolve(Text(c.text).font(Fonts.mono(Self.fontSize)).foregroundColor(p.termBg)),
                             at: CGPoint(x: r.minX, y: r.minY + 1), anchor: .topLeading)
                }
            }
        }
    }

    var termBgValue: UInt32 { term.snapshot?.cells.first?.bg ?? 0 }

    func bgOf(_ c: TermCell) -> UInt32 {
        if c.flags & F_VI_CURSOR != 0 { return 0x7aa2f7 }
        if c.flags & F_SELECTED != 0 { return 0x3b4261 }
        if c.flags & F_SEARCH != 0 { return 0x9e6b00 }
        return c.bg
    }
}

// MARK: git

struct GitPane: View {
    @ObservedObject var git: GitModel
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    @FocusState private var commitFocus: Bool

    var body: some View {
        VStack(spacing: 0) {
            if git.notRepo {
                Text("Not a git repository").font(Fonts.ui(13)).foregroundStyle(p.muted).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                HStack(alignment: .top, spacing: 8) {
                    ScrollView { VStack(spacing: 8) { ForEach(GitSection.allCases, id: \.self) { sectionCard($0) } } }
                        .frame(width: 190)
                    diffView
                }
                .padding(8)
            }
            if git.committing {
                TextField("Commit message", text: $git.commitMessage).textFieldStyle(.plain).padding(10).card(p, selected: true)
                    .focused($commitFocus).onSubmit { git.commit(); model.pane = .panel }
                    .padding(.horizontal, 8).onAppear { commitFocus = true }
            }
            if let m = git.message { Text(m).font(Fonts.ui(11.5)).foregroundStyle(p.danger).padding(.horizontal, 12) }
            Divider1()
            Text("Space stage   a stage all   c commit   P push   ]g [g hunks   gm vs merge base")
                .font(Fonts.ui(11)).foregroundStyle(p.muted).lineLimit(1).padding(.horizontal, 12).frame(height: 30)
        }
        .accessibilityIdentifier("git")
    }

    func sectionCard(_ s: GitSection) -> some View {
        let focused = git.section == s && model.pane == .panel
        return VStack(alignment: .leading, spacing: 3) {
            Text("\(s.rawValue) \(s.title)").font(Fonts.ui(12, .semibold))
            switch s {
            case .status:
                Text("● \(git.status?.branch ?? "detached")").font(Fonts.mono(11.5))
                Text(git.status?.upstream.map { "\($0.name) +\($0.ahead) -\($0.behind)" } ?? "no upstream").font(Fonts.mono(11.5)).foregroundStyle(p.muted)
            case .files:
                if git.status?.files.isEmpty ?? true { Text("working tree clean").font(Fonts.mono(11.5)).foregroundStyle(p.muted) }
                ForEach(Array((git.status?.files ?? []).enumerated()), id: \.offset) { i, f in
                    row("\(f.untracked == true ? "?" : (f.index != "." ? f.index : f.work)) \(f.path)", i, s) { Task { await git.openFile(f) } }
                }
            case .branches:
                ForEach(Array(git.branches.enumerated()), id: \.offset) { i, b in row("\(b.current ? "*" : " ") \(b.name)", i, s) {} }
            case .commits:
                ForEach(Array(git.commits.prefix(8).enumerated()), id: \.offset) { i, c in
                    row("\(c.sha.prefix(7)) \(c.subject)", i, s) { Task { await git.openCommit(c) } }
                }
            case .stash:
                if git.stashes.isEmpty { Text("no stashes").font(Fonts.mono(11.5)).foregroundStyle(p.muted) }
                ForEach(Array(git.stashes.enumerated()), id: \.offset) { i, st in row(st.message, i, s) {} }
            }
        }
        .padding(8).frame(maxWidth: .infinity, alignment: .leading).card(p, selected: focused)
        .contentShape(Rectangle()).onTapGesture { git.section = s }
    }

    func row(_ t: String, _ i: Int, _ s: GitSection, tap: @escaping () -> Void) -> some View {
        Text(t).font(Fonts.mono(11.5)).lineLimit(1)
            .padding(.vertical, 1).frame(maxWidth: .infinity, alignment: .leading)
            .background(git.section == s && git.cursor == i ? p.sel : .clear)
            .onTapGesture { git.section = s; git.selection[s] = i; tap() }
    }

    var diffView: some View {
        ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if !git.diffTitle.isEmpty { Text(git.diffTitle).font(Fonts.mono(11.5, .semibold)).padding(.bottom, 6) }
                    ForEach(git.diff) { l in
                        Text(l.text.isEmpty ? " " : l.text).font(Fonts.mono(11)).foregroundStyle(fg(l.kind)).fixedSize()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(bg(l.kind)).id(l.id)
                    }
                }
                .padding(8)
            }
            .card(p)
            .onChange(of: git.hunkTarget) { _, t in if let t { proxy.scrollTo(t, anchor: .top) } }
        }
    }

    func fg(_ k: DiffLine.Kind) -> Color {
        switch k { case .hunk: p.accent; case .meta: p.muted; case .add, .del, .ctx: p.text }
    }
    func bg(_ k: DiffLine.Kind) -> Color {
        switch k { case .add: p.addBg; case .del: p.delBg; default: .clear }
    }
}

// MARK: browser

struct BrowserPane: View {
    @ObservedObject var panel: PanelModel
    @ObservedObject var browser: BrowserModel
    let local: Bool
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    @FocusState private var addr: Bool

    var body: some View {
        if !local {
            Text("Remote browsing comes later: the browser loads localhost on this machine only.")
                .font(Fonts.ui(13)).foregroundStyle(p.muted).multilineTextAlignment(.center).padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Button { browser.back() } label: { Image(systemName: "chevron.left") }.disabled(!browser.canGoBack)
                    Button { browser.reload() } label: { Image(systemName: "arrow.clockwise") }
                    TextField("localhost:5173", text: $browser.urlText).textFieldStyle(.plain).font(Fonts.mono(12))
                        .padding(.horizontal, 10).padding(.vertical, 6).card(p, selected: addr)
                        .focused($addr).onSubmit { browser.go(); browser.addressFocus = false; model.pane = .panel }
                        .accessibilityIdentifier("address")
                    Button { browser.toggleInspector() } label: { Image(systemName: "ladybug") }
                }
                .buttonStyle(.plain).padding(8)
                Divider1()
                WebView(browser: browser).accessibilityIdentifier("web")
            }
            .onChange(of: browser.addressFocus) { _, f in addr = f }
            .onChange(of: addr) { _, f in if f { browser.addressFocus = true; model.pane = .panel } }
        }
    }
}

#if os(macOS)
struct WebView: NSViewRepresentable {
    let browser: BrowserModel
    func makeNSView(context: Context) -> WKWebView { make(browser, context.coordinator) }
    func updateNSView(_ v: WKWebView, context: Context) {}
    func makeCoordinator() -> WebCoordinator { WebCoordinator(browser) }
}
#else
struct WebView: UIViewRepresentable {
    let browser: BrowserModel
    func makeUIView(context: Context) -> WKWebView { make(browser, context.coordinator) }
    func updateUIView(_ v: WKWebView, context: Context) {}
    func makeCoordinator() -> WebCoordinator { WebCoordinator(browser) }
}
#endif

@MainActor
private func make(_ b: BrowserModel, _ c: WebCoordinator) -> WKWebView {
    let w = WKWebView(frame: .zero)
    w.isInspectable = b.inspectable
    w.navigationDelegate = c
    b.web = w
    if b.canGoBack == false, w.url == nil { b.go() }
    return w
}

@MainActor
final class WebCoordinator: NSObject, WKNavigationDelegate {
    let b: BrowserModel
    init(_ b: BrowserModel) { self.b = b }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        b.canGoBack = w.canGoBack
        b.title = w.title ?? ""
        if let u = w.url?.absoluteString { b.urlText = u }
    }
}
