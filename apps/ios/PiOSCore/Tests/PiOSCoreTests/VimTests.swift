import XCTest
@testable import PiOSCore

/// Texts are written with `|` where the cursor is, before and after.
final class VimTests: XCTestCase {
    private func editor(_ marked: String) -> VimEditor {
        let at = marked.distance(from: marked.startIndex, to: marked.firstIndex(of: "|")!)
        let vim = VimEditor(marked.replacingOccurrences(of: "|", with: ""))
        let offset = String(marked.prefix(at)).utf16.count
        vim.sync(units: vim.units, selection: offset ..< offset)
        return vim
    }

    private func marked(_ vim: VimEditor) -> String {
        var units = vim.units
        units.insert(contentsOf: "|".utf16, at: vim.cursor)
        return String(decoding: units, as: UTF16.self)
    }

    /// `§` in `keys` is Escape.
    private func press(_ keys: String, _ vim: VimEditor) {
        for part in keys.split(separator: "§", omittingEmptySubsequences: false).enumerated() {
            if part.offset > 0 { vim.press(.escape) }
            vim.type(String(part.element))
        }
    }

    private func check(_ before: String, _ keys: String, _ after: String, file: StaticString = #filePath, line: UInt = #line) {
        let vim = editor(before)
        press(keys, vim)
        XCTAssertEqual(marked(vim), after, keys, file: file, line: line)
    }

    func testMotions() {
        check("|one two.three four", "w", "one |two.three four")
        check("|one two.three four", "3w", "one two.|three four")
        check("|one two.three four", "2W", "one two.three |four")
        check("|one two", "e", "on|e two")
        check("one two.three| four", "b", "one two.|three four")
        check("one two.three| four", "B", "one |two.three four")
        check("one tw|o", "ge", "on|e two")
        check("a|\n\nb", "w", "a\n|\nb")
        check("  one tw|o", "0", "|  one two")
        check("  one tw|o", "^", "  |one two")
        check("|one two  ", "$", "one two | ")
        check("|one two  ", "g_", "one tw|o  ")
        check("|a(b)c", "f)", "a(b|)c")
        check("|a(b)c", "t)", "a(|b)c")
        check("|a,b,c,d", "f,;", "a,b|,c,d")
        check("|a,b,c,d", "t,;", "a,|b,c,d")
        check("a,b,c|,d", "F,", "a,b|,c,d")
        check("|if (a[1]) {}", "%", "if (a[1]|) {}")
        check("one\ntwo\nthree|", "gg", "|one\ntwo\nthree")
        check("|one\n  two\n", "G", "one\n  |two\n")
        check("|one\ntwo\nthree", "2G", "one\n|two\nthree")
        check("|a\nb\n\nc", "}", "a\nb\n|\nc")
        check("a\n\nb\n|c", "{", "a\n|\nb\nc")
    }

    func testVerticalMotionKeepsItsColumn() {
        check("abcd|e\nx\nabcde", "jj", "abcde\nx\nabcd|e")
        check("|abcde\nxy\nabcdefg", "$jj", "abcde\nxy\nabcdef|g")
        check("one\n|two", "j", "one\n|two")
    }

    func testDeletes() {
        check("|one two three", "dw", "|two three")
        check("|one two three", "d2w", "|three")
        check("|one two three", "2dw", "|three")
        check("one |two\nthree", "dw", "one| \nthree")
        check("one t|wo", "daw", "on|e")
        check("one |two three", "de", "one | three")
        check("one two| three", "db", "one | three")
        check("on|e two", "D", "o|n")
        check("|abc", "x", "|bc")
        check("ab|c", "x", "a|b")
        check("ab|c", "2X", "|c")
        check("|a(b)c", "dt)", "|)c")
        check("a|(b)c", "d%", "a|c")
        check("one\n|two\nthree", "dd", "one\n|three")
        check("one\ntwo\n|three", "dd", "one\n|two")
        check("one\ntwo\n|three\n", "dd", "one\ntwo\n|")
        check("|one\ntwo\nthree", "dj", "|three")
        check("one\ntwo\n|three", "dgg", "|")
        check("a\n|b\nc\n\nd", "d}", "a\n|\nd")
        check("|one", "dd", "|")
    }

