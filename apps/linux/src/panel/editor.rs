//! A file being edited: picode-core's vim engine, drawn by a text view that
//! only mirrors it. Every key goes to the engine, never to GTK.
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use gtk::glib;
use gtk4 as gtk;
use picode_core::editor::{Edit, Editor, Effect, Mode, Scroll, SCROLL_OFF};
use picode_core::keymap::Key;
use picode_core::theme::Theme;
use sourceview5::prelude::*;

use super::code_view::CodeView;
use super::diff::{self, Line};
use super::ui::rgba;

const RECOLOUR_AFTER: Duration = Duration::from_millis(120);
/// Room for four digits.
const NUMBERS_WIDTH: i32 = 44;
const INSERT_CURSOR_WIDTH: i32 = 2;

/// What the editor can't do itself.
pub enum Request {
    Save { text: String, then_quit: bool, force: bool },
    Quit,
    Open(String),
    Reload,
    /// Whether there are unsaved changes is no longer what it was.
    ModifiedChanged,
}

struct Tags {
    selected: gtk::TextTag,
    found: gtk::TextTag,
}

/// Lines changed since they were last coloured, counted from either end.
#[derive(Clone, Copy)]
struct Touched {
    from_top: usize,
    from_bottom: usize,
}

struct Inner {
    root: gtk::Box,
    code: CodeView,
    left: gtk::Label,
    right: gtk::Label,
    numbers: sourceview5::GutterRendererText,
    tags: Tags,
    editor: RefCell<Editor>,
    cursor: gtk::Label,
    cursor_line: Rc<Cell<usize>>,
    path: String,
    coloured: RefCell<Vec<Line>>,
    touched: Cell<Option<Touched>>,
    version: Cell<u64>,
    /// Kept and reused: GTK has no way to take one off a text view again.
    labels: RefCell<Vec<gtk::Label>>,
    was_modified: Cell<bool>,
    on_request: Box<dyn Fn(Request)>,
    colours: async_channel::Sender<(u64, Vec<Line>)>,
}

#[derive(Clone)]
pub struct EditorView {
    inner: Rc<Inner>,
}

impl EditorView {
    /// `lines` are the text's, already coloured.
    pub fn new(text: &str, lines: Vec<Line>, path: &str, theme: Option<&Theme>, on_request: impl Fn(Request) + 'static) -> Self {
        let code = CodeView::new();
        let view = code.view().clone();
        view.set_focusable(true);
        // GTK's own is a line that blinks, and gone on an empty line.
        let cursor = gtk::Label::new(None);
        cursor.add_css_class("editor-cursor");
        cursor.set_can_target(false);
        view.add_overlay(&cursor, 0, 0);
        view.connect_has_focus_notify(glib::clone!(#[weak] cursor, move |view| {
            cursor.set_css_classes(if view.has_focus() { &["editor-cursor", "focused"] } else { &["editor-cursor"] });
        }));
        view.buffer().set_enable_undo(false);
        code.set_lines(&lines);

        let tag = || {
            let tag = gtk::TextTag::new(None);
            view.buffer().tag_table().add(&tag);
            tag
        };
        let tags = Tags { found: tag(), selected: tag() };
        tags.found.set_underline(gtk::pango::Underline::Single);

        let cursor_line = Rc::new(Cell::new(0));
        let numbers = relative_numbers(cursor_line.clone());
        ViewExt::gutter(&view, gtk::TextWindowType::Left).insert(&numbers, 0);

        let bar = gtk::Box::new(gtk::Orientation::Horizontal, 12);
        bar.add_css_class("editor-bar");
        let label = || {
            let l = gtk::Label::new(None);
            l.add_css_class("mono");
            l.set_xalign(0.0);
            bar.append(&l);
            l
        };
        let (left, right) = (label(), label());
        left.set_hexpand(true);
        right.add_css_class("muted");
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.append(&code.scroller);
        root.append(&bar);

        let (colours, coloured) = async_channel::unbounded();
        let editor = EditorView {
            inner: Rc::new(Inner {
                root,
                code,
                left,
                right,
                numbers,
                tags,
                editor: RefCell::new(Editor::new(text)),
                cursor,
                cursor_line,
                path: path.into(),
                coloured: RefCell::new(lines),
                touched: Cell::new(None),
                version: Cell::new(0),
                labels: RefCell::default(),
                was_modified: Cell::new(false),
                on_request: Box::new(on_request),
                colours,
            }),
        };
        editor.wire_mouse();
        editor.receive_colours(coloured);
        if let Some(theme) = theme {
            editor.set_theme(theme);
        }
        editor.draw();
        editor
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    pub fn grab_focus(&self) {
        self.inner.code.view().grab_focus();
    }

