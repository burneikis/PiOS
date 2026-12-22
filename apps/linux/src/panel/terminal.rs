//! Terminal tab, and the git tab, which is one with lazygit in it: a GtkGLArea drawing picode_core's Terminal grid. The PTY lives
//! on the daemon; output arrives through `on_output`, keys go out through the client.
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use gtk::gdk;
use gtk::glib;
use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::Client;
use picode_core::keymap::Context;
use picode_core::terminal::{Grid, MouseAction, MouseButton, MouseEvent, TermKey, Terminal, TerminalPalette, ViOutcome};
use picode_core::theme::Theme;

use super::term_gl::{load_gl, Renderer};
use super::ui::hint_line;
use crate::keys::{hint, only_with_hints};
use crate::ui::scroll::SmoothScroll;

/// Font size in logical px; the renderer scales it by the widget's scale factor.
const FONT_PX: f32 = 13.0;
const FAILED_START: std::time::Duration = std::time::Duration::from_secs(1);

/// What runs in the tab.
#[derive(Clone, Copy, PartialEq)]
pub enum Program {
    Shell,
    Lazygit,
}

impl Program {
    fn terminal_id(self, session: &str) -> String {
        match self {
            Program::Shell => format!("{session}:term:1"),
            Program::Lazygit => format!("{session}:git:1"),
        }
    }
}

struct Session {
    client: Arc<Client>,
    id: String,
    cwd: String,
}

struct Inner {
    program: Program,
    root: gtk::Box,
    area: gtk::GLArea,
    title: gtk::Label,
    vi_badge: gtk::Label,
    vi_note: gtk::Label,
    vi_bar: gtk::Box,
    vi_left: gtk::Label,
    term: RefCell<Terminal>,
    palette: RefCell<TerminalPalette>,
    renderer: RefCell<Option<Renderer>>,
    grid: RefCell<Option<Grid>>,
    session: RefCell<Option<Session>>,
    size: Cell<(u16, u16)>,
    /// In pixels, over the scrollback and the screen; `up` is what the view
    /// stands below the top of its first row, in device pixels.
    scroll: SmoothScroll,
    adjustment: gtk::Adjustment,
    up: Cell<i32>,
    syncing: Cell<bool>,
    px: Cell<(i32, i32)>,
    /// The session has this tab. Until its layout is known the one before may
    /// still be on screen, which must not start anything.
    wanted: Cell<bool>,
    opened: Cell<bool>,
    exited: Cell<bool>,
    opened_at: Cell<Option<std::time::Instant>>,
    mute_until: Cell<Option<std::time::Instant>>,
    dirty: Cell<bool>,
    focused: Cell<bool>,
    released: Cell<bool>,
    /// The button down in a program that follows the mouse, and the cell last told.
    pressed: Cell<Option<(MouseButton, (u16, u16))>>,
    /// Touchpad scrolling not yet worth a row.
    wheel_px: Cell<f64>,
    /// Shown in the vi bar after a copy, until the next key.
    flash: RefCell<Option<String>>,
}

#[derive(Clone)]
pub struct TerminalTab {
    inner: Rc<Inner>,
}