    func testChanges() {
        check("|one two", "cwsix§", "si|x two")
        check("|one two", "ccnew§", "ne|w")
        check("  |one\ntwo", "ccnew§", "  ne|w\ntwo")
        check("one |two", "Cx§", "one |x")
        check("|abc", "sx§", "|xbc")
        check("a|bc", "rx", "a|xc")
        check("|abc", "2rx", "x|xc")
        check("|abc", "Rxy§", "x|yc")
        check("|aBc", "~~", "Ab|c")
        check("|one two", "gUw", "|ONE two")
        check("|One", "guu", "|one")
        check("|one\n  two\nthree", "J", "one| two\nthree")
        check("|one\ntwo\nthree", "3J", "one two| three")
        check("|one\ntwo", ">>", "  |one\ntwo")
        check("|one\n\ntwo", ">G", "  |one\n\n  two")
        check("    |one", "<<", "  |one")
    }

    func testInserting() {
        check("a|b", "ix§", "a|xb")
        check("a|b", "ax§", "ab|x")
        check("  a|b", "Ix§", "  |xab")
        check("|ab", "Ax§", "ab|x")
        check("  |a\nb", "onew§", "  a\n  ne|w\nb")
        check("  |a", "Onew§", "  ne|w\n  a")
        check("|", "3ix§", "xx|x")
        check("|a", "2ob§", "a\nb\n|b")
        // An indent nobody used does not stay behind.
        check("  |a", "o§", "  a\n|")
        check("  |a", "Ab\nc§", "  ab\n  |c")
        check("  |a", "A\n\nc§", "  a\n\n  |c")
    }

    func testTextObjects() {
        check("a \"b |c\" d", "di\"", "a \"|\" d")
        check("a \"b |c\" d", "da\"", "a |d")
        check("f(a, |b)", "ci(x§", "f(|x)")
        check("f(a, |b)", "dab", "|f")
        check("{\n  |a\n  b\n}", "di{", "{\n|}")
        check("f(a, (|b))", "d2i(", "f(|)")
        check("a\n\nb|\nc\n\nd", "dip", "a\n\n|\nd")
        check("a\n\nb|\nc\n\nd", "dap", "a\n\n|d")
        check("one |two three", "diw", "one | three")
    }

    func testRowsOnScreen() {
        /// Shown ten characters wide.
        func check(_ before: String, _ keys: String, _ after: String, line: UInt = #line) {
            let vim = editor(before)
            vim.place = { [unowned vim] at in
                let above = String(decoding: vim.units[..<at], as: UTF16.self).components(separatedBy: "\n")
                let rows = above.dropLast().reduce(0) { $0 + max(1, ($1.utf16.count + 9) / 10) }
                let column = above.last!.utf16.count
                return VimPlace(x: Double(column % 10 * 8), y: Double((rows + column / 10) * 20), height: 20)
            }
            press(keys, vim)
            XCTAssertEqual(marked(vim), after, keys, line: line)
        }
        let text = "0123456789abcdefghijklmno\nxy"
        check("012|3456789abcdefghijklmno\nxy", "gj", "0123456789abc|defghijklmno\nxy")
        check("012|3456789abcdefghijklmno\nxy", "2gj", "0123456789abcdefghijklm|no\nxy")
        // Past a short row it comes back to where it was across.
        check("0123456|789abcdefghijklmno\nxy", "gjgjgjgkgk", "0123456789abcdefg|hijklmno\nxy")
        check("0123456789abcdefghijklmno\nx|y", "gk", "0123456789abcdefghijk|lmno\nxy")
        check("0123456789abc|defghijklmno\nxy", "gk", "012|3456789abcdefghijklmno\nxy")
        check("|" + text, "gk", "|" + text)
        check("012|3456789abcdefghijklmno\nxy", "j", "0123456789abcdefghijklmno\nx|y")
        check("0123456789abc|defghijklmno\nxy", "g0", "0123456789|abcdefghijklmno\nxy")
        check("0123456789abc|defghijklmno\nxy", "g$", "0123456789abcdefghi|jklmno\nxy")
        check("012|3456789abcdefghijklmno\nxy", "dgj", "012|defghijklmno\nxy")
        check("one\n\nt|wo", "gkgk", "o|ne\n\ntwo")
        // Nothing shows it, so a line is one row.
        self.check("a|b\ncd", "gj", "ab\nc|d")
    }

