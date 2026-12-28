import Foundation

private let newline: UInt16 = 10
private let space: UInt16 = 32
private let tab: UInt16 = 9

/// One edit, as the smallest replacement that turns one text into another.
public struct VimEdit: Equatable, Sendable {
    public var at: Int
    public var old: [UInt16]
    public var new: [UInt16]

    /// `keepingBefore` and `keepingAfter` cap how much either end may be
    /// claimed as unchanged, for when it is known where the edit happened.
    public init?(from old: [UInt16], to new: [UInt16], keepingBefore: Int = .max, keepingAfter: Int = .max) {
        guard old != new else { return nil }
        let shorter = min(old.count, new.count)
        let (head, tail): (Int, Int) = old.withUnsafeBufferPointer { old -> (Int, Int) in
            new.withUnsafeBufferPointer { new -> (Int, Int) in
                var head = 0
                let headLimit = min(shorter, keepingBefore)
                while head < headLimit, old[head] == new[head] { head += 1 }
                var tail = 0
                let tailLimit = min(shorter - head, keepingAfter)
                while tail < tailLimit, old[old.count - 1 - tail] == new[new.count - 1 - tail] { tail += 1 }
                return (head, tail)
            }
        }
        at = head
        self.old = Array(old[head ..< old.count - tail])
        self.new = Array(new[head ..< new.count - tail])
    }
}

/// Text as UTF-16, which is what a text view counts in, and the ways vim moves
/// about in it. Positions are offsets; a line's newline belongs to it.
struct VimBuffer {
    var units: [UInt16]

    init(_ text: String) { units = Array(text.utf16) }

    var count: Int { units.count }

    func string(_ range: Range<Int>) -> String { String(decoding: units[range], as: UTF16.self) }

    mutating func replace(_ range: Range<Int>, with new: [UInt16]) { units.replaceSubrange(range, with: new) }

    // MARK: Lines

    func isNewline(_ at: Int) -> Bool { at < count && units[at] == newline }

    func lineStart(_ at: Int) -> Int {
        var at = min(at, count)
        while at > 0, units[at - 1] != newline { at -= 1 }
        return at
    }

    /// Where the line's newline is, or the end of the text.
    func lineEnd(_ at: Int) -> Int {
        var at = at
        while at < count, units[at] != newline { at += 1 }
        return at
    }

    func isEmptyLine(_ at: Int) -> Bool {
        (at == count || units[at] == newline) && (at == 0 || units[at - 1] == newline)
    }

    func isBlankLine(_ at: Int) -> Bool { firstNonBlank(at) == lineEnd(at) }

    /// The first character of the line that is not a space or tab, or its end.
    func firstNonBlank(_ at: Int) -> Int {
        var at = lineStart(at)
        while at < count, units[at] == space || units[at] == tab { at += 1 }
        return at
    }

    func indent(_ at: Int) -> [UInt16] { Array(units[lineStart(at) ..< firstNonBlank(at)]) }

    /// `by` lines down, or up when negative, stopping at the edges.
    func lineStart(_ at: Int, by lines: Int) -> Int {
        var start = lineStart(at)
        for _ in 0 ..< abs(lines) {
            if lines > 0 {
                let end = lineEnd(start)
                if end == count { break }
                start = end + 1
            } else {
                if start == 0 { break }
                start = lineStart(start - 1)
            }
        }
        return start
    }

    /// The start of a line counted from zero, or of the last one.
    func line(_ index: Int) -> Int { index <= 0 ? 0 : lineStart(0, by: index) }

    /// The last line, not counting the empty one a closing newline leaves.
    var lastLine: Int { lineStart(count > 0 && units[count - 1] == newline ? count - 1 : count) }

    func lineNumber(_ at: Int) -> Int { units[..<min(at, count)].reduce(0) { $1 == newline ? $0 + 1 : $0 } }

    // MARK: Characters

    /// Past the character at `at`. An emoji is several units and one character.
    func next(_ at: Int) -> Int {
        guard at < count else { return count }
        if units[at] < 0x300, at + 1 == count || units[at + 1] < 0x300 { return at + 1 }
        let end = min(lineEnd(at), at + 64)
        guard end > at, let first = string(at ..< end).first else { return at + 1 }
        return at + first.utf16.count
    }

    func previous(_ at: Int) -> Int {
        guard at > 0 else { return 0 }
        if units[at - 1] < 0x300 { return at - 1 }
        var from = lineStart(at)
        while true {
            let end = next(from)
            if end >= at { return from }
            from = end
        }
    }

