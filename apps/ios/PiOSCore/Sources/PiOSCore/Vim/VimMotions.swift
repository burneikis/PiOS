import Foundation

/// Where each motion goes. A motion that cannot move throws, so an operator
/// waiting on it does nothing and a macro stops.
extension VimEditor {
    struct Motion {
        enum Kind { case exclusive, inclusive, linewise }

        var to: Int
        var kind = Kind.exclusive
        var goal: Int? = nil
        /// Remembered as a place to go back to with two apostrophes.
        var jumps = false
    }

    /// Nil when the key is no motion. `operating` is after an operator, where
    /// a motion may reach the end of a line.
    func motion(_ key: VimKey, _ reader: inout VimReader, count: Int?, operating: Bool) throws -> Motion? {
        let times = count ?? 1
        switch key {
        case .left, .backspace, .char("h"), .ctrl("h"): return try sideways(-times, operating)
        case .right, .char("l"), .char(" "): return try sideways(times, operating)
        case .up, .char("k"), .ctrl("p"): return try vertical(-times)
        case .down, .char("j"), .ctrl("n"), .ctrl("j"): return try vertical(times)
        case .home, .char("0"): return Motion(to: buffer.lineStart(cursor))
        case .end, .char("$"):
            return Motion(to: buffer.lineEnd(buffer.lineStart(cursor, by: times - 1)), goal: .max)
        case .enter, .char("+"): return try lineBelow(times)
        case .char("-"): return try lineBelow(-times)
        case .ctrl("d"): return try page(count ?? max(1, pageLines / 2), up: false)
        case .ctrl("u"): return try page(count ?? max(1, pageLines / 2), up: true)
        case .ctrl("f"), .pageDown: return try page(times * max(1, pageLines - 2), up: false)
        case .ctrl("b"), .pageUp: return try page(times * max(1, pageLines - 2), up: true)
        case let .char(character): return try motion(character, &reader, count: count, operating: operating)
        default: return nil
        }
    }

    private func motion(_ character: Character, _ reader: inout VimReader, count: Int?, operating: Bool) throws -> Motion? {
        let times = count ?? 1
        let buffer = self.buffer
        func repeated(_ step: (Int) -> Int, _ kind: Motion.Kind = .exclusive) throws -> Motion {
            var to = cursor
            for _ in 0 ..< times {
                let next = step(to)
                if next == to { break }
                to = next
            }
            if to == cursor { throw VimReader.Stop.invalid }
            return Motion(to: to, kind: kind)
        }
        switch character {
        case "w": return try repeated { buffer.nextWord($0, big: false) }
        case "W": return try repeated { buffer.nextWord($0, big: true) }
        case "b": return try repeated { buffer.previousWord($0, big: false) }
        case "B": return try repeated { buffer.previousWord($0, big: true) }
        case "e": return try repeated({ buffer.wordEnd($0, big: false) }, .inclusive)
        case "E": return try repeated({ buffer.wordEnd($0, big: true) }, .inclusive)
        case "^": return Motion(to: buffer.firstNonBlank(cursor))
        case "_": return Motion(to: buffer.firstNonBlank(buffer.lineStart(cursor, by: times - 1)), kind: .linewise)
        case "|": return Motion(to: buffer.offset(line: buffer.lineStart(cursor), column: times - 1))
        case "G": return line(count.map { buffer.line($0 - 1) } ?? buffer.lastLine)
        case "{":
            var motion = try repeated { buffer.paragraph($0, forward: false) }
            motion.jumps = true
            return motion
        case "}":
            var motion = try repeated { buffer.paragraph($0, forward: true) }
            motion.jumps = true
            return motion
        case "%":
            guard let to = buffer.matchingBracket(cursor) else { throw VimReader.Stop.invalid }
            return Motion(to: to, kind: .inclusive, jumps: true)
        case "H": return line(buffer.lineStart(visibleRange().lowerBound, by: times - 1))
        case "L": return line(buffer.lineStart(min(visibleRange().upperBound, buffer.count), by: 1 - times))
        case "M": return line(buffer.lineStart(visibleRange().lowerBound, by: (pageLines - 1) / 2))
        case "f", "F", "t", "T":
            let find = (key: character, target: try reader.character())
            lastFind = find
            return try found(find, times, again: false)
        case ";", ",":
            guard var find = lastFind else { throw VimReader.Stop.invalid }
            if character == "," { find.key = Character(find.key.isLowercase ? find.key.uppercased() : find.key.lowercased()) }
            return try found(find, times, again: true)
        case "'", "`":
            var name = try reader.character()
            if name == "`" { name = "'" }
            guard let mark = marks[name].map({ min($0, buffer.count) }) else {
                message = "Mark not set."
                throw VimReader.Stop.invalid
            }
            return character == "`" ? Motion(to: mark, jumps: true) : line(buffer.lineStart(mark))
        case "/", "?":
            let forward = character == "/"
            let typed = try reader.line()
            guard let pattern = typed.isEmpty ? lastSearch?.pattern : typed else { throw VimReader.Stop.invalid }
            lastSearch = (pattern, forward)
            return try search(pattern, forward: forward, times)
        case "n", "N":
            guard let last = lastSearch else { throw VimReader.Stop.invalid }
            return try search(last.pattern, forward: last.forward == (character == "n"), times)
        case "*", "#":
            var at = cursor
            while at < buffer.lineEnd(cursor), buffer.kind(at, big: false) != 1 { at += 1 }
            guard at < buffer.lineEnd(cursor), let word = buffer.object("w", at: at, around: false, count: 1) else { throw VimReader.Stop.invalid }
            let pattern = "\\b" + NSRegularExpression.escapedPattern(for: buffer.string(word.range)) + "\\b"
            lastSearch = (pattern, character == "*")
            // From the word's own start, or going back would only find itself.
            return try search(pattern, forward: character == "*", times, from: word.range.lowerBound)
        case "g":
            switch try reader.character() {
            case "g": return line(buffer.line(times - 1))
            case "e": return try repeated({ buffer.previousWordEnd($0, big: false) }, .inclusive)
            case "E": return try repeated({ buffer.previousWordEnd($0, big: true) }, .inclusive)
            case "_":
                let start = buffer.lineStart(cursor, by: times - 1)
                var end = buffer.lineEnd(start)
                while end > start, buffer.kind(end - 1, big: true) == 0 { end -= 1 }
                return Motion(to: end > start ? buffer.previous(end) : start, kind: .inclusive)
            // Wrapped rows count as one line here.
            case "j": return try vertical(times)
            case "k": return try vertical(-times)
            default: throw VimReader.Stop.invalid
            }
        default: return nil
        }
    }