    func testRegisters() {
        check("|one two", "dwP", "one| two")
        check("|one\ntwo", "yyp", "one\n|one\ntwo")
        check("one\n|two", "yyp", "one\ntwo\n|two")
        check("one\n|two", "yyP", "one\n|two\ntwo")
        check("|one\ntwo", "ddp", "two\n|one")
        check("|ab", "xp", "b|a")
        check("|one two", "ywwP", "one one| two")
        check("|one\ntwo", "\"ayyj\"byyk\"bp", "one\n|two\ntwo")
        check("|one\ntwo", "\"ayyj\"Ayy\"ap", "one\ntwo\n|one\ntwo")
        // A delete does not take what was yanked.
        check("|one\ntwo", "yyjdd\"0p", "one\n|one")
        check("|ab", "yl3p", "aaa|ab")
        // The deletes before the last are kept, the newest first.
        check("|a\nb\nc", "dddd\"2p", "c\n|a")
    }

    func testTheClipboardIsItsOwnRegister() {
        let vim = editor("|one two")
        var clipboard = "x"
        vim.readClipboard = { clipboard }
        vim.writeClipboard = { clipboard = $0 }
        press("yw", vim)
        XCTAssertEqual(clipboard, "x")
        press("\"+yw", vim)
        XCTAssertEqual(clipboard, "one ")
        clipboard = "new"
        press("\"+P", vim)
        XCTAssertEqual(vim.text, "newone two")
    }

    func testVisualMode() {
        check("|one two", "ved", "| two")
        check("|one\ntwo\nthree", "Vjd", "|three")
        check("|one two", "vlly$p", "one twoon|e")
        check("o|ne two", "viwU", "|ONE two")
        check("|one two", "vecx§", "|x two")
        check("on|e", "vohd", "|o")
        check("|a b c", "vwrx", "|xxx c")
        check("|one\ntwo", "Vj>", "  |one\n  two")
        check("|one two", "yiwwviwp", "one on|e")
        check("|one\ntwo\n", "v$d", "|two\n")
        check("|abc", "vl§d$", "|a")
    }

    func testTheSelectionCoversTheCharacterUnderTheCursor() {
        let vim = editor("a|bcd\nef")
        press("vl", vim)
        XCTAssertEqual(vim.selection, 1 ..< 3)
        press("V", vim)
        XCTAssertEqual(vim.selection, 0 ..< 5)
        press("§", vim)
        XCTAssertTrue(vim.selection.isEmpty)
        XCTAssertEqual(vim.mode, .normal)
    }

    func testUndoTakesBackAWholeCommand() {
        let vim = editor("|one two")
        press("cwthree four§", vim)
        press("w", vim)
        press("dw", vim)
        press("u", vim)
        XCTAssertEqual(vim.text, "three four two")
        press("u", vim)
        XCTAssertEqual(vim.text, "one two")
        press("u", vim)
        XCTAssertEqual(vim.status, "Already at the oldest change.")
        vim.press(.ctrl("r"))
        XCTAssertEqual(vim.text, "three four two")
        press("x", vim)
        vim.press(.ctrl("r"))
        XCTAssertEqual(vim.status, "Already at the newest change.")
    }

