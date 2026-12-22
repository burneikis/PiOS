use picode_core::terminal::*;

fn pal() -> TerminalPalette {
    let mut p = TerminalPalette::default();
    p.ansi[1] = Rgb::new(200, 10, 10);
    p.ansi[4] = Rgb::new(10, 10, 200);
    p.fg = Rgb::new(220, 220, 220);
    p.bg = Rgb::new(5, 6, 7);
    p
}

fn term(cols: u16, rows: u16) -> Terminal {
    Terminal::new(cols, rows, &pal())
}

fn feed(t: &mut Terminal, s: &str) {
    t.feed(s.as_bytes());
}

/// Key from a compact spec: `j`, `G`, `C-u`, `A-v`, `C-S-Space`, `Escape`.
fn key(spec: &str) -> TermKey {
    let mut k = TermKey::default();
    let mut rest = spec;
    loop {
        if let Some(r) = rest.strip_prefix("C-") {
            k.ctrl = true;
            rest = r;
        } else if let Some(r) = rest.strip_prefix("A-") {
            k.alt = true;
            rest = r;
        } else if let Some(r) = rest.strip_prefix("S-") {
            k.shift = true;
            rest = r;
        } else {
            break;
        }
    }
    k.name = rest.to_string();
    k
}

fn press(t: &mut Terminal, specs: &str) -> ViOutcome {
    let mut last = ViOutcome::None;
    const NAMED: [&str; 14] = [
        "Escape", "Enter", "Space", "Backspace", "Up", "Down", "Left", "Right", "Home", "End", "PageUp", "PageDown", "Tab", "Delete",
    ];
    for s in specs.split_whitespace() {
        if s.len() > 1 && !s.contains('-') && !NAMED.contains(&s) {
            for ch in s.chars() {
                last = t.vi_key(&key(&ch.to_string()));
            }
        } else {
            last = t.vi_key(&key(s));
        }
    }
    last
}

/// Type a search query char by char, then Enter.
fn search(t: &mut Terminal, prefix: &str, q: &str) {
    press(t, prefix);
    for ch in q.chars() {
        t.vi_key(&if ch == ' ' { key("Space") } else { key(&ch.to_string()) });
    }
    press(t, "Enter");
}

fn lines(t: &mut Terminal, from: u32, to: u32) {
    for i in from..=to {
        feed(t, &format!("line {i:03}\r\n"));
    }
}

const TEXT: &str = "alpha beta.gamma (delta) eps\r\n    indented  words\r\n\r\ntail end\r\n";

fn text_term() -> Terminal {
    let mut t = term(40, 10);
    feed(&mut t, TEXT);
    t
}

fn pos(t: &Terminal) -> (u16, u32) {
    let v = t.vi_state().unwrap();
    (v.col, v.screen_row)
}

fn selected(g: &Grid) -> Vec<(u16, u16)> {
    let mut v = Vec::new();
    for r in 0..g.rows {
        for c in 0..g.cols {
            if g.cell(c, r).selected {
                v.push((c, r));
            }
        }
    }
    v
}

// ---- plain terminal ----

#[test]
fn is_send() {
    fn s<T: Send>() {}
    s::<Terminal>();
}

#[test]
fn sgr_colours_resolve_to_palette() {
    let mut t = term(20, 4);
    feed(&mut t, "\x1b[31mR\x1b[0mN\x1b[34mB\x1b[0m\x1b[48;2;1;2;3mT\x1b[0m\x1b[38;5;196mX\x1b[38;5;232mG\x1b[0m");
    let g = t.snapshot();
    let p = pal();
    assert_eq!(g.cell(0, 0).fg, p.ansi[1]);
    assert_eq!(g.cell(0, 0).bg, p.bg);
    assert_eq!(g.cell(1, 0).fg, p.fg);
    assert_eq!(g.cell(2, 0).fg, p.ansi[4]);
    assert_eq!(g.cell(3, 0).bg, Rgb::new(1, 2, 3));
    assert_eq!(g.cell(4, 0).fg, Rgb::new(255, 0, 0));
    assert_eq!(g.cell(5, 0).fg, Rgb::new(8, 8, 8));
    assert_eq!(g.cell(0, 0).text, "R");
    assert_eq!(g.cell(10, 2).text, "");
    assert_eq!(g.cell(10, 2).bg, p.bg);
}

