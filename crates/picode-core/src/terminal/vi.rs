//! Vi-style copy mode over the libghostty-vt screen, with Alacritty's default keys.
//!
//! Motion semantics and the semantic-escape character set follow
//! `alacritty_terminal::vi_mode` (Apache-2.0, the Alacritty authors). Selection,
//! search and text extraction are done here over screen rows rather than through
//! libghostty-vt's selection, so the vi cursor, the highlight and the copied text
//! all come from one coordinate system: absolute screen rows (0 = oldest).

use super::{Grid, RowCell, Terminal};
use ghostty_vt_sys::*;
use std::ffi::c_void;

/// Characters that end a "word" for `w b e` and Alt-v (Alacritty's default).
const SEMANTIC_ESCAPE: &str = ",│`|:\"' ()[]{}<>\t";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SelKind {
    Char,
    Line,
    Block,
    Word,
}

#[derive(Clone, Debug, Default)]
struct Search {
    query: String,
    forward: bool,
    /// Text typed after `/` or `?`, until Enter.
    input: Option<String>,
    input_forward: bool,
    total: usize,
    current: Option<usize>,
}

#[derive(Clone, Debug)]
pub(crate) struct Vi {
    x: u16,
    y: u32,
    sel: Option<(SelKind, (u16, u32))>,
    pending_g: bool,
    search: Search,
}

