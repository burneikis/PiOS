import SwiftUI

struct RootView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.scenePhase) var phase

    var body: some View {
        let p = model.colors
        VStack(spacing: 0) {
            TopBar()
            Divider1()
            Group {
                switch model.screen {
                case .hosts: HostListView()
                case .host: if let c = model.conn { HostScreen(conn: c) } else { Color.clear }
                }
            }
            Divider1()
            StatusBar()
        }
        .background(p.bg.ignoresSafeArea())
        .overlay(alignment: .bottomTrailing) {
            if let w = model.whichKey { WhichKeyPopup(state: w).padding(.bottom, 40).padding(.trailing, 16) }
        }
        .overlay { if model.showKeys { KeysView() } }
        .overlay(alignment: .bottom) { if let c = model.confirm { ConfirmBar(req: c).padding(.bottom, 40) } }
        .overlay(alignment: .top) { if let t = model.toast { ToastView(text: t).padding(.top, 60) } }
        .environment(\.picode, p)
        .foregroundStyle(p.text)
        .tint(p.accent)
        .preferredColorScheme(.dark)
        .onOpenURL { model.openLink($0) }
        .sheet(item: $model.pairing) { r in
            PairView(link: r.link).environmentObject(model).environment(\.picode, p)
                .foregroundStyle(p.text).tint(p.accent).preferredColorScheme(.dark)
        }
        .task { await model.runTestHooks() }
        // The file watcher is the live path; this catches edits made while the app was suspended.
        .onChange(of: phase) { _, ph in if ph == .active { model.applyConfig(loadConfig(paths: model.paths)) } }
        .onChange(of: model.toast) { _, t in
            guard t != nil else { return }
            Task { try? await Task.sleep(nanoseconds: 2_500_000_000); model.toast = nil }
        }
    }
}

struct ToastView: View {
    @Environment(\.picode) var p
    let text: String
    var body: some View {
        Text(text).font(Fonts.ui(13)).padding(.horizontal, 14).padding(.vertical, 8)
            .background(p.raised, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(p.line2))
    }
}

struct TopBar: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    var body: some View {
        HStack(spacing: 14) {
            if model.screen != .hosts && model.compactBack {
                Button { _ = model.perform("view.back") } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(.plain).accessibilityIdentifier("back")
            }
            HStack(spacing: 7) {
                Image(systemName: "terminal").font(.system(size: 12, weight: .semibold))
                Text("picode").font(Fonts.ui(13, .semibold))
            }
            Button { model.showHosts() } label: {
                HStack(spacing: 8) {
                    Circle().fill(model.conn?.isConnected == true ? p.ok : p.muted).frame(width: 8, height: 8)
                    Text(model.hostLabel).font(Fonts.ui(13, .semibold))
                    if let g = model.hostGroup { Text(g).font(Fonts.ui(12)).foregroundStyle(p.muted) }
                    if model.showHints { KeyCap(text: "Space h") }
                }
                .padding(.horizontal, 10).frame(height: 32)
                .card(p)
            }
            .buttonStyle(.plain).accessibilityIdentifier("host-pill")
            Spacer()
            if let c = model.conn { Text(c.connectedLabel).font(Fonts.ui(12)).foregroundStyle(p.muted) }
        }
        .padding(.horizontal, 16).frame(height: 44)
        .background(p.bg)
    }
}

extension AppModel {
    var hostLabel: String { conn?.config.name ?? "Hosts" }
    var hostGroup: String? { conn?.config.group }
}

// MARK: hosts

