//! Safe wrapper over libghostty-vt: parsing, resolved snapshots, key encoding,
//! and (in `vi`) a vi-style copy mode.
//!
//! The terminal never touches the PTY. Bytes from the child go in through
//! [`Terminal::feed`], bytes the terminal wants to answer with (DA, DSR, colour
//! queries) come out of [`Terminal::take_pty_replies`].

mod shell;
mod vi;

pub use vi::{ViOutcome, ViSearch, ViView};

use ghostty_vt_sys::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::rc::Rc;

// One colour type for the whole crate: a theme's terminal palette is what
// the terminal paints with.
pub use crate::theme::{Rgb, TerminalPalette};

impl Default for TerminalPalette {
    fn default() -> Self {
        let a = |v: u32| Rgb::new((v >> 16) as u8, (v >> 8) as u8, v as u8);
        let base = [0x1E1E1E, 0xC98B8B, 0x9DB59D, 0xC9B98B, 0x8FA3B8, 0xB39BB3, 0x8FB3B3, 0xD4D4D4];
        let bright = [0x5A5A5A, 0xDDB0B0, 0xBBD0BB, 0xDDD0B0, 0xB0C2D3, 0xCDB9CD, 0xB0CFCF, 0xF2F2F2];
        let mut ansi = [Rgb::new(0, 0, 0); 16];
        for i in 0..8 {
            ansi[i] = a(base[i]);
            ansi[i + 8] = a(bright[i]);
        }
        Self { ansi, fg: a(0xD4D4D4), bg: a(0x080808), cursor: a(0xD4D4D4), selection: a(0x2F3B4A) }
    }
}

/// A key as the terminal sees it. `name` follows the keymap's naming: a single
/// printable character as typed (`a`, `A`, `]`), or `Space Enter Escape Tab
/// Backspace Up Down Left Right Home End PageUp PageDown Insert Delete F1..F12`.
/// Shift is implied by an uppercase letter or shifted symbol; it is only set
/// explicitly for named keys.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TermKey {
    pub name: String,
    /// Text the key produced, when the platform already knows it.
    pub text: Option<String>,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub super_: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Middle,
    Right,
    WheelUp,
    WheelDown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseAction {
    Press,
    Release,
    /// Moved to another cell with the button down.
    Drag,
}

/// Something the mouse did on a cell, counted from 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MouseEvent {
    pub button: MouseButton,
    pub action: MouseAction,
    pub col: u16,
    pub row: u16,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
}