#[test]
fn set_palette_changes_resolution_and_generation() {
    let mut t = term(10, 2);
    feed(&mut t, "\x1b[31mR");
    let before = t.snapshot();
    let mut p = pal();
    p.ansi[1] = Rgb::new(1, 2, 3);
    p.bg = Rgb::new(9, 9, 9);
    t.set_palette(&p);
    let after = t.snapshot();
    assert_eq!(after.cell(0, 0).fg, Rgb::new(1, 2, 3));
    assert_eq!(after.cell(5, 1).bg, Rgb::new(9, 9, 9));
    assert_ne!(before.generation, after.generation);
}

#[test]
fn style_flags() {
    let mut t = term(20, 2);
    feed(&mut t, "\x1b[1mb\x1b[0m\x1b[2mf\x1b[0m\x1b[3mi\x1b[0m\x1b[4mu\x1b[0m\x1b[9ms\x1b[0mp");
    let g = t.snapshot();
    assert!(g.cell(0, 0).bold && !g.cell(0, 0).faint);
    assert!(g.cell(1, 0).faint && !g.cell(1, 0).bold);
    assert!(g.cell(2, 0).italic);
    assert!(g.cell(3, 0).underline);
    assert!(g.cell(4, 0).strike);
    let p = g.cell(5, 0);
    assert!(!p.bold && !p.faint && !p.italic && !p.underline && !p.strike && !p.inverse_applied);
}

#[test]
fn inverse_swaps_resolved_colours() {
    let mut t = term(10, 2);
    feed(&mut t, "\x1b[7mA\x1b[0m\x1b[31;7mB");
    let g = t.snapshot();
    let p = pal();
    assert!(g.cell(0, 0).inverse_applied);
    assert_eq!((g.cell(0, 0).fg, g.cell(0, 0).bg), (p.bg, p.fg));
    assert_eq!((g.cell(1, 0).fg, g.cell(1, 0).bg), (p.bg, p.ansi[1]));
    assert!(!g.cell(2, 0).inverse_applied);
}

#[test]
fn wide_chars() {
    let mut t = term(10, 2);
    feed(&mut t, "a\u{65e5}b");
    let g = t.snapshot();
    assert_eq!(g.cell(0, 0).width, 1);
    assert_eq!((g.cell(1, 0).text.as_str(), g.cell(1, 0).width), ("\u{65e5}", 2));
    assert_eq!((g.cell(2, 0).text.as_str(), g.cell(2, 0).width), ("", 0));
    assert_eq!(g.cell(3, 0).text, "b");
    assert_eq!(g.cursor.unwrap().col, 4);
    assert_eq!(g.row_text(0), "a\u{65e5}b");
}

#[test]
fn cursor_position_visibility_style() {
    let mut t = term(10, 5);
    feed(&mut t, "abc\r\nde");
    let c = t.snapshot().cursor.unwrap();
    assert_eq!((c.col, c.row, c.visible, c.style), (2, 1, true, CursorStyle::Block));
    feed(&mut t, "\x1b[?25l\x1b[5 q");
    let c = t.snapshot().cursor.unwrap();
    assert!(!c.visible);
    assert_eq!(c.style, CursorStyle::Bar);
    feed(&mut t, "\x1b[?25h\x1b[4 q");
    let c = t.snapshot().cursor.unwrap();
    assert!(c.visible);
    assert_eq!(c.style, CursorStyle::Underline);
}

#[test]
fn resize_and_scrollbar() {
    let mut t = term(80, 24);
    feed(&mut t, "hello\r\nworld");
    t.resize(40, 10);
    let g = t.snapshot();
    assert_eq!((g.cols, g.rows, g.cells.len()), (40, 10, 400));
    assert_eq!(g.row_text(0), "hello");
    assert_eq!(g.row_text(1), "world");
    assert_eq!((t.cols(), t.rows()), (40, 10));
    lines(&mut t, 1, 50);
    let sb = t.snapshot().scrollback;
    assert_eq!(sb.len, 10);
    assert!(sb.total > 40);
    assert_eq!(sb.from_bottom, 0);
}

#[test]
fn generation_tracks_content() {
    let mut t = term(10, 3);
    let a = t.snapshot().generation;
    assert_eq!(t.snapshot().generation, a);
    feed(&mut t, "x");
    let b = t.snapshot().generation;
    assert_ne!(a, b);
    t.resize(12, 3);
    assert_ne!(t.snapshot().generation, b);
}