struct HostListView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                let groups = Dictionary(grouping: Array(model.hosts.enumerated()), by: { $0.element.group })
                ForEach(groups.keys.sorted(), id: \.self) { g in
                    SectionLabel(text: g)
                    ForEach(groups[g]!, id: \.element.id) { i, h in
                        HostRow(index: i, host: h, conn: model.conns[h.id])
                    }
                }
                if model.hosts.isEmpty {
                    Text("No machines yet. Pair one to see its sessions here.")
                        .font(Fonts.ui(14)).foregroundStyle(p.text2).padding(.horizontal, 16).padding(.vertical, 8)
                }
                Pill(action: { model.pairing = PairRequest() }) {
                    HStack(spacing: 6) { Image(systemName: "plus"); Text("Add host") }
                }
                .padding(.horizontal, 16).padding(.top, 12)
                .accessibilityIdentifier("add-host")
                ForEach(model.warnings, id: \.self) { w in
                    Text(w).font(Fonts.ui(12)).foregroundStyle(p.needs).padding(.horizontal, 16).padding(.top, 8)
                }
            }
            .frame(maxWidth: 640, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.top, 12)
        }
    }
}

struct HostRow: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let index: Int
    let host: HostConfig
    let conn: HostConn?
    var body: some View {
        Button { model.hostCursor = index; model.openHost(host) } label: {
            HStack(spacing: 12) {
                if let conn { HostDot(conn: conn) } else { Circle().strokeBorder(p.gutter, lineWidth: 1.5).frame(width: 9, height: 9) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(host.name).font(Fonts.ui(14, .semibold))
                    Text(detail).font(Fonts.ui(12)).foregroundStyle(p.muted).lineLimit(1)
                }
                Spacer()
                if let conn { HostSummary(conn: conn) } else { Text("relay: use the web app for now").font(Fonts.ui(12)).foregroundStyle(p.muted) }
                KeyCap(text: "\(index + 1)")
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(index == model.hostCursor ? p.cursorline : Color.clear, in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .accessibilityIdentifier("host-\(host.name)")
        .contextMenu {
            if case .direct = host.kind {
                Button("Forget", role: .destructive) {
                    model.confirm = ConfirmRequest(title: "Forget \(host.name)?",
                                                   detail: "Pair again to come back.") { model.forget(host) }
                }
            }
        }
    }
    var detail: String {
        switch host.kind {
        case .local(let s): return s
        case .direct(let u, _): return u
        case .relay(let u): return u
        }
    }
}

struct HostDot: View {
    @ObservedObject var conn: HostConn
    @Environment(\.picode) var p
    var body: some View {
        Circle().fill(conn.isConnected ? p.ok : p.muted).frame(width: 9, height: 9)
    }
}

struct HostSummary: View {
    @ObservedObject var conn: HostConn
    @Environment(\.picode) var p
    var body: some View {
        let c = conn.inbox.counts
        Text(conn.isConnected ? "\(c.running) running · \(c.needsYou) need you" : conn.connectedLabel)
            .font(Fonts.ui(12)).foregroundStyle(p.muted)
    }
}

// MARK: host screen

struct HostScreen: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p

    var body: some View {
        GeometryReader { geo in
            let wide = geo.size.width >= 860
            if wide {
                let maxed = model.panel?.maximized == true && model.panel != nil
                HStack(spacing: 0) {
                    if !maxed { InboxView(conn: conn).frame(width: 296); Divider1(vertical: true) }
                    if !maxed { ChatArea(conn: conn) }
                    if let pm = model.panel, model.selected != nil {
                        if !maxed { Divider1(vertical: true) }
                        PanelView(panel: pm, conn: conn).frame(width: maxed ? nil : min(460, geo.size.width * 0.36))
                    }
                }
            } else {
                switch model.pane {
                case .inbox: InboxView(conn: conn)
                case .panel:
                    if let pm = model.panel { PanelView(panel: pm, conn: conn) } else { ChatArea(conn: conn) }
                default: ChatArea(conn: conn)
                }
            }
        }
    }
}

extension AppModel {
    /// Phones show one pane at a time, so the bar gets a back button outside the inbox.
    var compactBack: Bool { pane != .inbox && Self.narrow }
    static var narrow: Bool {
        #if os(iOS)
        return UIDevice.current.userInterfaceIdiom == .phone
        #else
        return false
        #endif
    }
}

// MARK: inbox

struct InboxView: View {
    @ObservedObject var conn: HostConn
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Inbox").font(Fonts.ui(15, .semibold))
                Spacer()
                Button { model.startNew() } label: { Image(systemName: "square.and.pencil") }
                    .buttonStyle(.plain).accessibilityIdentifier("new-session")
                if model.showHints {
                    KeyCap(text: "J K")
                    Text("open").font(Fonts.ui(12)).foregroundStyle(p.muted)
                }
            }
            .padding(.horizontal, 16).frame(height: 46)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(conn.inbox.groups.filter { !$0.rows.isEmpty }, id: \.label) { g in
                            SectionLabel(text: g.label, count: g.rows.count)
                            ForEach(g.rows) { r in InboxRowView(row: r) }
                        }
                    }
                    .padding(.horizontal, 8)
                }
                .onChange(of: model.cursor) { _, c in if let c { withAnimation(.none) { proxy.scrollTo(c) } } }
            }
        }
        .background(p.side)
        .onAppear { seedCursor() }
        .onChange(of: conn.rows.count) { _, _ in seedCursor() }
    }

    func seedCursor() {
        if model.cursor == nil || !conn.rows.contains(where: { $0.id == model.cursor }) { model.cursor = conn.rows.first?.id }
    }
}

