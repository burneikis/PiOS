import Foundation

/// Normal and visual mode: what each command does once its keys are all in.
extension VimEditor {
    enum Operator { case delete, change, yank, indent, outdent, lower, upper, toggle }

    /// Runs one whole command. True when it is a change `.` should repeat.
    func run(_ reader: inout VimReader) throws -> Bool {
        reader.count = reader.number()
        reader.countLength = reader.index
        var count = reader.count
        var name: Character? = nil
        var key = try reader.next()
        if key == .char("\"") {
            name = try reader.character()
            if let more = reader.number() { count = more * (count ?? 1) }
            key = try reader.next()
        }
        if let changed = try mode == .normal
            ? normal(key, &reader, count: count, register: name)
            : visual(key, &reader, count: count, register: name) { return changed }
        if let changed = try shared(key, &reader, count: count, register: name) { return changed }

        let from = cursor
        guard let motion = try self.motion(key, &reader, count: count, operating: false) else { throw VimReader.Stop.invalid }
        if motion.jumps { marks["'"] = from }
        cursor = motion.to
        goal = motion.goal
        goalIsAcross = motion.goalIsAcross
        return false
    }

    // MARK: Normal mode

    /// Nil when the key means nothing of its own here.
    private func normal(_ key: VimKey, _ reader: inout VimReader, count: Int?, register name: Character?) throws -> Bool? {
        let times = count ?? 1
        guard case let .char(character) = key else {
            switch key {
            case .ctrl("r"): undo(redo: true, times: times)
            case .ctrl("a"): try addToNumber(times)
            case .ctrl("x"): try addToNumber(-times)
            case .delete: try operateOnCharacters(.delete, times, back: false, name)
            default: return nil
            }
            return key != .ctrl("r")
        }
        switch character {
        case "d": try operate(.delete, "d", &reader, count, name)
        case "c": try operate(.change, "c", &reader, count, name)
        case "y":
            try operate(.yank, "y", &reader, count, name)
            return false
        case ">": try operate(.indent, ">", &reader, count, name)
        case "<": try operate(.outdent, "<", &reader, count, name)
        case "x": try operateOnCharacters(.delete, times, back: false, name)
        case "X": try operateOnCharacters(.delete, times, back: true, name)
        case "s": try operateOnCharacters(.change, times, back: false, name)
        case "S": apply(.change, lines(from: cursor, count: times), name)
        case "D", "C":
            let end = buffer.lineEnd(buffer.lineStart(cursor, by: times - 1))
            apply(character == "D" ? .delete : .change, Span(cursor ..< end), name)
        case "Y":
            apply(.yank, lines(from: cursor, count: times), name)
            return false
        case "i": insert(at: cursor, count: times)
        case "a": insert(at: cursor < buffer.lineEnd(cursor) ? buffer.next(cursor) : cursor, count: times)
        case "I": insert(at: buffer.firstNonBlank(cursor), count: times)
        case "A": insert(at: buffer.lineEnd(cursor), count: times)
        case "R": insert(at: cursor, count: times, mode: .replace)
        case "o", "O":
            let indent = buffer.indent(cursor)
            if character == "o" {
                let end = buffer.lineEnd(cursor)
                put([10] + indent, over: end ..< end)
            } else {
                let start = buffer.lineStart(cursor)
                put(indent + [10], over: start ..< start)
                cursor -= 1
            }
            insert(at: cursor, count: times, opensLine: true, indented: true)
        case "r":
            let new = Array(String(try reader.character()).utf16)
            var end = cursor
            for _ in 0 ..< times {
                guard end < buffer.lineEnd(cursor) else { throw VimReader.Stop.invalid }
                end = buffer.next(end)
            }
            let all = new == [10] ? new : Array(repeatElement(new, count: times).joined())
            put(all, over: cursor ..< end)
            if new != [10] { cursor = buffer.previous(cursor) }
        case "~":
            var end = cursor
            for _ in 0 ..< times where end < buffer.lineEnd(cursor) { end = buffer.next(end) }
            put(recased(.toggle, buffer.string(cursor ..< end)), over: cursor ..< end)
        case "J": join(cursor, lines: max(2, times), spaced: true)
        case "p", "P": try paste(name, after: character == "p", count: times)
        case "u":
            undo(redo: false, times: times)
            return false
        case ".":
            repeatLast(count: count)
            return false
        case "v", "V":
            anchor = cursor
            mode = character == "v" ? .visual : .visualLine
            return false
        default: return nil
        }
        return true
    }