#[test]
fn viewport_scrolling() {
    let mut t = term(20, 5);
    lines(&mut t, 1, 100);
    assert_eq!(t.snapshot().scrollback.from_bottom, 0);
    t.scroll_viewport(-10);
    let g = t.snapshot();
    assert_eq!(g.scrollback.from_bottom, 10);
    assert!(g.cursor.is_none());
    t.scroll_viewport(4);
    assert_eq!(t.snapshot().scrollback.from_bottom, 6);
    t.scroll_to_bottom();
    assert_eq!(t.snapshot().scrollback.from_bottom, 0);
}

#[test]
fn pty_replies() {
    let mut t = term(20, 5);
    feed(&mut t, "ab\x1b[6n");
    assert_eq!(t.take_pty_replies(), b"\x1b[1;3R");
    assert!(t.take_pty_replies().is_empty());
    feed(&mut t, "\x1b[c");
    assert!(t.take_pty_replies().starts_with(b"\x1b[?"));
    feed(&mut t, "\x1b]10;?\x07");
    let r = String::from_utf8(t.take_pty_replies()).unwrap();
    assert!(r.contains("rgb:dcdc/dcdc/dcdc"), "{r:?}");
    feed(&mut t, "\x1b]11;?\x07");
    let r = String::from_utf8(t.take_pty_replies()).unwrap();
    assert!(r.contains("rgb:0505/0606/0707"), "{r:?}");
    t.set_palette(&{
        let mut p = pal();
        p.ansi[1] = Rgb::new(0xaa, 0xbb, 0xcc);
        p
    });
    feed(&mut t, "\x1b]4;1;?\x07");
    let r = String::from_utf8(t.take_pty_replies()).unwrap();
    assert!(r.contains("rgb:aaaa/bbbb/cccc"), "{r:?}");
}

#[test]
fn encode_keys() {
    let mut t = term(20, 5);
    assert_eq!(t.encode_key(&key("Enter")), b"\r");
    assert_eq!(t.encode_key(&key("C-c")), vec![3]);
    assert_eq!(t.encode_key(&key("Escape")), vec![0x1b]);
    assert_eq!(t.encode_key(&key("Backspace")), vec![0x7f]);
    assert_eq!(t.encode_key(&key("Tab")), b"\t");
    assert_eq!(t.encode_key(&key("Space")), b" ");
    assert_eq!(t.encode_key(&key("a")), b"a");
    assert_eq!(t.encode_key(&key("A")), b"A");
    assert_eq!(t.encode_key(&key("A-a")), b"\x1ba");
    assert_eq!(t.encode_key(&key("Up")), b"\x1b[A");
    assert_eq!(t.encode_key(&key("Left")), b"\x1b[D");
    assert_eq!(t.encode_key(&key("PageUp")), b"\x1b[5~");
    assert_eq!(t.encode_key(&key("F1")), b"\x1bOP");
    assert_eq!(t.encode_key(&key("C-Up")), b"\x1b[1;5A");
    assert_eq!(t.encode_key(&TermKey::new("\u{e9}").with_text("\u{e9}")), "\u{e9}".as_bytes());
    feed(&mut t, "\x1b[?1h");
    assert_eq!(t.encode_key(&key("Up")), b"\x1bOA");
    assert_eq!(t.encode_key(&key("Down")), b"\x1bOB");
    feed(&mut t, "\x1b[?1l");
    assert_eq!(t.encode_key(&key("Up")), b"\x1b[A");
}

#[test]
fn paste_bracketed_only_when_enabled() {
    let mut t = term(20, 5);
    assert_eq!(t.paste("hi"), b"hi");
    feed(&mut t, "\x1b[?2004h");
    assert!(t.bracketed_paste());
    assert_eq!(t.paste("hi"), b"\x1b[200~hi\x1b[201~");
    feed(&mut t, "\x1b[?2004l");
    assert_eq!(t.paste("a\nb"), b"a\rb");
}

// ---- vi: motions ----

#[test]
fn vi_toggle_starts_at_program_cursor() {
    let mut t = text_term();
    assert!(t.vi_state().is_none());
    assert!(t.toggle_vi());
    let v = t.vi_state().unwrap();
    assert_eq!((v.col, v.screen_row, v.mode), (0, 4, "VI"));
    assert!(t.snapshot().cell(0, 4).vi_cursor);
    assert!(!t.toggle_vi());
    assert!(t.vi_state().is_none());
}