struct InboxRowView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let row: InboxRow
    var body: some View {
        let isSel = model.selected == row.id
        let isCur = model.cursor == row.id && model.pane == .inbox
        Button { model.select(row.id) } label: {
            HStack(alignment: .top, spacing: 10) {
                StateDot(state: row.state).padding(.top, 5)
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(row.title).font(Fonts.ui(13.5, row.unread || row.state == .needsYou ? .semibold : .regular)).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(ago(row.updatedAt)).font(Fonts.ui(11)).foregroundStyle(p.muted)
                        #if os(macOS)
                        // Space and the number, or Ctrl and the number from anywhere, open it.
                        if let n = model.conn?.numbers.numberOf(sessionId: row.id) {
                            Text("\(n)").font(Fonts.mono(11)).foregroundStyle(p.muted)
                        }
                        #endif
                    }
                    HStack(spacing: 6) {
                        Text([base(row.cwd), row.branch].compactMap { $0 }.joined(separator: " · "))
                            .font(Fonts.ui(11.5)).foregroundStyle(p.muted).lineLimit(1)
                        if row.mode != .full { Badge(text: modeName(row.mode)) }
                        Text(row.lastLine).font(Fonts.ui(11.5)).foregroundStyle(p.text2).lineLimit(1)
                    }
                    // A line of its own: as a badge it pushed the folder and last line out.
                    if let agents = row.agents {
                        Text(agents).font(Fonts.ui(11.5)).foregroundStyle(p.muted).lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .padding(.leading, row.nested ? 28 : 0)
            .background(isSel ? p.sel : (isCur ? p.cursorline : Color.clear), in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .id(row.id)
        .accessibilityIdentifier("row-\(row.title)")
    }
}

// MARK: status bar and overlays

struct StatusBar: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    var body: some View {
        HStack(spacing: 12) {
            Text(model.modeBadge).font(Fonts.mono(11, .bold)).foregroundStyle(p.bg)
                .padding(.horizontal, 8).padding(.vertical, 3)
                .background(model.modeBadge == "ASK" ? p.needs : p.text, in: RoundedRectangle(cornerRadius: 3))
            Text(model.panelStatus ?? model.paneLabel).font(Fonts.ui(12)).foregroundStyle(p.text2)
            Text(hints).font(Fonts.ui(12)).foregroundStyle(p.muted).lineLimit(1)
            Spacer()
            if let c = model.conn, model.screen != .hosts {
                if let s = model.selected, let n = c.blocks[s]?.count, let ms = c.lastLoadMs {
                    Text("\(n) blocks in \(Int(ms.rounded())) ms").font(Fonts.ui(12)).foregroundStyle(p.muted)
                }
                if c.outbox > 0 { Text("\(c.outbox) queued").font(Fonts.ui(12)).foregroundStyle(p.needs) }
                Text("\(c.config.name) · \(c.inbox.counts.running) running · \(c.inbox.counts.needsYou) need you")
                    .font(Fonts.ui(12)).foregroundStyle(p.muted).lineLimit(1)
            }
        }
        .padding(.horizontal, 12).frame(height: 28)
        .background(p.bg)
    }
    var hints: String {
        if model.statusHint != "" { return model.statusHint }
        if !model.showHints { return "" }
        switch model.modeBadge {
        case "ASK": return "1-9 pick   y n confirm   i type   Esc later"
        case "INSERT": return "Enter send   Esc stop typing"
        case "TERM": return "Esc Esc stop typing   Ctrl-Tab tab   Ctrl-Shift-j k session"
        default: return model.screen == .hosts ? "j k move   Enter open" : "i type   Tab panel   J K session   Space leader   ? all keys"
        }
    }
}

extension AppModel {
    var panelStatus: String? { pane == .panel ? panel?.statusText : nil }
}

struct WhichKeyPopup: View {
    @Environment(\.picode) var p
    let state: WhichKeyState
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(state.prefix).font(Fonts.mono(12, .bold)).foregroundStyle(p.accent)
            ForEach(Array(state.entries.enumerated()), id: \.offset) { _, e in
                HStack(spacing: 10) {
                    Text(e.keyLabel).font(Fonts.mono(12, .semibold)).frame(minWidth: 28, alignment: .leading)
                    Text(e.description.isEmpty ? e.action : e.description).font(Fonts.ui(12)).foregroundStyle(p.text2)
                }
            }
        }
        .padding(12).card(p).shadow(radius: 8)
        .accessibilityIdentifier("whichkey")
    }
}