    func testRepeating() {
        check("|a b c d", "dw..", "|d")
        check("|one two three", "cwx§w.w.", "x x |x")
        check("|a\nb\nc", "A;§j.j.", "a;\nb;\nc|;")
        check("|abcdef", "x3.", "|ef")
        check("|one\ntwo\nthree\nfour", "Vjd.", "|")
        check("|abcdef", "vld.", "|ef")
        check("|a\nb", "yyp.", "a\na\n|a\nb")
    }

    func testMacros() {
        check("|a\nb\nc\nd", "qqA;§jq@q", "a;\nb;\n|c\nd")
        check("|a\nb\nc", "qqA;§jq9@q", "a;\nb;\nc|;")
        check("|1\n1", "qqddpq", "1\n|1")
    }

    func testNumbers() {
        let vim = editor("|top: 9px")
        vim.press(.ctrl("a"))
        XCTAssertEqual(marked(vim), "top: 1|0px")
        press("20", vim)
        vim.press(.ctrl("x"))
        XCTAssertEqual(marked(vim), "top: -1|0px")
    }

    func testMarks() {
        check("|one\ntwo\nthree", "majjdd'a", "|one\ntwo")
        check("one\nt|wo\nthree", "maggOnew§`a", "new\none\nt|wo\nthree")
        check("|one\ntwo\nthree", "G''", "|one\ntwo\nthree")
    }

    func testSearch() {
        check("|one two one", "/one\n", "one two |one")
        check("|one two one", "/one\nn", "|one two one")
        check("|a b a b a", "/a\nnN", "a b |a b a")
        check("one two |one", "?two\n", "one |two one")
        check("|foo food foo", "*", "foo food |foo")
        check("foo food |foo", "#", "|foo food foo")
        check("|Foo foo", "/foo\n", "Foo |foo")
        check("|foo Foo", "/Foo\n", "foo |Foo")
        check("|one two three", "d/th\n", "|three")
        let vim = editor("|one")
        press("/zzz\n", vim)
        XCTAssertEqual(vim.status, "Pattern not found: zzz")
        press("/[\n", vim)
        XCTAssertEqual(vim.status, "Not a pattern: [")
    }

    func testSubstitute() {
        check("|a a\na a", ":s/a/b/\n", "|b a\na a")
        check("|a a\na a", ":%s/a/b/g\n", "b b\n|b b")
        check("|a\na\na", ":2,3s/a/b\n", "a\nb\n|b")
        check("|one two", ":s/(\\w+) (\\w+)/\\2 \\1/\n", "|two one")
        check("|a/b", ":s#/#-#\n", "|a-b")
        check("|a\na\nb", "Vj:s/a/x/\n", "x\n|x\nb")
        check("|a,b", ":s/,/\\n/\n", "|a\nb")
        check("|cost", ":s/cost/$x & $/\n", "|$x cost $")
    }

    func testExCommands() {
        check("|one\ntwo\nthree", ":3\n", "one\ntwo\n|three")
        check("|one\ntwo\nthree", ":2,$d\n", "|one")
        check("|one\ntwo\nthree", ":$\n", "one\ntwo\n|three")
        let vim = editor("|one")
        press(":nope\n", vim)
        XCTAssertEqual(vim.status, "Not an editor command: nope")
        press(":wq", vim)
        XCTAssertEqual(vim.status, ":wq")
        vim.press(.backspace)
        XCTAssertEqual(vim.status, ":w")
        vim.press(.backspace)
        vim.press(.backspace)
        XCTAssertEqual(vim.status, "--NORMAL--")
    }

    func testFileCommands() {
        let vim = editor("|one")
        var asked: [VimRequest] = []
        vim.perform = {
            asked.append($0)
            return $0 == .close(discard: false) ? "Unsaved changes." : nil
        }
        press(":w\n:w!\n:wq\n:x\nZZ:q!\nZQ:e!\n", vim)
        XCTAssertEqual(asked, [
            .write(force: false), .write(force: true), .writeAndClose(force: false), .writeAndClose(force: false),
            .writeAndClose(force: false), .close(discard: true), .close(discard: true), .reload(force: true),
        ])
        press(":q\n", vim)
        XCTAssertEqual(vim.status, "Unsaved changes.")
        asked = []
        press(":w other.txt\n", vim)
        XCTAssertEqual(asked, [])
        XCTAssertEqual(vim.status, ":w takes no file name here.")
    }