    /// Where the cursor may rest: on a character, not after the last one.
    func resting(_ at: Int) -> Int {
        let at = max(0, min(at, count))
        guard at == count || units[at] == newline, at > lineStart(at) else { return at }
        return previous(at)
    }

    /// The character `column` units into a line, or the line's end if it is shorter.
    func offset(line start: Int, column: Int) -> Int {
        let end = lineEnd(start)
        guard column < end - start else { return end }
        let at = start + column
        let before = previous(at)
        return at == start || next(before) == at ? at : before
    }

    // MARK: Words

    /// 0 for blank, 1 for a word, 2 for punctuation, which is its own word.
    func kind(_ at: Int, big: Bool) -> Int {
        guard at >= 0, at < count else { return 0 }
        let unit = units[at]
        if unit == space || unit == tab || unit == newline || unit == 13 || unit == 0xA0 { return 0 }
        if big { return 1 }
        if unit < 128 {
            let isWord = (48 ... 57).contains(unit) || (65 ... 90).contains(unit) || (97 ... 122).contains(unit) || unit == 95
            return isWord ? 1 : 2
        }
        // Half of a surrogate pair is no scalar: emoji and rare scripts read as words.
        guard let scalar = Unicode.Scalar(unit) else { return 1 }
        return scalar.properties.isAlphabetic || scalar.properties.numericType != nil ? 1 : 2
    }

    func nextWord(_ from: Int, big: Bool) -> Int {
        var at = from
        let here = kind(at, big: big)
        if here != 0 { while at < count, kind(at, big: big) == here { at += 1 } }
        while at < count, kind(at, big: big) == 0 {
            at += 1
            if units[at - 1] == newline, isEmptyLine(at) { return at }
        }
        return at
    }

    func wordEnd(_ from: Int, big: Bool) -> Int {
        var at = from + 1
        while at < count, kind(at, big: big) == 0 { at += 1 }
        guard at < count else { return max(0, count - 1) }
        let here = kind(at, big: big)
        while kind(at + 1, big: big) == here { at += 1 }
        return at
    }

    func previousWord(_ from: Int, big: Bool) -> Int {
        var at = from - 1
        while at > 0, kind(at, big: big) == 0, !isEmptyLine(at) { at -= 1 }
        guard at > 0, !isEmptyLine(at) else { return max(0, at) }
        let here = kind(at, big: big)
        while at > 0, kind(at - 1, big: big) == here { at -= 1 }
        return at
    }

    func previousWordEnd(_ from: Int, big: Bool) -> Int {
        var at = from
        let here = kind(at, big: big)
        if here != 0 { while at >= 0, kind(at, big: big) == here { at -= 1 } } else { at -= 1 }
        while at > 0, kind(at, big: big) == 0, !isEmptyLine(at) { at -= 1 }
        return max(0, at)
    }

    // MARK: Paragraphs and brackets

    func paragraph(_ from: Int, forward: Bool) -> Int {
        var start = lineStart(from)
        let step = forward ? 1 : -1
        func moved() -> Bool {
            let next = lineStart(start, by: step)
            defer { start = next }
            return next != start
        }
        while isEmptyLine(start) { if !moved() { return forward ? count : 0 } }
        while !isEmptyLine(start) { if !moved() { return forward ? count : 0 } }
        return start
    }

    private static let brackets: [(open: UInt16, close: UInt16)] = [(40, 41), (91, 93), (123, 125)]

    /// The bracket that pairs with the first one at or after `from` on its line.
    func matchingBracket(_ from: Int) -> Int? {
        for at in from ..< max(from, lineEnd(from)) {
            for pair in Self.brackets {
                if units[at] == pair.open { return closing(pair.open, pair.close, after: at) }
                if units[at] == pair.close { return opening(pair.open, pair.close, before: at) }
            }
        }
        return nil
    }

    func closing(_ open: UInt16, _ close: UInt16, after at: Int) -> Int? {
        var depth = 0
        for index in at + 1 ..< max(at + 1, count) {
            if units[index] == open { depth += 1 }
            if units[index] == close {
                if depth == 0 { return index }
                depth -= 1
            }
        }
        return nil
    }

    func opening(_ open: UInt16, _ close: UInt16, before at: Int) -> Int? {
        var depth = 0
        for index in stride(from: at - 1, through: 0, by: -1) {
            if units[index] == close { depth += 1 }
            if units[index] == open {
                if depth == 0 { return index }
                depth -= 1
            }
        }
        return nil
    }