/// Result of a vi key. `Copy` carries the text for the clipboard.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ViOutcome {
    None,
    Copy(String),
    Exit,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ViSearch {
    /// Set while the user is typing the query (after `/` or `?`).
    pub input: Option<String>,
    pub query: String,
    pub forward: bool,
    pub total: usize,
    /// 1-based index of the match the cursor is on.
    pub current: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ViView {
    /// Viewport (col, row) of the vi cursor; `None` if scrolled out of view.
    pub cursor: Option<(u16, u16)>,
    /// Absolute screen row of the cursor (0 = oldest scrollback row).
    pub screen_row: u32,
    pub col: u16,
    /// `VI`, `VISUAL`, `VISUAL LINE` or `VISUAL BLOCK`.
    pub mode: &'static str,
    pub search: Option<ViSearch>,
}

#[derive(Clone, Copy, Debug)]
enum Shape {
    /// Inclusive flat cell range.
    Flat(usize, usize),
    /// Inclusive columns and rows.
    Block(u16, u16, u32, u32),
    Lines(u32, u32),
}

pub(crate) struct Overlay {
    top: u32,
    cursor: (u16, u32),
    shape: Option<Shape>,
    matches: Vec<(usize, usize)>,
}

fn blank(c: &RowCell) -> bool {
    c.text.is_empty() || c.text.chars().all(char::is_whitespace)
}

impl Terminal {
    pub fn is_vi(&self) -> bool {
        self.vi.is_some()
    }

    /// Enter vi mode at the program's cursor, or leave it (scrolling to the bottom).
    /// Returns whether vi mode is on afterwards.
    pub fn toggle_vi(&mut self) -> bool {
        if self.vi.is_some() {
            self.vi_exit();
            return false;
        }
        let (x, y) = self.program_cursor();
        self.vi = Some(Vi { x, y, sel: None, pending_g: false, search: Search { forward: true, ..Default::default() } });
        self.vi_clamp();
        self.bump();
        true
    }

    fn vi_exit(&mut self) {
        self.vi = None;
        self.scroll_to_bottom();
    }

    /// The program's cursor in screen coordinates; the viewport's top-left if it is off screen.
    fn program_cursor(&mut self) -> (u16, u32) {
        let top = self.scrollbar().offset as u32;
        unsafe {
            ghostty_render_state_update(self.rs_ptr(), self.term);
            let mut cur: GhosttyRenderStateCursor = sized();
            ghostty_render_state_get(self.rs_ptr(), GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cur as *mut _ as *mut c_void);
            if cur.viewport_has_value {
                (cur.viewport_x, top + cur.viewport_y as u32)
            } else {
                (0, top)
            }
        }
    }

    pub(crate) fn vi_clamp(&mut self) {
        let Some(vi) = &self.vi else { return };
        let (x, y) = (vi.x, vi.y);
        let y = y.min(self.total_rows().saturating_sub(1));
        let x = self.fix_x(x.min(self.cols - 1), y);
        let vi = self.vi.as_mut().unwrap();
        vi.x = x;
        vi.y = y;
    }

    /// Land on the start of a wide char, never on its spacer tail.
    fn fix_x(&self, x: u16, y: u32) -> u16 {
        if x > 0 {
            if let Some(r) = self.row(y) {
                if r.cells.get(x as usize).is_some_and(|c| c.width == 0) {
                    return x - 1;
                }
            }
        }
        x
    }

    pub fn vi_state(&self) -> Option<ViView> {
        let vi = self.vi.as_ref()?;
        let top = self.scrollbar().offset as u32;
        let inview = vi.y >= top && vi.y < top + self.rows as u32;
        let s = &vi.search;
        let search = (!s.query.is_empty() || s.input.is_some()).then(|| ViSearch {
            input: s.input.clone(),
            query: s.query.clone(),
            forward: s.forward,
            total: s.total,
            current: s.current.map(|c| c + 1),
        });
        Some(ViView {
            cursor: inview.then(|| (vi.x, (vi.y - top) as u16)),
            screen_row: vi.y,
            col: vi.x,
            mode: match vi.sel.map(|s| s.0) {
                None => "VI",
                Some(SelKind::Line) => "VISUAL LINE",
                Some(SelKind::Block) => "VISUAL BLOCK",
                Some(_) => "VISUAL",
            },
            search,
        })
    }

    /// Scroll just enough to show the cursor row.
    fn vi_follow(&mut self) {
        let Some(vi) = &self.vi else { return };
        let y = vi.y;
        let top = self.scrollbar().offset as u32;
        let rows = self.rows as u32;
        if y < top {
            self.scroll_to_row(y);
        } else if y >= top + rows {
            self.scroll_to_row(y + 1 - rows);
        }
    }

    fn vi_goto(&mut self, x: u16, y: u32) {
        let y = y.min(self.total_rows().saturating_sub(1));
        let x = self.fix_x(x.min(self.cols - 1), y);
        let vi = self.vi.as_mut().unwrap();
        vi.x = x;
        vi.y = y;
        self.vi_follow();
    }

    fn first_occupied(&self, y: u32) -> Option<u16> {
        let r = self.row(y)?;
        r.cells.iter().position(|c| !blank(c)).map(|x| x as u16)
    }

    fn last_occupied(&self, y: u32) -> Option<u16> {
        let r = self.row(y)?;
        let x = r.cells.iter().rposition(|c| !blank(c))?;
        Some(self.fix_x(x as u16, y))
    }

    fn is_word(&self, i: usize, big: bool) -> bool {
        let cols = self.cols as usize;
        let Some(r) = self.row((i / cols) as u32) else { return false };
        let mut x = i % cols;
        if r.cells[x].width == 0 && x > 0 {
            x -= 1;
        }
        let c = &r.cells[x];
        if blank(c) {
            return false;
        }
        big || !c.text.chars().next().is_some_and(|ch| SEMANTIC_ESCAPE.contains(ch))
    }

    /// A hard line end between `i` and `i + 1`.
    fn brk(&self, i: usize) -> bool {
        let cols = self.cols as usize;
        i % cols == cols - 1 && self.row((i / cols) as u32).is_none_or(|r| !r.wrapped)
    }

    fn flat_len(&self) -> usize {
        self.total_rows() as usize * self.cols as usize
    }

    fn last_word_idx(&self, big: bool) -> Option<usize> {
        (0..self.flat_len()).rev().find(|&i| self.is_word(i, big))
    }

    fn motion_w(&self, i: usize, big: bool) -> usize {
        let n = self.flat_len();
        let mut j = i;
        if self.is_word(j, big) {
            while j + 1 < n && self.is_word(j + 1, big) && !self.brk(j) {
                j += 1;
            }
            j += 1;
        }
        while j < n && !self.is_word(j, big) {
            j += 1;
        }
        if j >= n {
            return self.last_word_idx(big).filter(|&l| l > i).unwrap_or(i);
        }
        j
    }

    fn motion_b(&self, i: usize, big: bool) -> usize {
        if i == 0 {
            return 0;
        }
        let mut j = i - 1;
        while j > 0 && !self.is_word(j, big) {
            j -= 1;
        }
        while j > 0 && self.is_word(j - 1, big) && !self.brk(j - 1) && self.is_word(j, big) {
            j -= 1;
        }
        j
    }

    fn motion_e(&self, i: usize, big: bool) -> usize {
        let n = self.flat_len();
        let mut j = i + 1;
        while j < n && !self.is_word(j, big) {
            j += 1;
        }
        if j >= n {
            return self.last_word_idx(big).filter(|&l| l > i).unwrap_or(i);
        }
        while j + 1 < n && self.is_word(j + 1, big) && !self.brk(j) {
            j += 1;
        }
        j
    }

    fn word_bounds(&self, i: usize) -> (usize, usize) {
        let n = self.flat_len();
        let kind = self.is_word(i, false);
        let (mut a, mut b) = (i, i);
        while a > 0 && self.is_word(a - 1, false) == kind && !self.brk(a - 1) {
            a -= 1;
        }
        while b + 1 < n && self.is_word(b + 1, false) == kind && !self.brk(b) {
            b += 1;
        }
        (a, b)
    }

    fn flat(&self, x: u16, y: u32) -> usize {
        y as usize * self.cols as usize + x as usize
    }

    fn vi_goto_flat(&mut self, i: usize) {
        let cols = self.cols as usize;
        self.vi_goto((i % cols) as u16, (i / cols) as u32);
    }

    fn vi_shape(&self) -> Option<Shape> {
        let vi = self.vi.as_ref()?;
        let (kind, (ax, ay)) = vi.sel?;
        let (a, b) = (self.flat(ax, ay), self.flat(vi.x, vi.y));
        let (lo, hi) = (a.min(b), a.max(b));
        let widen = |i: usize| {
            let cols = self.cols as usize;
            let w = self.row((i / cols) as u32).map(|r| r.cells[i % cols].width).unwrap_or(1);
            if w == 2 { i + 1 } else { i }
        };
        Some(match kind {
            SelKind::Char => Shape::Flat(lo, widen(hi)),
            SelKind::Word => Shape::Flat(self.word_bounds(lo).0, self.word_bounds(hi).1),
            SelKind::Line => Shape::Lines(ay.min(vi.y), ay.max(vi.y)),
            SelKind::Block => {
                let x1 = ax.max(vi.x);
                let x1 = if self.row(ay.max(vi.y)).is_some_and(|r| r.cells[x1 as usize].width == 2) { x1 + 1 } else { x1 };
                Shape::Block(ax.min(vi.x), x1.min(self.cols - 1), ay.min(vi.y), ay.max(vi.y))
            }
        })
    }

    fn shape_text(&self, shape: Shape) -> String {
        let cols = self.cols as usize;
        let (y0, y1) = match shape {
            Shape::Flat(a, b) => ((a / cols) as u32, (b / cols) as u32),
            Shape::Block(_, _, a, b) | Shape::Lines(a, b) => (a, b),
        };
        let mut out = String::new();
        for y in y0..=y1 {
            let Some(row) = self.row(y) else { continue };
            let (xa, xb) = match shape {
                Shape::Flat(a, b) => (if y == y0 { a % cols } else { 0 }, if y == y1 { b % cols } else { cols - 1 }),
                Shape::Block(a, b, _, _) => (a as usize, b as usize),
                Shape::Lines(..) => (0, cols - 1),
            };
            let mut seg = String::new();
            for c in &row.cells[xa..=xb] {
                if c.width == 0 {
                    continue;
                }
                if c.text.is_empty() {
                    seg.push(' ');
                } else {
                    seg.push_str(&c.text);
                }
            }
            let joined = row.wrapped && xb == cols - 1 && y < y1 && !matches!(shape, Shape::Block(..));
            if joined {
                out.push_str(&seg);
            } else {
                out.push_str(seg.trim_end());
                if y < y1 {
                    out.push('\n');
                }
            }
        }
        if matches!(shape, Shape::Lines(..)) {
            out.push('\n');
        }
        out
    }

    /// Matches of the logical line starting at row `y0`: (first, last) flat cell
    /// index, plus the row after the line.
    fn line_matches(&self, y0: u32, needle: &str) -> (Vec<(usize, usize)>, u32) {
        let cols = self.cols as usize;
        let total = self.total_rows();
        let mut hay = String::new();
        let mut map: Vec<(usize, usize)> = Vec::new();
        let mut y = y0;
        loop {
            let Some(row) = self.row(y) else { break };
            for (x, c) in row.cells.iter().enumerate() {
                if c.width == 0 {
                    continue;
                }
                map.push((hay.len(), y as usize * cols + x));
                if c.text.is_empty() {
                    hay.push(' ');
                } else {
                    hay.push_str(&c.text);
                }
            }
            if row.wrapped && y + 1 < total {
                y += 1;
            } else {
                break;
            }
        }
        let fold = !needle.bytes().any(|b| b.is_ascii_uppercase());
        let h = if fold { hay.to_ascii_lowercase() } else { hay };
        let mut out = Vec::new();
        let mut pos = 0;
        while let Some(p) = h[pos..].find(needle) {
            let (b, e) = (pos + p, pos + p + needle.len());
            let a = map[map.partition_point(|m| m.0 <= b) - 1].1;
            let z = map[map.partition_point(|m| m.0 < e).max(1) - 1].1;
            out.push((a, z));
            pos = e;
        }
        (out, y + 1)
    }

    fn matches_in(&self, y0: u32, y1: u32, needle: &str) -> Vec<(usize, usize)> {
        if needle.is_empty() {
            return Vec::new();
        }
        let mut y = y0;
        while y > 0 && self.row(y - 1).is_some_and(|r| r.wrapped) {
            y -= 1;
        }
        let end = y1.min(self.total_rows().saturating_sub(1));
        let mut out = Vec::new();
        while y <= end {
            let (m, next) = self.line_matches(y, needle);
            out.extend(m);
            y = next;
        }
        out
    }

    fn search_step(&mut self, forward: bool) {
        let (query, cur) = {
            let vi = self.vi.as_ref().unwrap();
            (vi.search.query.clone(), self.flat(vi.x, vi.y))
        };
        if query.is_empty() {
            return;
        }
        let all = self.matches_in(0, u32::MAX, &query);
        let vi = self.vi.as_mut().unwrap();
        vi.search.total = all.len();
        if all.is_empty() {
            vi.search.current = None;
            return;
        }
        let idx = if forward {
            all.iter().position(|m| m.0 > cur).unwrap_or(0)
        } else {
            all.iter().rposition(|m| m.0 < cur).unwrap_or(all.len() - 1)
        };
        vi.search.current = Some(idx);
        self.vi_goto_flat(all[idx].0);
    }

    fn search_key(&mut self, key: &super::TermKey) {
        let vi = self.vi.as_mut().unwrap();
        let input = vi.search.input.as_mut().unwrap();
        match key.name.as_str() {
            "Escape" => vi.search.input = None,
            "Enter" => {
                let q = vi.search.input.take().unwrap_or_default();
                if !q.is_empty() {
                    vi.search.query = q;
                    vi.search.forward = vi.search.input_forward;
                    let f = vi.search.forward;
                    self.search_step(f);
                }
            }
            "Backspace" => {
                if input.pop().is_none() {
                    vi.search.input = None;
                }
            }
            "Space" => input.push(' '),
            _ if !key.ctrl && !key.alt => {
                if let Some(t) = key.text.as_deref().filter(|t| !t.is_empty()).or(Some(key.name.as_str()).filter(|n| n.chars().count() == 1)) {
                    input.push_str(t);
                }
            }
            _ => {}
        }
    }

    fn start_sel(&mut self, kind: SelKind) {
        let vi = self.vi.as_mut().unwrap();
        vi.sel = match vi.sel {
            Some((k, _)) if k == kind => None,
            Some((_, a)) => Some((kind, a)),
            None => Some((kind, (vi.x, vi.y))),
        };
    }

    fn half_page(&mut self, up: bool) {
        let half = (self.rows as i32 / 2).max(1);
        let y = self.vi.as_ref().unwrap().y;
        let ny = if up { y.saturating_sub(half as u32) } else { y + half as u32 };
        self.scroll_viewport(if up { -half } else { half });
        let ny = ny.min(self.total_rows().saturating_sub(1));
        let col = self.first_occupied(ny).unwrap_or(0);
        self.vi_goto(col, ny);
    }

    /// Feed one key to vi mode. Keys are Alacritty's defaults; `/` and `?` read a
    /// query until Enter. Does nothing when vi mode is off.
    pub fn vi_key(&mut self, key: &super::TermKey) -> ViOutcome {
        let Some(vi) = &self.vi else { return ViOutcome::None };
        let result = if vi.search.input.is_some() {
            self.search_key(key);
            ViOutcome::None
        } else {
            self.vi_command(key)
        };
        if self.vi.is_some() {
            self.vi_clamp();
        }
        self.bump();
        result
    }

    fn vi_command(&mut self, key: &super::TermKey) -> ViOutcome {
        let mut name = key.name.clone();
        if key.shift && !key.ctrl && name.len() == 1 && name.as_bytes()[0].is_ascii_lowercase() {
            name = name.to_ascii_uppercase();
        }
        let (ctrl, alt) = (key.ctrl, key.alt);
        let (x, y) = {
            let vi = self.vi.as_ref().unwrap();
            (vi.x, vi.y)
        };
        let i = self.flat(x, y);
        let total = self.total_rows();
        let rows = self.rows as u32;
        let top = self.scrollbar().offset as u32;

        let pending_g = std::mem::take(&mut self.vi.as_mut().unwrap().pending_g);
        if pending_g && name == "g" && !ctrl && !alt {
            self.vi_goto(x, 0);
            return ViOutcome::None;
        }

        match (name.as_str(), ctrl, alt) {
            ("Space", true, _) if key.shift => {
                self.vi_exit();
                return ViOutcome::Exit;
            }
            ("i", false, false) => {
                self.vi_exit();
                return ViOutcome::Exit;
            }
            ("Escape", ..) => self.vi.as_mut().unwrap().sel = None,
            ("y", false, false) => {
                let text = self.vi_shape().map(|s| self.shape_text(s));
                return text.map_or(ViOutcome::None, ViOutcome::Copy);
            }
            ("v", true, _) => self.start_sel(SelKind::Block),
            ("v", false, true) => self.start_sel(SelKind::Word),
            ("v", false, false) => self.start_sel(SelKind::Char),
            ("V", false, false) => self.start_sel(SelKind::Line),
            ("h" | "Left", false, false) => self.vi_goto(x.saturating_sub(1), y),
            ("l" | "Right", false, false) => {
                let w = self.row(y).map(|r| r.cells[x as usize].width.max(1)).unwrap_or(1);
                self.vi_goto(x + w as u16, y)
            }
            ("k" | "Up", false, false) => self.vi_goto(x, y.saturating_sub(1)),
            ("j" | "Down", false, false) => self.vi_goto(x, y + 1),
            ("0" | "Home", false, false) => self.vi_goto(0, y),
            ("^", false, false) => {
                let c = self.first_occupied(y).unwrap_or(0);
                self.vi_goto(c, y)
            }
            ("$" | "End", false, false) => {
                let last = self.last_occupied(y);
                match last {
                    Some(l) if x < l => self.vi_goto(l, y),
                    _ => {
                        // Already at the end: follow a wrapped line to its last row,
                        // else the last column.
                        let mut ny = y;
                        while self.row(ny).is_some_and(|r| r.wrapped) && ny + 1 < total {
                            ny += 1;
                        }
                        let c = if ny != y { self.last_occupied(ny).unwrap_or(0) } else { self.cols - 1 };
                        self.vi_goto(c, ny)
                    }
                }
            }
            ("w", false, false) => self.vi_goto_flat(self.motion_w(i, false)),
            ("W", false, false) => self.vi_goto_flat(self.motion_w(i, true)),
            ("b", false, false) => self.vi_goto_flat(self.motion_b(i, false)),
            ("B", false, false) => self.vi_goto_flat(self.motion_b(i, true)),
            ("e", false, false) => self.vi_goto_flat(self.motion_e(i, false)),
            ("E", false, false) => self.vi_goto_flat(self.motion_e(i, true)),
            ("g", false, false) => self.vi.as_mut().unwrap().pending_g = true,
            ("G", false, false) => self.vi_goto(x, total.saturating_sub(1)),
            ("H", false, false) => self.vi_goto_row_occupied(top),
            ("M", false, false) => self.vi_goto_row_occupied(top + (rows / 2).max(1) - 1),
            ("L", false, false) => self.vi_goto_row_occupied(top + rows - 1),
            ("u" | "PageUp", true, _) | ("PageUp", false, false) => self.half_page(true),
            ("d" | "PageDown", true, _) | ("PageDown", false, false) => self.half_page(false),
            ("/", false, false) | ("?", false, false) => {
                let fwd = name == "/";
                let s = &mut self.vi.as_mut().unwrap().search;
                s.input = Some(String::new());
                s.input_forward = fwd;
            }
            ("n", false, false) => {
                let f = self.vi.as_ref().unwrap().search.forward;
                self.search_step(f)
            }
            ("N", false, false) => {
                let f = self.vi.as_ref().unwrap().search.forward;
                self.search_step(!f)
            }
            _ => {}
        }
        ViOutcome::None
    }

    fn vi_goto_row_occupied(&mut self, y: u32) {
        let y = y.min(self.total_rows().saturating_sub(1));
        let c = self.first_occupied(y).unwrap_or(0);
        self.vi_goto(c, y);
    }

    /// Everything the snapshot overlays on the viewport, computed before rendering.
    pub(crate) fn vi_overlay(&mut self) -> Option<Overlay> {
        let vi = self.vi.as_ref()?;
        let top = self.scrollbar().offset as u32;
        let query = vi.search.query.clone();
        let shape = self.vi_shape();
        let matches = self.matches_in(top, top + self.rows as u32 - 1, &query);
        let vi = self.vi.as_ref()?;
        Some(Overlay { top, cursor: (vi.x, vi.y), shape, matches })
    }

    pub(crate) fn apply_overlay(&self, grid: &mut Grid, ov: Option<Overlay>) {
        let Some(ov) = ov else { return };
        let (cols, rows) = (grid.cols as usize, grid.rows as usize);
        let cols_t = self.cols as usize;
        for row in 0..rows {
            let y = ov.top + row as u32;
            for col in 0..cols {
                let sel = match ov.shape {
                    None => false,
                    Some(Shape::Flat(a, b)) => {
                        let f = y as usize * cols_t + col;
                        f >= a && f <= b
                    }
                    Some(Shape::Block(x0, x1, y0, y1)) => col as u16 >= x0 && col as u16 <= x1 && y >= y0 && y <= y1,
                    Some(Shape::Lines(y0, y1)) => y >= y0 && y <= y1,
                };
                grid.cells[row * cols + col].selected = sel;
            }
        }
        for &(a, b) in &ov.matches {
            for f in a..=b {
                let (y, x) = ((f / cols_t) as u32, f % cols_t);
                if y >= ov.top && ((y - ov.top) as usize) < rows && x < cols {
                    grid.cells[(y - ov.top) as usize * cols + x].search_match = true;
                }
            }
        }
        if ov.cursor.1 >= ov.top && ((ov.cursor.1 - ov.top) as usize) < rows && (ov.cursor.0 as usize) < cols {
            let row = (ov.cursor.1 - ov.top) as usize;
            grid.cells[row * cols + ov.cursor.0 as usize].vi_cursor = true;
        }
        // A wide char's spacer tail shares its head's state.
        for i in 1..grid.cells.len() {
            if grid.cells[i].width == 0 && i % cols != 0 {
                let (s, m) = (grid.cells[i - 1].selected, grid.cells[i - 1].search_match);
                grid.cells[i].selected = s;
                grid.cells[i].search_match = m;
                grid.cells[i].vi_cursor = grid.cells[i - 1].vi_cursor;
            }
        }
    }
}
