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
        if let toast = model.toast {
            Text(toast)
                .font(.system(size: 13))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .glassSurface(cornerRadius: 18)
                .padding(.top, 8)
                .padding(.horizontal)
                .transition(.move(edge: .top).combined(with: .opacity))
                .onTapGesture { model.toast = nil }
                .task(id: toast) {
                    try? await Task.sleep(nanoseconds: 4_000_000_000)
                    if model.toast == toast { withAnimation { model.toast = nil } }
                }
        }
    }
}