    // MARK: Text objects

    /// What a text object covers. Linewise when whole lines go with it.
    struct Object: Equatable {
        var range: Range<Int>
        var linewise = false
    }

    func object(_ name: Character, at: Int, around: Bool, count times: Int) -> Object? {
        switch name {
        case "w": return word(at, big: false, around: around, count: times)
        case "W": return word(at, big: true, around: around, count: times)
        case "p": return paragraphObject(at, around: around)
        case "\"", "'", "`": return quoted(at, quote: name.utf16.first!, around: around)
        case "(", ")", "b": return enclosed(at, 40, 41, around: around, count: times)
        case "[", "]": return enclosed(at, 91, 93, around: around, count: times)
        case "{", "}", "B": return enclosed(at, 123, 125, around: around, count: times)
        case "<", ">": return enclosed(at, 60, 62, around: around, count: times)
        default: return nil
        }
    }

    private func word(_ at: Int, big: Bool, around: Bool, count times: Int) -> Object? {
        let first = lineStart(at)
        let last = lineEnd(at)
        guard last > first else { return Object(range: at ..< at) }
        let at = min(at, last - 1)
        func runEnd(_ from: Int) -> Int {
            var end = from
            while end < last, kind(end, big: big) == kind(from, big: big) { end += 1 }
            return end
        }
        var start = at
        while start > first, kind(start - 1, big: big) == kind(at, big: big) { start -= 1 }
        let onBlank = kind(at, big: big) == 0
        var end = start
        for _ in 0 ..< times {
            guard end < last else { break }
            end = runEnd(end)
            if around, end < last, onBlank || kind(end, big: big) == 0 { end = runEnd(end) }
        }
        // With no blank after the word, the one before it goes instead.
        if around, !onBlank, kind(end - 1, big: big) != 0 {
            var before = start
            while before > first, kind(before - 1, big: big) == 0 { before -= 1 }
            if before > first { start = before }
        }
        return Object(range: start ..< end)
    }

    private func quoted(_ at: Int, quote: UInt16, around: Bool) -> Object? {
        let first = lineStart(at)
        let last = lineEnd(at)
        var marks: [Int] = []
        var index = first
        while index < last {
            if units[index] == 92 { index += 2; continue }
            if units[index] == quote { marks.append(index) }
            index += 1
        }
        for pair in stride(from: 0, to: marks.count - 1, by: 2) where marks[pair + 1] >= at {
            var start = marks[pair]
            var end = marks[pair + 1]
            guard around else { return Object(range: start + 1 ..< end) }
            end += 1
            let word = end
            while end < last, kind(end, big: true) == 0 { end += 1 }
            if end == word { while start > first, kind(start - 1, big: true) == 0 { start -= 1 } }
            return Object(range: start ..< end)
        }
        return nil
    }

    private func enclosed(_ at: Int, _ open: UInt16, _ close: UInt16, around: Bool, count times: Int) -> Object? {
        guard at < count else { return nil }
        var start = at
        if units[at] != open {
            guard let found = opening(open, close, before: at) else { return nil }
            start = found
        }
        for _ in 1 ..< max(1, times) {
            guard let outer = opening(open, close, before: start) else { return nil }
            start = outer
        }
        guard let end = closing(open, close, after: start) else { return nil }
        if around { return Object(range: start ..< end + 1) }
        // A block's inside is its lines, not the breaks beside its brackets.
        let lastLine = lineStart(end)
        if isNewline(start + 1), firstNonBlank(end) == end, lastLine > start + 2 {
            return Object(range: start + 2 ..< lastLine, linewise: true)
        }
        return Object(range: start + 1 ..< end)
    }

    private func paragraphObject(_ at: Int, around: Bool) -> Object? {
        let blank = isBlankLine(at)
        var start = lineStart(at)
        while start > 0, isBlankLine(start - 1) == blank { start = lineStart(start - 1) }
        var end = lineEnd(at)
        func extend(_ blank: Bool) { while end < count, isBlankLine(end + 1) == blank { end = lineEnd(end + 1) } }
        extend(blank)
        if around {
            let before = end
            extend(!blank)
            if !blank, end == before {
                while start > 0, isBlankLine(start - 1) { start = lineStart(start - 1) }
            }
        }
        return Object(range: start ..< min(count, end + 1), linewise: true)
    }
}
