//! What can libghostty-vt do for a vi mode built outside it? Same text as alacritty_vi.
use ghostty_vt_sys::*;
use std::ptr::{null, null_mut};

unsafe fn point(term: GhosttyTerminal, tag: GhosttyPointTag, x: u16, y: u32) -> Option<GhosttyGridRef> {
    let p = GhosttyPoint { tag, value: GhosttyPointValue { coordinate: GhosttyPointCoordinate { x, y } } };
    let mut r = GhosttyGridRef { node: null_mut(), x: 0, y: 0 };
    (ghostty_terminal_grid_ref(term, p, &mut r) == GHOSTTY_SUCCESS).then_some(r)
}

unsafe fn cell_char(r: &GhosttyGridRef) -> char {
    let mut cps = [0u32; 4];
    let mut n = 0;
    ghostty_grid_ref_graphemes(r, cps.as_mut_ptr(), 4, &mut n);
    if n == 0 { ' ' } else { char::from_u32(cps[0]).unwrap_or('?') }
}

/// Text of one screen row (absolute coordinates: 0 = oldest scrollback line).
unsafe fn screen_row(term: GhosttyTerminal, y: u32, cols: u16) -> String {
    (0..cols)
        .map(|x| point(term, GHOSTTY_POINT_TAG_SCREEN, x, y).map(|r| cell_char(&r)).unwrap_or(' '))
        .collect::<String>()
        .trim_end()
        .to_string()
}

unsafe fn get_u64(term: GhosttyTerminal, d: GhosttyTerminalData) -> u64 {
    let mut v = 0u64;
    ghostty_terminal_get(term, d, &mut v as *mut _ as _);
    v
}

unsafe fn selection_text(term: GhosttyTerminal, sel: &GhosttySelection) -> String {
    let mut f = null_mut();
    ghostty_formatter_terminal_new(null(), &mut f, term);
    let unwrap = true;
    ghostty_formatter_set(f, GHOSTTY_FORMATTER_OPT_UNWRAP, &unwrap as *const _ as _);
    ghostty_formatter_set(f, GHOSTTY_FORMATTER_OPT_SELECTION, sel as *const _ as _);
    let (mut p, mut len): (*mut u8, usize) = (null_mut(), 0);
    ghostty_formatter_format_alloc(f, null(), &mut p, &mut len);
    let s = if p.is_null() { String::new() } else { String::from_utf8_lossy(std::slice::from_raw_parts(p, len)).into_owned() };
    if !p.is_null() {
        ghostty_free(null(), p, len);
    }
    ghostty_formatter_free(f);
    s
}

