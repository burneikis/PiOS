import Photos
import PiOSCore
import SwiftUI
import UIKit

// What the shared views ask of the platform. The Mac target has a file of
// the same name with the same declarations over AppKit.

typealias PlatformImage = UIImage
typealias PlatformColor = UIColor
typealias PlatformFont = UIFont
typealias PlatformScrollView = UIScrollView

let holdVerb = "Long-press"
let deviceNoun = "phone"
/// Under the composer: the home indicator already leaves room here.
let dockBottomPadding: CGFloat = 4
let clientPlatform = "ios"
/// The folder under Application Support.
let storageName = "pios"

@MainActor
var deviceName: String { UIDevice.current.name }

@MainActor
enum Clipboard {
    static var string: String? { UIPasteboard.general.string }
    static var hasImages: Bool { UIPasteboard.general.hasImages }
    static var images: [Data] { (UIPasteboard.general.images ?? []).compactMap { $0.pngData() } }

    static func copy(_ text: String) { UIPasteboard.general.string = text }
    static func copy(_ image: UIImage) { UIPasteboard.general.image = image }
}

extension Image {
    init(platformImage: UIImage) { self.init(uiImage: platformImage) }
}

extension UIFont {
    func adding(bold: Bool, italic: Bool) -> UIFont {
        var traits = fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        return fontDescriptor.withSymbolicTraits(traits).map { UIFont(descriptor: $0, size: pointSize) } ?? self
    }
}

extension UIScrollView {
    func shiftContent(by dy: CGFloat) { contentOffset.y += dy }
}

@MainActor
var reducesMotion: Bool { UIAccessibility.isReduceMotionEnabled }

func currentGraphicsContext() -> CGContext? { UIGraphicsGetCurrentContext() }

@MainActor
func resignKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

extension ToolbarItemPlacement {
    static var barLeading: Self { .topBarLeading }
    static var barTrailing: Self { .topBarTrailing }
}

extension SearchFieldPlacement {
    static var sessionList: Self { .navigationBarDrawer(displayMode: .always) }
    static var listDrawer: Self { .navigationBarDrawer(displayMode: .automatic) }
}

extension View {
    func hidesStatusBar(_ hidden: Bool) -> some View { statusBarHidden(hidden) }
    func inlineTitle() -> some View { navigationBarTitleDisplayMode(.inline) }
    func hidesTabBar(_ hides: Bool) -> some View { toolbar(hides ? .hidden : .automatic, for: .tabBar) }

    /// Names, paths and addresses: typed exactly as they are.
    func verbatimInput() -> some View { textInputAutocapitalization(.never).autocorrectionDisabled() }
    func urlKeyboard() -> some View { keyboardType(.URL) }

    // A Mac draws a bezel round a plain button and needs its sheets sized;
    // here the defaults are already right.
    func rowButton() -> some View { self }
    func iconButton() -> some View { self }
    func plainMenu() -> some View { self }
    func sectionButton() -> some View { self }
    /// A menu for what a swipe does here, which a mouse cannot find.
    func pointerMenu<Items: View>(@ViewBuilder _ items: () -> Items) -> some View { self }
    func fillsScrollView() -> some View { self }
    func sheetSize(width: CGFloat, height: CGFloat) -> some View { self }
}

/// Hands a file on from a screen that covers the app, which a sheet of the
/// app's own could not be shown over.
struct ShareFileButton: View {
    let file: URL
    var onFailure: (String) -> Void = { _ in }

    var body: some View {
        ShareLink(item: file) { Image(systemName: "square.and.arrow.up") }.accessibilityLabel("Share")
    }
}

let saveImageLabel = "Save to Photos"
let shareFileLabel = "Share file"
let saveFileLabel = "Save to Device"

/// Adds to the library only, so the prompt asks for the narrowest access.
func saveImage(_ image: UIImage) async -> String {
    let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
    guard status == .authorized || status == .limited else {
        return "Allow PiOS to add photos in Settings to save images."
    }
    do {
        try await PHPhotoLibrary.shared().performChanges {
            PHAssetChangeRequest.creationRequestForAsset(from: image)
        }
        return "Saved to Photos"
    } catch {
        return "Could not save: \(error.localizedDescription)"
    }
}

/// Downscales a picked photo before it is inlined into the outbox: a
/// 12-megapixel original is slow over a relay and no better for a model.
func encodeForPrompt(_ data: Data, maxDimension: CGFloat = 1568) -> ImageContent? {
    guard let image = UIImage(data: data) else { return nil }
    let size = image.size
    let scale = min(1, maxDimension / max(size.width, size.height))
    let target = CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in
        image.draw(in: CGRect(origin: .zero, size: target))
    }
    guard let jpeg = resized.jpegData(compressionQuality: 0.85) else { return nil }
    return ImageContent(
        data: jpeg.base64EncodedString(), mimeType: "image/jpeg", width: Double(target.width), height: Double(target.height)
    )
}
