//! Small safe-ish wrapper over ghostty-vt-sys, enough for the spike.
use ghostty_vt_sys::*;
use std::ptr::{null, null_mut};

pub const F_BOLD: u16 = 1;
pub const F_ITALIC: u16 = 2;
pub const F_FAINT: u16 = 4;
pub const F_INVERSE: u16 = 8;
pub const F_INVISIBLE: u16 = 16;
pub const F_STRIKE: u16 = 32;
pub const F_UNDERLINE: u16 = 64;
pub const F_WIDE: u16 = 128;
pub const F_SELECTED: u16 = 256;

#[derive(Clone, Copy, Default)]
pub struct Cell {
    pub ch: char,
    pub fg: [u8; 3],
    pub bg: [u8; 3],
    pub flags: u16,
}

#[derive(Default, Clone, Copy)]
pub struct Cursor {
    pub x: u16,
    pub y: u16,
    pub visible: bool,
    pub style: u32,
}

#[derive(Default)]
pub struct Frame {
    pub cols: usize,
    pub rows: usize,
    pub cells: Vec<Cell>,
    pub cursor: Cursor,
    pub bg: [u8; 3],
    pub scroll_total: u64,
    pub scroll_offset: u64,
}

pub struct Term {
    term: GhosttyTerminal,
    rs: GhosttyRenderState,
    it: GhosttyRenderStateRowIterator,
    cells: GhosttyRenderStateRowCells,
    pub cols: u16,
    pub rows: u16,
}

// The handles are only touched under a Mutex.
unsafe impl Send for Term {}

type PtyWriteFn = unsafe extern "C" fn(GhosttyTerminal, *mut std::ffi::c_void, *const u8, usize);

fn rgb(c: GhosttyColorRgb) -> [u8; 3] {
    [c.r, c.g, c.b]
}

