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
        .sheet(isPresented: $model.showNewProject) {
            NavigationStack { NewProjectView() }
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
                Sidebar(docked: true)
                    .frame(width: 320)
                    .transition(.move(edge: .leading))
                Rectangle().fill(Theme.line).frame(width: 1).ignoresSafeArea()
            }
            ChatStack(docked: true)
        }
        .animation(.snappy, value: model.sidebarVisible)
    }

    @ViewBuilder
    private func narrow(width: CGFloat) -> some View {
        if model.mode == .sessions, model.selection == nil {
            Sidebar()
        } else {
            let drawerWidth = min(width * 0.86, 360)
            let progress = min(max((model.drawerOpen ? 1 : 0) + drag / drawerWidth, 0), 1)
            ZStack(alignment: .leading) {
                ChatStack(docked: false)

                // Pulled from the leading edge, as the PWA's edge swipe.
                // Below the bar, so it never covers the back button, and
                // only on the chat itself: over a pushed screen the edge
                // belongs to the system's swipe back.
                if model.stack.isEmpty, model.selection != nil {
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
}

/// Pilot's tabs along the foot of a phone, each with a stack of its own.
struct PilotTabView<Tab: View>: View {
    let tab: (PilotTab) -> Tab
    @Environment(AppModel.self) private var model
    static var variant: String { ProcessInfo.processInfo.environment["PIOS_VARIANT"] ?? "none" }

    private func choose(_ next: PilotTab) {
        let before = model.pilotTab
        guard next != before, !model.stack.isEmpty else { return model.show(tab: next) }
        switch Self.variant {
        case "pop":
            var still = Transaction(); still.disablesAnimations = true
            withTransaction(still) { model.show(tab: before) }
            DispatchQueue.main.async { model.show(tab: next) }
        case "id":
            model.show(tab: next)
            model.fresh[before, default: 0] += 1
        case "idlate":
            model.show(tab: next)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { model.fresh[before, default: 0] += 1 }
        default:
            model.show(tab: next)
        }
    }

    var body: some View {
        TabView(selection: Binding(get: { model.pilotTab }, set: { choose($0) })) {
            tab(.chat)
                .tabItem { Label("Chat", systemImage: "bubble.left") }
                // Blank, so it reads as the dot the switch has.
                .badge(model.pilotHasNews ? Text(" ") : nil)
                .tag(PilotTab.chat)
            if model.projects != nil {
                tab(.projects)
                    .tabItem { Label("Projects", systemImage: "folder") }
                    .badge(model.projectsHaveNews ? Text(" ") : nil)
                    .tag(PilotTab.projects)
            }
            tab(.tasks)
                .tabItem { Label("Tasks", systemImage: "checklist") }
                .badge(model.tasks.needsYou.count)
                .tag(PilotTab.tasks)
            tab(.todos)
                .tabItem { Label("Todos", systemImage: "checkmark.square") }
                .tag(PilotTab.todos)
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
        MachineBarLayout(spacing: 8) {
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
                ModeSwitch()
            }
        }
        // Asks for more than any bar has, so the bar gives it all
        // the room it has and the button sits at the leading edge.
        .frame(idealWidth: ProcessInfo.processInfo.environment["PIOS_VARIANT"] == "width" ? 370 : 2000, maxWidth: .infinity, alignment: .leading)
    }
}

/// The machine's button at the leading edge and the switch at the trailing
/// one, as tall as the button: a segmented control in a bar is taller than a
/// glass button if left to itself. Taking the button's measured height keeps the
/// two equal whatever the system makes of either.
private struct MachineBarLayout: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = measure(width: proposal.width, subviews)
        let ideal = sizes.map(\.width).reduce(0, +) + spacing * CGFloat(max(sizes.count - 1, 0))
        return CGSize(width: proposal.width ?? ideal, height: sizes.first?.height ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = measure(width: bounds.width, subviews)
        for (index, (subview, size)) in zip(subviews, sizes).enumerated() {
            subview.place(
                at: CGPoint(x: index == 0 ? bounds.minX : bounds.maxX, y: bounds.midY),
                anchor: index == 0 ? .leading : .trailing,
                proposal: ProposedViewSize(size)
            )
        }
    }

    /// The switch keeps its width; the button's name gives way.
    private func measure(width: CGFloat?, _ subviews: Subviews) -> [CGSize] {
        guard let button = subviews.first else { return [] }
        guard subviews.count > 1 else { return [button.sizeThatFits(ProposedViewSize(width: width, height: nil))] }
        let height = button.sizeThatFits(.unspecified).height
        let mode = subviews[1].sizeThatFits(ProposedViewSize(width: nil, height: height))
        let room = width.map { max($0 - mode.width - spacing, 0) }
        return [button.sizeThatFits(ProposedViewSize(width: room, height: nil)), CGSize(width: mode.width, height: height)]
    }
}
