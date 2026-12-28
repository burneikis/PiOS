import Foundation

public enum VimKey: Equatable, Sendable {
    case char(Character)
    case ctrl(Character)
    case escape, enter, backspace, delete
    case left, right, up, down, home, end, pageUp, pageDown
    /// Text typed or pasted in one go. Insert mode's typing is replayed as this.
    case text(String)
}

/// What an editor asks of the app around it.
public enum VimRequest: Equatable, Sendable {
    case write(force: Bool)
    case writeAndClose(force: Bool)
    case close(discard: Bool)
    case reload(force: Bool)
}

/// Where a character is drawn: its left edge, and the top and height of its row.
public struct VimPlace: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var height: Double

    public init(x: Double, y: Double, height: Double) {
        self.x = x
        self.y = y
        self.height = height
    }
}

/// Vim over a plain text, with no idea of what shows it. A view gives it keys
/// and draws the text, cursor and selection it answers with.
///
/// Letters typed in insert mode are left to the view, whose input methods know
/// how to type them, and are read back with `sync`.
public final class VimEditor {
    public enum Mode: Equatable, Sendable { case normal, insert, replace, visual, visualLine }
    public enum Scroll: Equatable, Sendable { case top, center, bottom }

    /// Where the page is, for `H`, `L`, Control D and their like.
    public var visibleRange: () -> Range<Int> = { 0 ..< 0 }
    /// Where a character is drawn, for the commands that go by rows on screen.
    /// Nil when nothing shows the text, and then a line is one row.
    public var place: (Int) -> VimPlace? = { _ in nil }
    public var readClipboard: () -> String? = { nil }
    public var writeClipboard: (String) -> Void = { _ in }
    /// Answers with why it refuses, if it does.
    public var perform: (VimRequest) -> String? = { _ in nil }
    /// Set when a command asks for the cursor's line at some height.
    public var scroll: Scroll? = nil
    public var readOnly = false

    public internal(set) var mode = Mode.normal
    /// The character under the cursor, or in insert mode the one it is before.
    public internal(set) var cursor = 0
    var buffer: VimBuffer
    var anchor = 0
    /// The column `j` and `k` try to keep; the largest number follows line ends.
    var goal: Int? = nil
    /// The goal is how far across the screen `gj` and `gk` keep, not a column.
    var goalIsAcross = false
    var message: String? = nil
    /// The last key led nowhere, which ends a macro.
    var failed = false

    // The keys of a command not yet whole, and where its `:` or `/` line starts.
    var pending: [VimKey] = []
    var prompt: Int? = nil
    var history: [String] = []

    struct Register {
        var units: [UInt16]
        var linewise = false
    }

    struct Change {
        var edit: VimEdit
        var before: Int
    }

    struct Insertion {
        var base: [UInt16]
        var at: Int
        /// What a count repeats: `3o` opens three lines, `3i` types it thrice.
        var count = 1
        var opensLine = false
        /// The units each character typed over, so Backspace can put them back.
        var replaced: [[UInt16]] = []
        var typed: [[UInt16]] = []
        /// Just past an indent nobody typed, which goes again if nothing follows it.
        var indentedTo: Int? = nil
    }

    struct Repeat {
        var count: Int?
        var keys: [VimKey]
        /// For a command on a selection: how many lines and units it covered.
        var visual: (lines: Int, units: Int, linewise: Bool)? = nil
    }

    /// A mistyped count must not fill the memory.
    static let mostRepeated = 2_000_000

    var registers: [Character: Register] = [:]
    var marks: [Character: Int] = [:]
    var insertion: Insertion? = nil
    var lastRepeat: Repeat? = nil
    var building: Repeat? = nil
    var replaying = 0
    var lastFind: (key: Character, target: Character)? = nil
    var lastSearch: (pattern: String, forward: Bool)? = nil
    var lastVisual: (anchor: Int, cursor: Int, mode: Mode)? = nil
    var macros: [Character: [VimKey]] = [:]
    var recording: (name: Character, keys: [VimKey])? = nil
    var lastMacro: Character? = nil

