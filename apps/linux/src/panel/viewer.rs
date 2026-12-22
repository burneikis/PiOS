//! A tab for one thing the daemon keeps for the panel: markdown, a file, a
//! diff, an image or a tool's output. It shows what `/panel/item` answers and
//! asks again while visible, so it follows the file it shows.
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::sync::Arc;

use gtk::glib;
use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::{blocks, Block, Client};
use picode_core::keymap::{Context, Key, Mode};
use picode_core::theme::Theme;
use serde::Deserialize;

use super::code_view::CodeView;
use super::diff::{self, Line};
use super::editor::{EditorView, Request};
use super::ui::{enc, http_json};
use crate::ui::chat::document_row;
use crate::ui::images::Images;
use crate::ui::scroll::SmoothScroll;

pub const KINDS: [&str; 5] = ["markdown", "file", "diff", "image", "output"];

/// Every paragraph is a widget; past this a document is shown as its source.
const MAX_DOCUMENT_BLOCKS: usize = 1500;

#[derive(Deserialize)]
struct Item {
    kind: String,
    etag: String,
    #[serde(default)]
    unchanged: bool,
    path: Option<String>,
    line: Option<usize>,
    text: Option<String>,
    image: Option<ItemImage>,
    problem: Option<String>,
}

#[derive(Deserialize)]
struct Saved {
    etag: String,
}

#[derive(Deserialize)]
struct ItemImage {
    data: String,
}

/// An item made ready to draw, off the main thread.
enum Page {
    Document(Vec<Block>),
    Code { lines: Vec<Line>, numbered: bool },
    /// A file whole enough to save again. The text is without its last newline.
    Editable { text: String, lines: Vec<Line> },
    Image(Vec<u8>),
    Nothing,
}

struct Loaded {
    etag: String,
    path: Option<String>,
    line: Option<usize>,
    source: Option<String>,
    problem: Option<String>,
    page: Page,
}

/// What a tab needs of the panel it is in.
pub enum TabEvent {
    Close,
    /// Its editor gave the keyboard back.
    Released,
    /// Another tab was opened from this one, to go to.
    Opened(String),
    /// Its title gained or lost the sign of unsaved changes.
    Relabel,
}

enum Answer {
    Saved { version: u64, etag: String, then_quit: bool },
    NotSaved(String),
    Opened(String),
    /// Another tab could not be opened from this one.
    Problem(String),
    Unchanged,
    Loaded(Box<Loaded>),
    Failed(String),
}

struct Inner {
    root: gtk::Box,
    path: gtk::Label,
    problem: gtk::Label,
    stack: gtk::Stack,
    code: CodeView,
    document: gtk::Box,
    document_scroller: gtk::ScrolledWindow,
    document_scroll: SmoothScroll,
    picture: gtk::Picture,
    client: Arc<Client>,
    session: String,
    tab: String,
    editor: RefCell<Option<EditorView>>,
    /// Keys go to picode, though the tab is an editor.
    released: Cell<bool>,
    has_vim: Cell<bool>,
    on_event: Box<dyn Fn(TabEvent)>,
    theme: RefCell<Option<Theme>>,
    /// Of what was last read; `base` is of the text being edited.
    etag: RefCell<String>,
    base: RefCell<String>,
    /// Take what is on disk even over unsaved changes.
    discard: Cell<bool>,
    source: RefCell<Option<String>>,
    asking: Cell<bool>,
    tx: async_channel::Sender<Answer>,
}

#[derive(Clone)]
pub struct Viewer {
    inner: Rc<Inner>,
}