struct KeysView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    var body: some View {
        let ctxs: [(String, KeyContext)] = [("Global", .global), ("Hosts", .hosts), ("Chat", .chat), ("Ask", .ask),
            ("New", .new), ("Text", .text), ("New prompt", .newText), ("Picker", .picker), ("Confirm", .confirm),
            ("Panel", .panel), ("Terminal", .panelTerminal), ("Browser", .panelBrowser), ("File", .panelView)]
        ZStack {
            Color.black.opacity(0.5).ignoresSafeArea().onTapGesture { model.showKeys = false }
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Keys").font(Fonts.ui(16, .semibold)).padding(.bottom, 6)
                    ForEach(ctxs, id: \.0) { name, c in
                        let binds = model.resolver.bindsFor(context: c)
                        if !binds.isEmpty {
                            Text(name.uppercased()).font(Fonts.ui(10.5, .semibold)).foregroundStyle(p.muted).padding(.top, 8)
                            ForEach(Array(binds.enumerated()), id: \.offset) { _, b in
                                HStack { Text(b.keys).font(Fonts.mono(12, .semibold)).frame(width: 150, alignment: .leading)
                                    Text(b.description.isEmpty ? b.action : b.description).font(Fonts.ui(12)).foregroundStyle(p.text2) }
                            }
                        }
                    }
                }
                .padding(18)
            }
            .frame(maxWidth: 480, maxHeight: 620).card(p)
        }
    }
}

struct ConfirmBar: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.picode) var p
    let req: ConfirmRequest
    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading) {
                Text(req.title).font(Fonts.ui(13, .semibold))
                Text(req.detail).font(Fonts.ui(11.5)).foregroundStyle(p.muted)
            }
            Button("Yes") { model.confirm = nil; req.run() }.accessibilityIdentifier("confirm-yes")
            Button("No") { model.confirm = nil }
        }
        .padding(12).card(p).shadow(radius: 8)
    }
}
