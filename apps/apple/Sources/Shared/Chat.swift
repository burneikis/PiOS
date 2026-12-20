import SwiftUI

struct ChatArea: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    var body: some View {
        Group {
            if model.newSession != nil {
                NewSessionView(conn: conn)
            } else if let sid = model.selected {
                SessionView(conn: conn, sid: sid)
            } else {
                VStack(spacing: 6) {
                    Text("Select a session").font(Fonts.ui(14, .semibold))
                    Text("j k move, Enter open, Space n new").font(Fonts.ui(12)).foregroundStyle(p.muted)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(p.bg)
    }
}

struct SessionView: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let sid: String

    var row: InboxRow? { conn.rows.first { $0.id == sid } }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider1()
            Transcript(conn: conn, sid: sid)
            if let r = model.pendingAsk, r.sessionId == sid {
                AskCard(req: r).padding(.horizontal, 20).padding(.bottom, 10)
            }
            Composer(row: row, info: conn.infos[sid], sid: sid, locked: true)
                .padding(.horizontal, 20).padding(.bottom, 14)
        }
    }

    var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 3) {
                Text(row?.title ?? conn.infos[sid]?.title ?? "Session").font(Fonts.ui(16, .semibold)).lineLimit(1)
                Text([row.map { base($0.cwd) }, row?.branch, row.map { modeName($0.mode) }, row.map { "updated \(ago($0.updatedAt))" }]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(Fonts.ui(12)).foregroundStyle(p.muted).lineLimit(1)
            }
            Spacer()
            // On phones the panel is its own pane, reached from here.
            if AppModel.narrow {
                HStack(spacing: 8) { tab("Git", "git"); tab("Terminal", "terminal"); tab("Browser", "browser") }
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
    }

    func tab(_ t: String, _ k: String) -> some View {
        Button(t) { model.showPanel(k) }.buttonStyle(.plain).font(Fonts.ui(12)).foregroundStyle(p.text2)
            .accessibilityIdentifier("open-\(k)")
    }
}

// MARK: transcript

struct Transcript: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let sid: String

    var body: some View {
        let blocks = conn.blocks[sid] ?? []
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(blocks) { b in BlockView(block: b) }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: model.scrollRequest) { _, r in
                guard let r else { return }
                switch r.kind {
                case .top: if let f = blocks.first { proxy.scrollTo(f.id, anchor: .top) }
                case .bottom: proxy.scrollTo("end", anchor: .bottom)
                case .up, .down: scrollBy(proxy, blocks, r)
                }
            }
            .onChange(of: blocks.count) { _, _ in if tailLive(blocks) { proxy.scrollTo("end", anchor: .bottom) } }
        }
        .accessibilityIdentifier("transcript")
    }

    func tailLive(_ b: [Block]) -> Bool { b.last?.live == true }

    // The lazy stack has no scroll offset to read, so j/k step by block ids around the viewport tail.
    @State private var anchorIndex: Int?
    func scrollBy(_ proxy: ScrollViewProxy, _ blocks: [Block], _ r: AppModel.ScrollRequest) {
        guard !blocks.isEmpty else { return }
        let cur = anchorIndex ?? blocks.count - 1
        let step = r.kind == .down ? r.amount : -r.amount
        let n = max(0, min(blocks.count - 1, cur + step * 2))
        anchorIndex = n
        proxy.scrollTo(blocks[n].id, anchor: r.kind == .down ? .bottom : .top)
    }
}

func lines(_ t: String) -> String {
    let n = t.split(separator: "\n").count
    return n == 1 ? "1 line" : "\(n) lines"
}

