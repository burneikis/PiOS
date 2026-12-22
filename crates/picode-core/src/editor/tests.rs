//! Each case is what vim does with the same text and keys. `|` marks the cursor.

use super::*;

fn open(marked: &str) -> Editor {
    let at = marked.chars().position(|c| c == '|').expect("a cursor");
    let mut e = Editor::new(&marked.replacen('|', "", 1));
    e.cursor = at;
    e
}

fn press(e: &mut Editor, keys: &str) -> Vec<Effect> {
    let mut effects = Vec::new();
    let mut rest = keys;
    while let Some(c) = rest.chars().next() {
        let named = rest.strip_prefix('<').and_then(|r| r.split_once('>')).filter(|(name, _)| name.len() > 1 && !name.contains('<'));
        let key = match named {
            Some((name, after)) => {
                rest = after;
                Key::parse(name).unwrap()
            }
            None => {
                rest = &rest[c.len_utf8()..];
                if c == ' ' { Key::plain("Space") } else { Key::plain(c.to_string()) }
            }
        };
        effects.extend(e.key(&key));
    }
    effects
}

fn shown(e: &Editor) -> String {
    let mut text: Vec<char> = e.text().chars().collect();
    text.insert(e.cursor(), '|');
    text.into_iter().collect()
}

#[track_caller]
fn check(before: &str, keys: &str, after: &str) {
    let mut e = open(before);
    press(&mut e, keys);
    assert_eq!(shown(&e), after, "{before:?} {keys}");
}

#[test]
fn moves_by_words_and_lines() {
    check("|one two.three", "w", "one |two.three");
    check("|one two.three", "2w", "one two|.three");
    check("|one two.three", "W", "one |two.three");
    check("|one two", "e", "on|e two");
    check("|one two", "2e", "one tw|o");
    check("one two|", "b", "one |two");
    check("one tw|o", "ge", "on|e two");
    check("|one\n\n  two", "w", "one\n|\n  two");
    check("|one\n\n  two", "2w", "one\n\n  |two");
    check("  |one two", "0", "|  one two");
    check("|  one two", "^", "  |one two");
    check("|one two", "$", "one tw|o");
    check("a|b\nc\nde", "jj", "ab\nc\nd|e");
    check("|ab\nc\nde", "$jj", "ab\nc\nd|e");
    check("|a\nb\nc", "G", "a\nb\n|c");
    check("a\nb\n|c", "gg", "|a\nb\nc");
    check("|a\nb\nc", "2G", "a\n|b\nc");
    check("|a\nb\n\nc", "}", "a\nb\n|\nc");
    check("a\n\nb\n|c", "{", "a\n|\nb\nc");
}

/// Found by running random keys through this and nvim side by side.
#[test]
fn agrees_with_nvim_where_it_once_did_not() {
    check("a\n\n|\nb", "dw", "a\n\n|b");
    check("a\n|\nb", "d$", "a\n|\nb");
    check("ab\n|\nc", "dge", "|a\nc");
    check("  |a\nb", "d$vjcx<Escape>", " |x");
    check("on|e\ntwo", "v$d", "on|two");
    check("one\n |two\nx", "daw", "one\n| \nx");
    check("x = |\"a\";", "da\"", "x =|;");
    check("|a\n", "cwx<Escape>", "|x\n");
    check("\n|", "cwx<Escape>", "\n|x");
    check("|ab c", "guiw.", "|ab c");
    check("a|bcd\nefgh", "<Ctrl-v>jd0.", "|cd\ngh");
    check("|one\ntwo", "yiwVp", "|one\ntwo");
    check("|Two two", "*", "Two |two");
}

#[test]
fn finds_characters_and_brackets() {
    check("|a.b.c", "f.", "a|.b.c");
    check("|a.b.c", "2f.", "a.b|.c");
    check("|a.b.c", "t.;", "a.|b.c");
    check("a.|b.c", "F.,", "a.b|.c");
    check("|f(a, (b))", "%", "f(a, (b)|)");
    check("f(a, (b)|)", "%", "f|(a, (b))");
    check("|abc", "fx", "|abc");
}