impl Viewer {
    pub fn new(
        client: Arc<Client>,
        session: &str,
        tab: &str,
        theme: Option<&Theme>,
        has_vim: bool,
        on_event: impl Fn(TabEvent) + 'static,
    ) -> Viewer {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        let path = muted_label();
        path.add_css_class("viewer-path");
        path.set_ellipsize(gtk::pango::EllipsizeMode::Start);
        let problem = muted_label();
        problem.add_css_class("viewer-problem");
        problem.set_wrap(true);

        let code = CodeView::new();
        if let Some(theme) = theme {
            code.set_theme(theme);
        }
        let document = gtk::Box::new(gtk::Orientation::Vertical, 10);
        document.add_css_class("viewer-document");
        let document_scroller = gtk::ScrolledWindow::new();
        document_scroller.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        document_scroller.set_focusable(false);
        document_scroller.set_child(Some(&document));
        let picture = gtk::Picture::new();
        picture.set_content_fit(gtk::ContentFit::ScaleDown);
        picture.add_css_class("viewer-picture");

        let stack = gtk::Stack::new();
        stack.set_vexpand(true);
        stack.add_named(&gtk::Box::new(gtk::Orientation::Vertical, 0), Some("nothing"));
        stack.add_named(&code.scroller, Some("code"));
        stack.add_named(&document_scroller, Some("document"));
        stack.add_named(&picture, Some("picture"));
        root.append(&path);
        root.append(&problem);
        root.append(&stack);

        let (tx, rx) = async_channel::unbounded();
        let inner = Rc::new(Inner {
            root,
            path,
            problem,
            stack,
            code,
            document,
            document_scroll: SmoothScroll::new(&document_scroller),
            document_scroller,
            picture,
            client,
            session: session.into(),
            tab: tab.into(),
            editor: RefCell::default(),
            released: Cell::new(true),
            has_vim: Cell::new(has_vim),
            on_event: Box::new(on_event),
            theme: RefCell::new(theme.cloned()),
            etag: RefCell::default(),
            base: RefCell::default(),
            discard: Cell::new(false),
            source: RefCell::default(),
            asking: Cell::new(false),
            tx,
        });
        let weak: Weak<Inner> = Rc::downgrade(&inner);
        glib::spawn_future_local(async move {
            while let Ok(answer) = rx.recv().await {
                let Some(inner) = weak.upgrade() else { break };
                Viewer { inner }.on_answer(answer);
            }
        });
        Viewer { inner }
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    /// Asks for what the tab shows now; an unchanged answer draws nothing.
    pub fn refresh(&self) {
        let i = &self.inner;
        if i.asking.replace(true) {
            return;
        }
        let route = format!("/panel/item?session={}&tab={}&etag={}", enc(&i.session), enc(&i.tab), enc(&i.etag.borrow()));
        let tx = i.tx.clone();
        i.client.http(
            "GET",
            &route,
            None,
            Box::new(move |reply| {
                // Colouring takes a moment, and this is the client's own thread.
                std::thread::spawn(move || {
                    let item = http_json(reply).and_then(|b| serde_json::from_slice::<Item>(&b).map_err(|e| e.to_string()));
                    let _ = tx.send_blocking(match item {
                        Ok(item) if item.unchanged => Answer::Unchanged,
                        Ok(item) => Answer::Loaded(Box::new(prepare(item))),
                        Err(e) => Answer::Failed(e),
                    });
                });
            }),
        );
    }

    fn on_answer(&self, answer: Answer) {
        let i = &self.inner;
        if matches!(answer, Answer::Unchanged | Answer::Loaded(_) | Answer::Failed(_)) {
            i.asking.set(false);
        }
        match answer {
            Answer::Unchanged => {}
            Answer::Loaded(loaded) => self.show(*loaded),
            // Offline, say: what is on screen is still the best there is.
            Answer::Failed(_) if !i.etag.borrow().is_empty() => {}
            Answer::Failed(e) => set_text(&i.problem, Some(&e)),
            Answer::Saved { version, etag, then_quit } => {
                *i.etag.borrow_mut() = etag.clone();
                *i.base.borrow_mut() = etag;
                self.with_editor(|e| e.saved(version));
                if then_quit {
                    (i.on_event)(TabEvent::Close);
                }
            }
            Answer::Opened(tab) => (i.on_event)(TabEvent::Opened(tab)),
            Answer::NotSaved(e) | Answer::Problem(e) => match i.editor.borrow().as_ref() {
                Some(editor) => editor.say(&e),
                None => set_text(&i.problem, Some(&e)),
            },
        }
    }

    fn show(&self, loaded: Loaded) {
        let i = &self.inner;
        let shown_again = version_of(&loaded.etag) != version_of(&i.etag.borrow());
        set_text(&i.path, loaded.path.as_deref());
        set_text(&i.problem, loaded.problem.as_deref());
        *i.etag.borrow_mut() = loaded.etag;
        *i.source.borrow_mut() = loaded.source;
        match loaded.page {
            Page::Editable { text, lines } => self.show_editor(text, lines, loaded.line.filter(|_| shown_again)),
            Page::Nothing => i.stack.set_visible_child_name("nothing"),
            Page::Document(blocks) => self.show_document(&blocks),
            Page::Image(bytes) => self.show_image(bytes),
            Page::Code { lines, numbered } => {
                let top = i.code.top_line();
                i.code.show_line_numbers(numbered);
                i.code.set_lines(&lines);
                i.stack.set_visible_child_name("code");
                match loaded.line.filter(|_| shown_again) {
                    Some(line) => i.code.point_at(line.saturating_sub(1)),
                    None => i.code.reveal(top, 0.0),
                }
            }
        }
    }

    fn show_editor(&self, text: String, lines: Vec<Line>, line: Option<usize>) {
        let i = &self.inner;
        let editor = i.editor.borrow().clone();
        let editor = match editor {
            None => self.new_editor(&text, lines),
            Some(editor) if editor.is_modified() && !i.discard.take() => {
                let (theirs, mine) = conflict_keys(editor.has_vim());
                editor.say(&format!("Changed on disk. {theirs} takes that, {mine} keeps yours"));
                editor
            }
            Some(editor) => {
                *i.base.borrow_mut() = i.etag.borrow().clone();
                editor.reload(&text);
                editor
            }
        };
        let is_new = !self.shows("editor");
        i.stack.set_visible_child_name("editor");
        // Only now, since a widget that isn't shown can't have the keyboard.
        if is_new && !i.released.get() {
            editor.grab_focus();
        }
        if let Some(line) = line {
            editor.go_to_line(line.saturating_sub(1));
        }
    }

    fn new_editor(&self, text: &str, lines: Vec<Line>) -> EditorView {
        let i = &self.inner;
        let viewer = Rc::downgrade(i);
        let editor = EditorView::new(text, lines, &i.path.text(), i.theme.borrow().as_ref(), move |request| {
            if let Some(inner) = viewer.upgrade() {
                Viewer { inner }.on_request(request);
            }
        });
        editor.set_vim(i.has_vim.get());
        i.stack.add_named(&editor.widget(), Some("editor"));
        *i.base.borrow_mut() = i.etag.borrow().clone();
        *i.editor.borrow_mut() = Some(editor.clone());
        editor
    }

    fn on_request(&self, request: Request) {
        let i = &self.inner;
        match request {
            Request::Save { text, then_quit, force } => self.save(text, then_quit, force),
            Request::Quit => (i.on_event)(TabEvent::Close),
            Request::Release => (i.on_event)(TabEvent::Released),
            Request::ModifiedChanged => (i.on_event)(TabEvent::Relabel),
            Request::Open(path) => self.open_file(&path),
            Request::Reload => {
                i.discard.set(true);
                i.etag.borrow_mut().clear();
                self.refresh();
            }
        }
    }

    fn save(&self, text: String, then_quit: bool, force: bool) {
        let i = &self.inner;
        let Some(version) = i.editor.borrow().as_ref().map(EditorView::version) else { return };
        let etag = if force { "*".to_string() } else { i.base.borrow().clone() };
        let body = serde_json::json!({ "text": text, "etag": etag }).to_string();
        let tx = i.tx.clone();
        let (theirs, mine) = conflict_keys(i.has_vim.get());
        i.client.http(
            "POST",
            &format!("/panel/item?session={}&tab={}", enc(&i.session), enc(&i.tab)),
            Some(body),
            Box::new(move |reply| {
                let conflict = reply.as_ref().is_ok_and(|r| r.status == 409);
                let saved = http_json(reply).and_then(|b| serde_json::from_slice::<Saved>(&b).map_err(|e| e.to_string()));
                let _ = tx.send_blocking(match saved {
                    Ok(Saved { etag }) => Answer::Saved { version, etag, then_quit },
                    Err(_) if conflict => Answer::NotSaved(format!("Not saved: changed on disk. {theirs} takes that, {mine} keeps yours")),
                    Err(e) => Answer::NotSaved(format!("Not saved: {e}")),
                });
            }),
        );
    }

    fn open_file(&self, path: &str) {
        let i = &self.inner;
        let tx = i.tx.clone();
        i.client.show_in_panel(&i.session, serde_json::json!({ "kind": "file", "path": path }), move |shown| {
            let _ = tx.send_blocking(shown.map_or_else(Answer::Problem, Answer::Opened));
        });
    }

    fn with_editor<T>(&self, f: impl FnOnce(&EditorView) -> T) -> Option<T> {
        let editor = self.inner.editor.borrow().clone();
        editor.map(|e| f(&e))
    }

    fn typing_editor(&self) -> Option<EditorView> {
        self.inner.editor.borrow().clone().filter(|_| !self.inner.released.get())
    }

    pub fn is_modified(&self) -> bool {
        self.with_editor(EditorView::is_modified).unwrap_or(false)
    }

    pub fn is_editor(&self) -> bool {
        self.inner.editor.borrow().is_some()
    }

    /// Gives the keyboard to the editor, now or once the file has arrived.
    pub fn grab_focus(&self) -> bool {
        self.inner.released.set(false);
        self.with_editor(EditorView::grab_focus).is_some()
    }

    pub fn release(&self) {
        self.inner.released.set(true);
    }

    pub fn context(&self) -> Context {
        if self.is_editor() { Context::PanelEditor } else { Context::PanelView }
    }

    pub fn mode(&self) -> Mode {
        match self.typing_editor() {
            Some(editor) if editor.is_mid_command() => Mode::Passthrough,
            Some(_) => Mode::Modal,
            None => Mode::Normal,
        }
    }

    pub fn mode_label(&self) -> Option<&'static str> {
        use picode_core::editor::Mode;
        Some(match self.typing_editor()?.mode() {
            Mode::Normal => "NORMAL",
            Mode::Insert => "INSERT",
            Mode::Visual => "VISUAL",
            Mode::VisualLine => "V-LINE",
            Mode::VisualBlock => "V-BLOCK",
        })
    }