#[test]
fn vi_hjkl() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "l l l");
    assert_eq!(pos(&t), (3, 0));
    press(&mut t, "h");
    assert_eq!(pos(&t), (2, 0));
    press(&mut t, "h h h h");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "j j");
    assert_eq!(pos(&t), (0, 2));
    press(&mut t, "k");
    assert_eq!(pos(&t), (0, 1));
    press(&mut t, "k k k");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "Right Down Left Up");
    assert_eq!(pos(&t), (0, 0));
    for _ in 0..60 {
        press(&mut t, "l");
    }
    assert_eq!(pos(&t).0, 39);
}

#[test]
fn vi_word_motions() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg 0");
    let mut seq = Vec::new();
    for _ in 0..7 {
        press(&mut t, "w");
        seq.push(pos(&t));
    }
    // "beta.gamma" is one word, "(" and ")" are separators
    assert_eq!(seq, vec![(6, 0), (18, 0), (25, 0), (4, 1), (14, 1), (0, 3), (5, 3)]);
    press(&mut t, "w");
    assert_eq!(pos(&t), (7, 3), "w ends on the last char of the last word");
    press(&mut t, "w");
    assert_eq!(pos(&t), (7, 3));
    press(&mut t, "b b");
    assert_eq!(pos(&t), (0, 3));
    press(&mut t, "b");
    assert_eq!(pos(&t), (14, 1));
    press(&mut t, "b b");
    assert_eq!(pos(&t), (25, 0));
    press(&mut t, "b");
    assert_eq!(pos(&t), (18, 0));

    press(&mut t, "gg 0");
    let mut seq = Vec::new();
    for _ in 0..4 {
        press(&mut t, "e");
        seq.push(pos(&t));
    }
    assert_eq!(seq, vec![(4, 0), (15, 0), (22, 0), (27, 0)]);
    press(&mut t, "e");
    assert_eq!(pos(&t), (11, 1));

    press(&mut t, "gg 0");
    let mut seq = Vec::new();
    for _ in 0..3 {
        press(&mut t, "W");
        seq.push(pos(&t));
    }
    assert_eq!(seq, vec![(6, 0), (17, 0), (25, 0)]);
    press(&mut t, "B");
    assert_eq!(pos(&t), (17, 0));
    press(&mut t, "B B");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "E");
    assert_eq!(pos(&t), (4, 0));
    press(&mut t, "E E");
    assert_eq!(pos(&t), (23, 0));
}

#[test]
fn vi_line_motions() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg j");
    press(&mut t, "$");
    assert_eq!(pos(&t), (18, 1));
    press(&mut t, "0");
    assert_eq!(pos(&t), (0, 1));
    press(&mut t, "^");
    assert_eq!(pos(&t), (4, 1));
    press(&mut t, "$ $");
    assert_eq!(pos(&t), (39, 1), "second $ goes to the last column");
    press(&mut t, "Home");
    assert_eq!(pos(&t), (0, 1));
    press(&mut t, "End");
    assert_eq!(pos(&t), (18, 1));
    // empty row
    press(&mut t, "j ^");
    assert_eq!(pos(&t), (0, 2));
}

#[test]
fn vi_high_middle_low_and_gg_g() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "H");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "M");
    assert_eq!(pos(&t), (0, 4));
    press(&mut t, "L");
    assert_eq!(pos(&t), (0, 9));
    press(&mut t, "G");
    assert_eq!(pos(&t).1, 9);
    press(&mut t, "g g");
    assert_eq!(pos(&t).1, 0);
    // H lands on the first occupied column
    press(&mut t, "j H");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "g j");
    assert_eq!(pos(&t).1, 1, "a stray g is dropped");
}

fn numbered(rows: u16) -> Terminal {
    let mut t = term(40, rows);
    lines(&mut t, 1, 500);
    t
}

#[test]
fn vi_gg_and_g_across_scrollback() {
    let mut t = numbered(10);
    let total = t.snapshot().scrollback.total;
    assert_eq!(total, 501);
    t.toggle_vi();
    assert_eq!(pos(&t).1, 500);
    press(&mut t, "gg");
    let g = t.snapshot();
    assert_eq!(pos(&t).1, 0);
    assert_eq!(g.scrollback.offset, 0);
    assert_eq!(g.row_text(0), "line 001");
    assert!(g.cell(0, 0).vi_cursor);
    press(&mut t, "G");
    let g = t.snapshot();
    assert_eq!(pos(&t).1, 500);
    assert_eq!(g.scrollback.from_bottom, 0);
    assert_eq!(g.row_text(8), "line 500");
    assert!(g.cell(0, 9).vi_cursor);
}

