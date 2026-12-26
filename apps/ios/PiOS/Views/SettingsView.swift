import PiOSCore
import SwiftUI

private let fontSizes: [Double] = [8, 10, 12, 14, 16, 18]

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage("pios.showThinking") private var showThinking = true
    @AppStorage("pios.expandTools") private var expandTools = false
    @AppStorage("pios.steeringMode") private var steeringMode = StreamingBehavior.steer.rawValue
    @AppStorage("pios.directorySort") private var directorySort = "recent"
    @AppStorage("pios.editorFontSize") private var editorFontSize = 12.0
    @AppStorage("pios.terminalFontSize") private var terminalFontSize = 12.0
    @State private var confirmForget: Machine? = nil
    @State private var pairing = false

    #if os(macOS)
    private let notificationNote = "This Mac notifies you when a session finishes, fails or asks you something, while PiOS runs. Closing the window keeps it running."
    #else
    private let notificationNote = "Notifications come from the web app's push, so keep the web app on your home screen."
    #endif

    var body: some View {
        Form {
            Section("Machine") {
                ForEach(model.machines.machines) { machine in
                    Button {
                        model.activate(machine)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(machine.label).foregroundStyle(Theme.text)
                                Text(machine.url.absoluteString).font(.system(size: 12)).foregroundStyle(Theme.muted)
                            }
                            Spacer()
                            if machine.id == model.activeMachine?.id { Image(systemName: "checkmark").foregroundStyle(Theme.ok) }
                        }
                    }
                    .rowButton()
                    .swipeActions { Button("Forget", role: .destructive) { confirmForget = machine } }
                    .pointerMenu { Button("Forget", role: .destructive) { confirmForget = machine } }
                }
                Button { pairing = true } label: { Label("Pair another machine", systemImage: "plus") }
            }
            .listRowBackground(Theme.panel)

            StartInSection()

            StatusLineSection()

            Section("Transcript") {
                Toggle("Show thinking", isOn: $showThinking)
                Toggle("Expand finished tool calls", isOn: $expandTools)
            }
            .listRowBackground(Theme.panel)

            Section {
                Picker("While the agent works", selection: $steeringMode) {
                    Text("Steer").tag(StreamingBehavior.steer.rawValue)
                    Text("Follow up").tag(StreamingBehavior.followUp.rawValue)
                }
            } header: {
                Text("Delivery")
            } footer: {
                Text("What Send does mid-turn. \(holdVerb) Send to pick the other for one message.")
            }
            .listRowBackground(Theme.panel)

            Section("Directories") {
                Picker("Sort order", selection: $directorySort) {
                    Text("Recent work first").tag("recent")
                    Text("Alphabetical").tag("alphabetical")
                }
            }
            .listRowBackground(Theme.panel)

            Section("Files and terminal") {
                Picker("Editor font size", selection: $editorFontSize) {
                    ForEach(fontSizes, id: \.self) { Text("\(Int($0)) pt").tag($0) }
                }
                Picker("Terminal font size", selection: $terminalFontSize) {
                    ForEach(fontSizes, id: \.self) { Text("\(Int($0)) pt").tag($0) }
                }
            }
            .listRowBackground(Theme.panel)

            UsageSection()

            Section {
                Text(notificationNote)
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.muted)
            } header: {
                Text("Notifications")
            }
            .listRowBackground(Theme.panel)

            // Diagnostics, one row deep: the banner over the chat already says
            // when the link is down, so these are for when something is odd.
            Section {
                #if os(iOS)
                NavigationLink {
                    ConnectionDetails()
                } label: {
                    LabeledContent("Connection", value: model.connection.transport.rawValue)
                }
                #else
                DisclosureGroup {
                    ConnectionRows()
                } label: {
                    LabeledContent("Connection", value: model.connection.transport.rawValue)
                }
                #endif
            }
            .listRowBackground(Theme.panel)
        }
        .themedList()
        .navigationTitle("Settings")
        .inlineTitle()
        #if os(iOS)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        #endif
        #if os(iOS)
        // Pushed inside the Settings sheet: a sheet on a sheet stacks a
        // second layer to dismiss, and pairing's QR scanner would add a third.
        .navigationDestination(isPresented: $pairing) { PairingView(pushed: true) }
        #else
        // The Mac's Settings window is not modal, so this is the only sheet.
        .sheet(isPresented: $pairing) { NavigationStack { PairingView() }.sheetSize(width: 480, height: 520) }
        #endif
        .confirmationDialog(
            "Forget \(confirmForget?.label ?? "")?",
            isPresented: Binding(get: { confirmForget != nil }, set: { if !$0 { confirmForget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Forget", role: .destructive) {
                if let machine = confirmForget { model.forget(machine) }
            }
        } message: {
            Text("The token is removed from this \(deviceNoun). Run `pios-server revoke` on the machine to cut it off there too.")
        }
    }
}

/// Link state, versions and the outbox, for when something is odd.
struct ConnectionRows: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        LabeledContent("Status", value: model.connection.transport.rawValue)
        LabeledContent("Sync", value: model.connection.sync.rawValue)
        if let reason = model.connection.reason { LabeledContent("Last reason", value: reason) }
        LabeledContent("Outbox", value: "\(model.outbox.count) pending")
        if let version = model.connection.serverVersion { LabeledContent("Daemon", value: version) }
        if let version = model.connection.piVersion { LabeledContent("pi", value: version) }
        LabeledContent("App", value: AppModel.clientVersion)
        LabeledContent("Wire protocol", value: "v\(wireVersion)")
        Button("Reconnect now") { model.client.supervisor.wake("manual") }
    }
}