    private var undoStack: [Change] = []
    private var redoStack: [Change] = []
    /// The text as of the last change counted for undo.
    private var settled: [UInt16]
    private var settledCursor = 0

    public init(_ text: String) {
        buffer = VimBuffer(text)
        settled = buffer.units
    }

    // MARK: For the view

    public var text: String { String(decoding: buffer.units, as: UTF16.self) }
    public var units: [UInt16] { buffer.units }
    public var isInserting: Bool { mode == .insert }
    public var isPrompting: Bool { prompt != nil }

    /// Partway through a command, which has the next key whatever it is.
    public var isWaiting: Bool { !pending.isEmpty }

    /// What to show as selected; empty outside visual mode.
    public var selection: Range<Int> {
        switch mode {
        case .visual: return min(anchor, cursor) ..< buffer.next(max(anchor, cursor))
        case .visualLine:
            let last = buffer.lineEnd(max(anchor, cursor))
            return buffer.lineStart(min(anchor, cursor)) ..< min(buffer.count, last + 1)
        default: return cursor ..< cursor
        }
    }

    /// The line under the text: a command being typed, a message, or the mode.
    public var status: String {
        if let prompt {
            let onSelection = mode != .normal && pending[prompt] == .char(":")
            return (onSelection ? ":'<,'>" : "") + pending[(onSelection ? prompt + 1 : prompt)...].map(Self.spelled).joined()
        }
        if let message { return message }
        let macro = recording.map { " recording @\($0.name)" } ?? ""
        let typed = pending.map(Self.spelled).joined()
        return "--\(modeName.uppercased())--\(macro)\(typed.isEmpty ? "" : "  \(typed)")"
    }

    /// The status for a field with no room for a line of its own: nil while
    /// inserting, when it is a field like any other.
    public var note: String? {
        if isPrompting || message != nil { return status }
        return mode == .insert ? nil : modeName
    }

    private var modeName: String {
        switch mode {
        case .normal: return "normal"
        case .insert: return "insert"
        case .replace: return "replace"
        case .visual: return "visual"
        case .visualLine: return "visual line"
        }
    }

    /// Takes in what the view did on its own: typing, a click, a paste, a drop.
    public func sync(units: [UInt16], selection: Range<Int>) {
        let changed = units != buffer.units
        buffer.units = units
        let selection = min(selection.lowerBound, units.count) ..< min(selection.upperBound, units.count)
        if mode == .insert || mode == .replace {
            cursor = selection.upperBound
            return
        }
        if changed || selection.isEmpty { mode = .normal }
        if selection.isEmpty {
            cursor = buffer.resting(selection.lowerBound)
        } else if selection != self.selection {
            mode = .visual
            anchor = selection.lowerBound
            cursor = buffer.previous(selection.upperBound)
        }
        goal = nil
        settle()
    }

    /// Another text altogether, as after a reload. Undo starts over.
    public func load(_ text: String) {
        buffer = VimBuffer(text)
        mode = .normal
        insertion = nil
        cancel()
        cursor = buffer.resting(min(cursor, buffer.count))
        settled = buffer.units
        settledCursor = cursor
        undoStack = []
        redoStack = []
        marks = [:]
    }

    /// The text of a message field, put in by the app: a draft, a completion,
    /// or nothing once it is sent. What comes next is typing, at its end.
    public func compose(_ text: String) {
        if mode == .insert || mode == .replace { press(.escape) }
        if text.isEmpty {
            load(text)
        } else {
            cancel()
            mode = .normal
            buffer = VimBuffer(text)
            cursor = buffer.resting(buffer.count)
            settle()
        }
        insert(at: buffer.count)
    }

    /// Undo and redo from the menu, which work in any mode.
    public func undoFromMenu(redo: Bool) {
        if mode == .insert || mode == .replace { press(.escape) }
        cancel()
        if mode != .normal { mode = .normal }
        self.undo(redo: redo, times: 1)
    }