    /// A key no bind took; true when an editor did.
    pub fn key(&self, key: &Key) -> bool {
        match self.typing_editor() {
            Some(editor) => {
                editor.key(key);
                true
            }
            None => false,
        }
    }

    fn show_document(&self, blocks: &[Block]) {
        let i = &self.inner;
        while let Some(row) = i.document.first_child() {
            i.document.remove(&row);
        }
        let images = Images::default();
        for block in blocks {
            i.document.append(&document_row(block, &images));
        }
        i.stack.set_visible_child_name("document");
    }

    fn show_image(&self, bytes: Vec<u8>) {
        let i = &self.inner;
        match gtk::gdk::Texture::from_bytes(&glib::Bytes::from_owned(bytes)) {
            Ok(texture) => {
                i.picture.set_paintable(Some(&texture));
                i.stack.set_visible_child_name("picture");
            }
            Err(_) => {
                set_text(&i.problem, Some("This image could not be read."));
                i.stack.set_visible_child_name("nothing");
            }
        }
    }

    pub fn set_theme(&self, theme: &Theme) {
        self.inner.code.set_theme(theme);
        self.with_editor(|e| e.set_theme(theme));
        *self.inner.theme.borrow_mut() = Some(theme.clone());
    }

    pub fn set_vim(&self, on: bool) {
        self.inner.has_vim.set(on);
        self.with_editor(|e| e.set_vim(on));
    }