enum MarkdownCache {
    private static var cache: [String: AttributedString] = [:]
    static func inline(_ s: String) -> AttributedString {
        if let a = cache[s] { return a }
        let a = (try? AttributedString(markdown: s, options: .init(allowsExtendedAttributes: true,
                interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        if cache.count > 4000 { cache.removeAll() }
        cache[s] = a
        return a
    }
}

struct BlockView: View {
    @Environment(\.picode) var p
    let block: Block
    var body: some View {
        switch block.kind {
        case .user:
            HStack {
                Spacer(minLength: 40)
                Text(block.text).font(Fonts.ui(13.5)).textSelection(.enabled)
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(p.raised, in: RoundedRectangle(cornerRadius: 10))
            }
        case .assistant:
            Text(MarkdownCache.inline(block.text)).font(Fonts.ui(13.5)).lineSpacing(5)
                .tint(p.accent).textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .code(let lang):
            VStack(alignment: .leading, spacing: 4) {
                if let lang, !lang.isEmpty { Text(lang).font(Fonts.mono(10.5)).foregroundStyle(p.muted) }
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(block.text).font(Fonts.mono(12)).foregroundStyle(p.code).textSelection(.enabled)
                }
            }
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(p.panel, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(p.line))
        case .thinking:
            Text(block.text).font(Fonts.ui(12.5).italic()).foregroundStyle(p.muted).lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .tool(let name, let summary, let status, _):
            HStack(spacing: 12) {
                Text(name).font(Fonts.mono(12, .bold)).frame(minWidth: 52, alignment: .leading).fixedSize()
                Text(summary.hasPrefix(name + " ") ? String(summary.dropFirst(name.count + 1)) : summary).font(Fonts.mono(12)).foregroundStyle(p.text2).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                switch status {
                case .running: Text("running").font(Fonts.mono(11)).foregroundStyle(p.accent)
                case .ok: Text(block.text.isEmpty ? "ok" : lines(block.text))
                    .font(Fonts.mono(11)).foregroundStyle(p.muted)
                case .error: Text("error").font(Fonts.mono(11)).foregroundStyle(p.danger)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(p.surface, in: RoundedRectangle(cornerRadius: 5))
        case .notice(let error):
            Text(block.text).font(Fonts.ui(12)).foregroundStyle(error ? p.danger : p.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: composer

struct Composer: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let row: InboxRow?
    let info: SessionInfo?
    let sid: String
    let locked: Bool
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Pill(locked: true) { Text(row?.cwd ?? info?.cwd ?? "") }
                if let b = row?.branch { Pill(locked: true) { Text(b) } }
                Pill(locked: true) { Text(row.map { modeName($0.mode) } ?? "Full") }
                if let m = info?.model { Pill { Text("Model: \(m)") } }
                Spacer(minLength: 0)
            }
            TextField("Message pi", text: Binding(get: { model.drafts[sid] ?? "" }, set: { model.drafts[sid] = $0 }))
                .textFieldStyle(.plain).font(Fonts.ui(13.5))
                .focused($focused)
                .submitLabel(.send)
                .onSubmit { model.send() }
                .frame(minHeight: 44, alignment: .top)
                .accessibilityIdentifier("composer")
            HStack {
                Spacer()
                if info?.running == true { Text("running").font(Fonts.ui(11)).foregroundStyle(p.accent) }
                Text("Enter send").font(Fonts.ui(11.5)).foregroundStyle(p.muted)
            }
        }
        .padding(12).card(p, selected: model.pane == .composer)
        .onChange(of: model.pane) { _, v in focused = v == .composer }
        .onChange(of: focused) { _, f in if f { model.pane = .composer } }
    }
}

// MARK: ask

struct AskCard: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let req: UiRequest
    @State private var text = ""
    @FocusState private var focus: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) { Circle().fill(p.needs).frame(width: 8, height: 8); Text("pi is asking").font(Fonts.ui(12.5, .semibold)) }
            Text(req.title).font(Fonts.ui(14))
            if let m = req.message, !m.isEmpty { Text(m).font(Fonts.ui(12.5)).foregroundStyle(p.text2) }
            if req.method == "confirm" {
                HStack {
                    Button("Yes (y)") { model.answer(req, .confirmed(yes: true)) }.accessibilityIdentifier("ask-yes")
                    Button("No (n)") { model.answer(req, .confirmed(yes: false)) }.accessibilityIdentifier("ask-no")
                }
            }
            ForEach(Array(req.options.enumerated()), id: \.offset) { i, o in
                Button { model.pick(req, i + 1) } label: {
                    HStack(spacing: 12) {
                        Text("\(i + 1)").font(Fonts.mono(12)).foregroundStyle(p.muted)
                        Text(o).font(Fonts.ui(13))
                        Spacer()
                        if model.askPicks.contains(i + 1) { Image(systemName: "checkmark") }
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .card(p, selected: model.askPicks.contains(i + 1))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).accessibilityIdentifier("ask-option-\(i + 1)")
            }
            if req.multi { Button("Submit") { model.submitMulti(req) } }
            if model.askTyping || (req.options.isEmpty && req.method != "confirm") {
                TextField(req.placeholder ?? "Your answer", text: $text)
                    .textFieldStyle(.plain).padding(10).card(p).focused($focus)
                    .onSubmit { model.answer(req, .value(value: text)); text = "" }
                    .onAppear { focus = true }
            }
            Text("1-9 pick · i type an answer · Esc answer later").font(Fonts.ui(11.5)).foregroundStyle(p.muted)
        }
        .padding(14).card(p, selected: true)
        .accessibilityIdentifier("ask-card")
    }
}

// MARK: new session

struct NewSessionView: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    @FocusState private var focused: Bool