    pub fn set_theme(&self, theme: &Theme) {
        let i = &self.inner;
        i.code.set_theme(theme);
        let colour = |name: &str| theme.color(name).map(rgba);
        i.tags.selected.set_background_rgba(colour("sel").as_ref());
        i.tags.found.set_background_rgba(colour("raised").as_ref());
    }

    // ---- state ----

    pub fn mode(&self) -> Mode {
        self.inner.editor.borrow().mode()
    }

    pub fn is_mid_command(&self) -> bool {
        self.inner.editor.borrow().is_mid_command()
    }

    pub fn is_modified(&self) -> bool {
        self.inner.editor.borrow().is_modified()
    }

    /// Identifies the text as it is now, to know on `saved` if it still is.
    pub fn version(&self) -> u64 {
        self.inner.version.get()
    }

    pub fn saved(&self, version: u64) {
        if self.version() == version {
            self.inner.editor.borrow_mut().mark_saved();
        }
        self.say("Saved");
    }

    pub fn say(&self, message: &str) {
        self.inner.editor.borrow_mut().say(message);
        self.draw();
    }

    /// The file has other text now.
    pub fn reload(&self, text: &str) {
        self.inner.editor.borrow_mut().reload(text);
        self.after_change();
    }

    pub fn go_to_line(&self, line: usize) {
        self.inner.editor.borrow_mut().go_to_line(line);
        self.draw();
        self.scroll(Scroll::CursorToCentre);
    }

    pub fn code(&self) -> &CodeView {
        &self.inner.code
    }

    // ---- input ----

    pub fn key(&self, key: &Key) {
        self.tell_what_is_in_view();
        if self.mode() == Mode::Insert && key.ctrl && key.name.eq_ignore_ascii_case("v") {
            return self.with_clipboard(|editor, text| {
                editor.inner.editor.borrow_mut().insert_text(&text.replace("\r\n", "\n"));
                editor.after_change();
            });
        }
        let effects = self.inner.editor.borrow_mut().key(key);
        self.after_change();
        for effect in effects {
            self.carry_out(effect);
        }
    }

    fn carry_out(&self, effect: Effect) {
        let i = &self.inner;
        match effect {
            Effect::Copy(text) => i.root.clipboard().set_text(&text),
            Effect::PasteClipboard { before } => self.with_clipboard(move |editor, text| {
                editor.inner.editor.borrow_mut().paste(&text, before);
                editor.after_change();
            }),
            Effect::Save { then_quit, force } => {
                let text = i.editor.borrow().text();
                (i.on_request)(Request::Save { text, then_quit, force });
            }
            Effect::Quit => (i.on_request)(Request::Quit),
            Effect::Open(path) => (i.on_request)(Request::Open(path)),
            Effect::Reload => (i.on_request)(Request::Reload),
            Effect::Scroll(scroll) => self.scroll(scroll),
        }
    }

    fn with_clipboard(&self, then: impl Fn(&EditorView, &str) + 'static) {
        let editor = self.clone();
        self.inner.root.clipboard().read_text_async(gtk::gio::Cancellable::NONE, move |text| {
            if let Ok(Some(text)) = text {
                then(&editor, &text);
            }
        });
    }

    fn wire_mouse(&self) {
        let drag = gtk::GestureDrag::new();
        drag.set_propagation_phase(gtk::PropagationPhase::Capture);
        let from = Rc::new(Cell::new(0));
        let (editor, start) = (self.clone(), from.clone());
        drag.connect_drag_begin(move |gesture, x, y| {
            // Or GTK would move its own cursor and select by itself.
            gesture.set_state(gtk::EventSequenceState::Claimed);
            editor.grab_focus();
            start.set(editor.position_at(x, y));
            editor.point(start.get(), start.get());
        });
        let editor = self.clone();
        drag.connect_drag_update(move |gesture, dx, dy| {
            if let Some((x, y)) = gesture.start_point() {
                editor.point(from.get(), editor.position_at(x + dx, y + dy));
            }
        });
        self.inner.code.view().add_controller(drag);
    }

    fn point(&self, from: usize, to: usize) {
        self.inner.editor.borrow_mut().point(from, to);
        self.draw();
    }

