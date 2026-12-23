import SwiftUI
import UIKit

/// The iPhone and iPad app is driven by touch alone: no key binds, no vim.
@main
struct PicodeApp: App {
    @StateObject private var model = AppModel()
    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
        }
    }
}

enum Clipboard {
    static func copy(_ s: String) { UIPasteboard.general.string = s }
}