    private func line(_ start: Int) -> Motion {
        Motion(to: buffer.firstNonBlank(start), kind: .linewise, jumps: true)
    }

    private func sideways(_ by: Int, _ operating: Bool) throws -> Motion {
        let start = buffer.lineStart(cursor)
        let end = operating ? buffer.lineEnd(cursor) : buffer.resting(buffer.lineEnd(cursor))
        var to = cursor
        for _ in 0 ..< abs(by) {
            if by < 0 { if to > start { to = buffer.previous(to) } } else if to < end { to = buffer.next(to) }
        }
        if to == cursor { throw VimReader.Stop.invalid }
        return Motion(to: to)
    }

    private func vertical(_ by: Int) throws -> Motion {
        let from = buffer.lineStart(cursor)
        let start = buffer.lineStart(cursor, by: by)
        if start == from { throw VimReader.Stop.invalid }
        let column = goal ?? cursor - from
        return Motion(to: buffer.offset(line: start, column: column), kind: .linewise, goal: column)
    }

    private func lineBelow(_ by: Int) throws -> Motion {
        let to = try vertical(by).to
        return Motion(to: buffer.firstNonBlank(to), kind: .linewise)
    }

    private var pageLines: Int {
        let page = visibleRange().clamped(to: 0 ..< buffer.count)
        guard !page.isEmpty else { return 20 }
        return buffer.units[page].reduce(1) { $1 == 10 ? $0 + 1 : $0 }
    }

    private func page(_ lines: Int, up: Bool) throws -> Motion { try vertical(up ? -lines : lines) }

    private func found(_ find: (key: Character, target: Character), _ times: Int, again: Bool) throws -> Motion {
        let target = Array(String(find.target).utf16)
        let forward = find.key.isLowercase
        let short = find.key == "t" || find.key == "T"
        let limit = forward ? buffer.lineEnd(cursor) : buffer.lineStart(cursor)
        func matches(_ at: Int) -> Bool {
            at + target.count <= buffer.count && buffer.units[at ..< at + target.count].elementsEqual(target)
        }
        var at = cursor
        var left = times
        while left > 0 {
            guard at != limit else { throw VimReader.Stop.invalid }
            at = forward ? buffer.next(at) : buffer.previous(at)
            guard at != buffer.lineEnd(cursor), matches(at) else { continue }
            // `;` after `t` would otherwise stay put before the same one.
            let beside = forward ? buffer.next(cursor) : buffer.previous(cursor)
            if short, again, left == times, at == beside { continue }
            left -= 1
        }
        if short { at = forward ? buffer.previous(at) : buffer.next(at) }
        return Motion(to: at, kind: forward ? .inclusive : .exclusive)
    }

    // MARK: Search

    /// An ordinary regular expression, as in the web app. Case counts only
    /// once the pattern has a capital in it.
    func expression(_ pattern: String, anyCase: Bool = false) throws -> NSRegularExpression {
        let translated = pattern.replacingOccurrences(of: "\\<", with: "\\b").replacingOccurrences(of: "\\>", with: "\\b")
        let letters = translated.replacingOccurrences(of: "\\\\.", with: "", options: .regularExpression)
        let ignores = anyCase || letters == letters.lowercased()
        do {
            return try NSRegularExpression(pattern: translated, options: ignores ? [.anchorsMatchLines, .caseInsensitive] : .anchorsMatchLines)
        } catch {
            message = "Not a pattern: \(pattern)"
            throw VimReader.Stop.invalid
        }
    }

    private func search(_ pattern: String, forward: Bool, _ times: Int, from: Int? = nil) throws -> Motion {
        let expression = try self.expression(pattern)
        let string = text
        let whole = NSRange(location: 0, length: buffer.count)
        func last(_ range: NSRange) -> Int? { expression.matches(in: string, range: range).last?.range.location }
        func first(_ range: NSRange) -> Int? { expression.firstMatch(in: string, range: range)?.range.location }
        var at = from ?? cursor
        for _ in 0 ..< times {
            let next: Int?
            if forward {
                let start = buffer.next(at)
                next = first(NSRange(location: start, length: buffer.count - start)) ?? first(whole)
            } else {
                next = last(NSRange(location: 0, length: at)) ?? last(whole)
            }
            guard let next else {
                message = "Pattern not found: \(pattern)"
                throw VimReader.Stop.invalid
            }
            at = next
        }
        return Motion(to: at, jumps: true)
    }
}