    func testAReadOnlyFileIsForReading() {
        let vim = editor("|one two")
        vim.readOnly = true
        press("wx", vim)
        XCTAssertEqual(marked(vim), "one |two")
        XCTAssertEqual(vim.status, "This file is read only.")
        press("i", vim)
        XCTAssertEqual(vim.mode, .normal)
        press("viwy", vim)
        XCTAssertEqual(vim.status, "--NORMAL--")
    }

    /// The view types letters itself, and says so afterwards.
    func testWhatTheViewDoesOnItsOwn() {
        let vim = editor("|one two")
        press("cw", vim)
        XCTAssertFalse(vim.press(.char("x")), "a letter in insert mode is the view's")
        vim.sync(units: Array("xyz two".utf16), selection: 3 ..< 3)
        vim.press(.escape)
        XCTAssertEqual(marked(vim), "xy|z two")
        press("w.", vim)
        XCTAssertEqual(marked(vim), "xyz xy|z")
        press("uu", vim)
        XCTAssertEqual(vim.text, "one two")

        vim.sync(units: vim.units, selection: 1 ..< 3)
        XCTAssertEqual(vim.mode, .visual)
        XCTAssertEqual(vim.selection, 1 ..< 3)
        vim.sync(units: vim.units, selection: 7 ..< 7)
        XCTAssertEqual(vim.mode, .normal)
        XCTAssertEqual(marked(vim), "one tw|o")

        vim.sync(units: Array("pasted".utf16), selection: 6 ..< 6)
        press("u", vim)
        XCTAssertEqual(vim.text, "one two")
    }

    func testComposingAMessage() {
        let vim = VimEditor("a draft")
        vim.compose("a draft")
        XCTAssertNil(vim.note, "ready to type")
        press("s§", vim)
        XCTAssertEqual(marked(vim), "a draft|s")
        XCTAssertEqual(vim.note, "normal")

        // A completion goes on where it ends, and can be undone.
        vim.compose("a draft @README.md ")
        press("now§", vim)
        XCTAssertEqual(marked(vim), "a draft @README.md no|w")
        press("uu", vim)
        XCTAssertEqual(vim.text, "a drafts")

        // A message sent does not come back.
        vim.compose("")
        XCTAssertNil(vim.note)
        press("§u", vim)
        XCTAssertEqual(vim.text, "")
        XCTAssertFalse(vim.isWaiting)
        press("d", vim)
        XCTAssertTrue(vim.isWaiting)
    }

    func testCharactersOfSeveralUnits() {
        check("|👩‍👩‍👧é世", "l", "👩‍👩‍👧|é世")
        check("👩‍👩‍👧é|世", "hh", "|👩‍👩‍👧é世")
        check("|👩‍👩‍👧é世", "xx", "|世")
        check("ab\n|👋👋", "lk", "a|b\n👋👋")
        check("a|é", "rx", "a|x")
    }

    func testInsertModeKeys() {
        let vim = editor("|")
        press("ione two", vim)
        vim.press(.ctrl("w"))
        XCTAssertEqual(vim.text, "one ")
        vim.press(.ctrl("u"))
        XCTAssertEqual(vim.text, "")
        press("a§", vim)
        press("yl", vim)
        press("A", vim)
        vim.press(.ctrl("r"))
        press("\"", vim)
        XCTAssertEqual(vim.text, "aa")
        vim.press(.ctrl("c"))
        XCTAssertEqual(vim.mode, .normal)
    }

    func testAnEmptyTextTakesEveryKey() {
        for key in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789$^%*#(){}[]<>-+_=|~`'\";,./?!&@" {
            for second in "aewg(\"\n" {
                let vim = editor("|")
                press("\(key)\(second)x§§p", vim)
                XCTAssertLessThanOrEqual(vim.cursor, vim.units.count)
            }
        }
    }
}