fn main() {
    unsafe {
        let mut term = null_mut();
        ghostty_terminal_new(null(), &mut term, 40, 12);
        let mut input = String::new();
        for i in 0..100 {
            match i % 4 {
                0 => input.push_str(&format!("line {i:03}: the quick brown fox (jumps) over\r\n")),
                1 => input.push_str(&format!("    indented_{i}  foo.bar-baz  qux\r\n")),
                2 => input.push_str("\r\n"),
                _ => input.push_str(&format!("line {i:03} \x1b[31mred\x1b[0m needle-{i} end\r\n")),
            }
        }
        ghostty_terminal_vt_write(term, input.as_ptr(), input.len());
        let total = get_u64(term, GHOSTTY_TERMINAL_DATA_TOTAL_ROWS);
        let sbrows = get_u64(term, GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS);
        println!("total rows {total}, scrollback rows {sbrows} (alacritty reported history 114)");
        println!("row 0 (oldest): {:?}", screen_row(term, 0, 40));
        println!("row {} : {:?}", total - 2, screen_row(term, (total - 2) as u32, 40));

        // Viewport scrolling: delta, absolute row, top, bottom.
        let mut sb: GhosttyTerminalScrollbar = std::mem::zeroed();
        let b = |tag, v: GhosttyTerminalScrollViewportValue| GhosttyTerminalScrollViewport { tag, value: v };
        ghostty_terminal_scroll_viewport(term, b(GHOSTTY_TERMINAL_SCROLL_VIEWPORT_TOP, GhosttyTerminalScrollViewportValue { delta: 0 }));
        ghostty_terminal_get(term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as _);
        println!("after TOP: scrollbar offset={} len={} total={}", sb.offset, sb.len, sb.total);
        ghostty_terminal_scroll_viewport(term, b(GHOSTTY_TERMINAL_SCROLL_VIEWPORT_ROW, GhosttyTerminalScrollViewportValue { row: 50 }));
        ghostty_terminal_get(term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as _);
        println!("after ROW 50: offset={}", sb.offset);
        ghostty_terminal_scroll_viewport(term, b(GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA, GhosttyTerminalScrollViewportValue { delta: -6 }));
        ghostty_terminal_get(term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as _);
        println!("after DELTA -6: offset={}", sb.offset);

        // Selections of every kind from grid refs. Simple/block: two refs + rectangle flag.
        let a = point(term, GHOSTTY_POINT_TAG_SCREEN, 5, (total - 10) as u32).unwrap();
        let e = point(term, GHOSTTY_POINT_TAG_SCREEN, 7, (total - 9) as u32).unwrap();
        for (name, rect) in [("simple", false), ("block", true)] {
            let sel = GhosttySelection { start: a, end: e, rectangle: rect };
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SELECTION, &sel as *const _ as _);
            println!("{name}: {:?}", selection_text(term, &sel));
        }
        // Line and word selection helpers.
        let mut lo: GhosttyTerminalSelectLineOptions = sized();
        lo.ref_ = a;
        let mut sel: GhosttySelection = std::mem::zeroed();
        let r = ghostty_terminal_select_line(term, &lo, &mut sel);
        println!("line: r={r} {:?}", selection_text(term, &sel));
        let mut wo: GhosttyTerminalSelectWordOptions = sized();
        wo.ref_ = a;
        let r = ghostty_terminal_select_word(term, &wo, &mut sel);
        println!("word (semantic): r={r} {:?}", selection_text(term, &sel));
        // Keyboard-style extension of the end point: adjust.
        let mut sel = GhosttySelection { start: a, end: a, rectangle: false };
        for adj in [GHOSTTY_SELECTION_ADJUST_RIGHT, GHOSTTY_SELECTION_ADJUST_RIGHT, GHOSTTY_SELECTION_ADJUST_DOWN, GHOSTTY_SELECTION_ADJUST_END_OF_LINE] {
            ghostty_terminal_selection_adjust(term, &mut sel, adj);
        }
        println!("adjust R R D EOL: {:?}", selection_text(term, &sel));

        // Search: substring only (ASCII case-insensitive), scroll-to-match built in.
        let mut s = null_mut();
        ghostty_search_new(null(), &mut s, term);
        let needle = "needle-9";
        let n = GhosttyString { ptr: needle.as_ptr(), len: needle.len() };
        ghostty_search_set(s, GHOSTTY_SEARCH_OPT_NEEDLE, &n as *const _ as _);
        ghostty_search_run(s);
        let mut cnt = 0usize;
        ghostty_search_get(s, GHOSTTY_SEARCH_DATA_TOTAL_MATCHES, &mut cnt as *mut _ as _);
        println!("search '{needle}': {cnt} matches");
        for dir in ["next", "next", "prev"] {
            if dir == "next" { ghostty_search_select_next(s) } else { ghostty_search_select_prev(s) };
            let mut m: GhosttySelection = std::mem::zeroed();
            let r = ghostty_search_get(s, GHOSTTY_SEARCH_DATA_SELECTED_MATCH, &mut m as *mut _ as _);
            ghostty_terminal_get(term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as _);
            println!("  select_{dir}: r={r} text={:?} viewport offset={}", selection_text(term, &m), sb.offset);
        }
        ghostty_search_free(s);

        // Writes while a tracked selection exists: it follows the content.
        ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SELECTION, &GhosttySelection { start: a, end: e, rectangle: false } as *const _ as _);
        let more = "x\r\n".repeat(20);
        ghostty_terminal_vt_write(term, more.as_ptr(), more.len());
        let mut f = null_mut();
        ghostty_formatter_terminal_new(null(), &mut f, term);
        println!("(selection is terminal-owned tracked state; survives 20 new lines)");
        ghostty_formatter_free(f);
        ghostty_terminal_free(term);
    }
}