    /// What normal and visual mode have in common, motions aside.
    private func shared(_ key: VimKey, _ reader: inout VimReader, count: Int?, register name: Character?) throws -> Bool? {
        guard case let .char(character) = key else { return nil }
        switch character {
        case ":": return try execute(try reader.line(), onSelection: mode != .normal)
        case "m":
            let mark = try reader.character()
            marks[mark] = cursor
        case "z":
            switch try reader.character() {
            case "z": scroll = .center
            case "t": scroll = .top
            case "b": scroll = .bottom
            case ".": (scroll, cursor) = (.center, buffer.firstNonBlank(cursor))
            case "\n": (scroll, cursor) = (.top, buffer.firstNonBlank(cursor))
            case "-": (scroll, cursor) = (.bottom, buffer.firstNonBlank(cursor))
            default: throw VimReader.Stop.invalid
            }
        case "Z":
            switch try reader.character() {
            case "Z": message = perform(.writeAndClose(force: false))
            case "Q": message = perform(.close(discard: true))
            default: throw VimReader.Stop.invalid
            }
        case "q":
            if let done = recording {
                // Without the q that ended it.
                macros[done.name] = Array(done.keys.dropLast())
                recording = nil
            } else if replaying == 0 {
                let macro = try reader.character()
                recording = (macro, [])
            }
        case "@":
            var wanted = try reader.character()
            if wanted == "@", let last = lastMacro { wanted = last }
            guard let keys = macros[wanted], replaying < 20 else { throw VimReader.Stop.invalid }
            lastMacro = wanted
            replaying += 1
            defer { replaying -= 1 }
            for _ in 0 ..< (count ?? 1) {
                pending = []
                play(keys)
                if failed { break }
            }
        case "g":
            // The rest of the g commands are motions, which read it themselves.
            let start = reader.index
            guard case let .char(second) = try reader.next() else {
                reader.index = start
                return nil
            }
            switch second {
            case "u", "U", "~":
                let change: Operator = second == "u" ? .lower : second == "U" ? .upper : .toggle
                if mode == .normal { try operate(change, second, &reader, count, name) } else { operateOnSelection(change, name) }
                return true
            case "J":
                joinSelectionOrLines(count, spaced: false)
                return true
            case "v":
                guard let last = lastVisual else { throw VimReader.Stop.invalid }
                (anchor, cursor, mode) = (min(last.anchor, buffer.count), min(last.cursor, buffer.count), last.mode)
            case "i" where mode == .normal:
                insert(at: min(marks["^"] ?? cursor, buffer.count), count: count ?? 1)
                return true
            case "I" where mode == .normal:
                insert(at: buffer.lineStart(cursor), count: count ?? 1)
                return true
            default:
                reader.index = start
                return nil
            }
        default: return nil
        }
        return false
    }

    // MARK: Visual mode

    private func visual(_ key: VimKey, _ reader: inout VimReader, count: Int?, register name: Character?) throws -> Bool? {
        if key == .delete {
            operateOnSelection(.delete, name)
            return true
        }
        guard case let .char(character) = key else { return nil }
        switch character {
        case "d", "x": operateOnSelection(.delete, name)
        case "D", "X": operateOnSelection(.delete, name, linewise: true)
        case "c", "s": operateOnSelection(.change, name)
        case "C", "S", "R": operateOnSelection(.change, name, linewise: true)
        case "y", "Y":
            operateOnSelection(.yank, name, linewise: character == "Y")
            return false
        case ">": operateOnSelection(.indent, name, times: min(100, count ?? 1))
        case "<": operateOnSelection(.outdent, name, times: min(100, count ?? 1))
        case "u": operateOnSelection(.lower, name)
        case "U": operateOnSelection(.upper, name)
        case "~": operateOnSelection(.toggle, name)
        case "J": joinSelectionOrLines(nil, spaced: true)
        case "p", "P": try pasteOverSelection(name, keeps: character == "P")
        case "r":
            let new = Array(String(try reader.character()).utf16)
            let range = selection
            leaveVisual()
            let filled = buffer.string(range).flatMap { $0 == "\n" ? [10] : new }
            put(filled, over: range)
            cursor = range.lowerBound
        case "o", "O":
            swap(&anchor, &cursor)
            return false
        case "v", "V":
            let wanted: Mode = character == "v" ? .visual : .visualLine
            if mode == wanted { leaveVisual() } else { mode = wanted }
            return false
        case "i", "a":
            let object = try reader.character()
            // Asked for again, it takes in the next one along.
            let grows = anchor != cursor
            let at = grows ? min(buffer.next(cursor), buffer.count) : cursor
            guard let found = buffer.object(object, at: at, around: character == "a", count: count ?? 1), !found.range.isEmpty
            else { throw VimReader.Stop.invalid }
            anchor = grows ? min(anchor, found.range.lowerBound) : found.range.lowerBound
            cursor = buffer.previous(found.range.upperBound)
            mode = found.linewise ? .visualLine : .visual
            return false
        default: return nil
        }
        return true
    }