    /// False when the key is the view's to handle: a letter in insert mode.
    @discardableResult
    public func press(_ key: VimKey) -> Bool {
        var key = key
        if key == .ctrl("[") || key == .ctrl("c") { key = .escape }
        if replaying == 0 { message = nil }
        failed = false
        let used: Bool
        if mode == .insert || mode == .replace, !isPrompting {
            used = insertKey(key)
        } else {
            if replaying == 0 { recording?.keys.append(key) }
            command(key)
            used = true
        }
        if readOnly, buffer.units != settled || mode == .insert || mode == .replace {
            buffer.units = settled
            mode = .normal
            insertion = nil
            cursor = buffer.resting(settledCursor)
            message = "This file is read only."
        }
        if mode == .normal { cursor = buffer.resting(cursor) }
        if mode == .visual, goal != Int.max { cursor = buffer.resting(cursor) }
        if mode != .insert, mode != .replace { settle() }
        return used
    }

    /// Types each character, as a person would. For macros and tests.
    public func type(_ keys: String) {
        for character in keys {
            if mode == .insert || mode == .replace, !isPrompting {
                press(character == "\n" ? .enter : .text(String(character)))
            } else {
                press(character == "\n" ? .enter : .char(character))
            }
        }
    }

    // MARK: Undo

    /// Counts everything since the last call as one change.
    func settle() {
        if let edit = VimEdit(from: settled, to: buffer.units) {
            undoStack.append(Change(edit: edit, before: settledCursor))
            redoStack = []
            moveMarks(edit.at, removed: edit.old.count, added: edit.new.count)
            settled = buffer.units
        }
        settledCursor = cursor
    }

    func undo(redo: Bool, times: Int) {
        for _ in 0 ..< times {
            guard let change = redo ? redoStack.popLast() : undoStack.popLast() else {
                message = redo ? "Already at the newest change." : "Already at the oldest change."
                return
            }
            let edit = change.edit
            let gone = redo ? edit.old : edit.new
            let back = redo ? edit.new : edit.old
            buffer.replace(edit.at ..< edit.at + gone.count, with: back)
            moveMarks(edit.at, removed: gone.count, added: back.count)
            if redo { undoStack.append(change) } else { redoStack.append(change) }
            settled = buffer.units
            // Where the change was, unless the cursor was on that line to begin with.
            let start = buffer.lineStart(edit.at)
            let near = !redo && change.before >= start && change.before <= buffer.lineEnd(edit.at)
            cursor = buffer.resting(near ? change.before : edit.at)
        }
    }

    private func moveMarks(_ at: Int, removed: Int, added: Int) {
        for (name, mark) in marks where mark > at {
            marks[name] = mark >= at + removed ? mark + added - removed : at
        }
    }

    // MARK: Insert mode

    func insert(at position: Int, count: Int = 1, opensLine: Bool = false, indented: Bool = false, mode: Mode = .insert) {
        cursor = position
        self.mode = mode
        goal = nil
        insertion = Insertion(base: buffer.units, at: position, count: count, opensLine: opensLine, indentedTo: indented ? position : nil)
    }

    func put(_ new: [UInt16], over range: Range<Int>) {
        buffer.replace(range, with: new)
        cursor = range.lowerBound + new.count
    }

    private func insertKey(_ key: VimKey) -> Bool {
        if !pending.isEmpty {
            // Control R, then the register to type out.
            pending = []
            var reader = VimReader(keys: [key])
            if let name = try? reader.character(), let register = self.register(name) { put(register.units, over: cursor ..< cursor) }
            return true
        }
        if mode == .replace { return replaceKey(key) }
        switch key {
        case .escape: leaveInsert()
        case let .text(text): put(Array(text.utf16), over: cursor ..< cursor)
        case .enter:
            let indent = Array(buffer.indent(cursor).prefix(cursor - buffer.lineStart(cursor)))
            dropUnusedIndent()
            put([10] + indent, over: cursor ..< cursor)
            insertion?.indentedTo = indent.isEmpty ? nil : cursor
        case .ctrl("w"):
            let start = buffer.lineStart(cursor)
            let to = cursor == start ? buffer.previous(cursor) : max(start, buffer.previousWord(cursor, big: false))
            put([], over: to ..< cursor)
        case .ctrl("u"):
            let start = buffer.lineStart(cursor)
            put([], over: (cursor == start ? buffer.previous(cursor) : start) ..< cursor)
        case .ctrl("h"): put([], over: buffer.previous(cursor) ..< cursor)
        case .ctrl("r"): pending = [key]
        default: return false
        }
        return true
    }