    fn position_at(&self, x: f64, y: f64) -> usize {
        let view = self.inner.code.view();
        let (x, y) = view.window_to_buffer_coords(gtk::TextWindowType::Widget, x as i32, y as i32);
        let at = view.iter_at_location(x, y).unwrap_or_else(|| {
            let mut end = view.line_at_y(y).0;
            if !end.ends_line() {
                end.forward_to_line_end();
            }
            end
        });
        at.offset() as usize
    }

    // ---- mirroring ----

    fn after_change(&self) {
        let i = &self.inner;
        let edits = i.editor.borrow_mut().take_edits();
        if !edits.is_empty() {
            for edit in &edits {
                self.mirror(edit);
            }
            i.version.set(i.version.get() + 1);
            self.recolour_soon();
        }
        self.draw();
        self.keep_cursor_in_view();
    }

    fn mirror(&self, edit: &Edit) {
        let buffer = self.inner.code.view().buffer();
        let mut start = buffer.iter_at_offset(edit.at as i32);
        let mut end = buffer.iter_at_offset((edit.at + edit.removed.chars().count()) as i32);
        buffer.delete(&mut start, &mut end);
        buffer.insert(&mut start, &edit.inserted);
        let end_line = start.line() as usize;
        let first_line = end_line - edit.inserted.matches('\n').count();
        let below = buffer.line_count() as usize - 1 - end_line;
        let before = self.inner.touched.get().unwrap_or(Touched { from_top: first_line, from_bottom: below });
        self.inner.touched.set(Some(Touched {
            from_top: before.from_top.min(first_line),
            from_bottom: before.from_bottom.min(below),
        }));
    }

    // ---- colours ----

    fn recolour_soon(&self) {
        let version = self.version();
        let weak = Rc::downgrade(&self.inner);
        glib::timeout_add_local_once(RECOLOUR_AFTER, move || {
            let Some(inner) = weak.upgrade().filter(|i| i.version.get() == version) else { return };
            let (text, path, colours) = (inner.editor.borrow().text(), inner.path.clone(), inner.colours.clone());
            std::thread::spawn(move || {
                let _ = colours.send_blocking((version, diff::render_file(&text, &path)));
            });
        });
    }

    fn receive_colours(&self, coloured: async_channel::Receiver<(u64, Vec<Line>)>) {
        let weak = Rc::downgrade(&self.inner);
        glib::spawn_future_local(async move {
            while let Ok((version, lines)) = coloured.recv().await {
                let Some(inner) = weak.upgrade() else { break };
                if inner.version.get() == version {
                    EditorView { inner }.recolour(lines);
                }
            }
        });
    }

    /// Tags move along with their text, so only lines that changed need new ones,
    /// and those whose meaning did: a comment opened above them, say.
    fn recolour(&self, lines: Vec<Line>) {
        let i = &self.inner;
        let mut old = i.coloured.borrow_mut();
        let touched = i.touched.take().unwrap_or(Touched { from_top: lines.len(), from_bottom: lines.len() });
        let most = old.len().min(lines.len());
        let head = old.iter().zip(&lines).take(touched.from_top.min(most)).take_while(|(a, b)| a == b).count();
        let left = (most - head).min(touched.from_bottom);
        let tail = old.iter().rev().zip(lines.iter().rev()).take(left).take_while(|(a, b)| a == b).count();
        i.code.recolour(&lines, head..lines.len() - tail);
        *old = lines;
    }

    // ---- drawing ----

    fn draw(&self) {
        let i = &self.inner;
        let editor = i.editor.borrow();
        let buffer = i.code.view().buffer();
        let at = |pos: usize| buffer.iter_at_offset(pos as i32);
        for (tag, ranges) in [(&i.tags.found, editor.search_matches()), (&i.tags.selected, editor.selections())] {
            buffer.remove_tag(tag, &buffer.start_iter(), &buffer.end_iter());
            for range in ranges {
                buffer.apply_tag(tag, &at(range.start), &at(range.end));
            }
        }
        self.draw_cursor(&at(editor.cursor()), editor.mode() == Mode::Insert);
        self.draw_labels(&editor.labels());

        let (line, column) = editor.cursor_place();
        if i.cursor_line.replace(line) != line {
            i.numbers.queue_draw();
        }
        // Of what is being typed the end matters, of a message its start.
        let cut = if editor.prompt().is_some() { gtk::pango::EllipsizeMode::Start } else { gtk::pango::EllipsizeMode::End };
        i.left.set_ellipsize(cut);
        i.left.set_text(&match (editor.prompt(), editor.message()) {
            (Some(prompt), _) => format!("{}{}\u{2588}", prompt.sign, prompt.text),
            (None, Some(message)) => message.to_string(),
            (None, None) => String::new(),
        });
        let unsaved = if editor.is_modified() { "unsaved   " } else { "" };
        i.right.set_text(&format!("{unsaved}{}:{}", line + 1, column + 1));
        let modified = editor.is_modified();
        drop(editor);
        if i.was_modified.replace(modified) != modified {
            (i.on_request)(Request::ModifiedChanged);
        }
    }

