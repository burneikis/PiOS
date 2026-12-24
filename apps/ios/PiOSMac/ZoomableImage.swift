import AppKit
import SwiftUI

/// Pinch and scroll zooming about the pointer, and a double click to zoom in
/// and back out.
struct ZoomableImage: NSViewRepresentable {
    let image: NSImage
    var onTap: () -> Void = {}

    func makeNSView(context: Context) -> ZoomScrollView {
        let view = ZoomScrollView(image: image)
        view.onTap = onTap
        return view
    }

    func updateNSView(_ view: ZoomScrollView, context: Context) { view.onTap = onTap }
}

final class ZoomScrollView: NSScrollView {
    var onTap: () -> Void = {}
    private let imageView = NSImageView()

    init(image: NSImage) {
        super.init(frame: .zero)
        drawsBackground = false
        contentView = CentringClipView()
        contentView.drawsBackground = false
        hasVerticalScroller = true
        hasHorizontalScroller = true
        autohidesScrollers = true
        allowsMagnification = true
        minMagnification = 1
        maxMagnification = 8
        imageView.image = image
        imageView.imageScaling = .scaleProportionallyUpOrDown
        documentView = imageView

        let double = NSClickGestureRecognizer(target: self, action: #selector(doubleClicked(_:)))
        double.numberOfClicksRequired = 2
        addGestureRecognizer(double)
        let single = NSClickGestureRecognizer(target: self, action: #selector(clicked))
        addGestureRecognizer(single)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// Magnification 1 is the image fitted to the view.
    override func layout() {
        super.layout()
        guard magnification == 1, let size = imageView.image?.size, size.width > 0, size.height > 0, bounds.width > 0 else { return }
        let scale = min(bounds.width / size.width, bounds.height / size.height)
        let fitted = NSSize(width: size.width * scale, height: size.height * scale)
        if imageView.frame.size != fitted { imageView.frame = NSRect(origin: .zero, size: fitted) }
    }

    @objc private func clicked() { onTap() }

    @objc private func doubleClicked(_ gesture: NSClickGestureRecognizer) {
        animator().setMagnification(magnification > 1.01 ? 1 : 3, centeredAt: gesture.location(in: imageView))
    }
}

/// An image smaller than the view sits centred instead of in the corner.
private final class CentringClipView: NSClipView {
    override func constrainBoundsRect(_ proposed: NSRect) -> NSRect {
        var rect = super.constrainBoundsRect(proposed)
        guard let document = documentView?.frame else { return rect }
        if document.width < rect.width { rect.origin.x = (document.width - rect.width) / 2 }
        if document.height < rect.height { rect.origin.y = (document.height - rect.height) / 2 }
        return rect
    }
}
