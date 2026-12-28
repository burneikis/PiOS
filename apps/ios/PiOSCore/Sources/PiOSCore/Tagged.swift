import Foundation

/// A message the daemon wrote into a chat for the agent, wrapped in a tag so
/// the app can show a card in place of the text. Matches `protocol/src/tagged.ts`.
struct TaggedMessage {
    var attrs: [String: String]
    var body: String

    private static let attribute = try! NSRegularExpression(pattern: #"(\w+)="([^"]*)""#)

    /// Nil unless the text is this tag and nothing else.
    init?(tag: String, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let close = "</\(tag)>"
        guard trimmed.hasPrefix("<\(tag) "), trimmed.hasSuffix(close), let headEnd = trimmed.firstIndex(of: "\n")
        else { return nil }
        let head = String(trimmed[trimmed.startIndex ..< headEnd])
        var attrs: [String: String] = [:]
        for match in Self.attribute.matches(in: head, range: NSRange(head.startIndex..., in: head)) {
            guard let key = Range(match.range(at: 1), in: head), let value = Range(match.range(at: 2), in: head) else { continue }
            attrs[String(head[key])] = String(head[value])
                .replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&amp;", with: "&")
        }
        self.attrs = attrs
        body = String(trimmed[trimmed.index(after: headEnd) ..< trimmed.index(trimmed.endIndex, offsetBy: -close.count)])
    }

    /// What follows a line of its own, or nothing when the line is missing.
    func text(after line: String) -> String {
        guard let range = body.range(of: "\n\(line)\n") else { return "" }
        return String(body[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
