import PiOSCore
import SwiftUI

/// Decoded images by ref or by a hash of their inline data. Refs are content
/// addressed on the daemon, so a hit never goes stale.
@MainActor
final class ImageCache {
    static let shared = ImageCache()
    private let cache = NSCache<NSString, PlatformImage>()

    init() {
        cache.totalCostLimit = 64 * 1024 * 1024
    }

    func image(_ key: String) -> PlatformImage? { cache.object(forKey: key as NSString) }

    private var sizes: [String: CGSize] = [:]

    /// Read once per image: a JPEG's header can be far into its base64.
    func pixelSize(of image: ImageContent, key: String) -> CGSize? {
        if let size = sizes[key] { return size }
        guard let size = image.pixelSize else { return nil }
        let cg = CGSize(width: size.width, height: size.height)
        sizes[key] = cg
        return cg
    }

    func store(_ image: PlatformImage, key: String, bytes: Int) {
        cache.setObject(image, forKey: key as NSString, cost: bytes)
    }
}

/// An image block: inline base64, or a ref fetched from the daemon with the
/// device token. Space is reserved at the image's own size when it is known,
/// and a decoded image is drawn at once, so a row that scrolls back into
/// view is not laid out twice.
struct ImageContentView: View {
    let image: ImageContent
    var maxHeight: CGFloat = 320
    @Environment(AppModel.self) private var model
    @State private var loaded: PlatformImage?
    @State private var failed = false

    init(image: ImageContent, maxHeight: CGFloat = 320) {
        self.image = image
        self.maxHeight = maxHeight
        _loaded = State(initialValue: ImageCache.shared.image(Self.key(image)))
    }

    private var key: String { Self.key(image) }

    private static func key(_ image: ImageContent) -> String {
        image.ref ?? "inline:\(image.data.count):\(image.data.prefix(64))"
    }

    var body: some View {
        Group {
            if let loaded {
                Image(platformImage: loaded)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: maxHeight)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .onTapGesture { model.viewedImage = ViewedImage(image: loaded) }
                    .contextMenu {
                        Button {
                            Task { model.toast = await saveImage(loaded) }
                        } label: { Label(saveImageLabel, systemImage: "square.and.arrow.down") }
                        Button {
                            Clipboard.copy(loaded)
                            model.toast = "Copied image"
                        } label: { Label("Copy", systemImage: "doc.on.doc") }
                        ShareLink(item: Image(platformImage: loaded), preview: SharePreview("Image", image: Image(platformImage: loaded))) {
                            Label("Share", systemImage: "square.and.arrow.up")
                        }
                    }
            } else if failed {
                Label("Image unavailable", systemImage: "photo.badge.exclamationmark")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            } else if let size = ImageCache.shared.pixelSize(of: image, key: key) {
                // The box the image will take, so it lands without moving
                // anything.
                placeholder
                    .aspectRatio(size.width / size.height, contentMode: .fit)
                    .frame(maxHeight: maxHeight)
            } else {
                placeholder
                    .aspectRatio(4 / 3, contentMode: .fit)
                    .frame(maxHeight: min(maxHeight, 160))
            }
        }
        .animation(Motion.fade, value: loaded != nil)
        .task(id: key) { await load() }
    }

    private var placeholder: some View {
        RoundedRectangle(cornerRadius: 12)
            .fill(Theme.hover)
            .overlay(ProgressView())
    }

    private func load() async {
        if loaded != nil { return }
        if let cached = ImageCache.shared.image(key) {
            loaded = cached
            return
        }
        var data: Data?
        if !image.data.isEmpty {
            data = Data(base64Encoded: image.data, options: .ignoreUnknownCharacters)
        } else if let ref = image.ref, let api = model.api {
            data = try? await api.image(ref: ref)
        }
        guard let data, let decoded = PlatformImage(data: data) else {
            failed = true
            return
        }
        ImageCache.shared.store(decoded, key: key, bytes: data.count)
        loaded = decoded
    }
}

/// An image open full screen. Held by the app model and presented from the
/// root, not from the transcript row: a rotation can rebuild the chat's
/// layout, and a cover owned by a row would close with it.
struct ViewedImage: Identifiable {
    let id = UUID()
    let image: PlatformImage
}

struct ImageViewer: View {
    let image: PlatformImage
    @Environment(\.dismiss) private var dismiss
    @State private var chrome = true
    @State private var note: String?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            ZoomableImage(image: image) {
                withAnimation(Motion.fade) { chrome.toggle() }
            }
            .ignoresSafeArea()
            if chrome { controls.transition(.opacity) }
        }
        .hidesStatusBar(!chrome)
        .task(id: note) {
            guard note != nil else { return }
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            withAnimation(Motion.fade) { note = nil }
        }
    }

    private var controls: some View {
        VStack {
            HStack {
                Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .accessibilityLabel("Close")
            }
            Spacer()
            if let note {
                Text(note)
                    .font(.system(size: 13))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(Capsule().fill(.black.opacity(0.6)))
            }
            HStack(spacing: 12) {
                ShareLink(item: Image(platformImage: image), preview: SharePreview("Image", image: Image(platformImage: image))) {
                    Image(systemName: "square.and.arrow.up")
                }
                .accessibilityLabel("Share")
                Spacer()
                Button {
                    Task {
                        let result = await saveImage(image)
                        withAnimation(Motion.fade) { note = result }
                    }
                } label: { Image(systemName: "square.and.arrow.down") }
                    .accessibilityLabel(saveImageLabel)
            }
        }
        .font(.system(size: 17, weight: .medium))
        .buttonStyle(ViewerButtonStyle())
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }
}

/// Dark disc that reads on any image, light or dark.
private struct ViewerButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(.white)
            .frame(width: 44, height: 44)
            .background(Circle().fill(.black.opacity(configuration.isPressed ? 0.75 : 0.5)))
            .contentShape(Circle())
    }
}
