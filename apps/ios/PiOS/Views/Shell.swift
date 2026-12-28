import PiOSCore
import SwiftUI

struct PickerStart: Identifiable {
    var path: String
    var id: String { path }
}

struct EmptyDetail: View {
    let docked: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 12) {
            ConnectionBanner()
            Text("Pick a session or start a new one.")
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .toolbar {
            if docked, !model.sidebarVisible {
                ToolbarItem(placement: .barLeading) {
                    Button { model.sidebarVisible = true } label: { Image(systemName: "sidebar.left") }
                }
            }
        }
    }
}

struct ToastView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        // The animation is out here: on the toast itself it would not cover its coming and going.
        ZStack { toast }.animation(Motion.move, value: model.toast)
    }

    @ViewBuilder
    private var toast: some View {
        if let toast = model.toast {
            Text(toast)
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .glassSurface(cornerRadius: 18)
                .padding(.top, 8)
                .padding(.horizontal)
                .transition(Motion.slide(.top))
                .onTapGesture { model.toast = nil }
                .task(id: toast) {
                    try? await Task.sleep(nanoseconds: 4_000_000_000)
                    if model.toast == toast { model.toast = nil }
                }
        }
    }
}
