import Foundation

/// The `@path` being typed at the end of a message: what to look for, and
/// where it sits in the text. The same rules as the web client's.
///
/// Quotes hold a path with spaces, `@"my notes.txt"`; one around a directory
/// can be typed on after, which goes on into it.
public struct Mention: Hashable, Sendable {
    public var query: String
    var start: String.Index

    /// Nil unless the text ends in one. It starts a word, so an email address isn't one.
    public init?(endOf text: String) {
        // Line by line, since a quoted path never spans two.
        let line = text[(text.lastIndex(where: \.isNewline).map(text.index(after:)) ?? text.startIndex)...]
        for at in line.indices where line[at] == "@" {
            guard at == line.startIndex || line[line.index(before: at)].isWhitespace else { continue }
            guard let query = Self.query(in: line[line.index(after: at)...]) else { continue }
            self.query = query
            start = at
            return
        }
        return nil
    }

    /// What `token` looks for when it is one unfinished token to its end, else nil.
    private static func query(in token: Substring) -> String? {
        guard token.first == "\"" else {
            return token.contains(where: \.isWhitespace) ? nil : String(token)
        }
        let quoted = token.dropFirst()
        guard let close = quoted.firstIndex(of: "\"") else { return String(quoted) }
        let inside = quoted[..<close], after = quoted[quoted.index(after: close)...]
        guard inside.hasSuffix("/"), !after.contains(where: { $0.isWhitespace || $0 == "\"" }) else { return nil }
        return String(inside + after)
    }

    /// `text` with the chosen path in the mention's place. A file is followed by
    /// a space, which ends it; a directory isn't, so what is in it is offered next.
    public func complete(_ text: String, with path: String) -> String {
        let token = path.contains(where: \.isWhitespace) ? "@\"\(path)\"" : "@\(path)"
        return text[..<start] + token + (path.hasSuffix("/") ? "" : " ")
    }
}