#[test]
fn deletes_and_changes() {
    check("|one two", "dw", "|two");
    check("one |two\nthree", "dw", "one| \nthree");
    check("|one two three", "2dw", "|three");
    check("|one two three", "d2w", "|three");
    check("|one two", "cwx<Escape>", "|x two");
    check("|a b", "cwxy<Escape>", "x|y b");
    check("on|e two", "D", "o|n");
    check("a\n|b\nc", "dd", "a\n|c");
    check("a\n|b", "dd", "|a");
    check("|a", "dd", "|");
    check("|a\nb\nc", "2dd", "|c");
    check("|a\nb\nc", "dj", "|c");
    check("  |a\nb", "ccx<Escape>", "  |x\nb");
    check("|a.b.c", "df.", "|b.c");
    check("|a.b.c", "dt.", "|.b.c");
    check("|abc", "xx", "|c");
    check("ab|c", "X", "a|c");
    check("|a\nb\n\nc", "d}", "|\nc");
    check("x |a\nb\n\nc", "d}", "x| \n\nc");
    check("|a b", "dl", "| b");
    check("|foo(bar)", "d%", "|");
}

#[test]
fn text_objects() {
    check("one t|wo three", "diw", "one | three");
    check("one t|wo three", "daw", "one |three");
    check("one tw|o", "daw", "on|e");
    check("f(|a, b)", "di(", "f(|)");
    check("f(a, |b)", "ci(x<Escape>", "f(|x)");
    check("f(|a)", "da(", "|f");
    check("f({ |a })", "di{", "f({|})");
    check("fn x() {\n  a|b;\n  c;\n}", "di{", "fn x() {\n|}");
    check("fn x() {\n  a|b;\n}", "ci{z<Escape>", "fn x() {\n  |z\n}");
    check("x = \"a |b\"", "di\"", "x = \"|\"");
    check("x |= \"a b\"", "ci\"n<Escape>", "x = \"|n\"");
    check("a\n\n|b\nc\n\nd", "dap", "a\n\n|d");
    check("a\n\n|b\nc\n\nd", "dip", "a\n\n|\nd");
    check("|a", "di(", "|a");
}

#[test]
fn puts_what_was_deleted() {
    check("|one two", "dwP", "one| two");
    check("|a\nb", "ddp", "b\n|a");
    check("a\n|b", "ddP", "|b\na");
    check("|a\nb", "yyjp", "a\nb\n|a");
    check("|ab", "x2p", "ba|a");
    check("|a\nb\nc", "yjGp", "a\nb\nc\n|a\nb");
    check("|one two", "yiww\"_diwp", "one on|e");
    check("|one two", "yiwwviwp", "one on|e");
    check("|a\nb\nc", "yyjVp", "a\n|a\nc");
}

#[test]
fn yanks_reach_the_clipboard_and_deletes_do_not() {
    let mut e = open("|one two\nx");
    assert_eq!(press(&mut e, "yiw"), [Effect::Copy("one".into())]);
    assert_eq!(press(&mut e, "yy"), [Effect::Copy("one two\n".into())]);
    assert_eq!(press(&mut e, "Y"), [Effect::Copy("one two".into())]);
    assert_eq!(press(&mut e, "dw"), []);
    assert_eq!(press(&mut e, "\"+dw"), [Effect::Copy("two".into())]);
    assert_eq!(press(&mut e, "\"+p"), [Effect::PasteClipboard { before: false }]);
    e.paste("new\n", false);
    assert_eq!(e.text(), "\nnew\nx");
}

#[test]
fn types_with_indentation() {
    check("|", "iab<Escape>", "a|b");
    check("|a", "Ab<Enter>c<Escape>", "ab\n|c");
    check("  a|", "A {<Enter>b<Enter>}<Escape>", "  a {\n    b\n  |}");
    check("f(|)", "i<Enter>x<Escape>", "f(\n  |x\n)");
    check("  |a", "ob<Escape>", "  a\n  |b");
    check("  |a", "Ob<Escape>", "  |b\n  a");
    check("  |a", "o<Enter>b<Escape>", "  a\n\n  |b");
    check("|", "i<Tab>x<Backspace><Backspace>y<Escape>", "|y");
    check("|", "ione two<Ctrl-w>x<Escape>", "one |x");
    check("|", "3iab<Escape>", "ababa|b");
    check("a|b", "i<Backspace><Escape>", "|b");
    check("a\n|b", "i<Backspace><Escape>", "|ab");
}

