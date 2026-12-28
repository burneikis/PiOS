import Foundation

/// The commands typed after a colon.
extension VimEditor {
    /// Runs one line. True when it is a change `.` should repeat, which none is.
    func execute(_ line: String, onSelection: Bool) throws -> Bool {
        if onSelection { leaveVisual() }
        guard line.contains(where: { $0 != " " }) else { return false }
        history.append(line)
        var scan = Scan(text: Array(line))
        scan.skipSpaces()
        let range = try addresses(&scan, onSelection: onSelection)
        scan.skipSpaces()
        let name = scan.letters()
        guard !name.isEmpty else {
            guard let range, scan.isDone else { throw unknown(line) }
            marks["'"] = cursor
            cursor = buffer.firstNonBlank(range.last)
            return false
        }
        let bang = scan.take("!")
        let rest = scan.rest.trimmingCharacters(in: .whitespaces)
        let here = range ?? (cursor, cursor)

        func ask(_ request: VimRequest) throws {
            // `:w other.txt` must not quietly write this file instead.
            if !rest.isEmpty { throw refusal(":\(name) takes no file name here.") }
            if let refused = perform(request) { throw refusal(refused) }
        }

        switch name {
        case "w", "write": try ask(.write(force: bang))
        case "wq", "x", "xit": try ask(.writeAndClose(force: bang))
        case "q", "quit": try ask(.close(discard: bang))
        case "e", "edit": try ask(.reload(force: bang))
        case "s", "substitute": try substitute(scan.rest, from: here.first, to: here.last)
        case "d", "delete":
            cursor = here.first
            try deleteLines(from: here.first, to: here.last, into: rest.first)
        case "u", "undo": undo(redo: false, times: 1)
        case "red", "redo": undo(redo: true, times: 1)
        // Nothing stays highlighted here, so there is nothing to clear.
        case "noh", "nohlsearch": break
        default: throw unknown(line)
        }
        return false
    }

    private func unknown(_ line: String) -> VimReader.Stop { refusal("Not an editor command: \(line)") }

    private func refusal(_ why: String) -> VimReader.Stop {
        message = why
        return .invalid
    }

    private func deleteLines(from: Int, to: Int, into name: Character?) throws {
        let start = buffer.lineStart(from)
        let end = buffer.lineEnd(to)
        let closed = end < buffer.count
        store(Register(units: Array(buffer.units[start ..< end]) + [10], linewise: true), name, yanked: false)
        erase(closed ? start ..< end + 1 : max(0, start - 1) ..< end)
        cursor = buffer.firstNonBlank(cursor)
    }

    // MARK: Ranges

    /// The lines before the command's name, as places on the first and last.
    private func addresses(_ scan: inout Scan, onSelection: Bool) throws -> (first: Int, last: Int)? {
        if scan.take("%") { return (0, buffer.lastLine) }
        guard let first = try address(&scan) else {
            guard onSelection, let from = marks["<"], let to = marks[">"] else { return nil }
            return (from, to)
        }
        scan.skipSpaces()
        guard scan.take(",") else { return (first, first) }
        scan.skipSpaces()
        let last = try address(&scan) ?? cursor
        return (min(first, last), max(first, last))
    }

    private func address(_ scan: inout Scan) throws -> Int? {
        var at: Int?
        if let number = scan.number() {
            at = buffer.line(number - 1)
        } else if scan.take(".") {
            at = cursor
        } else if scan.take("$") {
            at = buffer.lastLine
        } else if scan.take("'") {
            guard let name = scan.next(), let mark = marks[name] else { throw refusal("Mark not set.") }
            at = min(mark, buffer.count)
        }
        while true {
            let sign = scan.take("+") ? 1 : scan.take("-") ? -1 : 0
            if sign == 0 { return at }
            at = buffer.lineStart(at ?? cursor, by: sign * (scan.number() ?? 1))
        }
    }

    // MARK: Substitute