#if os(iOS)
/// The Connection row's page in Settings.
struct ConnectionDetails: View {
    var body: some View {
        Form {
            Section { ConnectionRows() }
                .listRowBackground(Theme.panel)
        }
        .themedList()
        .navigationTitle("Connection")
        .inlineTitle()
    }
}
#endif

/// How new sessions start, kept on the machine so every device paired with
/// it starts the same way. Saved as soon as it is picked; the new-session
/// picker still overrides either for one session.
struct StartInSection: View {
    @Environment(AppModel.self) private var model
    @State private var mode: SessionMode? = nil
    @State private var trust: Bool? = nil
    @State private var error: String? = nil

    var body: some View {
        Section {
            if let mode {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Start in")
                    ModeRow(selection: Binding(get: { mode }, set: { save($0) }))
                }
                .padding(.vertical, 4)
                Toggle("Trust new sessions", isOn: Binding(get: { trust ?? false }, set: { saveTrust($0) }))
                    .disabled(trust == nil)
            } else if let error {
                Text(error).foregroundStyle(Theme.muted)
            } else {
                // The rows they will become, greyed, so nothing moves when the
                // machine answers.
                Group {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Start in")
                        ModeRow(selection: .constant(.fallback))
                    }
                    .padding(.vertical, 4)
                    Toggle("Trust new sessions", isOn: .constant(false))
                }
                .redacted(reason: .placeholder)
                .disabled(true)
            }
        } header: {
            Text("New sessions")
        } footer: {
            if let mode {
                Text("\(mode.blurb) Trusted projects load their own extensions, settings and packages.\(error.map { " \($0)" } ?? "")")
            }
        }
        .listRowBackground(Theme.panel)
        .task {
            guard let api = model.api else { return }
            do {
                let settings = try await api.daemonSettings()
                mode = settings.defaultMode
                trust = settings.trustsNewSessions
            } catch {
                self.error = "Could not reach the machine."
            }
        }
    }

    private func save(_ next: SessionMode) {
        guard let api = model.api, let before = mode else { return }
        mode = next
        error = nil
        Task {
            do {
                mode = try await api.saveDaemonSettings(defaultMode: next).defaultMode
            } catch {
                mode = before
                self.error = "Could not save. The machine kept the old mode."
            }
        }
    }

    private func saveTrust(_ next: Bool) {
        guard let api = model.api, let before = trust else { return }
        trust = next
        error = nil
        Task {
            do {
                trust = try await api.saveDaemonSettings(trustNewSessions: next).trustNewSessions ?? next
            } catch {
                trust = before
                self.error = "Could not save. The machine kept the old setting."
            }
        }
    }
}

/// What the status pill over the composer shows, for every device on this machine.
struct StatusLineSection: View {
    @Environment(AppModel.self) private var model
    @State private var failed = false

    var body: some View {
        Section {
            ForEach(StatusLineItem.allCases, id: \.self) { item in
                Toggle(item.label, isOn: Binding(
                    get: { model.statusLineItems.contains(item) },
                    set: { on in
                        let next = on ? model.statusLineItems + [item] : model.statusLineItems.filter { $0 != item }
                        Task {
                            do { try await model.saveStatusLine(next); failed = false } catch { failed = true }
                        }
                    }
                ))
            }
        } header: {
            Text("Status line")
        } footer: {
            if failed { Text("Could not save. Try again.").foregroundStyle(Theme.error) }
        }
        .listRowBackground(Theme.panel)
        .task { await model.loadStatusLine() }
    }
}

/// Plan usage for pi's Anthropic login on the machine, as the PWA shows it.
struct UsageSection: View {
    @Environment(AppModel.self) private var model
    @State private var report: UsageReport? = nil
    @State private var state = "loading"

    var body: some View {
        Section("Claude usage") {
            switch state {
            case "loading":
                // Two windows, the usual shape, greyed: the section keeps its
                // height when the numbers arrive.
                ForEach(["Current session", "This week"], id: \.self) { label in
                    windowRow(label: label, percent: 0, resets: "Resets later")
                }
                .redacted(reason: .placeholder)
            case "error":
                Text("Usage is unavailable right now.").foregroundStyle(Theme.muted)
            default:
                if let report {
                    ForEach(report.windows) { window in
                        windowRow(
                            label: window.label,
                            percent: window.percent,
                            resets: window.resetsAt.flatMap({ resetsIn($0) })
                        )
                    }
                    if let spend = report.spend {
                        Text("Extra usage: \(format(spend))").font(.system(size: 13)).foregroundStyle(Theme.muted)
                    }
                } else {
                    Text("No usage data on this machine.").foregroundStyle(Theme.muted)
                }
            }
        }
        .listRowBackground(Theme.panel)
        .task {
            guard let api = model.api else { return }
            do {
                report = try await api.usage()
                state = "ready"
            } catch {
                state = "error"
            }
        }
    }

    private func windowRow(label: String, percent: Double, resets: String?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(label)
                Spacer()
                Text("\(Int(percent.rounded()))%").monospacedDigit().foregroundStyle(Theme.muted)
            }
            .font(.system(size: 14))
            ProgressView(value: min(max(percent, 0), 100), total: 100).tint(Theme.accent)
            if let resets {
                Text(resets).font(.system(size: 12)).foregroundStyle(Theme.muted)
            }
        }
    }

    private func format(_ spend: UsageReport.Spend) -> String {
        let scale = pow(10, Double(spend.exponent))
        let style = FloatingPointFormatStyle<Double>.Currency(code: spend.currency)
        let used = (spend.used / scale).formatted(style)
        guard let limit = spend.limit else { return "\(used) used" }
        return "\(used) of \((limit / scale).formatted(style))"
    }
}