    // MARK: Operators

    /// What an operator acts on: some characters, or the lines they are on.
    struct Span {
        var range: Range<Int>
        var linewise: Bool

        init(_ range: Range<Int>, linewise: Bool = false) {
            self.range = range
            self.linewise = linewise
        }

        /// Any place on the last line of a linewise span.
        var last: Int { range.isEmpty ? range.lowerBound : range.upperBound }
    }

    /// Its range runs from the first line's start to somewhere on the last.
    private func lines(_ from: Int, _ to: Int) -> Span {
        Span(buffer.lineStart(min(from, to)) ..< max(from, to), linewise: true)
    }

    private func lines(from: Int, count: Int) -> Span { lines(from, buffer.lineStart(from, by: count - 1)) }

    private func operateOnCharacters(_ op: Operator, _ times: Int, back: Bool, _ name: Character?) throws {
        var to = cursor
        for _ in 0 ..< times {
            if back { if to > buffer.lineStart(cursor) { to = buffer.previous(to) } }
            else if to < buffer.lineEnd(cursor) { to = buffer.next(to) }
        }
        if to == cursor, op != .change { throw VimReader.Stop.invalid }
        apply(op, Span(min(to, cursor) ..< max(to, cursor)), name)
    }

    /// Reads what the operator acts on, then acts. `letter` twice is the line.
    private func operate(_ op: Operator, _ letter: Character, _ reader: inout VimReader, _ outer: Int?, _ name: Character?) throws {
        var count = outer
        if let inner = reader.number() { count = min(1_000_000, inner * (outer ?? 1)) }
        let times = count ?? 1
        let key = try reader.next()
        let doubledG = key == .char("g") && reader.index < reader.keys.count && reader.keys[reader.index] == .char(letter)
        if key == .char(letter) || doubledG {
            return apply(op, lines(from: cursor, count: times), name)
        }
        if key == .char("i") || key == .char("a") {
            let object = try reader.character()
            guard let found = buffer.object(object, at: cursor, around: key == .char("a"), count: times) else { throw VimReader.Stop.invalid }
            if found.linewise { return apply(op, lines(found.range.lowerBound, max(found.range.lowerBound, found.range.upperBound - 1)), name) }
            if found.range.isEmpty, op != .change {
                cursor = found.range.lowerBound
                return
            }
            return apply(op, Span(found.range), name)
        }
        if key == .char("w") || key == .char("W") {
            return apply(op, Span(cursor ..< wordsEnd(times, big: key == .char("W"), changing: op == .change)), name)
        }
        guard let motion = try self.motion(key, &reader, count: count, operating: true) else { throw VimReader.Stop.invalid }
        let low = min(cursor, motion.to)
        var high = max(cursor, motion.to)
        switch motion.kind {
        case .linewise: return apply(op, lines(low, high), name, landing: motion.to)
        case .inclusive: high = buffer.next(high)
        case .exclusive:
            // Ending at the start of a line means ending with the one above,
            // and from the first word of a line that is whole lines.
            if high > low, high == buffer.lineStart(high), low < buffer.lineStart(high) {
                high -= 1
                if low <= buffer.firstNonBlank(low) { return apply(op, lines(low, high), name) }
            }
        }
        if low == high, op != .change { throw VimReader.Stop.invalid }
        apply(op, Span(low ..< high), name)
    }