    pub fn scroll(&self) -> SmoothScroll {
        let i = &self.inner;
        if self.shows("document") {
            return i.document_scroll.clone();
        }
        i.editor.borrow().as_ref().map_or(&i.code, EditorView::code).scroll.clone()
    }

    pub fn handle_action(&self, action: &str) -> bool {
        let i = &self.inner;
        let scroll = self.scroll();
        match action {
            "editor.line_down" => return self.key(&alt("j")),
            "editor.line_up" => return self.key(&alt("k")),
            "view.edit" => self.open_file(&i.path.text()),
            "list.half_down" => scroll.half_page(true),
            "list.half_up" => scroll.half_page(false),
            "list.top" => scroll.top(),
            "list.bottom" => scroll.bottom(),
            "view.next_hunk" => i.code.jump_hunk(true),
            "view.prev_hunk" => i.code.jump_hunk(false),
            "view.copy" => self.copy(),
            _ => return false,
        }
        true
    }

    fn shows(&self, page: &str) -> bool {
        self.inner.stack.visible_child_name().as_deref() == Some(page)
    }

    /// The selection, or everything there is without one.
    fn copy(&self) {
        let i = &self.inner;
        let selected = if self.shows("code") { i.code.selected_text() } else { None };
        if let Some(text) = selected.or_else(|| i.source.borrow().clone()) {
            i.root.clipboard().set_text(&text);
        }
    }
}