#[test]
fn indents_as_the_file_does() {
    assert_eq!(insert::indent_unit("a\n\tb\n\tc"), "\t");
    assert_eq!(insert::indent_unit("a:\n    b\n        c"), "    ");
    assert_eq!(insert::indent_unit("a\n  b\n    c"), "  ");
    assert_eq!(insert::indent_unit("a"), "  ");
    check("|a\nb", ">>", "  |a\nb");
    check("  |a", "<<", "|a");
    check("|a\nb", ">j", "  |a\n  b");
}

#[test]
fn undoes_a_command_at_a_time() {
    check("|a", "ibc<Escape>u", "|a");
    check("|a", "ibc<Escape>xu", "b|ca");
    check("|a", "ibc<Escape>xuu<Ctrl-r>", "|bca");
    check("one |two", "dwbu", "one |two");
    check("|a\nb\nc", "2ddu", "|a\nb\nc");
    let mut e = open("|a");
    assert!(!e.is_modified());
    press(&mut e, "x");
    assert!(e.is_modified());
    press(&mut e, "u");
    assert!(!e.is_modified());
    press(&mut e, "<Ctrl-r>");
    e.mark_saved();
    assert!(!e.is_modified());
    press(&mut e, "u");
    assert!(e.is_modified());
}

#[test]
fn repeats_the_last_change() {
    check("|a b c", "dw.", "|c");
    check("|a b c", "cwx<Escape>w.", "x |x c");
    check("|a\nb\nc", "A;<Escape>j.j.", "a;\nb;\nc|;");
    check("|abcdef", "vld.", "|ef");
    check("|a\nb\nc\nd", "Vjd.", "|");
    check("|a b c d", "dwyl2.", "|d");
    check("|a.a.a", "f.r-;.", "a-a|-a");
    check("|abc", "xu.", "|bc");
}

#[test]
fn selects() {
    check("|one two", "wvd", "one |wo");
    check("|one two", "ved", "| two");
    check("|a\nb\nc", "Vjd", "|c");
    check("a|bc", "vhd", "|c");
    check("f(a, |b)", "vi(d", "f(|)");
    check("one t|wo", "viwU", "one |TWO");
    check("|a\nb", "Vj>", "  a\n|  b");
    check("|a\nb", "Vj>><Escape>", "    a\n|    b");
    check("|ab\ncd", "vjrx", "|xx\nxd");
    check("|a\nb\nc", "VjJ", "a| b\nc");
    check("|abc", "vl<Escape>0gvd", "|c");
}

#[test]
fn selects_blocks() {
    check("|abc\ndef", "<Ctrl-v>jld", "|c\nf");
    check("|abc\ndef", "<Ctrl-v>jIx<Escape>", "|xabc\nxdef");
    check("a|bc\ndef", "<Ctrl-v>jAx<Escape>", "a|bxc\ndexf");
    check("a|bc\n\nd", "<Ctrl-v>jjAx<Escape>", "a|bxc\n  x\nd x");
    check("|abc\ndef", "<Ctrl-v>jcx<Escape>", "|xbc\nxef");
    check("|a\nbcd", "<Ctrl-v>j$A;<Escape>", "|a;\nbcd;");
    check("|abc\ndef", "<Ctrl-v>jy$p", "abc|a\ndefd");
    let mut e = open("a|bc\ndef");
    press(&mut e, "<Ctrl-v>jl");
    assert_eq!(e.selections(), [1..3, 5..7]);
}