    /// Where `dw` stops: short of the line break, unlike `w`. `cw` leaves the
    /// space after the word as well.
    private func wordsEnd(_ times: Int, big: Bool, changing: Bool) -> Int {
        var at = cursor
        if changing, buffer.kind(at, big: big) != 0 {
            let here = buffer.kind(at, big: big)
            while buffer.kind(at + 1, big: big) == here { at += 1 }
            for _ in 1 ..< times { at = buffer.wordEnd(at, big: big) }
            return min(buffer.count, at + 1)
        }
        for _ in 1 ..< times { at = buffer.nextWord(at, big: big) }
        let end = buffer.nextWord(at, big: big)
        return max(cursor, min(end, buffer.lineEnd(at)))
    }

    private func operateOnSelection(_ op: Operator, _ name: Character?, linewise: Bool = false, times: Int = 1) {
        let whole = linewise || mode == .visualLine
        let range = selection
        let (low, high) = (min(anchor, cursor), max(anchor, cursor))
        leaveVisual()
        cursor = low
        apply(op, whole ? lines(low, high) : Span(range), name, times: times)
    }

    /// `landing` is where a motion went, for the operators that leave the text.
    private func apply(_ op: Operator, _ span: Span, _ name: Character?, landing: Int? = nil, times: Int = 1) {
        goal = nil
        let start = span.range.lowerBound
        // Lines that end the text have no newline of their own to take along.
        let lastEnd = span.linewise ? buffer.lineEnd(span.last) : span.range.upperBound
        let closed = lastEnd < buffer.count
        let whole = start ..< (span.linewise && closed ? lastEnd + 1 : lastEnd)
        switch op {
        case .delete, .change, .yank:
            let taken = Array(buffer.units[whole]) + (span.linewise && !closed ? [10] : [])
            store(Register(units: taken, linewise: span.linewise), name, yanked: op == .yank)
        default: break
        }
        switch op {
        case .yank:
            if span.linewise { cursor = min(cursor, landing ?? cursor) } else { cursor = start }
        case .delete:
            guard span.linewise else { return erase(whole) }
            // The last lines go with the newline before them instead.
            erase(closed ? whole : max(0, start - 1) ..< lastEnd)
            cursor = buffer.firstNonBlank(cursor)
        case .change:
            let from = span.linewise ? min(buffer.firstNonBlank(start), lastEnd) : start
            erase(from ..< lastEnd)
            insert(at: from, indented: span.linewise)
        case .indent, .outdent:
            shift(from: start, to: span.last, by: op == .indent ? times : -times)
        case .lower, .upper, .toggle:
            let at = cursor
            put(recased(op, buffer.string(start ..< lastEnd)), over: start ..< lastEnd)
            cursor = span.linewise ? min(at, landing ?? at) : start
        }
    }

    func erase(_ range: Range<Int>) { put([], over: range) }

    private func recased(_ op: Operator, _ text: String) -> [UInt16] {
        switch op {
        case .lower: return Array(text.lowercased().utf16)
        case .upper: return Array(text.uppercased().utf16)
        default:
            return text.flatMap { character -> [UInt16] in
                let one = String(character)
                return Array((one == one.lowercased() ? one.uppercased() : one.lowercased()).utf16)
            }
        }
    }

    /// Two spaces a step, as the Tab key gives.
    func shift(from first: Int, to last: Int, by steps: Int) {
        let first = buffer.lineStart(first)
        var line = buffer.lineStart(last)
        while true {
            if steps > 0, buffer.lineEnd(line) > line {
                buffer.replace(line ..< line, with: Array(repeating: 32, count: 2 * steps))
            } else if steps < 0 {
                for _ in 0 ..< -steps {
                    let indent = buffer.indent(line)
                    let width = indent.first == 9 ? 1 : indent.prefix(2).prefix { $0 == 32 }.count
                    buffer.replace(line ..< line + width, with: [])
                }
            }
            if line <= first { break }
            line = buffer.lineStart(line - 1)
        }
        cursor = buffer.firstNonBlank(first)
    }

    private func joinSelectionOrLines(_ count: Int?, spaced: Bool) {
        guard mode != .normal else { return join(cursor, lines: max(2, count ?? 2), spaced: spaced) }
        let (low, high) = (min(anchor, cursor), max(anchor, cursor))
        leaveVisual()
        let breaks = buffer.units[low ..< min(high, buffer.count)].filter { $0 == 10 }.count
        join(low, lines: max(2, breaks + 1), spaced: spaced)
    }

