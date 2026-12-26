import PiOSCore
import SwiftUI
import UIKit

@main
struct PiOSApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
                .onChange(of: scenePhase) { _, phase in model.setScenePhase(phase) }
                .onOpenURL { url in model.openPairingLink(url) }
                #if DEBUG
                // `SIMCTL_CHILD_PIOS_PAIR_LINK=<link> xcrun simctl launch ...`
                .task { await model.pairFromEnvironment(label: "simulator") }
                #endif
        }
    }

}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.isPaired {
                Workspace()
            } else {
                NavigationStack { PairingView() }
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .sheet(isPresented: $model.showPairing) {
            NavigationStack { PairingView() }
        }
        .sheet(isPresented: $model.showSettings) {
            NavigationStack { SettingsView() }
        }
        .sheet(item: Binding(
            get: { model.pickerStart.map(PickerStart.init) },
            set: { model.pickerStart = $0?.path }
        )) { start in
            NavigationStack { DirectoryPicker(start: start.path.isEmpty ? nil : start.path) }
        }
        .sheet(item: $model.sharedFile) { file in
            ShareSheet(items: [file.url]).ignoresSafeArea()
        }
        .fullScreenCover(item: $model.viewedImage) { viewed in
            ImageViewer(image: viewed.image)
        }
        .overlay(alignment: .top) { ToastView() }
    }
}

/// One list, two presentations, as in the PWA: docked beside the chat when
/// there is room, a drawer over it when there is not. The chat stays mounted
/// either way, so opening the list is never a navigation event and a
/// rotation loses neither the draft nor the scroll position.
struct Workspace: View {
    @Environment(AppModel.self) private var model
    /// Drag translation in points; positive pulls the drawer open.
    @State private var drag: CGFloat = 0

    /// The PWA's breakpoint.
    private static let dockWidth: CGFloat = 720

    var body: some View {
        GeometryReader { geo in
            if geo.size.width > Self.dockWidth {
                docked
            } else {
                narrow(width: geo.size.width)
            }
        }
    }

    private var docked: some View {
        HStack(spacing: 0) {
            if model.sidebarVisible {
                Sidebar()
                    .frame(width: 320)
                    .transition(.move(edge: .leading))
                Rectangle().fill(Theme.line).frame(width: 1).ignoresSafeArea()
            }
            detail(docked: true)
        }
        .animation(.snappy, value: model.sidebarVisible)
    }

    @ViewBuilder
    private func narrow(width: CGFloat) -> some View {
        if model.mode == .pilot {
            // No list here: the chat is what pilot is, and a session opened
            // from it lies over it.
            ZStack(alignment: .leading) {
                detail(docked: false)
                if model.overPilot, model.path.isEmpty {
                    edge.gesture(DragGesture(minimumDistance: 12).onEnded { value in
                        if value.translation.width > 80, abs(value.translation.height) < value.translation.width { model.closePilotSession() }
                    })
                }
            }
        } else if model.selection == nil {
            Sidebar()
        } else {
            let drawerWidth = min(width * 0.86, 360)
            let progress = min(max((model.drawerOpen ? 1 : 0) + drag / drawerWidth, 0), 1)
            ZStack(alignment: .leading) {
                detail(docked: false)

                // Pulled from the leading edge, as the PWA's edge swipe.
                // Below the bar, so it never covers the back button, and
                // only on the chat itself: over a pushed screen the edge
                // belongs to the system's swipe back.
                if model.path.isEmpty {
                    edge
                        .gesture(dragGesture(width: drawerWidth))
                        .allowsHitTesting(!model.drawerOpen)
                }

                // Taps outside the drawer dismiss it without reaching the chat.
                Color.black
                    .opacity(0.45 * progress)
                    .ignoresSafeArea()
                    .allowsHitTesting(progress > 0)
                    .onTapGesture { close() }

                Sidebar()
                    .frame(width: drawerWidth)
                    .background(Theme.bg.ignoresSafeArea())
                    .shadow(color: .black.opacity(0.55 * progress), radius: 40)
                    .offset(x: -drawerWidth * (1 - progress))
                    // Simultaneous, so the list still scrolls under a vertical drag.
                    .simultaneousGesture(dragGesture(width: drawerWidth))
                    .accessibilityHidden(progress == 0)
            }
            .animation(.snappy(duration: 0.22), value: model.drawerOpen)
        }
    }

    /// The strip a drag from the leading edge starts in, below the bar.
    private var edge: some View {
        Color.clear
            .frame(width: 16)
            .frame(maxHeight: .infinity)
            .padding(.top, 110)
            .contentShape(Rectangle())
    }

    private func dragGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                // Horizontal intent only: a scroll in the list is not a pull.
                guard abs(value.translation.width) > abs(value.translation.height) else { return }
                drag = value.translation.width
            }
            .onEnded { value in
                guard drag != 0 else { return }
                let predicted = (model.drawerOpen ? 1 : 0) + value.predictedEndTranslation.width / width
                model.drawerOpen = predicted > 0.5
                drag = 0
            }
    }

    private func close() {
        model.drawerOpen = false
    }

    @ViewBuilder
    private func detail(docked: Bool) -> some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            if let id = model.selection {
                ChatView(sessionId: id, docked: docked).id(id)
            } else {
                EmptyDetail(docked: docked)
            }
        }
    }
}

/// The bar's title slot: the machine, whose name opens settings, and beside
/// it the switch to pilot when the machine has one.
struct MachineBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        // Machine and link state are one subject, so one control.
        // The title slot, not a leading item: the bar shrinks its
        // title to fit, but moves an item that does not fit into an
        // overflow menu.
        HStack(spacing: 8) {
            Button { model.showSettings = true } label: {
                HStack(spacing: 8) {
                    Circle().fill(model.connection.transport.color).frame(width: 9, height: 9)
                    Text(model.activeMachine?.label ?? "PiOS")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .padding(.vertical, 5)
            }
            .glassButton()
            if model.pilot != nil {
                Spacer(minLength: 0)
                ModeSwitch()
            }
        }
        // Asks for more than any bar has, so the bar gives it all
        // the room it has and the button sits at the leading edge.
        .frame(idealWidth: 2000, maxWidth: .infinity, alignment: .leading)
    }
}