#[test]
fn vi_hml_in_scrolled_view() {
    let mut t = numbered(10);
    t.toggle_vi();
    press(&mut t, "gg");
    press(&mut t, "L");
    assert_eq!(pos(&t).1, 9);
    press(&mut t, "M");
    assert_eq!(pos(&t).1, 4);
    press(&mut t, "H");
    assert_eq!(pos(&t).1, 0);
    // move the viewport away, then H/M/L are relative to it
    press(&mut t, "C-d");
    let top = t.snapshot().scrollback.offset as u32;
    assert_eq!(top, 5);
    press(&mut t, "H");
    assert_eq!(pos(&t).1, top);
    press(&mut t, "L");
    assert_eq!(pos(&t).1, top + 9);
    press(&mut t, "M");
    assert_eq!(pos(&t).1, top + 4);
}

#[test]
fn vi_half_page_scrolls_viewport_and_cursor() {
    let mut t = numbered(10);
    t.toggle_vi();
    let before = t.snapshot().scrollback.offset;
    assert_eq!(pos(&t).1, 500);
    press(&mut t, "C-u");
    let g = t.snapshot();
    assert_eq!(pos(&t).1, 495);
    assert_eq!(g.scrollback.offset, before - 5);
    assert_eq!(g.cells.iter().position(|c| c.vi_cursor).map(|i| i / 40), Some(9));
    press(&mut t, "C-u C-u");
    assert_eq!(pos(&t).1, 485);
    assert_eq!(t.snapshot().scrollback.offset, before - 15);
    press(&mut t, "C-d");
    assert_eq!(pos(&t).1, 490);
    assert_eq!(t.snapshot().scrollback.offset, before - 10);
    // clamps at the top and bottom
    press(&mut t, "gg C-u");
    assert_eq!(pos(&t).1, 0);
    assert_eq!(t.snapshot().scrollback.offset, 0);
    for _ in 0..200 {
        press(&mut t, "C-d");
    }
    assert_eq!(pos(&t).1, 500);
    assert_eq!(t.snapshot().scrollback.from_bottom, 0);
}

#[test]
fn vi_motion_scrolls_viewport() {
    let mut t = numbered(10);
    t.toggle_vi();
    for _ in 0..12 {
        press(&mut t, "k");
    }
    let v = t.vi_state().unwrap();
    assert_eq!(v.screen_row, 488);
    assert_eq!(v.cursor, Some((0, 0)), "scrolled just enough to keep it on top");
    assert_eq!(t.snapshot().row_text(0), "line 489");
    for _ in 0..12 {
        press(&mut t, "j");
    }
    assert_eq!(t.vi_state().unwrap().cursor, Some((0, 9)));
    assert_eq!(t.snapshot().scrollback.from_bottom, 0);
    // a word motion crossing out of the view scrolls too
    press(&mut t, "gg");
    press(&mut t, "w w w");
    assert_eq!(pos(&t), (5, 1));
    assert_eq!(t.vi_state().unwrap().cursor.map(|c| c.1), Some(1));
}

// ---- vi: freeze, exit ----

#[test]
fn vi_freezes_view_while_output_continues() {
    let mut t = term(40, 10);
    lines(&mut t, 1, 29);
    feed(&mut t, "line 030");
    t.toggle_vi();
    let frozen = t.snapshot();
    let before = frozen.text();
    let cursor_row = t.vi_state().unwrap().screen_row;
    for i in 31..=230 {
        feed(&mut t, &format!("\r\nline {i:03}"));
    }
    let after = t.snapshot();
    assert_eq!(after.text(), before);
    assert_eq!(after.scrollback.offset, frozen.scrollback.offset);
    assert!(after.scrollback.total > frozen.scrollback.total);
    assert_eq!(t.vi_state().unwrap().screen_row, cursor_row);
    assert_ne!(after.generation, frozen.generation);
    // the new output is there: scroll down to see it
    press(&mut t, "G");
    assert_eq!(t.snapshot().row_text(9), "line 230");
}