    /// `/pattern/replacement/flags`, a line at a time.
    private func substitute(_ argument: String, from: Int, to: Int) throws {
        guard let mark = argument.first else { throw refusal("Say what to replace, like :s/old/new/") }
        var parts = [""]
        var characters = argument.dropFirst()[...]
        while let character = characters.popFirst() {
            if character == mark, parts.count < 3 {
                parts.append("")
            } else if character == "\\", let next = characters.popFirst() {
                // The separator's own backslash goes; every other one means something.
                parts[parts.count - 1] += next == mark ? String(next) : "\\\(next)"
            } else {
                parts[parts.count - 1].append(character)
            }
        }
        let flags = parts.count > 2 ? parts[2] : ""
        guard let pattern = parts[0].isEmpty ? lastSearch?.pattern : parts[0], flags.allSatisfy({ "giI".contains($0) }) else {
            throw refusal("Say what to replace, like :s/old/new/g")
        }
        let expression = try self.expression(pattern, anyCase: flags.contains("i"))
        lastSearch = (pattern, true)
        let template = Self.template(parts.count > 1 ? parts[1] : "")

        var changed = 0
        var lines: [String] = []
        var landing = 0
        var offset = buffer.lineStart(from)
        let start = offset
        let end = buffer.lineEnd(to)
        while offset <= end {
            let lineEnd = buffer.lineEnd(offset)
            let line = buffer.string(offset ..< lineEnd)
            let whole = NSRange(location: 0, length: lineEnd - offset)
            let matches = flags.contains("g")
                ? expression.matches(in: line, range: whole)
                : expression.firstMatch(in: line, range: whole).map { [$0] } ?? []
            var made = ""
            var at = 0
            for match in matches {
                made += (line as NSString).substring(with: NSRange(location: at, length: match.range.location - at))
                made += expression.replacementString(for: match, in: line, offset: 0, template: template)
                at = match.range.location + match.range.length
            }
            if !matches.isEmpty { landing = lines.count }
            changed += matches.count
            lines.append(made + (line as NSString).substring(from: at))
            offset = lineEnd + 1
        }
        guard changed > 0 else { throw refusal("Pattern not found: \(pattern)") }
        put(Array(lines.joined(separator: "\n").utf16), over: start ..< end)
        cursor = start + lines[..<landing].reduce(0) { $0 + $1.utf16.count + 1 }
        message = changed == 1 ? "1 replacement" : "\(changed) replacements"
    }

    /// Vim's `&` and `\1` as the `$0` and `$1` of the expression's own templates,
    /// which work too.
    private static func template(_ replacement: String) -> String {
        var made = ""
        var characters = replacement[...]
        while let character = characters.popFirst() {
            switch character {
            case "&": made += "$0"
            case "$": made += characters.first?.isNumber == true ? "$" : "\\$"
            case "\\":
                switch characters.popFirst() {
                case let digit? where digit.isNumber: made += "$\(digit)"
                case "n", "r": made += "\n"
                case "t": made += "\t"
                case let other?: made += "\\\(other)"
                case nil: made += "\\\\"
                }
            default: made.append(character)
            }
        }
        return made
    }

    private struct Scan {
        var text: [Character]
        var at = 0

        init(text: [Character]) { self.text = text }

        var isDone: Bool { at >= text.count }
        var rest: String { String(text[min(at, text.count)...]) }

        mutating func next() -> Character? {
            guard !isDone else { return nil }
            defer { at += 1 }
            return text[at]
        }

        mutating func take(_ character: Character) -> Bool {
            guard !isDone, text[at] == character else { return false }
            at += 1
            return true
        }

        mutating func skipSpaces() { while take(" ") || take(":") {} }

        mutating func letters() -> String {
            let start = at
            while !isDone, text[at].isASCII, text[at].isLetter { at += 1 }
            return String(text[start ..< at])
        }

        mutating func number() -> Int? {
            let start = at
            while !isDone, text[at].isASCII, text[at].isNumber, at - start < 9 { at += 1 }
            return Int(String(text[start ..< at]))
        }
    }
}