    var body: some View {
        let n = model.newSession ?? NewSession()
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("New session").font(Fonts.ui(18, .semibold))
                HStack(spacing: 10) {
                    ModeCard(mode: .full, title: "Full", flags: "-e picode-harness", detail: "pi with the picode harness extension", key: "1")
                    ModeCard(mode: .plain, title: "Plain", flags: "no flags", detail: "exactly what the pi TUI does", key: "2")
                    ModeCard(mode: .bare, title: "Bare", flags: "--no-tools --no-skills ...", detail: "no tools, no context, no session file", key: "3")
                }
                HStack(spacing: 8) {
                    Pill(action: { model.picker = .folder }) { Text(n.cwd.isEmpty ? "Choose folder" : n.cwd) }
                        .accessibilityIdentifier("pill-folder")
                    Pill(action: { model.newSession?.newBranch.toggle() }) { Text(n.newBranch ? "new branch" : "current branch") }
                    Pill(action: { model.newSession?.worktree.toggle() }) { Text(n.worktree ? "worktree" : "in place") }
                }
                VStack(alignment: .leading, spacing: 8) {
                    TextField("What should pi do?", text: Binding(get: { model.newSession?.prompt ?? "" },
                                                                  set: { model.newSession?.prompt = $0 }), axis: .vertical)
                        .textFieldStyle(.plain).font(Fonts.ui(13.5)).lineLimit(3...8)
                        .focused($focused).submitLabel(.send).onSubmit { model.send() }
                        .accessibilityIdentifier("new-prompt")
                    HStack { Spacer(); Text("Enter start").font(Fonts.ui(11.5)).foregroundStyle(p.muted) }
                }
                .padding(12).card(p, selected: model.pane == .composer)
            }
            .padding(24).frame(maxWidth: 680, alignment: .leading)
        }
        .onChange(of: model.pane) { _, v in focused = v == .composer }
        .onChange(of: focused) { _, f in if f { model.pane = .composer } }
        .onAppear { focused = model.pane == .composer }
        .sheet(item: Binding(get: { model.picker.map { PickerItem(kind: $0) } }, set: { if $0 == nil { model.picker = nil } })) { _ in
            FolderPicker(conn: conn)
                .environment(\.picode, p)
                .environmentObject(model)
        }
    }
}

struct PickerItem: Identifiable { let kind: PickerKind; var id: String { "folder" } }

struct ModeCard: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let mode: SessionMode, title: String, flags: String, detail: String, key: String
    var body: some View {
        let on = model.newSession?.mode == mode
        Button { model.newSession?.mode = mode } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack { Text(title).font(Fonts.ui(14, .semibold)); Spacer(); KeyCap(text: key) }
                Text(flags).font(Fonts.mono(11)).foregroundStyle(p.accent).lineLimit(1)
                Text(detail).font(Fonts.ui(12)).foregroundStyle(p.muted).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(12).frame(maxWidth: .infinity, minHeight: 96, alignment: .topLeading)
            .card(p, selected: on).contentShape(Rectangle())
        }
        .buttonStyle(.plain).accessibilityIdentifier("mode-\(title)")
    }
}

/// Folders the host already uses, filtered as you type; a typed path works too.
struct FolderPicker: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    @State private var query = ""

    var body: some View {
        let all = Array(Set(conn.rows.map(\.cwd))).sorted()
        let hits = query.isEmpty ? all : all.filter { $0.localizedCaseInsensitiveContains(query) }
        VStack(alignment: .leading, spacing: 8) {
            Text("Folder").font(Fonts.ui(15, .semibold))
            TextField("Filter or type a path", text: $query).textFieldStyle(.plain).padding(10).card(p)
                .onSubmit { choose(hits.first ?? query) }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(hits, id: \.self) { h in
                        Button { choose(h) } label: {
                            Text(h).font(Fonts.mono(12)).padding(.vertical, 7).frame(maxWidth: .infinity, alignment: .leading)
                        }.buttonStyle(.plain)
                    }
                }
            }
            if !query.isEmpty && !all.contains(query) { Button("Use \(query)") { choose(query) } }
        }
        .padding(18).frame(minWidth: 420, minHeight: 360).background(p.bg)
        .foregroundStyle(p.text)
    }

    func choose(_ path: String) {
        guard !path.isEmpty else { return }
        model.newSession?.cwd = path
        model.picker = nil
    }
}