#[test]
fn vi_freeze_when_scrolled_up_already() {
    let mut t = term(40, 10);
    lines(&mut t, 1, 100);
    t.scroll_viewport(-30);
    let before = t.snapshot().text();
    t.toggle_vi();
    lines(&mut t, 101, 300);
    assert_eq!(t.snapshot().text(), before);
}

#[test]
fn vi_exit_returns_to_bottom() {
    for exit in ["i", "C-S-Space"] {
        let mut t = numbered(10);
        t.toggle_vi();
        press(&mut t, "gg");
        assert!(t.snapshot().scrollback.from_bottom > 0);
        assert_eq!(press(&mut t, exit), ViOutcome::Exit, "{exit}");
        assert!(t.vi_state().is_none());
        let g = t.snapshot();
        assert_eq!(g.scrollback.from_bottom, 0);
        assert_eq!(g.row_text(8), "line 500");
        assert!(g.cells.iter().all(|c| !c.vi_cursor && !c.selected));
    }
}

#[test]
fn vi_keys_ignored_when_off() {
    let mut t = text_term();
    assert_eq!(t.vi_key(&key("j")), ViOutcome::None);
}

// ---- vi: search ----

fn search_term() -> Terminal {
    let mut t = term(40, 10);
    for i in 1..=100 {
        if [10, 50, 90].contains(&i) {
            feed(&mut t, &format!("line {i:03} Needle\r\n"));
        } else {
            feed(&mut t, &format!("line {i:03}\r\n"));
        }
    }
    t
}

#[test]
fn vi_search_forward_with_wrapping() {
    let mut t = search_term();
    t.toggle_vi();
    press(&mut t, "gg");
    // lowercase query is case-insensitive
    search(&mut t, "/", "needle");
    let v = t.vi_state().unwrap();
    assert_eq!((v.col, v.screen_row), (9, 9));
    let s = v.search.unwrap();
    assert_eq!((s.total, s.current, s.forward, s.input), (3, Some(1), true, None));
    // the match is visible and flagged
    let g = t.snapshot();
    let r = v.cursor.unwrap().1;
    let flagged: Vec<u16> = (0..40).filter(|c| g.cell(*c, r).search_match).collect();
    assert_eq!(flagged, (9..15).collect::<Vec<u16>>());
    assert_eq!(g.cells.iter().filter(|c| c.search_match).count(), 6);
    press(&mut t, "n");
    assert_eq!(pos(&t), (9, 49));
    press(&mut t, "n");
    assert_eq!(pos(&t), (9, 89));
    press(&mut t, "n");
    assert_eq!(pos(&t), (9, 9), "wraps to the first");
    assert_eq!(t.vi_state().unwrap().search.unwrap().current, Some(1));
    press(&mut t, "N");
    assert_eq!(pos(&t), (9, 89), "N wraps back");
    press(&mut t, "N");
    assert_eq!(pos(&t), (9, 49));
    // the viewport follows the match
    let v = t.vi_state().unwrap();
    assert!(v.cursor.is_some());
    assert_eq!(t.snapshot().row_text(v.cursor.unwrap().1), "line 050 Needle");
}

#[test]
fn vi_search_backward_and_case() {
    let mut t = search_term();
    t.toggle_vi();
    press(&mut t, "gg");
    search(&mut t, "?", "needle");
    assert_eq!(pos(&t), (9, 89), "backward from the top wraps to the last");
    press(&mut t, "n");
    assert_eq!(pos(&t), (9, 49), "n repeats in the search direction");
    press(&mut t, "N");
    assert_eq!(pos(&t), (9, 89));
    // an uppercase letter makes it case sensitive
    search(&mut t, "/", "needle");
    assert_eq!(pos(&t), (9, 9));
    search(&mut t, "/", "NEEDLE");
    assert_eq!(t.vi_state().unwrap().search.unwrap().total, 0);
    assert_eq!(pos(&t), (9, 9), "no match leaves the cursor");
    search(&mut t, "/", "Needle");
    assert_eq!(t.vi_state().unwrap().search.unwrap().total, 3);
    // multi-word query
    search(&mut t, "/", "line 090");
    assert_eq!(pos(&t), (0, 89));
}

