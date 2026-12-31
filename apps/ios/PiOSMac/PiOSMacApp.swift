import PiOSCore
import SwiftUI

@main
struct PiOSMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()

    var body: some Scene {
        // One window: the selection, the outbox and the socket are the app's.
        Window("PiOS", id: mainWindow) {
            MacRoot()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .frame(minWidth: 680, minHeight: 440)
                .onAppear { delegate.start(model) }
                .onOpenURL { model.openPairingLink($0) }
                #if DEBUG
                .task { await model.pairFromEnvironment(label: "mac test") }
                #endif
        }
        .defaultSize(width: 1120, height: 760)
        .commands { SessionCommands(model: model) }

        Settings {
            SettingsView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .frame(width: 520, height: 640)
        }
    }
}

let mainWindow = "main"

struct MacRoot: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        @Bindable var model = model
        Group {
            if model.isPaired {
                MacWorkspace()
            } else {
                NavigationStack { PairingView() }
            }
        }
        .background(Theme.bg)
        .sheet(isPresented: $model.showPairing) {
            NavigationStack { PairingView() }.sheetSize(width: 480, height: 520)
        }
        .sheet(item: Binding(
            get: { model.pickerStart.map(PickerStart.init) },
            set: { model.pickerStart = $0?.path }
        )) { start in
            NavigationStack { DirectoryPicker(start: start.path.isEmpty ? nil : start.path) }
                .sheetSize(width: 520, height: 540)
        }
        .sheet(isPresented: $model.showNewProject) {
            NavigationStack { NewProjectView() }.sheetSize(width: 440, height: 360)
        }
        .sheet(item: $model.viewedImage) { viewed in
            ImageViewer(image: viewed.image).sheetSize(width: 960, height: 680)
        }
        .sheet(item: $model.openArtifact) { open in
            ArtifactViewer(open: open).sheetSize(width: 960, height: 680)
        }
        // Shared views ask for settings and exports through the model, as
        // they do on iOS; here one is a window and the other a save panel.
        .onChange(of: model.showSettings) { _, show in
            guard show else { return }
            model.showSettings = false
            openSettings()
        }
        .onChange(of: model.sharedFile?.id) { _, _ in
            guard let file = model.sharedFile else { return }
            model.sharedFile = nil
            Task { if let failure = await saveCopy(of: file.url) { model.toast = failure } }
        }
        .overlay(alignment: .top) { ToastView() }
    }
}

/// The session list beside the open chat, whose screens push over it.
struct MacWorkspace: View {
    var body: some View {
        NavigationSplitView {
            Sidebar(docked: true).navigationSplitViewColumnWidth(min: 230, ideal: 290, max: 420)
        } detail: {
            ChatStack(docked: true)
        }
    }
}

extension View {
    /// What every list in the sidebar sits in: the switch to pilot above it,
    /// when the machine has one, and the machine below.
    func sidebarFrame() -> some View { modifier(SidebarFrame()) }
}

private struct SidebarFrame: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            .listStyle(.sidebar)
            .safeAreaInset(edge: .top, spacing: 0) {
                if model.pilot != nil { ModeSwitch(wide: true).padding(.horizontal, 12).padding(.vertical, 6) }
            }
            .sidebarFooter {
                VStack(spacing: 0) {
                    if model.mode == .pilot { PilotTabBar() }
                    MachineFooter()
                }
            }
    }
}

private extension View {
    /// Under the list, whose rows must not show through it as they scroll by.
    @ViewBuilder
    func sidebarFooter(@ViewBuilder _ footer: () -> some View) -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            safeAreaBar(edge: .bottom, spacing: 0, content: footer).scrollEdgeEffectStyle(.hard, for: .bottom)
        } else {
            safeAreaInset(edge: .bottom, spacing: 0) { footer().background(.bar) }
        }
        #else
        safeAreaInset(edge: .bottom, spacing: 0) { footer().background(.bar) }
        #endif
    }
}

/// Machine and link state are one subject, so one control, at the foot of
/// the list as in Mail.
struct MachineFooter: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            ForEach(model.machines.machines) { machine in
                Button { model.activate(machine) } label: {
                    if machine.id == model.activeMachine?.id {
                        Label(machine.label, systemImage: "checkmark")
                    } else {
                        Text(machine.label)
                    }
                }
            }
            Divider()
            Button("Pair Another Machine...") { model.showPairing = true }
            Button("Reconnect Now") { model.client.supervisor.wake("manual") }
            Button("Settings...") { model.showSettings = true }
        } label: {
            HStack(spacing: 8) {
                Circle().fill(model.connection.transport.color).frame(width: 8, height: 8)
                Text(model.activeMachine?.label ?? "PiOS")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .plainMenu()
        .accessibilityIdentifier("machine")
    }
}
