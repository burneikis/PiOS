//! Evaluate alacritty_terminal's vi mode: motions, search, selection types.
use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Direction, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::search::RegexSearch;
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vi_mode::ViMotion;
use alacritty_terminal::vte::ansi::Processor;

struct Size(usize, usize);
impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.1
    }
    fn screen_lines(&self) -> usize {
        self.1
    }
    fn columns(&self) -> usize {
        self.0
    }
}

type T = Term<VoidListener>;

fn row_text(t: &T, line: Line) -> String {
    (0..t.columns()).map(|c| t.grid()[line][Column(c)].c).collect::<String>().trim_end().to_string()
}

fn show(t: &T, label: &str) {
    let p = t.vi_mode_cursor.point;
    println!(
        "{label:<28} cursor=(line {:>4}, col {:>2}) display_offset={:<3} row={:?}",
        p.line.0,
        p.column.0,
        t.grid().display_offset(),
        row_text(t, p.line)
    );
}

fn mv(t: &mut T, m: ViMotion, label: &str) {
    t.vi_motion(m);
    show(t, label);
}

fn main() {
    let size = Size(40, 12);
    let mut term: T = Term::new(Config::default(), &size, VoidListener);
    let mut parser: Processor = Processor::new();
    let mut input = String::new();
    for i in 0..100 {
        match i % 4 {
            0 => input.push_str(&format!("line {i:03}: the quick brown fox (jumps) over\r\n")),
            1 => input.push_str(&format!("    indented_{i}  foo.bar-baz  qux\r\n")),
            2 => input.push_str("\r\n"),
            _ => input.push_str(&format!("line {i:03} \x1b[31mred\x1b[0m needle-{i} end\r\n")),
        }
    }
    parser.advance(&mut term, input.as_bytes());
    println!(
        "grid: {} cols x {} rows, history {} lines, display_offset {}",
        term.columns(),
        term.screen_lines(),
        term.history_size(),
        term.grid().display_offset()
    );

    // Enter vi mode: cursor starts at the terminal cursor and the view is frozen by design
    // (output continues to be parsed; display_offset is kept stable by the grid).
    term.toggle_vi_mode();
    assert!(term.mode().contains(TermMode::VI));
    show(&term, "enter vi");

    mv(&mut term, ViMotion::Up, "k");
    mv(&mut term, ViMotion::Up, "k");
    mv(&mut term, ViMotion::Up, "k");
    mv(&mut term, ViMotion::First, "0");
    mv(&mut term, ViMotion::FirstOccupied, "^");
    mv(&mut term, ViMotion::Last, "$");
    mv(&mut term, ViMotion::First, "0");
    mv(&mut term, ViMotion::SemanticRight, "w (semantic)");
    mv(&mut term, ViMotion::SemanticRight, "w");
    mv(&mut term, ViMotion::SemanticRightEnd, "e (semantic)");
    mv(&mut term, ViMotion::SemanticLeft, "b (semantic)");
    mv(&mut term, ViMotion::WordRight, "W");
    mv(&mut term, ViMotion::WordRightEnd, "E");
    mv(&mut term, ViMotion::WordLeft, "B");
    term.vi_goto_point(Point::new(Line(6), Column(30)));
    mv(&mut term, ViMotion::Bracket, "% (bracket from col 30)");
    mv(&mut term, ViMotion::High, "H");
    mv(&mut term, ViMotion::Middle, "M");
    mv(&mut term, ViMotion::Low, "L");
    mv(&mut term, ViMotion::ParagraphUp, "{");
    mv(&mut term, ViMotion::ParagraphDown, "}");

    // gg / G: no ViMotion for them; build from scroll + goto.
    let top = term.topmost_line();
    term.vi_goto_point(Point::new(top, Column(0)));
    show(&term, "gg (goto topmost)");
    let bottom = term.bottommost_line();
    term.vi_goto_point(Point::new(bottom, Column(0)));
    show(&term, "G (goto bottommost)");

    // Ctrl-u / Ctrl-d: ViModeCursor::scroll moves cursor, viewport follows via scroll_display.
    let half = (term.screen_lines() / 2) as i32;
    term.scroll_display(Scroll::Delta(half));
    term.vi_mode_cursor = term.vi_mode_cursor.scroll(&term, half);
    show(&term, "Ctrl-u");
    term.scroll_display(Scroll::Delta(-half));
    term.vi_mode_cursor = term.vi_mode_cursor.scroll(&term, -half);
    show(&term, "Ctrl-d");

    // Search: / and ? and n N. The crate offers search_next(); wrapping and 'n' repeat are ours.
    let mut re = RegexSearch::new("needle-[0-9]+").unwrap();
    let origin = term.vi_mode_cursor.point;
    // Start one cell right of the cursor so repeated 'n' advances.
    let o = origin.add(&term, alacritty_terminal::index::Boundary::Grid, 1);
    if let Some(m) = term.search_next(&mut re, o, Direction::Right, Side::Left, None) {
        term.vi_goto_point(*m.start());
        show(&term, "/needle-N  n");
        println!("   match {:?}..{:?}", (m.start().line.0, m.start().column.0), (m.end().line.0, m.end().column.0));
    }
    let o = term.vi_mode_cursor.point.sub(&term, alacritty_terminal::index::Boundary::Grid, 1);
    if let Some(m) = term.search_next(&mut re, o, Direction::Left, Side::Left, None) {
        term.vi_goto_point(*m.start());
        show(&term, "N (backwards)");
    }

    // Selections: all four types driven from the vi cursor.
    term.vi_goto_point(Point::new(Line(2), Column(5)));
    show(&term, "goto (2,5)");
    for (name, ty) in [
        ("v  simple", SelectionType::Simple),
        ("V  lines", SelectionType::Lines),
        ("^v block", SelectionType::Block),
        ("Alt-v semantic", SelectionType::Semantic),
    ] {
        term.vi_goto_point(Point::new(Line(2), Column(5)));
        let mut sel = Selection::new(ty, term.vi_mode_cursor.point, Side::Left);
        // Without include_all() the selection is "empty" and vi motions do not extend it.
        sel.include_all();
        term.selection = Some(sel);
        term.vi_motion(ViMotion::Down);
        term.vi_motion(ViMotion::Right);
        term.vi_motion(ViMotion::Right);
        println!("{name}: {:?}", term.selection_to_string());
    }
    term.selection = None;

    // Output continuing while in vi mode: viewport must not jump; vi cursor tracks content?
    term.vi_goto_point(Point::new(Line(-30), Column(0)));
    let before = (term.grid().display_offset(), row_text(&term, term.vi_mode_cursor.point.line));
    parser.advance(&mut term, "NEW OUTPUT 1\r\nNEW OUTPUT 2\r\nNEW OUTPUT 3\r\n".as_bytes());
    show(&term, "after output while in vi");
    println!("   before offset/row: {before:?}");

    // Leaving: jump back to bottom.
    term.toggle_vi_mode();
    term.scroll_display(Scroll::Bottom);
    println!("leave vi: display_offset={}", term.grid().display_offset());
}