#[test]
fn vi_search_input_editing() {
    let mut t = search_term();
    t.toggle_vi();
    press(&mut t, "gg /");
    t.vi_key(&key("z"));
    t.vi_key(&key("q"));
    assert_eq!(t.vi_state().unwrap().search.unwrap().input.as_deref(), Some("zq"));
    press(&mut t, "Backspace Backspace");
    assert_eq!(t.vi_state().unwrap().search.unwrap().input.as_deref(), Some(""));
    press(&mut t, "Backspace");
    assert!(t.vi_state().unwrap().search.is_none(), "backspace on empty cancels");
    press(&mut t, "/ x Escape");
    assert!(t.vi_state().unwrap().search.is_none());
    assert_eq!(pos(&t), (0, 0));
    // keys typed into the prompt are not motions
    press(&mut t, "/ j j Escape");
    assert_eq!(pos(&t), (0, 0));
    press(&mut t, "n");
    assert_eq!(pos(&t), (0, 0), "n without a query does nothing");
}

#[test]
fn vi_search_matches_in_snapshot_after_scroll() {
    let mut t = search_term();
    t.toggle_vi();
    press(&mut t, "gg");
    search(&mut t, "/", "line 01");
    let g = t.snapshot();
    // line 010..019 start with "line 01"
    assert!(g.cells.iter().filter(|c| c.search_match).count() >= 7);
    // highlights follow the viewport, not the cursor
    t.scroll_viewport(60);
    let g = t.snapshot();
    assert!(g.cells.iter().all(|c| !c.search_match));
    t.scroll_viewport(-200);
    assert!(t.snapshot().cells.iter().filter(|c| c.search_match).count() >= 7);
}

// ---- vi: selections ----

#[test]
fn vi_char_selection_and_copy() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg v");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL");
    press(&mut t, "e");
    assert_eq!(selected(&t.snapshot()), (0..5).map(|c| (c, 0)).collect::<Vec<_>>());
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha".into()));
    // the selection stays after y
    assert_eq!(selected(&t.snapshot()).len(), 5);
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL");
    press(&mut t, "Escape");
    assert!(selected(&t.snapshot()).is_empty());
    assert_eq!(t.vi_state().unwrap().mode, "VI");
    assert!(t.is_vi(), "escape does not leave vi mode");
    assert_eq!(press(&mut t, "y"), ViOutcome::None, "nothing to copy");
}

#[test]
fn vi_char_selection_multi_row_and_backwards() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg l l v j j");
    assert_eq!(
        press(&mut t, "y"),
        ViOutcome::Copy("pha beta.gamma (delta) eps\n    indented  words\n".into())
    );
    // extending backwards selects the same cells
    press(&mut t, "Escape gg 0 j j v k k");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha beta.gamma (delta) eps\n    indented  words\n".into()));
    press(&mut t, "Escape gg e l v w");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy(" b".into()));
}

#[test]
fn vi_line_selection() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg j V");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL LINE");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("    indented  words\n".into()));
    press(&mut t, "j");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("    indented  words\n\n".into()));
    let g = t.snapshot();
    assert_eq!(selected(&g).len(), 2 * 40);
    press(&mut t, "k k");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha beta.gamma (delta) eps\n    indented  words\n".into()));
    assert_eq!(selected(&t.snapshot()).len(), 2 * 40);
}

#[test]
fn vi_block_selection() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg C-v e j");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL BLOCK");
    let g = t.snapshot();
    let mut want: Vec<(u16, u16)> = Vec::new();
    for r in 0..2 {
        for c in 0..5 {
            want.push((c, r));
        }
    }
    assert_eq!(selected(&g), want);
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha\n    i".into()));
    // a block grows when the cursor moves left of the anchor
    press(&mut t, "Escape gg 0 w C-v j h h");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("a b\nind".into()));
}

#[test]
fn vi_word_selection() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg l A-v");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL");
    assert_eq!(selected(&t.snapshot()), (0..5).map(|c| (c, 0)).collect::<Vec<_>>());
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha".into()));
    press(&mut t, "w");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha beta.gamma".into()));
    // on a separator the semantic selection covers the run of separators
    press(&mut t, "Escape gg 0 w w h A-v");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy(" (".into()));
}

#[test]
fn vi_selection_kind_switching() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg w v");
    press(&mut t, "V");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL LINE");
    press(&mut t, "C-v");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL BLOCK");
    press(&mut t, "v");
    assert_eq!(t.vi_state().unwrap().mode, "VISUAL");
    press(&mut t, "v");
    assert_eq!(t.vi_state().unwrap().mode, "VI", "same key again toggles off");
    assert!(selected(&t.snapshot()).is_empty());
    // anchor survives switching
    press(&mut t, "v e V y");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("alpha beta.gamma (delta) eps\n".into()));
}