impl TerminalTab {
    pub fn new(program: Program) -> Self {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.add_css_class("term-tab");

        let head = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        head.add_css_class("tab-head");
        let title = gtk::Label::new(Some("terminal"));
        title.add_css_class("mono");
        title.set_xalign(0.0);
        title.set_hexpand(true);
        title.set_ellipsize(gtk::pango::EllipsizeMode::Start);
        let vi_note = gtk::Label::new(Some("output keeps arriving below"));
        vi_note.add_css_class("muted");
        vi_note.set_visible(false);
        let vi_badge = gtk::Label::new(Some("VI"));
        vi_badge.add_css_class("badge");
        vi_badge.set_visible(false);
        head.append(&title);
        head.append(&vi_badge);
        head.append(&vi_note);

        // lazygit says where it is itself.
        head.set_visible(program == Program::Shell);

        let area = gtk::GLArea::new();
        // 3.0 admits GLES. NVIDIA can't share a desktop GL context with GTK's GLES one,
        // so asking for 3.3 leaves no context at all there.
        area.set_required_version(3, 0);
        area.set_has_depth_buffer(false);
        area.set_auto_render(false);
        area.set_focusable(true);
        area.set_can_focus(true);
        area.set_vexpand(true);
        area.set_hexpand(true);
        area.add_css_class("term-area");

        let vi_bar = gtk::Box::new(gtk::Orientation::Horizontal, 12);
        vi_bar.add_css_class("vi-bar");
        let vi_left = gtk::Label::new(None);
        vi_left.set_xalign(0.0);
        vi_left.set_hexpand(true);
        vi_left.set_ellipsize(gtk::pango::EllipsizeMode::End);
        vi_left.set_width_chars(18);
        vi_left.add_css_class("mono");
        vi_bar.append(&vi_left);
        let vi_keys = hint_line(&[("y".into(), "copy"), ("/".into(), "search"), (hint(Context::PanelTerminal, &["terminal.vi_toggle"]), "leave")]);
        only_with_hints(&vi_keys);
        vi_bar.append(&vi_keys);
        vi_bar.set_visible(false);

        root.append(&head);
        root.append(&area);
        root.append(&vi_bar);

        let palette = TerminalPalette::default();
        let adjustment = gtk::Adjustment::default();
        let scroll = SmoothScroll::drawn_by(&area, &adjustment);
        let inner = Rc::new(Inner {
            program,
            root,
            area,
            title,
            vi_badge,
            vi_note,
            vi_bar,
            vi_left,
            term: RefCell::new(Terminal::new(80, 24, &palette)),
            palette: RefCell::new(palette),
            renderer: RefCell::new(None),
            grid: RefCell::new(None),
            session: RefCell::new(None),
            size: Cell::new((0, 0)),
            scroll,
            adjustment,
            up: Cell::new(0),
            syncing: Cell::new(false),
            px: Cell::new((1, 1)),
            wanted: Cell::new(false),
            opened: Cell::new(false),
            exited: Cell::new(false),
            opened_at: Cell::new(None),
            mute_until: Cell::new(None),
            dirty: Cell::new(true),
            focused: Cell::new(false),
            released: Cell::new(false),
            pressed: Cell::new(None),
            wheel_px: Cell::new(0.0),
            flash: RefCell::new(None),
        });
        let tab = TerminalTab { inner };
        tab.wire();
        tab
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    fn wire(&self) {
        let i = &self.inner;
        let area = &i.area;
        {
            let t = self.clone();
            area.connect_realize(move |a| {
                a.make_current();
                if let Some(e) = a.error() {
                    log::error!("terminal GL context: {e}");
                    return;
                }
                load_gl();
                let scale = a.scale_factor().max(1) as f32;
                *t.inner.renderer.borrow_mut() = Some(unsafe { Renderer::new(FONT_PX * scale) });
            });
        }
        {
            let t = self.clone();
            area.connect_unrealize(move |a| {
                a.make_current();
                *t.inner.renderer.borrow_mut() = None;
            });
        }
        {
            let t = self.clone();
            area.connect_resize(move |_, w, h| t.on_resize(w, h));
        }
        {
            let t = self.clone();
            area.connect_map(move |_| t.maybe_open());
        }
        {
            let t = self.clone();
            area.connect_render(move |_, _| {
                t.render();
                glib::Propagation::Stop
            });
        }
        {
            let t = self.clone();
            area.add_tick_callback(move |a, _| {
                if t.inner.dirty.replace(false) {
                    a.queue_render();
                }
                glib::ControlFlow::Continue
            });
        }
        {
            let fc = gtk::EventControllerFocus::new();
            let (t1, t2) = (self.clone(), self.clone());
            fc.connect_enter(move |_| {
                t1.inner.focused.set(true);
                t1.tell_focus(true);
                t1.inner.dirty.set(true);
            });
            fc.connect_leave(move |_| {
                t2.inner.focused.set(false);
                t2.tell_focus(false);
                t2.inner.dirty.set(true);
            });
            area.add_controller(fc);
        }
        {
            let kc = gtk::EventControllerKey::new();
            let t = self.clone();
            kc.connect_key_pressed(move |_, key, _, state| {
                if t.key_pressed(key, state) {
                    glib::Propagation::Stop
                } else {
                    glib::Propagation::Proceed
                }
            });
            area.add_controller(kc);
        }
        {
            let t = self.clone();
            i.adjustment.connect_value_changed(move |_| t.show_scrolled());
        }
        {
            let click = gtk::GestureClick::new();
            let t = self.clone();
            click.connect_pressed(move |_, _, _, _| {
                t.inner.released.set(false);
                t.inner.area.grab_focus();
            });
            area.add_controller(click);
        }
        self.wire_mouse();
    }

    /// The mouse belongs to a program that asks for it, as in any terminal.
    fn wire_mouse(&self) {
        let area = &self.inner.area;
        let click = gtk::GestureClick::new();
        click.set_button(0);
        let t = self.clone();
        click.connect_pressed(move |g, _, x, y| {
            let button = match g.current_button() {
                gdk::BUTTON_PRIMARY => MouseButton::Left,
                gdk::BUTTON_MIDDLE => MouseButton::Middle,
                gdk::BUTTON_SECONDARY => MouseButton::Right,
                _ => return,
            };
            if let Some(cell) = t.cell_at(x, y).filter(|c| t.tell_mouse(button, MouseAction::Press, *c, g.current_event_state())) {
                t.inner.pressed.set(Some((button, cell)));
            }
        });
        let t = self.clone();
        click.connect_released(move |g, _, x, y| {
            if let (Some((button, last)), at) = (t.inner.pressed.take(), t.cell_at(x, y)) {
                t.tell_mouse(button, MouseAction::Release, at.unwrap_or(last), g.current_event_state());
            }
        });
        area.add_controller(click);
        let motion = gtk::EventControllerMotion::new();
        let t = self.clone();
        motion.connect_motion(move |c, x, y| {
            let (Some((button, last)), Some(cell)) = (t.inner.pressed.get(), t.cell_at(x, y)) else { return };
            if cell != last {
                t.inner.pressed.set(Some((button, cell)));
                t.tell_mouse(button, MouseAction::Drag, cell, c.current_event_state());
            }
        });
        area.add_controller(motion);
        let wheel = gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
        // Added after the scrollback's own, so it is asked first.
        wheel.set_propagation_phase(gtk::PropagationPhase::Capture);
        let at = Rc::new(Cell::new((0.0, 0.0)));
        let pointer = gtk::EventControllerMotion::new();
        pointer.connect_motion({
            let at = at.clone();
            move |_, x, y| at.set((x, y))
        });
        area.add_controller(pointer);
        let t = self.clone();
        wheel.connect_scroll(move |c, _, dy| {
            let (x, y) = at.get();
            let is_the_programs = t.inner.term.borrow().mouse_tracking() && !t.is_vi();
            let Some(cell) = t.cell_at(x, y).filter(|_| is_the_programs) else { return glib::Propagation::Proceed };
            let row_height = t.row_height().unwrap_or(1.0);
            let rows = if c.unit() == gdk::ScrollUnit::Wheel { dy } else { dy / row_height };
            let owed = t.inner.wheel_px.get() + rows;
            t.inner.wheel_px.set(owed.fract());
            let button = if owed < 0.0 { MouseButton::WheelUp } else { MouseButton::WheelDown };
            for _ in 0..owed.abs() as usize {
                t.tell_mouse(button, MouseAction::Press, cell, c.current_event_state());
            }
            glib::Propagation::Stop
        });
        area.add_controller(wheel);
    }

    fn cell_at(&self, x: f64, y: f64) -> Option<(u16, u16)> {
        let i = &self.inner;
        let m = i.renderer.borrow().as_ref()?.fonts.metrics;
        let scale = i.area.scale_factor().max(1) as f64;
        let (cols, rows) = i.size.get();
        let cell = |at: f64, size: u32, count: u16| ((at * scale / size as f64).max(0.0) as u16).min(count.saturating_sub(1));
        Some((cell(x, m.cell_w, cols), cell(y, m.cell_h, rows)))
    }

    /// False when the program doesn't follow the mouse.
    fn tell_mouse(&self, button: MouseButton, action: MouseAction, (col, row): (u16, u16), held: gdk::ModifierType) -> bool {
        use gdk::ModifierType as M;
        if self.is_vi() {
            return false;
        }
        let event = MouseEvent {
            button,
            action,
            col,
            row,
            ctrl: held.contains(M::CONTROL_MASK),
            alt: held.contains(M::ALT_MASK),
            shift: held.contains(M::SHIFT_MASK),
        };
        let bytes = self.inner.term.borrow().encode_mouse(&event);
        if !bytes.is_empty() {
            self.send(&bytes);
        }
        !bytes.is_empty()
    }

    /// Programs look again at what may have changed meanwhile.
    fn tell_focus(&self, focused: bool) {
        let bytes = self.inner.term.borrow().encode_focus(focused);
        if !bytes.is_empty() && self.inner.opened.get() {
            self.send(&bytes);
        }
    }

    // ---- session and output ----

    pub fn set_session(&self, s: Option<(Arc<Client>, String, String)>) {
        let i = &self.inner;
        if let Some(old) = i.session.borrow_mut().take() {
            if i.opened.get() {
                old.client.terminal_detach(&i.program.terminal_id(&old.id));
            }
        }
        i.wanted.set(false);
        i.opened.set(false);
        i.exited.set(false);
        self.reset_screen();
        match s {
            Some((client, id, cwd)) => {
                i.title.set_text(&format!("terminal · {}", tilde(&cwd)));
                *i.session.borrow_mut() = Some(Session { client, id, cwd });
            }
            None => i.title.set_text("terminal"),
        }
    }

    /// The tab was closed. A shell with nothing running in it goes too.
    pub fn close(&self) {
        let i = &self.inner;
        if let (true, Some(id), Some(s)) = (i.opened.get(), self.terminal_id(), i.session.borrow().as_ref()) {
            s.client.terminal_detach(&id);
            s.client.terminal_close_if_idle(&id);
        }
        i.wanted.set(false);
        i.opened.set(false);
        self.reset_screen();
    }

    fn terminal_id(&self) -> Option<String> {
        self.inner.session.borrow().as_ref().map(|s| self.inner.program.terminal_id(&s.id))
    }

    /// The session's tab is the one on screen.
    pub fn shown(&self) {
        self.inner.wanted.set(true);
        self.maybe_open();
    }

    /// Opens (attaches to) the daemon's PTY once the size is known and the tab is visible.
    fn maybe_open(&self) {
        let i = &self.inner;
        let (cols, rows) = i.size.get();
        if i.opened.get() || !i.wanted.get() || cols == 0 || !i.area.is_mapped() {
            return;
        }
        if let (Some(id), Some(s)) = (self.terminal_id(), i.session.borrow().as_ref()) {
            match i.program {
                Program::Shell => s.client.terminal_open(&id, &s.cwd, cols, rows),
                Program::Lazygit => s.client.lazygit_open(&id, &s.cwd, cols, rows),
            }
            i.opened.set(true);
            i.opened_at.set(Some(std::time::Instant::now()));
            i.exited.set(false);
        }
    }

    fn reset_screen(&self) {
        let i = &self.inner;
        let (cols, rows) = i.size.get();
        let (cols, rows) = if cols == 0 { (80, 24) } else { (cols, rows) };
        *i.term.borrow_mut() = Terminal::new(cols, rows, &i.palette.borrow());
        i.scroll.cancel();
        self.changed();
        self.refresh_vi_ui();
    }

    /// Output of the daemon's PTY for this session's terminal.
    pub fn on_output(&self, terminal_id: &str, data: &[u8], reset: bool) {
        if self.terminal_id().as_deref() != Some(terminal_id) {
            return;
        }
        if reset {
            self.reset_screen();
            // The daemon replays the backlog right after attaching; queries inside it
            // (DA, XTVERSION) were answered long ago and must not reach the shell now.
            self.inner.mute_until.set(Some(std::time::Instant::now() + std::time::Duration::from_millis(400)));
        }
        let i = &self.inner;
        let replies = {
            let mut t = i.term.borrow_mut();
            t.feed(data);
            if reset {
                t.replayed();
            }
            t.take_pty_replies()
        };
        let muted = i.mute_until.get().is_some_and(|t| std::time::Instant::now() < t);
        if !replies.is_empty() && !muted {
            self.send(&replies);
        }
        self.changed();
        if i.term.borrow().is_vi() {
            self.refresh_vi_ui();
        }
    }

    /// Feeds bytes without a session, for harnesses that draw without a daemon.
    #[doc(hidden)]
    pub fn feed_raw(&self, data: &[u8]) {
        self.inner.term.borrow_mut().feed(data);
        self.changed();
    }

    /// True when the shell is done and its tab can go. One that ends as it
    /// starts has something wrong with it, and stays to show what, as does a
    /// lazygit that wasn't quit but failed.
    pub fn on_exit(&self, terminal_id: &str, code: i32) -> bool {
        if self.terminal_id().as_deref() != Some(terminal_id) {
            return false;
        }
        let is_done = match self.inner.program {
            Program::Shell => self.inner.opened_at.get().is_some_and(|t| t.elapsed() > FAILED_START),
            Program::Lazygit => code == 0,
        };
        if is_done {
            return true;
        }
        self.inner.term.borrow_mut().feed(format!("\r\n[process exited: {code}; press a key to restart]\r\n").as_bytes());
        self.inner.exited.set(true);
        self.changed();
        false
    }

    fn send(&self, bytes: &[u8]) {
        if let (Some(id), Some(s)) = (self.terminal_id(), self.inner.session.borrow().as_ref()) {
            s.client.terminal_input(&id, bytes);
        }
    }

    // ---- scrolling ----

    pub fn scroll(&self) -> SmoothScroll {
        self.inner.scroll.clone()
    }

    fn row_height(&self) -> Option<f64> {
        let renderer = self.inner.renderer.borrow();
        let cell = renderer.as_ref()?.fonts.metrics.cell_h as f64;
        Some(cell / self.inner.area.scale_factor().max(1) as f64)
    }

    fn show_scrolled(&self) {
        let i = &self.inner;
        let Some(row_height) = self.row_height().filter(|_| !i.syncing.get()) else { return };
        let rows = i.adjustment.value() / row_height;
        let first = (rows + 1e-6).floor();
        let mut term = i.term.borrow_mut();
        let by = first as i64 - term.scrollbar().offset as i64;
        if by != 0 {
            term.scroll_viewport(by as i32);
        }
        let scale = i.area.scale_factor().max(1) as f64;
        i.up.set(((rows - first).max(0.0) * row_height * scale).round() as i32);
        i.dirty.set(true);
    }

    /// The terminal has other rows, or stands elsewhere in them.
    fn changed(&self) {
        let i = &self.inner;
        i.dirty.set(true);
        let bar = i.term.borrow().scrollbar();
        if bar.from_bottom == 0 {
            i.up.set(0);
        }
        let Some(row_height) = self.row_height() else { return };
        let scale = i.area.scale_factor().max(1) as f64;
        let top = bar.offset as f64 * row_height + i.up.get() as f64 / scale;
        let page = bar.len as f64 * row_height;
        i.syncing.set(true);
        i.adjustment.configure(top, 0.0, bar.total as f64 * row_height, row_height, page, page);
        i.syncing.set(false);
    }

    /// Escape has nothing left to do in the shell.
    pub fn shell_is_idle(&self) -> bool {
        let term = self.inner.term.borrow();
        self.inner.program == Program::Shell && !term.is_vi() && term.shell_is_idle()
    }

    /// Back to typing, also when the shell was left in its normal mode.
    pub fn start_typing(&self) {
        let normal = self.inner.term.borrow().shell_is_normal();
        if normal && self.released() && self.inner.program == Program::Shell {
            self.type_key(&TermKey::new("i"));
        }
        self.grab_focus();
    }

    // ---- size and drawing ----

    fn on_resize(&self, w: i32, h: i32) {
        let i = &self.inner;
        i.px.set((w, h));
        let Some(m) = i.renderer.borrow().as_ref().map(|r| r.fonts.metrics) else { return };
        let cols = (w as u32 / m.cell_w).clamp(2, 1000) as u16;
        let rows = (h as u32 / m.cell_h).clamp(2, 1000) as u16;
        if (cols, rows) != i.size.get() {
            i.size.set((cols, rows));
            i.term.borrow_mut().resize(cols, rows);
            if i.opened.get() {
                if let (Some(id), Some(s)) = (self.terminal_id(), i.session.borrow().as_ref()) {
                    s.client.terminal_resize(&id, cols, rows);
                }
            }
            self.changed();
        }
        self.maybe_open();
    }

    fn render(&self) {
        let i = &self.inner;
        let mut r = i.renderer.borrow_mut();
        let Some(r) = r.as_mut() else { return };
        let mut grid = i.term.borrow_mut().snapshot();
        let (rows, up) = (grid.rows, i.up.get());
        if let Some((cells, cursor)) = (up > 0).then(|| i.term.borrow_mut().row_below()).flatten() {
            grid.cells.extend(cells);
            grid.rows += 1;
            grid.cursor = grid.cursor.or(cursor);
        }
        let (w, h) = i.px.get();
        let vi = i.term.borrow().is_vi();
        let pal = i.palette.borrow();
        unsafe { r.draw(&grid, &pal, i.focused.get(), !vi, w, h, rows, up) };
        grid.rows = rows;
        grid.cells.truncate(rows as usize * grid.cols as usize);
        *i.grid.borrow_mut() = Some(grid);
        drop(pal);
        if vi {
            self.update_vi_left();
        }
    }

    pub fn set_theme(&self, theme: &Theme) {
        let i = &self.inner;
        *i.palette.borrow_mut() = theme.terminal.clone();
        i.term.borrow_mut().set_palette(&theme.terminal);
        i.dirty.set(true);
    }

    // ---- keys ----

    pub fn released(&self) -> bool {
        self.inner.released.get()
    }

    pub fn set_released(&self, v: bool) {
        self.inner.released.set(v);
    }

    pub fn grab_focus(&self) {
        self.inner.released.set(false);
        self.inner.area.grab_focus();
    }

    pub fn has_focus(&self) -> bool {
        self.inner.area.has_focus()
    }

    fn key_pressed(&self, key: gdk::Key, state: gdk::ModifierType) -> bool {
        let i = &self.inner;
        if i.released.get() {
            return false;
        }
        use gdk::ModifierType as M;
        let ctrl_shift = state.contains(M::CONTROL_MASK | M::SHIFT_MASK);
        let is_letter = |c: char| key.to_unicode().is_some_and(|k| k.eq_ignore_ascii_case(&c));
        if ctrl_shift && is_letter('v') {
            self.paste();
            return true;
        }
        if ctrl_shift && is_letter('c') {
            return true;
        }
        let Some(tk) = term_key(key, state) else { return false };
        if i.term.borrow().is_vi() {
            *i.flash.borrow_mut() = None;
            let outcome = i.term.borrow_mut().vi_key(&tk);
            match outcome {
                ViOutcome::Copy(text) => {
                    let n = text.lines().count().max(1);
                    i.area.clipboard().set_text(&text);
                    *i.flash.borrow_mut() = Some(format!("copied {n} line{}", if n == 1 { "" } else { "s" }));
                }
                ViOutcome::Exit | ViOutcome::None => {}
            }
            // Its cursor moves by rows, and must not end up cut off.
            i.scroll.cancel();
            i.up.set(0);
            self.changed();
            self.refresh_vi_ui();
            return true;
        }
        if i.exited.get() {
            i.opened.set(false);
            self.reset_screen();
            self.maybe_open();
            return true;
        }
        self.type_key(&tk);
        true
    }

    fn type_key(&self, key: &TermKey) {
        let bytes = {
            let mut t = self.inner.term.borrow_mut();
            t.scroll_to_bottom();
            t.encode_key(key)
        };
        if !bytes.is_empty() {
            self.send(&bytes);
        }
        self.inner.scroll.cancel();
        self.changed();
    }

    fn paste(&self) {
        let t = self.clone();
        self.inner.area.clipboard().read_text_async(None::<&gtk::gio::Cancellable>, move |r| {
            if let Ok(Some(text)) = r {
                let bytes = t.inner.term.borrow_mut().paste(text.as_str());
                t.send(&bytes);
            }
        });
    }

    // ---- vi mode ----

    pub fn is_vi(&self) -> bool {
        self.inner.term.borrow().is_vi()
    }

    pub fn toggle_vi(&self) -> bool {
        let on = self.inner.term.borrow_mut().toggle_vi();
        *self.inner.flash.borrow_mut() = None;
        self.inner.scroll.cancel();
        self.inner.up.set(0);
        self.changed();
        self.refresh_vi_ui();
        on
    }

    /// Selected rows (or chars on one row) of the last drawn grid.
    fn selection_summary(&self) -> Option<String> {
        let g = self.inner.grid.borrow();
        let g = g.as_ref()?;
        let cols = g.cols as usize;
        let mut lines = 0;
        let mut chars = 0;
        for row in g.cells.chunks(cols) {
            let n = row.iter().filter(|c| c.selected && c.width != 0).count();
            if n > 0 {
                lines += 1;
                chars += n;
            }
        }
        match lines {
            0 => None,
            1 => Some(format!("{chars} chars")),
            n => Some(format!("{n} lines")),
        }
    }

    pub fn status_text(&self) -> Option<String> {
        let i = &self.inner;
        let view = i.term.borrow().vi_state()?;
        let mut s = format!("-- {} --", view.mode);
        if let Some(sr) = &view.search {
            if let Some(input) = &sr.input {
                s += &format!("  {}{}", if sr.forward { '/' } else { '?' }, input);
                return Some(s);
            }
        }
        if view.mode != "VI" {
            if let Some(sel) = self.selection_summary() {
                s += &format!("  {}", sel);
            }
        }
        if let Some(sr) = view.search.as_ref().filter(|s| !s.query.is_empty()) {
            let cur = sr.current.map(|c| c.to_string()).unwrap_or_else(|| "-".into());
            s += &format!("  {}{}  {}/{}", if sr.forward { '/' } else { '?' }, sr.query, cur, sr.total);
        }
        if let Some(f) = i.flash.borrow().as_ref() {
            s += &format!("  {f}");
        }
        Some(s)
    }

    fn refresh_vi_ui(&self) {
        let i = &self.inner;
        let on = i.term.borrow().is_vi();
        i.vi_bar.set_visible(on);
        i.vi_badge.set_visible(on);
        i.vi_note.set_visible(on);
        if on {
            self.update_vi_left();
        }
    }

    fn update_vi_left(&self) {
        let i = &self.inner;
        if let Some(s) = self.status_text() {
            if self.inner.vi_left.text() != s {
                self.inner.vi_left.set_text(&s);
            }
        }
    }
}

fn tilde(p: &str) -> String {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() && p.starts_with(&h) => format!("~{}", &p[h.len()..]),
        _ => p.to_string(),
    }
}