impl TermKey {
    pub fn new(name: &str) -> Self {
        Self { name: name.to_string(), ..Default::default() }
    }
    pub fn ctrl(mut self) -> Self {
        self.ctrl = true;
        self
    }
    pub fn alt(mut self) -> Self {
        self.alt = true;
        self
    }
    pub fn shift(mut self) -> Self {
        self.shift = true;
        self
    }
    pub fn with_text(mut self, t: &str) -> Self {
        self.text = Some(t.to_string());
        self
    }
    fn single_char(&self) -> Option<char> {
        let mut it = self.name.chars();
        match (it.next(), it.next()) {
            (Some(c), None) => Some(c),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorStyle {
    Block,
    Bar,
    Underline,
    BlockHollow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cursor {
    pub col: u16,
    pub row: u16,
    pub visible: bool,
    pub style: CursorStyle,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Scrollbar {
    /// Rows in scrollback plus the active screen.
    pub total: u64,
    /// Screen row shown at the top of the viewport (0 = oldest).
    pub offset: u64,
    /// Rows in the viewport.
    pub len: u64,
    /// Rows scrolled back from the bottom; 0 when following output.
    pub from_bottom: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cell {
    /// Grapheme cluster; empty for a blank cell and for the tail of a wide char.
    pub text: String,
    /// 1 normally, 2 for a wide char, 0 for its spacer tail.
    pub width: u8,
    pub fg: Rgb,
    pub bg: Rgb,
    pub bold: bool,
    pub italic: bool,
    pub faint: bool,
    pub underline: bool,
    pub strike: bool,
    /// fg and bg are already swapped for SGR inverse.
    pub inverse_applied: bool,
    pub selected: bool,
    pub search_match: bool,
    /// The vi-mode cursor sits on this cell.
    pub vi_cursor: bool,
}

#[derive(Clone, Debug)]
pub struct Grid {
    pub cols: u16,
    pub rows: u16,
    /// Row-major, `rows * cols`.
    pub cells: Vec<Cell>,
    /// The program's cursor; `None` when it is outside the viewport.
    pub cursor: Option<Cursor>,
    pub scrollback: Scrollbar,
    /// Changes whenever anything a snapshot shows may have changed.
    pub generation: u64,
}

impl Grid {
    pub fn cell(&self, col: u16, row: u16) -> &Cell {
        &self.cells[row as usize * self.cols as usize + col as usize]
    }

    /// Text of one row with trailing blanks trimmed.
    pub fn row_text(&self, row: u16) -> String {
        let s = row as usize * self.cols as usize;
        let mut out = String::new();
        for c in &self.cells[s..s + self.cols as usize] {
            if c.width == 0 {
                continue;
            }
            if c.text.is_empty() {
                out.push(' ');
            } else {
                out.push_str(&c.text);
            }
        }
        out.trim_end().to_string()
    }

    pub fn text(&self) -> String {
        (0..self.rows).map(|r| self.row_text(r)).collect::<Vec<_>>().join("\n")
    }
}

/// One cell of a screen row as the vi layer reads it.
#[derive(Clone, Debug)]
pub(crate) struct RowCell {
    pub text: String,
    pub width: u8,
}

#[derive(Clone, Debug)]
pub(crate) struct RowData {
    pub cells: Vec<RowCell>,
    pub wrapped: bool,
}

pub struct Terminal {
    pub(crate) term: GhosttyTerminal,
    rs: GhosttyRenderState,
    it: GhosttyRenderStateRowIterator,
    cells: GhosttyRenderStateRowCells,
    enc: GhosttyKeyEncoder,
    ev: GhosttyKeyEvent,
    replies: *mut Vec<u8>,
    pub(crate) cols: u16,
    pub(crate) rows: u16,
    generation: u64,
    palette: TerminalPalette,
    pub(crate) row_cache: RefCell<HashMap<u32, Rc<RowData>>>,
    pub(crate) vi: Option<vi::Vi>,
    shell: shell::ShellMode,
}

impl Terminal {
    pub(crate) fn rs_ptr(&self) -> GhosttyRenderState {
        self.rs
    }
}

// The raw handles are only touched through &mut self, never shared.
unsafe impl Send for Terminal {}

unsafe extern "C" fn write_pty(_t: GhosttyTerminal, ud: *mut c_void, data: *const u8, len: usize) {
    let v = &mut *(ud as *mut Vec<u8>);
    v.extend_from_slice(std::slice::from_raw_parts(data, len));
}

fn c(v: Rgb) -> GhosttyColorRgb {
    GhosttyColorRgb { r: v.r, g: v.g, b: v.b }
}

fn rgb(v: GhosttyColorRgb) -> Rgb {
    Rgb::new(v.r, v.g, v.b)
}

fn palette256(p: &TerminalPalette) -> Vec<GhosttyColorRgb> {
    let mut out: Vec<GhosttyColorRgb> = p.ansi.iter().map(|v| c(*v)).collect();
    let step = |v: usize| if v == 0 { 0u8 } else { (55 + v * 40) as u8 };
    for i in 0..216 {
        out.push(GhosttyColorRgb { r: step(i / 36), g: step((i / 6) % 6), b: step(i % 6) });
    }
    for i in 0..24 {
        let v = (8 + i * 10) as u8;
        out.push(GhosttyColorRgb { r: v, g: v, b: v });
    }
    out
}

impl Terminal {
    pub fn new(cols: u16, rows: u16, palette: &TerminalPalette) -> Self {
        let (cols, rows) = (cols.max(1), rows.max(1));
        unsafe {
            let mut term = null_mut();
            let r = ghostty_terminal_new(null(), &mut term, cols, rows);
            assert_eq!(r, GHOSTTY_SUCCESS, "ghostty_terminal_new failed");
            let (mut rs, mut it, mut cells, mut enc, mut ev) = (null_mut(), null_mut(), null_mut(), null_mut(), null_mut());
            ghostty_render_state_new(null(), &mut rs);
            ghostty_render_state_row_iterator_new(null(), &mut it);
            ghostty_render_state_row_cells_new(null(), &mut cells);
            ghostty_key_encoder_new(null(), &mut enc);
            ghostty_key_event_new(null(), &mut ev);
            let replies = Box::into_raw(Box::new(Vec::<u8>::new()));
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_USERDATA, replies as *const c_void);
            let f: unsafe extern "C" fn(GhosttyTerminal, *mut c_void, *const u8, usize) = write_pty;
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_WRITE_PTY, f as *const c_void);
            let mut t = Self {
                term,
                rs,
                it,
                cells,
                enc,
                ev,
                replies,
                cols,
                rows,
                generation: 1,
                palette: palette.clone(),
                row_cache: RefCell::new(HashMap::new()),
                vi: None,
                shell: Default::default(),
            };
            t.apply_palette();
            t
        }
    }

    pub fn cols(&self) -> u16 {
        self.cols
    }

    pub fn rows(&self) -> u16 {
        self.rows
    }

    pub(crate) fn bump(&mut self) {
        self.generation += 1;
        self.row_cache.borrow_mut().clear();
    }

    fn apply_palette(&mut self) {
        let pal = palette256(&self.palette);
        unsafe {
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, pal.as_ptr() as *const c_void);
            let (fg, bg, cur) = (c(self.palette.fg), c(self.palette.bg), c(self.palette.cursor));
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg as *const _ as *const c_void);
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg as *const _ as *const c_void);
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cur as *const _ as *const c_void);
        }
    }