#[test]
fn vi_copy_joins_soft_wrapped_rows() {
    let mut t = term(20, 6);
    feed(&mut t, "abcdefghij klmnopqrst uvwxyz\r\nnext\r\n");
    t.toggle_vi();
    press(&mut t, "gg v $");
    assert_eq!(pos(&t), (19, 0));
    press(&mut t, "$");
    assert_eq!(pos(&t), (7, 1), "second $ follows the wrapped line");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("abcdefghij klmnopqrst uvwxyz".into()));
    press(&mut t, "Escape gg w");
    assert_eq!(pos(&t), (11, 0));
    press(&mut t, "w");
    assert_eq!(pos(&t), (2, 1), "a word wrapped across rows is one word");
}

#[test]
fn vi_selection_with_wide_chars() {
    let mut t = term(20, 3);
    feed(&mut t, "a\u{65e5}\u{672c}b\r\n");
    t.toggle_vi();
    press(&mut t, "gg l");
    assert_eq!(pos(&t), (1, 0));
    press(&mut t, "l");
    assert_eq!(pos(&t), (3, 0), "l steps over the wide char");
    press(&mut t, "h");
    assert_eq!(pos(&t), (1, 0));
    press(&mut t, "v l");
    assert_eq!(press(&mut t, "y"), ViOutcome::Copy("\u{65e5}\u{672c}".into()));
    let sel = selected(&t.snapshot());
    assert_eq!(sel, vec![(1, 0), (2, 0), (3, 0), (4, 0)]);
}

#[test]
fn vi_status_and_snapshot_marks() {
    let mut t = text_term();
    t.toggle_vi();
    press(&mut t, "gg w");
    let v = t.vi_state().unwrap();
    assert_eq!(v.cursor, Some((6, 0)));
    assert_eq!(v.mode, "VI");
    let g = t.snapshot();
    assert_eq!(g.cells.iter().filter(|c| c.vi_cursor).count(), 1);
    assert!(g.cell(6, 0).vi_cursor);
    // scroll the vi cursor out of view
    let mut t = numbered(10);
    t.toggle_vi();
    t.scroll_viewport(-100);
    assert_eq!(t.vi_state().unwrap().cursor, None);
    assert!(t.snapshot().cells.iter().all(|c| !c.vi_cursor));
    press(&mut t, "k");
    assert!(t.vi_state().unwrap().cursor.is_some(), "a motion brings it back");
}

#[test]
fn the_mouse_and_focus_are_reported_as_far_as_asked() {
    let event = |button, action| MouseEvent { button, action, col: 4, row: 2, ctrl: false, alt: false, shift: false };
    let press = event(MouseButton::Left, MouseAction::Press);
    let text = |t: &Terminal, e: &MouseEvent| String::from_utf8(t.encode_mouse(e)).unwrap();
    let mut t = term(20, 5);
    assert_eq!((text(&t, &press), t.encode_focus(true)), (String::new(), vec![]), "a shell asks for nothing");

    feed(&mut t, "\x1b[?1000h\x1b[?1006h\x1b[?1004h");
    assert_eq!(text(&t, &press), "\x1b[<0;5;3M");
    assert_eq!(text(&t, &event(MouseButton::Left, MouseAction::Release)), "\x1b[<0;5;3m");
    assert_eq!(text(&t, &event(MouseButton::WheelDown, MouseAction::Press)), "\x1b[<65;5;3M");
    assert_eq!(text(&t, &MouseEvent { ctrl: true, ..event(MouseButton::Right, MouseAction::Press) }), "\x1b[<18;5;3M");
    assert_eq!(text(&t, &event(MouseButton::Left, MouseAction::Drag)), "", "clicks only");
    assert_eq!((t.encode_focus(true), t.encode_focus(false)), (b"\x1b[I".to_vec(), b"\x1b[O".to_vec()));

    feed(&mut t, "\x1b[?1002h");
    assert_eq!(text(&t, &event(MouseButton::Left, MouseAction::Drag)), "\x1b[<32;5;3M");
    feed(&mut t, "\x1b[?1000l\x1b[?1002l");
    assert_eq!(text(&t, &press), "");
}