    private func replaceKey(_ key: VimKey) -> Bool {
        switch key {
        case .escape: leaveInsert()
        case let .char(character): replaceNext(with: Array(String(character).utf16))
        case let .text(text): for character in text { replaceNext(with: Array(String(character).utf16)) }
        case .enter: replaceNext(with: [10])
        case .backspace, .ctrl("h"):
            if let old = insertion?.replaced.popLast(), let new = insertion?.typed.popLast() {
                let start = cursor - new.count
                put(old, over: start ..< cursor)
                cursor = start
            } else {
                cursor = max(buffer.lineStart(cursor), buffer.previous(cursor))
            }
        default: return false
        }
        return true
    }

    private func replaceNext(with new: [UInt16]) {
        // A line break goes in between; so does typing past the line's end.
        let grows = new == [10] || cursor == buffer.lineEnd(cursor)
        let end = grows ? cursor : buffer.next(cursor)
        insertion?.replaced.append(Array(buffer.units[cursor ..< end]))
        insertion?.typed.append(new)
        put(new, over: cursor ..< end)
    }

    private func dropUnusedIndent() {
        guard cursor == insertion?.indentedTo, buffer.isBlankLine(cursor), cursor == buffer.lineEnd(cursor) else { return }
        put([], over: buffer.lineStart(cursor) ..< cursor)
    }

    private func leaveInsert() {
        defer {
            mode = .normal
            insertion = nil
        }
        guard let insertion else { return }
        var typed: [UInt16] = []
        if mode == .replace {
            typed = insertion.typed.flatMap { $0 }
        } else {
            dropUnusedIndent()
            typed = VimEdit(
                from: insertion.base, to: buffer.units,
                keepingBefore: insertion.at, keepingAfter: buffer.count - cursor
            )?.new ?? []
        }
        if !typed.isEmpty {
            let again = min(insertion.count - 1, max(1, Self.mostRepeated / typed.count))
            if again > 0 {
                let one = (insertion.opensLine ? [10] + buffer.indent(cursor) : []) + typed
                if mode == .replace {
                    for _ in 0 ..< min(again, 1000) { for character in insertion.typed { replaceNext(with: character) } }
                } else {
                    put(Array(repeatElement(one, count: again).joined()), over: cursor ..< cursor)
                }
            }
        }
        let keys: [VimKey] = (typed.isEmpty ? [] : [.text(String(decoding: typed, as: UTF16.self))]) + [.escape]
        if replaying == 0 {
            recording?.keys += keys
            if var building {
                building.keys += keys
                lastRepeat = building
            }
            building = nil
        }
        // Off the character it was before, but never onto the line above.
        marks["^"] = cursor
        if cursor > buffer.lineStart(cursor) { cursor = buffer.previous(cursor) }
    }

    // MARK: Commands

    func cancel() {
        pending = []
        prompt = nil
    }

