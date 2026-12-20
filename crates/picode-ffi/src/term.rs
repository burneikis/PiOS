use std::sync::{Arc, Mutex};

use picode_core::terminal as t;
use picode_core::theme::Rgb;

use crate::config::Theme;

pub const F_BOLD: u16 = 1;
pub const F_ITALIC: u16 = 2;
pub const F_FAINT: u16 = 4;
pub const F_UNDERLINE: u16 = 8;
pub const F_STRIKE: u16 = 16;
pub const F_SELECTED: u16 = 32;
pub const F_SEARCH: u16 = 64;
pub const F_VI_CURSOR: u16 = 128;

/// One grid cell, colours resolved to `0xRRGGBB`. `flags` bits: bold 1, italic 2,
/// faint 4, underline 8, strike 16, selected 32, search match 64, vi cursor 128.
/// `width` is 0 for the tail of a wide character.
#[derive(uniffi::Record, Clone)]
pub struct TermCell {
    pub text: String,
    pub width: u8,
    pub fg: u32,
    pub bg: u32,
    pub flags: u16,
}

#[derive(uniffi::Enum, Clone, Copy)]
pub enum CursorShape {
    Block,
    Bar,
    Underline,
    BlockHollow,
}

#[derive(uniffi::Record, Clone)]
pub struct TermCursor {
    pub col: u16,
    pub row: u16,
    pub visible: bool,
    pub shape: CursorShape,
}

#[derive(uniffi::Record, Clone)]
pub struct TermSnapshot {
    pub cols: u16,
    pub rows: u16,
    /// Row-major, `rows * cols`.
    pub cells: Vec<TermCell>,
    pub cursor: Option<TermCursor>,
    pub scroll_total: u64,
    pub scroll_offset: u64,
    pub scroll_len: u64,
    pub scroll_from_bottom: u64,
    /// Equal generations mean identical snapshots.
    pub generation: u64,
}

#[derive(uniffi::Record, Clone)]
pub struct TermKey {
    pub name: String,
    pub text: Option<String>,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub cmd: bool,
}

#[derive(uniffi::Record, Clone)]
pub struct ViSearchView {
    pub input: Option<String>,
    pub query: String,
    pub forward: bool,
    pub total: u32,
    pub current: Option<u32>,
}

#[derive(uniffi::Record, Clone)]
pub struct ViState {
    pub mode: String,
    pub cursor_col: Option<u16>,
    pub cursor_row: Option<u16>,
    pub search: Option<ViSearchView>,
}

#[derive(uniffi::Enum, Clone)]
pub enum ViResult {
    None,
    Copy { text: String },
    Exit,
}

fn rgb(c: Rgb) -> u32 {
    (c.r as u32) << 16 | (c.g as u32) << 8 | c.b as u32
}

fn core_key(k: TermKey) -> t::TermKey {
    let mut key = t::TermKey::new(&k.name);
    if k.ctrl {
        key = key.ctrl();
    }
    if k.alt {
        key = key.alt();
    }
    if k.shift {
        key = key.shift();
    }
    key.super_ = k.cmd;
    if let Some(text) = k.text {
        key = key.with_text(&text);
    }
    key
}

fn palette(th: &Theme) -> t::TerminalPalette {
    let c = |s: &str| Rgb::from_hex(s).unwrap_or(Rgb::new(0, 0, 0));
    let mut p = t::TerminalPalette::default();
    for (i, h) in th.ansi.iter().take(16).enumerate() {
        p.ansi[i] = c(h);
    }
    p.fg = c(&th.term_fg);
    p.bg = c(&th.term_bg);
    p.cursor = c(&th.term_cursor);
    p.selection = c(&th.term_selection);
    p
}

/// A terminal emulator state (libghostty-vt). Feed it PTY output, draw `snapshot()`.
#[derive(uniffi::Object)]
pub struct Terminal {
    inner: Mutex<t::Terminal>,
}

