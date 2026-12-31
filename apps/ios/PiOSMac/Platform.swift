import AppKit
import ImageIO
import PiOSCore
import SwiftUI
import UniformTypeIdentifiers

// What the shared views ask of the platform. The iOS target has a file of
// the same name with the same declarations over UIKit.

typealias PlatformImage = NSImage
typealias PlatformColor = NSColor
typealias PlatformFont = NSFont
typealias PlatformScrollView = NSScrollView

let holdVerb = "Click and hold"
let deviceNoun = "Mac"
let dockBottomPadding: CGFloat = 14
let clientPlatform = "macos"
/// Not `pios`: the Electron app keeps its data in `PiOS`, the same folder on
/// a case-insensitive disk.
let storageName = "dev.pios.mac"
let saveImageLabel = "Save Image..."
let shareFileLabel = "Save a Copy..."
let saveFileLabel = "Save a Copy..."

@MainActor
var deviceName: String { Host.current().localizedName ?? "Mac" }

@MainActor
enum Clipboard {
    static var string: String? { NSPasteboard.general.string(forType: .string) }
    static var hasImages: Bool { !images(on: .general).isEmpty }
    static var images: [Data] { images(on: .general) }

    static func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    static func copy(_ image: NSImage) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([image])
    }

    /// Image files first: Finder puts a file's icon beside its address, and
    /// the icon is not what was copied.
    static func images(on pasteboard: NSPasteboard) -> [Data] {
        let files = imageFiles(on: pasteboard)
        if !files.isEmpty { return files.compactMap { try? Data(contentsOf: $0) } }
        guard !hasFiles(on: pasteboard) else { return [] }
        return [.png, .tiff].lazy.compactMap { pasteboard.data(forType: $0) }.first.map { [$0] } ?? []
    }

    static func imageFiles(on pasteboard: NSPasteboard) -> [URL] {
        pasteboard.readObjects(forClasses: [NSURL.self], options: [
            .urlReadingFileURLsOnly: true, .urlReadingContentsConformToTypes: [UTType.image.identifier],
        ]) as? [URL] ?? []
    }

    /// Everything copied, when all of it is files. A folder is not one, and
    /// falls back to its path as text.
    static func files(on pasteboard: NSPasteboard) -> [URL] {
        let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        return urls.allSatisfy { (try? $0.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true } ? urls : []
    }

    private static func hasFiles(on pasteboard: NSPasteboard) -> Bool {
        pasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
    }
}

extension Image {
    init(platformImage: NSImage) { self.init(nsImage: platformImage) }
}

extension NSFont {
    func adding(bold: Bool, italic: Bool) -> NSFont {
        var traits = fontDescriptor.symbolicTraits
        if bold { traits.insert(.bold) }
        if italic { traits.insert(.italic) }
        return NSFont(descriptor: fontDescriptor.withSymbolicTraits(traits), size: pointSize) ?? self
    }
}

extension NSScrollView {
    func shiftContent(by dy: CGFloat) {
        var origin = contentView.bounds.origin
        origin.y += dy
        contentView.setBoundsOrigin(origin)
        reflectScrolledClipView(contentView)
    }
}

@MainActor
var reducesMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

func currentGraphicsContext() -> CGContext? { NSGraphicsContext.current?.cgContext }

/// There is no keyboard to put away, and the focus belongs to the user.
@MainActor
func resignKeyboard() {}

extension ToolbarItemPlacement {
    static var barLeading: Self { .navigation }
    static var barTrailing: Self { .primaryAction }
}

extension SearchFieldPlacement {
    static var sessionList: Self { .sidebar }
    static var listDrawer: Self { .automatic }
}

extension View {
    func hidesStatusBar(_ hidden: Bool) -> some View { self }
    func inlineTitle() -> some View { self }
    func hidesTabBar(_ hides: Bool) -> some View { self }
    func verbatimInput() -> some View { autocorrectionDisabled() }
    func urlKeyboard() -> some View { self }