#[test]
fn searches() {
    check("|a foo Foo", "/foo<Enter>", "a |foo Foo");
    check("|a foo Foo", "/Foo<Enter>", "a foo |Foo");
    check("|a foo Foo", "/foo<Enter>n", "a foo |Foo");
    check("|a foo Foo", "/foo<Enter>nN", "a |foo Foo");
    check("a |foo Foo", "/a<Escape>", "a |foo Foo");
    check("|foo food foo", "*", "foo food |foo");
    check("foo |foo", "?foo<Enter>", "|foo foo");
    check("|a foo", "d/foo<Enter>", "|foo");
    check("|f(x) (", "/(<Enter>", "f|(x) (");
    let mut e = open("|a b a");
    press(&mut e, "/a<Enter>");
    assert_eq!(e.search_matches(), [0..1, 4..5]);
    press(&mut e, "<Escape>");
    assert!(e.search_matches().is_empty());
    press(&mut e, "n");
    assert_eq!(e.search_matches().len(), 2);
    press(&mut e, "/zzz<Enter>");
    assert_eq!(e.message(), Some("Not found"));
}

#[test]
fn runs_commands() {
    check("|a\nb\nc", ":2<Enter>", "a\n|b\nc");
    check("|aXa\naXa", ":%s/a/b/g<Enter>", "bXb\n|bXb");
    check("|aa\naa", ":s/a/b/<Enter>", "|ba\naa");
    check("|a\na\na", "Vj:s/a/b/<Enter>", "b\n|b\na");
    check("|foo bar", ":s/(\\w+) (\\w+)/\\2 \\1/<Enter>", "|bar foo");
    check("|aa", ":s/a/b/g<Enter>u", "|aa");
    let mut e = open("a  |\nb");
    assert_eq!(press(&mut e, ":w<Enter>"), [Effect::Save { then_quit: false, force: false }]);
    assert_eq!(e.text(), "a\nb");
    assert_eq!(press(&mut e, ":q<Enter>"), []);
    assert!(e.message().unwrap().contains("Not saved"));
    e.mark_saved();
    assert_eq!(press(&mut e, ":q<Enter>"), [Effect::Quit]);
    assert_eq!(press(&mut e, ":e src/a.rs<Enter>"), [Effect::Open("src/a.rs".into())]);
}

#[test]
fn moves_lines() {
    check("|a\nb\nc", "<Alt-j>", "b\n|a\nc");
    check("a\nb\n|c", "<Alt-k>", "a\n|c\nb");
    check("|a\nb", "<Alt-k>", "|a\nb");
    check("|a\nb\nc", "Vj<Alt-j>", "c\na\n|b");
    check("|a\nb\nc", "<Alt-j>u", "|a\nb\nc");
}

#[test]
fn joins_and_swaps_case() {
    check("|a\n  b", "J", "a| b");
    check("|f(\n)", "J", "f(|)");
    check("|a\nb\nc", "3J", "a b| c");
    check("|ab", "~", "A|b");
    check("|ab cd", "gUiw", "|AB cd");
    check("|AB\ncd", "guu", "|ab\ncd");
}

#[test]
fn jumps_to_labels() {
    let mut e = open("|foo bar baz bat");
    press(&mut e, "sba");
    // r, z and t could still be typed, so no label is one of them.
    let labels = e.labels();
    assert_eq!(labels.iter().map(|l| l.0).collect::<Vec<_>>(), [4, 8, 12]);
    assert!(labels.iter().all(|(_, l)| !"rzt".contains(*l)));
    press(&mut e, &labels[1].1.to_string());
    assert_eq!(shown(&e), "foo bar |baz bat");
    assert!(e.labels().is_empty() && !e.is_mid_command());
    check("|foo bar", "sbarx", "|foo bar");
    check("|foo bar", "dsba<Enter>", "|bar");
}

#[test]
fn goes_back_after_a_jump() {
    check("a|b\nb\nc", "G<Ctrl-o>", "a|b\nb\nc");
    check("a|b\nb\nc", "G<Ctrl-o><Tab>", "ab\nb\n|c");
}