impl Term {
    /// `on_write` receives bytes the terminal wants sent to the child (query replies).
    pub fn new(
        cols: u16,
        rows: u16,
        bg: [u8; 3],
        fg: [u8; 3],
        palette: &[[u8; 3]; 256],
        on_write: Option<(PtyWriteFn, *mut std::ffi::c_void)>,
    ) -> Self {
        unsafe {
            let mut term = null_mut();
            assert_eq!(ghostty_terminal_new(null(), &mut term, cols, rows), GHOSTTY_SUCCESS);
            let mut rs = null_mut();
            ghostty_render_state_new(null(), &mut rs);
            let mut it = null_mut();
            ghostty_render_state_row_iterator_new(null(), &mut it);
            let mut cells = null_mut();
            ghostty_render_state_row_cells_new(null(), &mut cells);

            let c = |v: [u8; 3]| GhosttyColorRgb { r: v[0], g: v[1], b: v[2] };
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &c(bg) as *const _ as _);
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &c(fg) as *const _ as _);
            let pal: Vec<GhosttyColorRgb> = palette.iter().map(|v| c(*v)).collect();
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, pal.as_ptr() as _);
            if let Some((f, ud)) = on_write {
                ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_USERDATA, ud);
                ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_WRITE_PTY, f as *const _);
            }
            Self { term, rs, it, cells, cols, rows }
        }
    }

    pub fn raw(&self) -> GhosttyTerminal {
        self.term
    }

    pub fn write(&mut self, data: &[u8]) {
        unsafe { ghostty_terminal_vt_write(self.term, data.as_ptr(), data.len()) }
    }

    pub fn resize(&mut self, cols: u16, rows: u16, cw: u32, ch: u32) {
        self.cols = cols;
        self.rows = rows;
        unsafe { ghostty_terminal_resize(self.term, cols, rows, cw, ch) };
    }

    pub fn scroll_delta(&mut self, d: isize) {
        let b = GhosttyTerminalScrollViewport {
            tag: GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA,
            value: GhosttyTerminalScrollViewportValue { delta: d },
        };
        unsafe { ghostty_terminal_scroll_viewport(self.term, b) };
    }

    pub fn scroll_bottom(&mut self) {
        let b = GhosttyTerminalScrollViewport {
            tag: GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM,
            value: GhosttyTerminalScrollViewportValue { delta: 0 },
        };
        unsafe { ghostty_terminal_scroll_viewport(self.term, b) };
    }

    pub fn alt_screen(&self) -> bool {
        unsafe {
            let mut s: GhosttyTerminalScreen = 0;
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &mut s as *mut _ as _);
            s == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
        }
    }

    pub fn mouse_tracking(&self) -> bool {
        unsafe {
            let mut s = false;
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING, &mut s as *mut _ as _);
            s
        }
    }

    fn viewport_ref(&self, x: u16, y: u32) -> Option<GhosttyGridRef> {
        unsafe {
            let p = GhosttyPoint {
                tag: GHOSTTY_POINT_TAG_VIEWPORT,
                value: GhosttyPointValue { coordinate: GhosttyPointCoordinate { x, y } },
            };
            let mut r = GhosttyGridRef { node: null_mut(), x: 0, y: 0 };
            (ghostty_terminal_grid_ref(self.term, p, &mut r) == GHOSTTY_SUCCESS).then_some(r)
        }
    }

    pub fn select(&mut self, a: (u16, u32), b: (u16, u32), rectangle: bool) {
        let (Some(s), Some(e)) = (self.viewport_ref(a.0, a.1), self.viewport_ref(b.0, b.1)) else { return };
        let sel = GhosttySelection { start: s, end: e, rectangle };
        unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, &sel as *const _ as _) };
    }

    pub fn select_word(&mut self, x: u16, y: u32) {
        let Some(r) = self.viewport_ref(x, y) else { return };
        unsafe {
            let mut o: GhosttyTerminalSelectWordOptions = sized();
            o.ref_ = r;
            let mut sel: GhosttySelection = std::mem::zeroed();
            if ghostty_terminal_select_word(self.term, &o, &mut sel) == GHOSTTY_SUCCESS {
                ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, &sel as *const _ as _);
            }
        }
    }

    pub fn clear_selection(&mut self) {
        unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, null()) };
    }

    /// Plain text of the current selection, if any. The formatter keeps its own copy
    /// of the selection, so read the terminal's one back via the formatter option.
    pub fn selection_text(&mut self, a: (u16, u32), b: (u16, u32), rectangle: bool) -> Option<String> {
        let (s, e) = (self.viewport_ref(a.0, a.1)?, self.viewport_ref(b.0, b.1)?);
        let sel = GhosttySelection { start: s, end: e, rectangle };
        unsafe {
            let mut f = null_mut();
            if ghostty_formatter_terminal_new(null(), &mut f, self.term) != GHOSTTY_SUCCESS {
                return None;
            }
            let unwrap = true; // clipboard text joins soft-wrapped rows
            ghostty_formatter_set(f, GHOSTTY_FORMATTER_OPT_UNWRAP, &unwrap as *const _ as _);
            ghostty_formatter_set(f, GHOSTTY_FORMATTER_OPT_SELECTION, &sel as *const _ as _);
            let mut p: *mut u8 = null_mut();
            let mut len = 0usize;
            let r = ghostty_formatter_format_alloc(f, null(), &mut p, &mut len);
            let out = (r == GHOSTTY_SUCCESS && !p.is_null())
                .then(|| String::from_utf8_lossy(std::slice::from_raw_parts(p, len)).into_owned());
            if !p.is_null() {
                ghostty_free(null(), p, len);
            }
            ghostty_formatter_free(f);
            out
        }
    }

    /// Snapshot the viewport into `frame` (full rebuild; the dirty API is unused).
    pub fn snapshot(&mut self, frame: &mut Frame) {
        unsafe {
            if ghostty_render_state_update(self.rs, self.term) != GHOSTTY_SUCCESS {
                return;
            }
            let mut colors: GhosttyRenderStateColors = sized();
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors as *mut _ as _);
            let (def_bg, def_fg) = (rgb(colors.background), rgb(colors.foreground));
            frame.bg = def_bg;
            let (mut cols, mut rows) = (0u16, 0u16);
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_COLS, &mut cols as *mut _ as _);
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_ROWS, &mut rows as *mut _ as _);
            frame.cols = cols as usize;
            frame.rows = rows as usize;
            frame.cells.clear();
            frame.cells.resize(frame.cols * frame.rows, Cell { ch: ' ', fg: def_fg, bg: def_bg, flags: 0 });

            let mut cur: GhosttyRenderStateCursor = sized();
            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cur as *mut _ as _);
            frame.cursor = Cursor {
                x: cur.viewport_x,
                y: cur.viewport_y,
                visible: cur.visible && cur.viewport_has_value,
                style: cur.visual_style as u32,
            };
            let mut sb: GhosttyTerminalScrollbar = std::mem::zeroed();
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &mut sb as *mut _ as _);
            frame.scroll_total = sb.total;
            frame.scroll_offset = sb.offset;

            ghostty_render_state_get(self.rs, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &mut self.it as *mut _ as _);
            let mut y = 0usize;
            while y < frame.rows && ghostty_render_state_row_iterator_next(self.it) {
                ghostty_render_state_row_get(self.it, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &mut self.cells as *mut _ as _);
                let mut sel: GhosttyRenderStateRowSelection = sized();
                let has_sel = ghostty_render_state_row_get(self.it, GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION, &mut sel as *mut _ as _)
                    == GHOSTTY_SUCCESS;
                let mut x = 0usize;
                while x < frame.cols && ghostty_render_state_row_cells_next(self.cells) {
                    let cell = &mut frame.cells[y * frame.cols + x];
                    let mut buf = [0u8; 32];
                    let mut b = GhosttyBuffer { ptr: buf.as_mut_ptr(), cap: buf.len(), len: 0 };
                    ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &mut b as *mut _ as _);
                    if b.len > 0 {
                        // First scalar only: no shaping in the spike.
                        if let Some(c) = String::from_utf8_lossy(&buf[..b.len.min(32)]).chars().next() {
                            cell.ch = c;
                        }
                    }
                    let mut raw: GhosttyCell = 0;
                    ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &mut raw as *mut _ as _);
                    let mut wide: u32 = 0;
                    ghostty_cell_get(raw, GHOSTTY_CELL_DATA_WIDE, &mut wide as *mut _ as _);
                    if wide == GHOSTTY_CELL_WIDE_WIDE as u32 {
                        cell.flags |= F_WIDE;
                    }
                    let mut styled = false;
                    ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING, &mut styled as *mut _ as _);
                    if styled {
                        let mut c = GhosttyColorRgb::default();
                        if ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &mut c as *mut _ as _) == GHOSTTY_SUCCESS {
                            cell.fg = rgb(c);
                        }
                        if ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &mut c as *mut _ as _) == GHOSTTY_SUCCESS {
                            cell.bg = rgb(c);
                        }
                        let mut st: GhosttyStyle = std::mem::zeroed();
                        ghostty_render_state_row_cells_get(self.cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &mut st as *mut _ as _);
                        let f = st.flags;
                        let map = [
                            (GHOSTTY_STYLE_FLAG_BOLD, F_BOLD),
                            (GHOSTTY_STYLE_FLAG_ITALIC, F_ITALIC),
                            (GHOSTTY_STYLE_FLAG_FAINT, F_FAINT),
                            (GHOSTTY_STYLE_FLAG_INVERSE, F_INVERSE),
                            (GHOSTTY_STYLE_FLAG_INVISIBLE, F_INVISIBLE),
                            (GHOSTTY_STYLE_FLAG_STRIKETHROUGH, F_STRIKE),
                        ];
                        for (g, l) in map {
                            if f & g != 0 {
                                cell.flags |= l;
                            }
                        }
                        if f & GHOSTTY_STYLE_UNDERLINE_MASK != 0 {
                            cell.flags |= F_UNDERLINE;
                        }
                    }
                    if has_sel && x as u16 >= sel.start_x && x as u16 <= sel.end_x {
                        cell.flags |= F_SELECTED;
                    }
                    x += 1;
                }
                y += 1;
            }
            // Mark rows clean so the library's dirty tracking does not accumulate.
            let d = GHOSTTY_RENDER_STATE_DIRTY_FALSE;
            ghostty_render_state_set(self.rs, GHOSTTY_RENDER_STATE_OPT_DIRTY, &d as *const _ as _);
        }
    }
}

impl Drop for Term {
    fn drop(&mut self) {
        unsafe {
            ghostty_render_state_row_cells_free(self.cells);
            ghostty_render_state_row_iterator_free(self.it);
            ghostty_render_state_free(self.rs);
            ghostty_terminal_free(self.term);
        }
    }
}
