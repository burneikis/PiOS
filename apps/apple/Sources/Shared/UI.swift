import SwiftUI
#if os(macOS)
import AppKit
#endif

/// Small drawing primitives; every colour is a theme token.
struct StateDot: View {
    @Environment(\.picode) var p
    let state: InboxState
    var body: some View {
        Group {
            switch state {
            case .needsYou: Circle().fill(p.needs)
            case .doneUnread: Circle().fill(p.text)
            case .running: Circle().strokeBorder(p.accent, lineWidth: 2)
            case .idle: Circle().strokeBorder(p.gutter, lineWidth: 1.5)
            }
        }
        .frame(width: 9, height: 9)
        .accessibilityHidden(true)
    }
}

struct Badge: View {
    @Environment(\.picode) var p
    let text: String
    var strong = false
    var body: some View {
        Text(text)
            .font(Fonts.ui(10, .semibold))
            .padding(.horizontal, 5).padding(.vertical, 1)
            .foregroundStyle(strong ? p.bg : p.text2)
            .background(strong ? p.text : p.raised, in: RoundedRectangle(cornerRadius: 3))
    }
}

struct KeyCap: View {
    @Environment(\.picode) var p
    let text: String
    var body: some View {
        Text(text)
            .font(Fonts.mono(10))
            .padding(.horizontal, 5).padding(.vertical, 1)
            .foregroundStyle(p.muted)
            .overlay(RoundedRectangle(cornerRadius: 3).stroke(p.line2))
    }
}

struct Pill<Content: View>: View {
    @Environment(\.picode) var p
    var locked = false
    var action: (() -> Void)?
    @ViewBuilder var content: Content
    var body: some View {
        let inner = HStack(spacing: 4) {
            if locked { Image(systemName: "lock.fill").font(.system(size: 9)).foregroundStyle(p.muted) }
            content.font(Fonts.ui(12)).lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 9).padding(.vertical, 5)
        .foregroundStyle(locked ? p.muted : p.text)
        .background(p.surface, in: RoundedRectangle(cornerRadius: 5))
        .overlay(RoundedRectangle(cornerRadius: 5).stroke(p.line2))
        if let action, !locked { Button(action: action) { inner }.buttonStyle(.plain) } else { inner }
    }
}

struct Divider1: View {
    @Environment(\.picode) var p
    var vertical = false
    var body: some View {
        Rectangle().fill(p.line).frame(width: vertical ? 1 : nil, height: vertical ? nil : 1)
    }
}

struct SectionLabel: View {
    @Environment(\.picode) var p
    let text: String
    var count: Int?
    var body: some View {
        HStack {
            Text(text.uppercased()).font(Fonts.ui(10.5, .semibold)).tracking(0.6).foregroundStyle(p.muted)
            Spacer()
            if let count { Text("\(count)").font(Fonts.ui(10.5)).foregroundStyle(p.muted) }
        }
        .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 6)
    }
}

func ago(_ ms: Double) -> String {
    let d = max(0, Date().timeIntervalSince1970 - ms / 1000)
    switch d {
    case ..<60: return "now"
    case ..<3600: return "\(Int(d / 60))m"
    case ..<86400: return "\(Int(d / 3600))h"
    default: return "\(Int(d / 86400))d"
    }
}

func modeName(_ m: SessionMode) -> String {
    switch m { case .full: "Full"; case .plain: "Plain"; case .bare: "Bare" }
}

func base(_ path: String) -> String { (path as NSString).lastPathComponent }

extension View {
    /// Selectable, with the I-beam over it on the Mac, where SwiftUI leaves the arrow.
    func selectableText() -> some View {
        #if os(macOS)
        textSelection(.enabled).onHover { inside in
            if inside { NSCursor.iBeam.push() } else { NSCursor.pop() }
        }
        #else
        textSelection(.enabled)
        #endif
    }

    func card(_ p: PicodeColors, selected: Bool = false) -> some View {
        self.background(p.surface, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(selected ? p.accent : p.line2, lineWidth: selected ? 1.5 : 1))
    }
}