    pub fn set_palette(&mut self, p: &TerminalPalette) {
        self.palette = p.clone();
        self.apply_palette();
        self.bump();
    }

    pub fn palette(&self) -> &TerminalPalette {
        &self.palette
    }

    /// Output from the child. In vi mode the viewport is pinned to the content
    /// it showed before, so the view stays frozen while the screen fills up.
    pub fn feed(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        self.shell.output(data);
        let pinned = self.vi.is_some().then(|| self.scrollbar().offset);
        unsafe { ghostty_terminal_vt_write(self.term, data.as_ptr(), data.len()) };
        if let Some(top) = pinned {
            self.scroll_to_row(top as u32);
        }
        self.bump();
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        let (cols, rows) = (cols.max(1), rows.max(1));
        self.cols = cols;
        self.rows = rows;
        unsafe { ghostty_terminal_resize(self.term, cols, rows, 8, 16) };
        self.vi_clamp();
        self.bump();
    }

    /// Bytes the terminal wants written back to the PTY since the last call.
    pub fn take_pty_replies(&mut self) -> Vec<u8> {
        unsafe { std::mem::take(&mut *self.replies) }
    }

    pub fn scrollbar(&self) -> Scrollbar {
        unsafe {
            let mut sb: GhosttyTerminalScrollbar = std::mem::zeroed();
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as *mut c_void);
            Scrollbar {
                total: sb.total,
                offset: sb.offset,
                len: sb.len,
                from_bottom: sb.total.saturating_sub(sb.offset + sb.len),
            }
        }
    }

    pub(crate) fn total_rows(&self) -> u32 {
        unsafe {
            let mut v = 0u64;
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_TOTAL_ROWS, &mut v as *mut _ as *mut c_void);
            v as u32
        }
    }

    /// Scroll by rows; negative goes toward older output.
    pub fn scroll_viewport(&mut self, delta_rows: i32) {
        let b = GhosttyTerminalScrollViewport {
            tag: GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA,
            value: GhosttyTerminalScrollViewportValue { delta: delta_rows as isize },
        };
        unsafe { ghostty_terminal_scroll_viewport(self.term, b) };
        self.bump();
    }

    pub fn scroll_to_bottom(&mut self) {
        let b = GhosttyTerminalScrollViewport {
            tag: GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM,
            value: GhosttyTerminalScrollViewportValue { delta: 0 },
        };
        unsafe { ghostty_terminal_scroll_viewport(self.term, b) };
        self.bump();
    }

    pub(crate) fn scroll_to_row(&mut self, row: u32) {
        let b = GhosttyTerminalScrollViewport {
            tag: GHOSTTY_TERMINAL_SCROLL_VIEWPORT_ROW,
            value: GhosttyTerminalScrollViewportValue { row: row as _ },
        };
        unsafe { ghostty_terminal_scroll_viewport(self.term, b) };
    }

    fn mode(&self, value: u16, ansi: bool) -> bool {
        unsafe {
            let mut m = GhosttyTerminalModeConfig { mode: (value & 0x7FFF) | ((ansi as u16) << 15), value: false };
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_MODE, &mut m as *mut _ as *mut c_void);
            m.value
        }
    }

    pub fn bracketed_paste(&self) -> bool {
        self.mode(2004, false)
    }

    pub fn alt_screen(&self) -> bool {
        unsafe {
            let mut s: GhosttyTerminalScreen = 0;
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &mut s as *mut _ as *mut c_void);
            s == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
        }
    }

    /// Whether the program asked for mouse reports.
    pub fn mouse_tracking(&self) -> bool {
        unsafe {
            let mut s = false;
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING, &mut s as *mut _ as *mut c_void);
            s
        }
    }

    /// Bytes that tell the program what the mouse did; empty when it didn't ask
    /// for that. Only the SGR form, which whatever asks today understands.
    pub fn encode_mouse(&self, event: &MouseEvent) -> Vec<u8> {
        let wants_drags = self.mode(1002, false) || self.mode(1003, false);
        let is_wanted = event.action != MouseAction::Drag || wants_drags;
        if !self.mouse_tracking() || !self.mode(1006, false) || !is_wanted {
            return Vec::new();
        }
        let button = match event.button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            MouseButton::WheelUp => 64,
            MouseButton::WheelDown => 65,
        };
        let held = [(event.shift, 4), (event.alt, 8), (event.ctrl, 16), (event.action == MouseAction::Drag, 32)];
        let code = button + held.iter().filter(|(on, _)| *on).map(|(_, bit)| bit).sum::<u32>();
        let end = if event.action == MouseAction::Release { 'm' } else { 'M' };
        format!("\x1b[<{code};{};{}{end}", event.col + 1, event.row + 1).into_bytes()
    }

    /// Bytes for the keyboard coming or going; empty when the program didn't ask.
    pub fn encode_focus(&self, focused: bool) -> Vec<u8> {
        match (self.mode(1004, false), focused) {
            (false, _) => Vec::new(),
            (true, true) => b"\x1b[I".to_vec(),
            (true, false) => b"\x1b[O".to_vec(),
        }
    }

    /// What to write to the PTY for pasted text (bracketed when the program enabled it).
    pub fn paste(&mut self, text: &str) -> Vec<u8> {
        let mut data = text.as_bytes().to_vec();
        let bracketed = self.bracketed_paste();
        let mut buf = vec![0u8; data.len() * 2 + 32];
        loop {
            let mut written = 0usize;
            // The encoder rewrites its input, so give it a fresh copy per attempt.
            let mut copy = data.clone();
            let r = unsafe {
                ghostty_paste_encode(
                    copy.as_mut_ptr() as *mut _,
                    copy.len(),
                    bracketed,
                    buf.as_mut_ptr(),
                    buf.len(),
                    &mut written,
                )
            };
            if r == GHOSTTY_OUT_OF_SPACE {
                buf.resize(written.max(buf.len() * 2), 0);
                continue;
            }
            data.clear();
            if r != GHOSTTY_SUCCESS {
                return Vec::new();
            }
            buf.truncate(written);
            return buf;
        }
    }

    /// Bytes for a key press, following the terminal's current modes
    /// (application cursor keys, kitty keyboard flags, ...).
    pub fn encode_key(&mut self, key: &TermKey) -> Vec<u8> {
        self.shell.key(key);
        let ch = key.single_char();
        let (gk, unshifted) = match key_code(&key.name) {
            Some(k) => (k, None),
            None => match ch {
                Some(ch) => match char_key(ch) {
                    Some((k, u)) => (k, Some(u)),
                    None => (GHOSTTY_KEY_UNIDENTIFIED, None),
                },
                None => return Vec::new(),
            },
        };
        let mut mods: GhosttyMods = 0;
        let implied_shift = ch.is_some_and(|ch| ch.is_ascii_uppercase() || "!@#$%^&*()_+{}|:\"<>?~".contains(ch));
        if key.shift || implied_shift {
            mods |= GHOSTTY_MODS_SHIFT as GhosttyMods;
        }
        if key.ctrl {
            mods |= GHOSTTY_MODS_CTRL as GhosttyMods;
        }
        if key.alt {
            mods |= GHOSTTY_MODS_ALT as GhosttyMods;
        }
        if key.super_ {
            mods |= GHOSTTY_MODS_SUPER as GhosttyMods;
        }
        // Shift only picked the shifted glyph, so it is not a modifier of the text.
        let consumed: GhosttyMods = if implied_shift && unshifted.is_some() { GHOSTTY_MODS_SHIFT as GhosttyMods } else { 0 };
        let text = match (&key.text, ch) {
            (Some(t), _) => t.clone(),
            (None, Some(ch)) => ch.to_string(),
            (None, None) if key.name == "Space" => " ".to_string(),
            _ => String::new(),
        };
        let (gk, unshifted) = if key.name == "Space" { (GHOSTTY_KEY_SPACE, Some(' ')) } else { (gk, unshifted) };
        let mut buf = [0u8; 128];
        let mut n = 0usize;
        unsafe {
            ghostty_key_event_set_action(self.ev, GHOSTTY_KEY_ACTION_PRESS);
            ghostty_key_event_set_key(self.ev, gk);
            ghostty_key_event_set_mods(self.ev, mods);
            ghostty_key_event_set_consumed_mods(self.ev, consumed);
            ghostty_key_event_set_unshifted_codepoint(self.ev, unshifted.map(|c| c as u32).unwrap_or(0));
            ghostty_key_event_set_utf8(self.ev, GhosttyString { ptr: text.as_ptr(), len: text.len() });
            ghostty_key_encoder_set_from_terminal(self.enc, self.term);
            let r = ghostty_key_encoder_encode(self.enc, self.ev, buf.as_mut_ptr(), buf.len(), &mut n);
            if r == GHOSTTY_SUCCESS {
                buf[..n].to_vec()
            } else {
                Vec::new()
            }
        }
    }

    fn screen_ref(&self, x: u16, y: u32) -> Option<GhosttyGridRef> {
        unsafe {
            let p = GhosttyPoint {
                tag: GHOSTTY_POINT_TAG_SCREEN,
                value: GhosttyPointValue { coordinate: GhosttyPointCoordinate { x, y } },
            };
            let mut r = GhosttyGridRef { node: null_mut(), x: 0, y: 0 };
            (ghostty_terminal_grid_ref(self.term, p, &mut r) == GHOSTTY_SUCCESS).then_some(r)
        }
    }

    /// One screen row (absolute: 0 = oldest scrollback row), cached until content changes.
    pub(crate) fn row(&self, y: u32) -> Option<Rc<RowData>> {
        if let Some(r) = self.row_cache.borrow().get(&y) {
            return Some(r.clone());
        }
        let first = self.screen_ref(0, y)?;
        let mut wrapped = false;
        unsafe {
            let mut row: GhosttyRow = 0;
            if ghostty_grid_ref_row(&first, &mut row) == GHOSTTY_SUCCESS {
                ghostty_row_get(row, GHOSTTY_ROW_DATA_WRAP, &mut wrapped as *mut _ as *mut c_void);
            }
        }
        let mut cells = Vec::with_capacity(self.cols as usize);
        for x in 0..self.cols {
            let mut cell = RowCell { text: String::new(), width: 1 };
            if let Some(r) = self.screen_ref(x, y) {
                unsafe {
                    let mut cps = [0u32; 16];
                    let mut n = 0usize;
                    ghostty_grid_ref_graphemes(&r, cps.as_mut_ptr(), cps.len(), &mut n);
                    cell.text = cps[..n.min(16)].iter().filter_map(|c| char::from_u32(*c)).collect();
                    let mut raw: GhosttyCell = 0;
                    if ghostty_grid_ref_cell(&r, &mut raw) == GHOSTTY_SUCCESS {
                        let mut wide: u32 = 0;
                        ghostty_cell_get(raw, GHOSTTY_CELL_DATA_WIDE, &mut wide as *mut _ as *mut c_void);
                        cell.width = match wide {
                            w if w == GHOSTTY_CELL_WIDE_WIDE as u32 => 2,
                            w if w == GHOSTTY_CELL_WIDE_SPACER_TAIL as u32 => 0,
                            _ => 1,
                        };
                    }
                }
            }
            cells.push(cell);
        }
        let data = Rc::new(RowData { cells, wrapped });
        self.row_cache.borrow_mut().insert(y, data.clone());
        Some(data)
    }

    /// The output fed so far was a replay of what happened before.
    pub fn replayed(&mut self) {
        self.shell.replayed();
    }

    /// At the prompt of a shell with vi keys, in its normal mode.
    pub fn shell_is_normal(&self) -> bool {
        self.shell.is_normal() && !self.alt_screen()
    }

    /// The same, with Escape just pressed: another would do nothing there.
    pub fn shell_is_idle(&self) -> bool {
        self.shell.is_idle() && !self.alt_screen()
    }

    /// The row under the viewport, and the cursor if it is on it: what shows at
    /// the bottom while the view stands between two rows.
    pub fn row_below(&mut self) -> Option<(Vec<Cell>, Option<Cursor>)> {
        if self.scrollbar().from_bottom == 0 {
            return None;
        }
        self.scroll_viewport(1);
        let mut below = self.snapshot();
        self.scroll_viewport(-1);
        let last = below.rows.checked_sub(1)?;
        let cells = below.cells.split_off(last as usize * below.cols as usize);
        Some((cells, below.cursor.filter(|c| c.row == last).map(|c| Cursor { row: below.rows, ..c })))
    }

    /// The viewport with every colour resolved, ready to paint.
    pub fn snapshot(&mut self) -> Grid {
        let overlay = self.vi_overlay();
        unsafe {
            ghostty_render_state_update(self.rs, self.term);
            let mut colors: GhosttyRenderStateColors = sized();
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors as *mut _ as *mut c_void);
            let (def_bg, def_fg) = (rgb(colors.background), rgb(colors.foreground));
            let (mut cols, mut rows) = (0u16, 0u16);
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_COLS, &mut cols as *mut _ as *mut c_void);
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_ROWS, &mut rows as *mut _ as *mut c_void);
            let blank = Cell {
                text: String::new(),
                width: 1,
                fg: def_fg,
                bg: def_bg,
                bold: false,
                italic: false,
                faint: false,
                underline: false,
                strike: false,
                inverse_applied: false,
                selected: false,
                search_match: false,
                vi_cursor: false,
            };
            let mut out = vec![blank; cols as usize * rows as usize];

            let mut cur: GhosttyRenderStateCursor = sized();
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cur as *mut _ as *mut c_void);
            let cursor = cur.viewport_has_value.then(|| Cursor {
                col: cur.viewport_x,
                row: cur.viewport_y,
                visible: cur.visible,
                style: match cur.visual_style {
                    s if s == GHOSTTY_CURSOR_STYLE_BAR => CursorStyle::Bar,
                    s if s == GHOSTTY_CURSOR_STYLE_UNDERLINE => CursorStyle::Underline,
                    s if s == GHOSTTY_CURSOR_STYLE_BLOCK_HOLLOW => CursorStyle::BlockHollow,
                    _ => CursorStyle::Block,
                },
            });
            let sb = self.scrollbar();

            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &mut self.it as *mut _ as *mut c_void);
            let mut y = 0usize;
            while y < rows as usize && ghostty_render_state_row_iterator_next(self.it) {
                ghostty_render_state_row_get(self.it, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &mut self.cells as *mut _ as *mut c_void);
                let mut x = 0usize;
                while x < cols as usize && ghostty_render_state_row_cells_next(self.cells) {
                    let cell = &mut out[y * cols as usize + x];
                    let mut buf = [0u8; 64];
                    let mut b = GhosttyBuffer { ptr: buf.as_mut_ptr(), cap: buf.len(), len: 0 };
                    ghostty_render_state_row_cells_get(
                        self.cells,
                        GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                        &mut b as *mut _ as *mut c_void,
                    );
                    if b.len > 0 && b.len <= buf.len() {
                        cell.text = String::from_utf8_lossy(&buf[..b.len]).into_owned();
                    }
                    let mut raw: GhosttyCell = 0;
                    ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &mut raw as *mut _ as *mut c_void);
                    let mut wide: u32 = 0;
                    ghostty_cell_get(raw, GHOSTTY_CELL_DATA_WIDE, &mut wide as *mut _ as *mut c_void);
                    cell.width = match wide {
                        w if w == GHOSTTY_CELL_WIDE_WIDE as u32 => 2,
                        w if w == GHOSTTY_CELL_WIDE_SPACER_TAIL as u32 => 0,
                        _ => 1,
                    };
                    let mut col = GhosttyColorRgb::default();
                    let ok = |r: GhosttyResult| r == GHOSTTY_SUCCESS;
                    if ok(ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &mut col as *mut _ as *mut c_void)) {
                        cell.fg = rgb(col);
                    }
                    if ok(ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &mut col as *mut _ as *mut c_void)) {
                        cell.bg = rgb(col);
                    }
                    let mut styled = false;
                    ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING, &mut styled as *mut _ as *mut c_void);
                    if styled {
                        let mut st: GhosttyStyle = std::mem::zeroed();
                        ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &mut st as *mut _ as *mut c_void);
                        let f = st.flags;
                        cell.bold = f & GHOSTTY_STYLE_FLAG_BOLD != 0;
                        cell.italic = f & GHOSTTY_STYLE_FLAG_ITALIC != 0;
                        cell.faint = f & GHOSTTY_STYLE_FLAG_FAINT != 0;
                        cell.strike = f & GHOSTTY_STYLE_FLAG_STRIKETHROUGH != 0;
                        cell.underline = f & GHOSTTY_STYLE_UNDERLINE_MASK != 0;
                        if f & GHOSTTY_STYLE_FLAG_INVERSE != 0 {
                            std::mem::swap(&mut cell.fg, &mut cell.bg);
                            cell.inverse_applied = true;
                        }
                        if f & GHOSTTY_STYLE_FLAG_INVISIBLE != 0 {
                            cell.text.clear();
                        }
                    }
                    x += 1;
                }
                y += 1;
            }
            let d = GHOSTTY_RENDER_STATE_DIRTY_FALSE;
            ghostty_render_state_set(self.rs, GHOSTTY_RENDER_STATE_OPT_DIRTY, &d as *const _ as *const c_void);

            let mut grid = Grid { cols, rows, cells: out, cursor, scrollback: sb, generation: self.generation };
            self.apply_overlay(&mut grid, overlay);
            grid
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        unsafe {
            ghostty_key_event_free(self.ev);
            ghostty_key_encoder_free(self.enc);
            ghostty_render_state_row_cells_free(self.cells);
            ghostty_render_state_row_iterator_free(self.it);
            ghostty_render_state_free(self.rs);
            ghostty_terminal_free(self.term);
            drop(Box::from_raw(self.replies));
        }
    }
}