#[test]
fn half_pages_centre_the_cursor() {
    let mut e = Editor::new(&"x\n".repeat(100));
    e.set_view(0, 20);
    assert_eq!(press(&mut e, "<Ctrl-d>"), [Effect::Scroll(Scroll::CursorToCentre)]);
    assert_eq!(e.cursor_place(), (10, 0));
    press(&mut e, "<Ctrl-u>");
    assert_eq!(e.cursor_place(), (0, 0));
}

#[test]
fn knows_when_a_key_is_part_of_something() {
    let mut e = open("|a b");
    assert!(!e.is_mid_command());
    for (keys, done) in [("f", "b"), ("d", "w"), ("i", "<Escape>"), ("/", "<Escape>"), ("r", "x"), ("s", "<Escape>")] {
        press(&mut e, keys);
        assert!(e.is_mid_command(), "{keys}");
        press(&mut e, done);
        assert!(!e.is_mid_command(), "{keys}{done}");
    }
    press(&mut e, "v");
    assert!(!e.is_mid_command());
}

#[test]
fn a_reload_keeps_the_cursor_with_its_text() {
    let mut e = open("one\ntwo\nth|ree");
    e.reload("zero\none\ntwo\nthree");
    assert_eq!(shown(&e), "zero\none\ntwo\nth|ree");
    assert!(!e.is_modified());
    press(&mut e, "u");
    assert_eq!(e.text(), "one\ntwo\nthree");
}

#[test]
fn edits_replayed_on_a_copy_give_the_same_text() {
    let start = "fn a() {\n  é one\n  two\n}\n";
    let mut e = Editor::new(start);
    let mut copy: Vec<char> = start.chars().collect();
    for keys in ["jwcwx<Escape>", "ddp", "u", "<Ctrl-r>", ":%s/o/ö/g<Enter>", "Vjd", "u", "ggOnew<Escape>", "."] {
        press(&mut e, keys);
        for edit in e.take_edits() {
            let end = edit.at + edit.removed.chars().count();
            assert_eq!(copy[edit.at..end].iter().collect::<String>(), edit.removed);
            copy.splice(edit.at..end, edit.inserted.chars());
        }
        assert_eq!(copy.iter().collect::<String>(), e.text(), "after {keys}");
    }
}

/// Whatever is typed, the editor must not panic or lose track of the cursor.
#[test]
fn random_keys_do_no_harm() {
    const KEYS: &[&str] = &[
        "h", "j", "k", "l", "w", "b", "e", "0", "$", "G", "gg", "ge", "{", "}", "%", "f(", "t)", ";", ",", "n", "N", "*",
        "d", "c", "y", "x", "X", "p", "P", "J", "u", "<Ctrl-r>", ".", "~", "r", "v", "V", "<Ctrl-v>", "i", "a", "I", "A",
        "o", "O", "(", ")", "p", "\"", "2", "3", ">", "<Escape>", "<Enter>", "<Backspace>", "<Tab>", "é", " ", "s",
        "<Alt-j>", "<Alt-k>", "<Ctrl-o>", "<Ctrl-d>", "<Ctrl-u>", "<Ctrl-w>", "D", "C", "S", "gv", "/a<Enter>", ":3<Enter>",
        ":%s/a/bb/g<Enter>", ":w<Enter>", "H", "L", "M", "gU",
    ];
    let mut seed = 7u64;
    for _ in 0..400 {
        let mut e = Editor::new("fn a(b) {\n  let c = \"d é\";\n\n\tx [1, 2]\n}\n\nlast");
        let mut typed = String::new();
        for _ in 0..60 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let keys = KEYS[(seed >> 33) as usize % KEYS.len()];
            typed.push_str(keys);
            press(&mut e, keys);
            assert!(e.cursor() <= e.text().chars().count(), "{typed}");
            assert!(e.selections().iter().all(|r| r.start <= r.end && r.end <= e.text().chars().count()), "{typed}");
            e.labels();
        }
    }
}

#[track_caller]
fn check_plain(before: &str, keys: &str, after: &str) {
    let mut e = open(before);
    e.set_vim(false);
    press(&mut e, keys);
    assert_eq!(shown(&e), after, "{before:?} {keys}");
    assert_eq!(e.mode(), Mode::Insert);
}

