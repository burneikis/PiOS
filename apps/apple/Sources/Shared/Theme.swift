import SwiftUI

extension Color {
    init(hex: String) {
        var s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        let v = UInt64(s, radix: 16) ?? 0
        self.init(.sRGB, red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255,
                  blue: Double(v & 255) / 255, opacity: 1)
    }

    init(rgb v: UInt32) {
        self.init(.sRGB, red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255,
                  blue: Double(v & 255) / 255, opacity: 1)
    }
}

/// Every colour the UI draws comes from here, by the theme's token names, so a
/// config change swaps the whole look through one environment value.
struct PicodeColors {
    private let tokens: [String: Color]

    init(theme: Theme?) {
        var t: [String: Color] = [:]
        for (k, v) in theme?.colors ?? [:] { t[k] = Color(hex: v) }
        tokens = t
    }

    func c(_ k: String) -> Color { tokens[k] ?? Color(white: 0.5) }
    var bg: Color { c("bg") }
    var termBg: Color { c("term-bg") }
    var panel: Color { c("panel") }
    var side: Color { c("side") }
    var surface: Color { c("surface") }
    var raised: Color { c("raised") }
    var line: Color { c("line") }
    var line2: Color { c("line2") }
    var text: Color { c("text") }
    var code: Color { c("code") }
    var text2: Color { c("text2") }
    var muted: Color { c("muted") }
    var gutter: Color { c("gutter") }
    var accent: Color { c("accent") }
    var needs: Color { c("needs") }
    var ok: Color { c("ok") }
    var danger: Color { c("danger") }
    var sel: Color { c("sel") }
    var visual: Color { c("visual") }
    var cursorline: Color { c("cursorline") }
    var accentSoft: Color { c("accent-soft") }
    var needsSoft: Color { c("needs-soft") }
    var needsLine: Color { c("needs-line") }
    var addBg: Color { c("add-bg") }
    var delBg: Color { c("del-bg") }
    var kw: Color { c("kw") }
    var type: Color { c("type") }
    var num: Color { c("num") }
    var comment: Color { c("comment") }
}

private struct PicodeColorsKey: EnvironmentKey {
    static let defaultValue = PicodeColors(theme: nil)
}

extension EnvironmentValues {
    var picode: PicodeColors {
        get { self[PicodeColorsKey.self] }
        set { self[PicodeColorsKey.self] = newValue }
    }
}

enum Fonts {
    static func ui(_ size: CGFloat = 13, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight)
    }
    static func mono(_ size: CGFloat = 12, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}
