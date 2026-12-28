import Foundation

/// The parts of the status line at the composer, in the order they show.
/// Modelled on the pi-status footer: `$0.229  2.7%/1.0M  5h:63% ↺2h16m`.
/// Mirrors `status-line.ts` in the protocol package.
public enum StatusLineItem: String, CaseIterable, Sendable, Hashable {
    case cost
    case tokens
    case context
    case session
    case sessionReset = "session_reset"
    case weekly
    case weeklyReset = "weekly_reset"

    /// What a machine shows until someone picks: everything but tokens.
    public static let defaults: [StatusLineItem] = [.cost, .context, .session, .sessionReset, .weekly, .weeklyReset]

    public var label: String {
        switch self {
        case .cost: return "Session cost"
        case .tokens: return "Tokens used"
        case .context: return "Context used"
        case .session: return "5-hour usage"
        case .sessionReset: return "5-hour reset"
        case .weekly: return "Weekly usage"
        case .weeklyReset: return "Weekly reset"
        }
    }

    /// Known items only, each once, in the line's own order.
    public static func normalised(_ raw: [String]) -> [StatusLineItem] {
        allCases.filter { raw.contains($0.rawValue) }
    }
}

public struct StatusLinePart: Hashable, Sendable {
    public enum Tone: Sendable { case plain, warn, danger }
    public var text: String
    public var tone: Tone
}

/// The line's groups, as pi-status draws them: cost, then context, then plan
/// usage as one group coloured by its highest percent. Parts with nothing to
/// show yet are left out.
public func statusLineParts(
    _ items: [StatusLineItem],
    stats: SessionStats?,
    usage: UsageReport?,
    now: Date = Date()
) -> [StatusLinePart] {
    var parts: [StatusLinePart] = []
    if items.contains(.cost), let cost = stats?.cost {
        parts.append(.init(text: String(format: "$%.3f", cost), tone: .plain))
    }
    if items.contains(.tokens), let total = stats?.tokensTotal {
        parts.append(.init(text: "\(compactCount(total)) tok", tone: .plain))
    }
    if items.contains(.context), let stats, let context = contextPart(stats) { parts.append(context) }
    if let plan = planUsagePart(items, usage: usage, now: now) { parts.append(plan) }
    return parts
}

private func contextPart(_ stats: SessionStats) -> StatusLinePart? {
    guard let window = stats.contextWindow, window > 0 else { return nil }
    let percent = stats.contextPercent
    let text = (percent.map { String(format: "%.1f", $0) } ?? "?") + "%/" + compactCount(window)
    return .init(text: text, tone: contextTone(percent ?? 0))
}

private func contextTone(_ percent: Double) -> StatusLinePart.Tone {
    if percent > 90 { return .danger }
    return percent > 70 ? .warn : .plain
}

private let planWindows: [(key: String, label: String, percentItem: StatusLineItem, resetItem: StatusLineItem)] = [
    ("session", "5h", .session, .sessionReset),
    ("weekly_all", "7d", .weekly, .weeklyReset),
]

private func planUsagePart(_ items: [StatusLineItem], usage: UsageReport?, now: Date) -> StatusLinePart? {
    var texts: [String] = []
    var highest = 0
    for (key, label, percentItem, resetItem) in planWindows {
        guard let window = usage?.windows.first(where: { $0.key == key }) else { continue }
        let resetsAt = window.resetsAt.flatMap(parseISODate)
        // A window past its reset has restarted: near zero until read again.
        let restarted = resetsAt.map { $0 <= now } ?? false
        if items.contains(percentItem) {
            let percent = restarted ? 0 : Int(window.percent.rounded(.down))
            highest = max(highest, percent)
            texts.append("\(label):\(percent)%")
        }
        if items.contains(resetItem), !restarted, let resetsAt, let left = untilReset(resetsAt, now: now) {
            texts.append("↺" + left)
        }
    }
    return texts.isEmpty ? nil : .init(text: texts.joined(separator: " "), tone: planTone(highest))
}

private func planTone(_ percent: Int) -> StatusLinePart.Tone {
    if percent >= 80 { return .danger }
    return percent >= 50 ? .warn : .plain
}

/// "2h16m" or "2d10h", as pi-status writes it.
public func untilReset(_ at: Date, now: Date = Date()) -> String? {
    let seconds = at.timeIntervalSince(now)
    guard seconds > 0 else { return nil }
    let minutes = Int(seconds / 60)
    let days = minutes / 1440
    let hours = (minutes % 1440) / 60
    if days > 0 { return "\(days)d\(hours)h" }
    if hours > 0 { return "\(hours)h\(minutes % 60)m" }
    return "\(minutes % 60)m"
}

/// With or without fractions of a second, as the usage endpoint sends both.
func parseISODate(_ iso: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fractional.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
}

private func compactCount(_ n: Double) -> String {
    if n < 1000 { return String(Int(n)) }
    if n < 10_000 { return String(format: "%.1fk", n / 1000) }
    if n < 1_000_000 { return "\(Int((n / 1000).rounded()))k" }
    if n < 10_000_000 { return String(format: "%.1fM", n / 1_000_000) }
    return "\(Int((n / 1_000_000).rounded()))M"
}