    /// A whole row that acts, without the bezel a Mac gives a plain button.
    func rowButton() -> some View { buttonStyle(RowButtonStyle()) }
    func iconButton() -> some View { buttonStyle(.plain) }
    func sectionButton() -> some View { buttonStyle(.borderless) }
    /// A menu drawn as its label alone.
    func plainMenu() -> some View {
        menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
    }

    /// A right click for what is a swipe on a phone.
    func pointerMenu<Items: View>(@ViewBuilder _ items: () -> Items) -> some View {
        let menu = items()
        return contextMenu { menu }
    }

    /// Scroll content at least as tall as the visible area, resting at its
    /// bottom. A bottom scroll anchor alone fills the gap above short content
    /// with top inset, and the toolbar's hover effect covers all of that.
    func fillsScrollView() -> some View {
        ZStack(alignment: .bottom) {
            Color.clear.containerRelativeFrame(.vertical)
            // At its own height: a ZStack offers its children a fixed one,
            // which a stack shares out between its rows by cutting text short.
            fixedSize(horizontal: false, vertical: true)
        }
    }

    func sheetSize(width: CGFloat, height: CGFloat) -> some View { frame(width: width, height: height) }
}

private struct RowButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 3)
            .contentShape(Rectangle())
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(hovering || configuration.isPressed ? Theme.hover : .clear)
                    .padding(.horizontal, -6)
            )
            .onHover { hovering = $0 }
    }
}

// MARK: Saving

struct ShareFileButton: View {
    let file: URL
    var onFailure: (String) -> Void = { _ in }

    var body: some View {
        Button { Task { if let failure = await saveCopy(of: file) { onFailure(failure) } } } label: {
            Image(systemName: "square.and.arrow.down")
        }
        .buttonStyle(.plain)
        .accessibilityLabel(saveFileLabel)
        .help(saveFileLabel)
    }
}

/// Asks where a file fetched from the machine goes. Returns what went wrong.
@MainActor
func saveCopy(of file: URL) async -> String? {
    guard let target = await askWhereToSave(name: file.lastPathComponent) else { return nil }
    do {
        try Data(contentsOf: file).write(to: target, options: .atomic)
        return nil
    } catch {
        return "Could not save: \(error.localizedDescription)"
    }
}

/// Nil when the user backed out.
@MainActor
func saveImage(_ image: NSImage) async -> String? {
    guard let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
        return "This image cannot be saved."
    }
    guard let target = await askWhereToSave(name: "Image.png") else { return nil }
    do {
        try png.write(to: target, options: .atomic)
        return "Saved \(target.lastPathComponent)"
    } catch {
        return "Could not save: \(error.localizedDescription)"
    }
}

@MainActor
private func askWhereToSave(name: String) async -> URL? {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = name
    panel.canCreateDirectories = true
    // Over a sheet, a sheet of its own would wait behind it.
    return await panel.begin() == .OK ? panel.url : nil
}

/// A file from the open panel, whose access has to be claimed to read it.
func readImportedFile(_ url: URL) -> Data? {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    return try? Data(contentsOf: url)
}

/// Downscales a picked image before it is inlined into the outbox, as on iOS.
func encodeForPrompt(_ data: Data, maxDimension: CGFloat = 1568) -> ImageContent? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let scaled = CGImageSourceCreateThumbnailAtIndex(source, 0, [
              kCGImageSourceCreateThumbnailFromImageAlways: true,
              // Turns a photo the way its orientation tag says.
              kCGImageSourceCreateThumbnailWithTransform: true,
              kCGImageSourceThumbnailMaxPixelSize: maxDimension,
          ] as CFDictionary)
    else { return nil }
    let output = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, scaled, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return ImageContent(
        data: (output as Data).base64EncodedString(), mimeType: "image/jpeg",
        width: Double(scaled.width), height: Double(scaled.height)
    )
}