fn char_key(c: char) -> Option<(GhosttyKey, char)> {
    let lower = c.to_ascii_lowercase();
    if lower.is_ascii_lowercase() {
        return Some((GHOSTTY_KEY_A + (lower as u32 - 'a' as u32), lower));
    }
    if let Some(i) = "!@#$%^&*()".find(c) {
        let d = (i + 1) % 10;
        return Some((GHOSTTY_KEY_DIGIT_0 + d as u32, char::from(b'0' + d as u8)));
    }
    if c.is_ascii_digit() {
        return Some((GHOSTTY_KEY_DIGIT_0 + (c as u32 - '0' as u32), c));
    }
    Some(match c {
        '-' | '_' => (GHOSTTY_KEY_MINUS, '-'),
        '=' | '+' => (GHOSTTY_KEY_EQUAL, '='),
        '[' | '{' => (GHOSTTY_KEY_BRACKET_LEFT, '['),
        ']' | '}' => (GHOSTTY_KEY_BRACKET_RIGHT, ']'),
        '\\' | '|' => (GHOSTTY_KEY_BACKSLASH, '\\'),
        ';' | ':' => (GHOSTTY_KEY_SEMICOLON, ';'),
        '\'' | '"' => (GHOSTTY_KEY_QUOTE, '\''),
        ',' | '<' => (GHOSTTY_KEY_COMMA, ','),
        '.' | '>' => (GHOSTTY_KEY_PERIOD, '.'),
        '/' | '?' => (GHOSTTY_KEY_SLASH, '/'),
        '`' | '~' => (GHOSTTY_KEY_BACKQUOTE, '`'),
        ' ' => (GHOSTTY_KEY_SPACE, ' '),
        _ => return None,
    })
}