/// GDK key event to the terminal's key description; None for bare modifiers
/// and keys the terminal has no name for.
pub fn term_key(key: gdk::Key, state: gdk::ModifierType) -> Option<TermKey> {
    use gdk::Key as K;
    use gdk::ModifierType as M;
    let named = match key {
        K::Return | K::KP_Enter | K::ISO_Enter => Some("Enter"),
        K::BackSpace => Some("Backspace"),
        K::Tab | K::ISO_Left_Tab => Some("Tab"),
        K::Escape => Some("Escape"),
        K::Up | K::KP_Up => Some("Up"),
        K::Down | K::KP_Down => Some("Down"),
        K::Left | K::KP_Left => Some("Left"),
        K::Right | K::KP_Right => Some("Right"),
        K::Home | K::KP_Home => Some("Home"),
        K::End | K::KP_End => Some("End"),
        K::Page_Up | K::KP_Page_Up => Some("PageUp"),
        K::Page_Down | K::KP_Page_Down => Some("PageDown"),
        K::Insert | K::KP_Insert => Some("Insert"),
        K::Delete | K::KP_Delete => Some("Delete"),
        K::space | K::KP_Space => Some("Space"),
        _ => None,
    };
    let fkey = [K::F1, K::F2, K::F3, K::F4, K::F5, K::F6, K::F7, K::F8, K::F9, K::F10, K::F11, K::F12]
        .iter()
        .position(|k| *k == key)
        .map(|n| format!("F{}", n + 1));
    let ctrl = state.contains(M::CONTROL_MASK);
    let alt = state.contains(M::ALT_MASK);
    let shift = state.contains(M::SHIFT_MASK) || key == K::ISO_Left_Tab;
    let sup = state.contains(M::SUPER_MASK);
    let mut tk = if let Some(n) = named {
        let mut t = TermKey::new(n);
        t.shift = shift;
        if n == "Space" && !ctrl && !alt {
            t = t.with_text(" ");
        }
        t
    } else if let Some(n) = fkey {
        let mut t = TermKey::new(&n);
        t.shift = shift;
        t
    } else {
        let c = key.to_unicode().filter(|c| !c.is_control())?;
        let s = c.to_string();
        let mut t = TermKey::new(&s);
        if !ctrl && !alt {
            t = t.with_text(&s);
        }
        t
    };
    tk.ctrl = ctrl;
    tk.alt = alt;
    tk.super_ = sup;
    Some(tk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gdk::ModifierType as M;

    #[test]
    fn plain_char_carries_text() {
        let k = term_key(gdk::Key::a, M::empty()).unwrap();
        assert_eq!((k.name.as_str(), k.text.as_deref(), k.ctrl, k.shift), ("a", Some("a"), false, false));
    }

    #[test]
    fn shifted_char_is_as_typed() {
        let k = term_key(gdk::Key::A, M::SHIFT_MASK).unwrap();
        assert_eq!(k.name, "A");
        assert!(!k.shift);
    }

    #[test]
    fn ctrl_letter_has_no_text() {
        let k = term_key(gdk::Key::c, M::CONTROL_MASK).unwrap();
        assert_eq!((k.name.as_str(), k.text, k.ctrl), ("c", None, true));
    }

    #[test]
    fn named_keys() {
        assert_eq!(term_key(gdk::Key::Return, M::empty()).unwrap().name, "Enter");
        assert_eq!(term_key(gdk::Key::Page_Up, M::empty()).unwrap().name, "PageUp");
        let t = term_key(gdk::Key::ISO_Left_Tab, M::SHIFT_MASK).unwrap();
        assert_eq!((t.name.as_str(), t.shift), ("Tab", true));
        let s = term_key(gdk::Key::space, M::empty()).unwrap();
        assert_eq!((s.name.as_str(), s.text.as_deref()), ("Space", Some(" ")));
        assert_eq!(term_key(gdk::Key::F5, M::empty()).unwrap().name, "F5");
    }

    #[test]
    fn modifiers_alone_are_ignored() {
        assert!(term_key(gdk::Key::Shift_L, M::SHIFT_MASK).is_none());
        assert!(term_key(gdk::Key::Control_L, M::CONTROL_MASK).is_none());
    }
}