/// To take the file on disk, and to save over it.
fn conflict_keys(has_vim: bool) -> (&'static str, &'static str) {
    if has_vim { (":e!", ":w!") } else { ("Ctrl-r", "Ctrl-Shift-s") }
}

fn alt(name: &str) -> Key {
    Key { alt: true, ..Key::plain(name) }
}

/// Changes when the tab is shown anew, not when its file does.
fn version_of(etag: &str) -> &str {
    etag.split('/').next().unwrap_or(etag)
}

fn prepare(item: Item) -> Loaded {
    let path = item.path.clone().unwrap_or_default();
    let page = match (&item.image, &item.text) {
        (Some(image), _) => Page::Image(glib::base64_decode(&image.data)),
        (None, None) => Page::Nothing,
        (None, Some(text)) if item.kind == "file" && item.problem.is_none() => {
            let text = text.strip_suffix('\n').unwrap_or(text);
            Page::Editable { text: text.into(), lines: diff::render_file(text, &path) }
        }
        (None, Some(text)) => page_of(&item.kind, text, &path),
    };
    Loaded { etag: item.etag, path: item.path, line: item.line, source: item.text, problem: item.problem, page }
}

fn page_of(kind: &str, text: &str, path: &str) -> Page {
    match kind {
        "diff" if text.trim().is_empty() => Page::Code { lines: vec![Line::new(diff::LineKind::Meta, "no changes")], numbered: false },
        "diff" => Page::Code { lines: diff::render(text, path), numbered: false },
        "markdown" => {
            let blocks = blocks::document(text);
            if blocks.len() <= MAX_DOCUMENT_BLOCKS {
                Page::Document(blocks)
            } else {
                Page::Code { lines: diff::render_file(text, "source.md"), numbered: true }
            }
        }
        _ => Page::Code { lines: diff::render_file(text, path), numbered: kind == "file" },
    }
}

fn muted_label() -> gtk::Label {
    let l = gtk::Label::new(None);
    l.add_css_class("muted");
    l.set_xalign(0.0);
    l.set_visible(false);
    l
}

fn set_text(label: &gtk::Label, text: Option<&str>) {
    label.set_text(text.unwrap_or(""));
    label.set_visible(text.is_some());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_for_every_kind() {
        assert!(matches!(page_of("markdown", "# hi\n\nthere", "a.md"), Page::Document(b) if b.len() == 2));
        assert!(matches!(page_of("file", "a\nb", "a.rs"), Page::Code { lines, numbered: true } if lines.len() == 2));
        assert!(matches!(page_of("output", "a", ""), Page::Code { numbered: false, .. }));
        assert!(matches!(page_of("diff", "\n", "."), Page::Code { lines, .. } if lines[0].text == "no changes"));
        let long = "a\n\n".repeat(MAX_DOCUMENT_BLOCKS + 1);
        assert!(matches!(page_of("markdown", &long, "a.md"), Page::Code { .. }));
    }

    #[test]
    fn a_changed_file_is_not_a_tab_shown_again() {
        assert_eq!(version_of("17/100:3"), version_of("17/200:4"));
        assert_ne!(version_of("17/100:3"), version_of("18/100:3"));
    }
}