    private func join(_ at: Int, lines: Int, spaced: Bool) {
        cursor = at
        for _ in 1 ..< lines {
            let end = buffer.lineEnd(cursor)
            guard end < buffer.count else { break }
            let next = spaced ? buffer.firstNonBlank(end + 1) : end + 1
            let bare = !spaced || next == buffer.lineEnd(next) || buffer.units[next] == 41
                || end == buffer.lineStart(end) || buffer.kind(end - 1, big: true) == 0
            buffer.replace(end ..< next, with: bare ? [] : [32])
            cursor = end
        }
    }

    private func addToNumber(_ amount: Int) throws {
        let end = buffer.lineEnd(cursor)
        func isDigit(_ at: Int) -> Bool { at >= 0 && at < end && (48 ... 57).contains(buffer.units[at]) }
        var start = cursor
        while start < end, !isDigit(start) { start += 1 }
        guard start < end else { throw VimReader.Stop.invalid }
        while isDigit(start - 1) { start -= 1 }
        var stop = start
        while isDigit(stop) { stop += 1 }
        if start > buffer.lineStart(cursor), buffer.units[start - 1] == 45 { start -= 1 }
        guard let value = Int(buffer.string(start ..< stop)) else { throw VimReader.Stop.invalid }
        let (sum, tooBig) = value.addingReportingOverflow(amount)
        if tooBig { throw VimReader.Stop.invalid }
        put(Array(String(sum).utf16), over: start ..< stop)
        cursor -= 1
    }

    // MARK: Registers

    func register(_ name: Character?) -> Register? {
        switch name {
        case "+", "*":
            return readClipboard().map { Register(units: Array($0.utf16), linewise: $0.hasSuffix("\n")) }
        case "/": return lastSearch.map { Register(units: Array($0.pattern.utf16)) }
        case ":": return history.last.map { Register(units: Array($0.utf16)) }
        default: return registers[Character((name ?? "\"").lowercased())]
        }
    }

    func store(_ register: Register, _ name: Character?, yanked: Bool) {
        var register = register
        switch name {
        case "_": return
        case "+", "*": writeClipboard(String(decoding: register.units, as: UTF16.self))
        case nil, "\"":
            if !yanked {
                // Each delete moves the ones before it along, up to the ninth.
                for older in (1 ... 8).reversed() { registers[Character("\(older + 1)")] = registers[Character("\(older)")] }
            }
            registers[yanked ? "0" : "1"] = register
        case let name?:
            let small = Character(name.lowercased())
            if small != name, let old = registers[small] {
                let between: [UInt16] = register.linewise && !old.linewise ? [10] : []
                register = Register(units: old.units + between + register.units, linewise: old.linewise || register.linewise)
            }
            registers[small] = register
        }
        registers["\""] = register
    }

    private func paste(_ name: Character?, after: Bool, count: Int) throws {
        guard let register = self.register(name), !register.units.isEmpty,
              count == 1 || register.units.count * count <= Self.mostRepeated else { throw VimReader.Stop.invalid }
        let copies = Array(repeatElement(register.units, count: count).joined())
        if register.linewise {
            let end = buffer.lineEnd(cursor)
            if after, end == buffer.count {
                put([10] + copies.dropLast(), over: end ..< end)
                cursor = buffer.firstNonBlank(end + 1)
            } else {
                let at = after ? end + 1 : buffer.lineStart(cursor)
                put(copies, over: at ..< at)
                cursor = buffer.firstNonBlank(at)
            }
        } else {
            let at = after && cursor < buffer.lineEnd(cursor) ? buffer.next(cursor) : cursor
            put(copies, over: at ..< at)
            cursor = copies.contains(10) ? at : buffer.previous(cursor)
        }
    }

    private func pasteOverSelection(_ name: Character?, keeps: Bool) throws {
        guard let new = self.register(name) else { throw VimReader.Stop.invalid }
        let whole = mode == .visualLine
        let range = selection
        let closed = range.upperBound > range.lowerBound && buffer.units[range.upperBound - 1] == 10
        leaveVisual()
        let old = Array(buffer.units[range]) + (whole && !closed ? [10] : [])
        if whole {
            put(new.linewise ? (closed ? new.units : new.units.dropLast()) : new.units + (closed ? [10] : []), over: range)
            cursor = buffer.firstNonBlank(range.lowerBound)
        } else {
            put(new.linewise ? [10] + new.units : new.units, over: range)
            cursor = new.linewise ? buffer.firstNonBlank(range.lowerBound + 1) : max(range.lowerBound, buffer.previous(cursor))
        }
        if !keeps { store(Register(units: old, linewise: whole), nil, yanked: false) }
    }
}