#[test]
fn without_vim_it_types_moves_and_selects() {
    check_plain("|b", "ja ", "ja |b");
    check_plain("one two|", "<Ctrl-Left>x", "one x|two");
    check_plain("on|e", "<Shift-Left><Shift-Left>x", "x|e");
    check_plain("one| two", "<Shift-Left><Left>x", "onx|e two");
    check_plain("|one", "<Shift-End><Right>x", "onex|");
    check_plain("abc|\nd\nefg", "<Down><Down>x", "abc\nd\nefgx|");
    check_plain("a\n|b", "<Left>x", "ax|\nb");
    check_plain("|one two", "<Ctrl-a><Backspace>", "|");
    check_plain("one two|", "<Ctrl-Backspace>", "one |");
    check_plain("|one two", "<Ctrl-Delete>", "|two");
    check_plain("|a\nb\nc", "<Shift-Down><Shift-Down><Tab>", "  a\n  b|\nc");
    check_plain("  a|b", "<Shift-Tab>", "a|b");
    check_plain("if {|", "<Enter>x", "if {\n  x|");
}

#[test]
fn without_vim_undo_goes_by_word() {
    check_plain("|", "one two<Ctrl-z>", "one |");
    check_plain("|", "one two<Ctrl-z><Ctrl-z><Ctrl-z>", "|");
    check_plain("|", "one two<Ctrl-z><Ctrl-Z>", "one |two");
    check_plain("ab|", "<Shift-Left>x<Ctrl-z>", "a|b");
}

#[test]
fn without_vim_the_clipboard_saving_and_finding_have_ctrl_keys() {
    let mut e = open("one |two");
    e.set_vim(false);
    assert_eq!(press(&mut e, "<Shift-End><Ctrl-c>"), [Effect::Copy("two".into())]);
    assert_eq!(e.selections(), [4..7]);
    e.insert_text("x\ny");
    assert_eq!(shown(&e), "one x\ny|");
    assert_eq!(press(&mut e, "<Ctrl-a><Ctrl-x>"), [Effect::Copy("one x\ny".into())]);
    press(&mut e, "<Ctrl-z>");
    assert_eq!(press(&mut e, "<Ctrl-s>"), [Effect::Save { then_quit: false, force: false }]);
    e.mark_saved();
    assert!(!e.is_modified());
    press(&mut e, "<Ctrl-Home><Ctrl-f>x<Enter>");
    assert_eq!(e.cursor(), 4);
    assert_eq!(press(&mut e, "<Escape>"), [], "the matches go first");
    assert_eq!(press(&mut e, "<Escape>"), [Effect::Leave]);
    press(&mut e, "<Ctrl-f>");
    e.insert_text("y\nz");
    assert_eq!(e.prompt().unwrap().text, "y");
}

#[test]
fn vim_goes_off_and_on_in_the_middle_of_anything() {
    for keys in ["", "ix", "v", "d", "Vj", "/o", "<Ctrl-v>jIx"] {
        let mut e = open("|one\ntwo");
        press(&mut e, keys);
        e.set_vim(false);
        assert!(e.selections().is_empty() && e.prompt().is_none(), "{keys}");
        press(&mut e, "z<Shift-Left>");
        e.set_vim(true);
        assert_eq!(e.mode(), Mode::Normal);
        assert!(e.selections().is_empty(), "{keys}");
        let typed = e.text();
        press(&mut e, "u");
        assert_ne!(e.text(), typed, "{keys}");
    }
}

#[test]
fn without_vim_a_reload_keeps_typing() {
    let mut e = open("one\n|two");
    e.set_vim(false);
    press(&mut e, "x");
    e.reload("zero\none\nxtwo");
    assert_eq!((shown(&e).as_str(), e.mode(), e.is_modified()), ("zero\none\nx|two", Mode::Insert, false));
    press(&mut e, "y<Ctrl-z>");
    assert_eq!(e.text(), "zero\none\nxtwo");
}