    private func command(_ key: VimKey) {
        if let prompt {
            switch key {
            case .escape: return cancel()
            case .backspace, .ctrl("h"):
                pending.removeLast()
                if pending.count <= prompt { cancel() }
                return
            case .ctrl("u"): pending.removeSubrange((prompt + 1)...); return
            case .up, .down:
                // The last command again; there is no list to walk through.
                if pending[prompt] == .char(":"), let last = history.last, key == .up {
                    pending.replaceSubrange((prompt + 1)..., with: last.map { .char($0) })
                }
                return
            case .enter, .char, .text: break
            default: return
            }
        } else if key == .escape {
            if pending.isEmpty, mode != .normal { leaveVisual() }
            return cancel()
        }
        pending.append(key)
        // Read again from its first key until it makes a whole command, which
        // then runs at once: nothing changes while it is still being typed.
        var reader = VimReader(keys: pending)
        do {
            let wasVisual = mode != .normal
            let covered: (lines: Int, units: Int, linewise: Bool)? = wasVisual ? extent() : nil
            let typed = pending
            prompt = nil
            let changesText = try run(&reader)
            pending = []
            if changesText, replaying == 0 {
                let made = Repeat(count: reader.count, keys: Array(typed[reader.countLength...]), visual: covered)
                if mode == .insert || mode == .replace { building = made } else { lastRepeat = made }
            }
        } catch VimReader.Stop.incomplete {
            prompt = reader.prompt
        } catch {
            failed = true
            cancel()
        }
    }

    func leaveVisual() {
        lastVisual = (anchor, cursor, mode)
        marks["<"] = min(anchor, cursor)
        marks[">"] = max(anchor, cursor)
        mode = .normal
        goal = nil
    }

    private func extent() -> (lines: Int, units: Int, linewise: Bool) {
        let low = min(anchor, cursor)
        let high = max(anchor, cursor)
        let lines = buffer.units[low ..< min(high, buffer.count)].filter { $0 == 10 }.count
        return (lines, high - (lines == 0 ? low : buffer.lineStart(high)), mode == .visualLine)
    }

    func repeatLast(count: Int?) {
        guard var last = lastRepeat else { return }
        if let count { last.count = count }
        replaying += 1
        defer { replaying -= 1 }
        pending = []
        if let visual = last.visual {
            anchor = cursor
            mode = visual.linewise ? .visualLine : .visual
            let line = buffer.lineStart(cursor, by: visual.lines)
            cursor = visual.lines == 0
                ? min(cursor + visual.units, max(cursor, buffer.resting(buffer.lineEnd(cursor))))
                : buffer.resting(buffer.offset(line: line, column: visual.units))
        }
        let digits = last.count.map { String($0).map { VimKey.char($0) } } ?? []
        play(digits + last.keys)
        lastRepeat = last
    }

    /// Recorded keys, as if pressed. Runs inside the command that asked.
    func play(_ keys: [VimKey]) {
        for key in keys {
            press(key)
            if failed { return }
        }
    }

    private static func spelled(_ key: VimKey) -> String {
        switch key {
        case let .char(character): return String(character)
        case let .ctrl(character): return "^\(character.uppercased())"
        case let .text(text): return text
        default: return ""
        }
    }
}

/// Reads a command off the keys typed so far.
struct VimReader {
    enum Stop: Error { case incomplete, invalid }

    let keys: [VimKey]
    var index = 0
    /// Where a `:` or `/` line starts, once one does.
    var prompt: Int? = nil
    /// The count a command opens with, and how many keys it took.
    var count: Int? = nil
    var countLength = 0

    init(keys: [VimKey]) { self.keys = keys }

    mutating func next() throws -> VimKey {
        guard index < keys.count else { throw Stop.incomplete }
        defer { index += 1 }
        return keys[index]
    }

    mutating func character() throws -> Character {
        switch try next() {
        case let .char(character): return character
        case .enter: return "\n"
        case let .text(text) where text.count == 1: return text.first!
        default: throw Stop.invalid
        }
    }

    /// A count, when there is one. A leading 0 is a motion, not a number.
    mutating func number() -> Int? {
        var value: Int? = nil
        while index < keys.count, case let .char(character) = keys[index], character.isASCII, let digit = character.wholeNumberValue {
            if value == nil, digit == 0 { break }
            // Enough for any file, and never an overflow.
            value = min(1_000_000, (value ?? 0) * 10 + digit)
            index += 1
        }
        return value
    }

    /// The rest of a line begun by the key just read, up to Return.
    mutating func line() throws -> String {
        prompt = index - 1
        var line = ""
        while true {
            switch try next() {
            case .enter: return line
            case let .char(character): line.append(character)
            case let .text(text): line += text
            default: throw Stop.invalid
            }
        }
    }
}