#[uniffi::export]
impl Terminal {
    #[uniffi::constructor]
    pub fn new(cols: u16, rows: u16, theme: Theme) -> Arc<Terminal> {
        Arc::new(Terminal { inner: Mutex::new(t::Terminal::new(cols, rows, &palette(&theme))) })
    }
    pub fn feed(&self, data: Vec<u8>) {
        self.inner.lock().unwrap().feed(&data);
    }
    pub fn resize(&self, cols: u16, rows: u16) {
        self.inner.lock().unwrap().resize(cols, rows);
    }
    pub fn set_theme(&self, theme: Theme) {
        self.inner.lock().unwrap().set_palette(&palette(&theme));
    }
    pub fn take_pty_replies(&self) -> Vec<u8> {
        self.inner.lock().unwrap().take_pty_replies()
    }
    pub fn snapshot(&self) -> TermSnapshot {
        let g = self.inner.lock().unwrap().snapshot();
        let cells = g
            .cells
            .into_iter()
            .map(|c| {
                let mut f = 0u16;
                for (on, bit) in [
                    (c.bold, F_BOLD),
                    (c.italic, F_ITALIC),
                    (c.faint, F_FAINT),
                    (c.underline, F_UNDERLINE),
                    (c.strike, F_STRIKE),
                    (c.selected, F_SELECTED),
                    (c.search_match, F_SEARCH),
                    (c.vi_cursor, F_VI_CURSOR),
                ] {
                    if on {
                        f |= bit;
                    }
                }
                TermCell { text: c.text, width: c.width, fg: rgb(c.fg), bg: rgb(c.bg), flags: f }
            })
            .collect();
        TermSnapshot {
            cols: g.cols,
            rows: g.rows,
            cells,
            cursor: g.cursor.map(|c| TermCursor {
                col: c.col,
                row: c.row,
                visible: c.visible,
                shape: match c.style {
                    t::CursorStyle::Block => CursorShape::Block,
                    t::CursorStyle::Bar => CursorShape::Bar,
                    t::CursorStyle::Underline => CursorShape::Underline,
                    t::CursorStyle::BlockHollow => CursorShape::BlockHollow,
                },
            }),
            scroll_total: g.scrollback.total,
            scroll_offset: g.scrollback.offset,
            scroll_len: g.scrollback.len,
            scroll_from_bottom: g.scrollback.from_bottom,
            generation: g.generation,
        }
    }
    /// Bytes for the PTY, following the terminal's current modes.
    pub fn encode_key(&self, key: TermKey) -> Vec<u8> {
        self.inner.lock().unwrap().encode_key(&core_key(key))
    }
    pub fn paste(&self, text: String) -> Vec<u8> {
        self.inner.lock().unwrap().paste(&text)
    }
    pub fn alt_screen(&self) -> bool {
        self.inner.lock().unwrap().alt_screen()
    }
    pub fn mouse_tracking(&self) -> bool {
        self.inner.lock().unwrap().mouse_tracking()
    }
    pub fn scroll_viewport(&self, delta_rows: i32) {
        self.inner.lock().unwrap().scroll_viewport(delta_rows);
    }
    pub fn scroll_to_bottom(&self) {
        self.inner.lock().unwrap().scroll_to_bottom();
    }
    pub fn toggle_vi(&self) -> bool {
        self.inner.lock().unwrap().toggle_vi()
    }
    pub fn is_vi(&self) -> bool {
        self.inner.lock().unwrap().is_vi()
    }
    pub fn vi_key(&self, key: TermKey) -> ViResult {
        match self.inner.lock().unwrap().vi_key(&core_key(key)) {
            t::ViOutcome::None => ViResult::None,
            t::ViOutcome::Copy(text) => ViResult::Copy { text },
            t::ViOutcome::Exit => ViResult::Exit,
        }
    }
    pub fn vi_state(&self) -> Option<ViState> {
        self.inner.lock().unwrap().vi_state().map(|v| ViState {
            mode: v.mode.to_string(),
            cursor_col: v.cursor.map(|c| c.0),
            cursor_row: v.cursor.map(|c| c.1),
            search: v.search.map(|s| ViSearchView {
                input: s.input,
                query: s.query,
                forward: s.forward,
                total: s.total as u32,
                current: s.current.map(|c| c as u32),
            }),
        })
    }
}
