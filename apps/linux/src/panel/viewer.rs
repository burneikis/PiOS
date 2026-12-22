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
use picode_core::theme::Theme;
use serde::Deserialize;

use super::code_view::CodeView;
use super::diff::{self, Line};
use super::ui::{enc, http_json};
use crate::ui::chat::document_row;
use crate::ui::images::Images;
use crate::ui::scroll::SmoothScroll;

pub const KINDS: [&str; 5] = ["markdown", "file", "diff", "image", "output"];

/// Every paragraph is a widget; past this a document is shown as its source.
const MAX_DOCUMENT_BLOCKS: usize = 1500;
const LINES_PER_KEY: f64 = 3.0;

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
struct ItemImage {
    data: String,
}

/// An item made ready to draw, off the main thread.
enum Page {
    Document(Vec<Block>),
    Code { lines: Vec<Line>, numbered: bool },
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

enum Answer {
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
    etag: RefCell<String>,
    source: RefCell<Option<String>>,
    asking: Cell<bool>,
    tx: async_channel::Sender<Answer>,
}

#[derive(Clone)]
pub struct Viewer {
    inner: Rc<Inner>,
}

impl Viewer {
    pub fn new(client: Arc<Client>, session: &str, tab: &str, theme: Option<&Theme>) -> Viewer {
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
            etag: RefCell::default(),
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
        i.asking.set(false);
        match answer {
            Answer::Unchanged => {}
            Answer::Loaded(loaded) => self.show(*loaded),
            // Offline, say: what is on screen is still the best there is.
            Answer::Failed(_) if !i.etag.borrow().is_empty() => {}
            Answer::Failed(e) => set_text(&i.problem, Some(&e)),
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
    }

    pub fn handle_action(&self, action: &str) -> bool {
        let i = &self.inner;
        let scroll = if self.shows("document") { &i.document_scroll } else { &i.code.scroll };
        match action {
            "list.down" => self.scroll_lines(LINES_PER_KEY),
            "list.up" => self.scroll_lines(-LINES_PER_KEY),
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

    fn scroll_lines(&self, lines: f64) {
        let i = &self.inner;
        if self.shows("document") {
            i.document_scroll.by(lines * i.document_scroller.vadjustment().step_increment().max(16.0));
        } else {
            i.code.scroll_lines(lines);
        }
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

/// Changes when the tab is shown anew, not when its file does.
fn version_of(etag: &str) -> &str {
    etag.split('/').next().unwrap_or(etag)
}

fn prepare(item: Item) -> Loaded {
    let path = item.path.clone().unwrap_or_default();
    let page = match (&item.image, &item.text) {
        (Some(image), _) => Page::Image(glib::base64_decode(&image.data)),
        (None, None) => Page::Nothing,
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