fn key_code(name: &str) -> Option<GhosttyKey> {
    Some(match name {
        "Space" => GHOSTTY_KEY_SPACE,
        "Enter" => GHOSTTY_KEY_ENTER,
        "Escape" => GHOSTTY_KEY_ESCAPE,
        "Tab" => GHOSTTY_KEY_TAB,
        "Backspace" => GHOSTTY_KEY_BACKSPACE,
        "Up" => GHOSTTY_KEY_ARROW_UP,
        "Down" => GHOSTTY_KEY_ARROW_DOWN,
        "Left" => GHOSTTY_KEY_ARROW_LEFT,
        "Right" => GHOSTTY_KEY_ARROW_RIGHT,
        "Home" => GHOSTTY_KEY_HOME,
        "End" => GHOSTTY_KEY_END,
        "PageUp" => GHOSTTY_KEY_PAGE_UP,
        "PageDown" => GHOSTTY_KEY_PAGE_DOWN,
        "Insert" => GHOSTTY_KEY_INSERT,
        "Delete" => GHOSTTY_KEY_DELETE,
        n if n.starts_with('F') && n.len() > 1 => {
            let k: u32 = n[1..].parse().ok()?;
            if !(1..=12).contains(&k) {
                return None;
            }
            GHOSTTY_KEY_F1 + (k - 1)
        }
        _ => return None,
    })
}