    /// A block with its character in it, or a bar while inserting.
    fn draw_cursor(&self, at: &gtk::TextIter, inserting: bool) {
        let (view, cursor) = (self.inner.code.view(), &self.inner.cursor);
        let place = view.iter_location(at);
        let under = if at.ends_line() { ' ' } else { at.char() };
        let shown = if inserting { String::new() } else { under.to_string() };
        let blank = view.create_pango_layout(Some(" ")).pixel_size().0;
        let width = if inserting { INSERT_CURSOR_WIDTH } else { place.width().max(blank) };
        cursor.set_text(&shown);
        cursor.set_size_request(width, place.height());
        view.move_overlay(cursor, place.x(), place.y());
    }

    /// The keys `s` jumps by, laid over the text they jump to.
    fn draw_labels(&self, labels: &[(usize, char)]) {
        let view = self.inner.code.view();
        let mut pool = self.inner.labels.borrow_mut();
        while pool.len() < labels.len() {
            let label = gtk::Label::new(None);
            label.add_css_class("jump-label");
            view.add_overlay(&label, 0, 0);
            pool.push(label);
        }
        for (n, label) in pool.iter().enumerate() {
            label.set_visible(n < labels.len());
            if let Some((pos, key)) = labels.get(n) {
                let place = view.iter_location(&view.buffer().iter_at_offset(*pos as i32));
                label.set_text(&key.to_string());
                view.move_overlay(label, place.x(), place.y());
            }
        }
    }

    // ---- scrolling ----

    fn tell_what_is_in_view(&self) {
        let i = &self.inner;
        let page = i.code.scroller.vadjustment().page_size();
        let lines = (page / i.code.line_height()).floor().max(1.0) as usize;
        i.editor.borrow_mut().set_view(i.code.top_line(), lines);
    }

    fn keep_cursor_in_view(&self) {
        let cursor = self.inner.editor.borrow().cursor();
        self.inner.code.keep_in_view(cursor, SCROLL_OFF);
    }

    fn scroll(&self, scroll: Scroll) {
        let i = &self.inner;
        let line = i.cursor_line.get();
        let margin = SCROLL_OFF as f64 * i.code.line_height() / i.code.scroller.vadjustment().page_size().max(1.0);
        match scroll {
            Scroll::CursorToCentre => i.code.reveal(line, 0.5),
            Scroll::CursorToTop => i.code.reveal(line, margin.min(0.5)),
            Scroll::CursorToBottom => i.code.reveal(line, (1.0 - margin).max(0.5)),
            Scroll::Lines(lines) => {
                let adjustment = i.code.scroller.vadjustment();
                adjustment.set_value(adjustment.value() + lines as f64 * i.code.line_height());
                self.tell_what_is_in_view();
                self.bring_cursor_along();
            }
        }
    }

    /// The view moved, so the cursor must, to stay in it.
    fn bring_cursor_along(&self) {
        let i = &self.inner;
        let first = i.code.top_line();
        let lines = (i.code.scroller.vadjustment().page_size() / i.code.line_height()) as usize;
        let margin = SCROLL_OFF.min(lines / 2);
        let low = if first == 0 { 0 } else { first + margin + 1 };
        let high = (first + lines).saturating_sub(margin + 1).max(low);
        let line = i.cursor_line.get().clamp(low, high);
        if line != i.cursor_line.get() {
            i.editor.borrow_mut().go_to_line(line);
            self.draw();
        }
    }
}

/// The cursor's own line number, and distances from it for the others.
fn relative_numbers(cursor_line: Rc<Cell<usize>>) -> sourceview5::GutterRendererText {
    let numbers = sourceview5::GutterRendererText::new();
    numbers.set_xalign(1.0);
    numbers.set_xpad(8);
    numbers.set_width_request(NUMBERS_WIDTH);
    numbers.connect_query_data(move |numbers, _, line| {
        let (line, cursor) = (line as usize, cursor_line.get());
        if line == cursor {
            numbers.set_markup(&format!("<b>{}</b>", line + 1));
        } else {
            numbers.set_text(&line.abs_diff(cursor).to_string());
        }
    });
    numbers
}
