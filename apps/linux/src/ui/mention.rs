//! `@path` completion in the composer. Only the text goes to pi, as in its
//! own TUI: the agent reads the file if it needs it.

use std::cell::{Cell, RefCell};
use std::ops::Range;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;

use super::{label, vbox};

const MAX_ROWS: usize = 8;

/// The `@token` that ends at `caret`, as character offsets with the `@`.
/// Only at the start of a word, so an email address is left alone.
fn mention_at(text: &str, caret: usize) -> Option<(Range<usize>, String)> {
    let before: Vec<char> = text.chars().take(caret).collect();
    let start = before.iter().rposition(|c| c.is_whitespace()).map_or(0, |i| i + 1);
    let query = before[start..].strip_prefix(&['@'])?;
    Some((start..caret, query.iter().collect()))
}

fn token(path: &str) -> String {
    if path.contains(char::is_whitespace) {
        format!("@\"{path}\"")
    } else {
        format!("@{path}")
    }
}

/// Puts a reference to `path` at the cursor, as a word of its own.
pub fn insert(buffer: &gtk::TextBuffer, path: &str) {
    let mut before = buffer.iter_at_mark(&buffer.get_insert());
    let glued = before.backward_char() && !before.char().is_whitespace();
    buffer.insert_at_cursor(&format!("{}{} ", if glued { " " } else { "" }, token(path)));
}

type SearchCb = Rc<RefCell<Option<Rc<dyn Fn(String)>>>>;

/// The list of matching files, above the text being typed.
#[derive(Clone)]
pub struct Completions {
    pub root: gtk::Box,
    buffer: gtk::TextBuffer,
    open: Rc<RefCell<Option<(Range<usize>, String)>>>,
    files: Rc<RefCell<Vec<String>>>,
    cursor: Rc<Cell<usize>>,
    on_search: SearchCb,
}

impl Completions {
    pub fn new(buffer: &gtk::TextBuffer) -> Completions {
        let root = vbox(0);
        root.add_css_class("completions");
        root.set_visible(false);
        Completions {
            root,
            buffer: buffer.clone(),
            open: Rc::default(),
            files: Rc::default(),
            cursor: Rc::default(),
            on_search: Rc::default(),
        }
    }

    /// Asked for matches as the token changes; answer with `set_files`.
    pub fn connect_search(&self, f: impl Fn(String) + 'static) {
        *self.on_search.borrow_mut() = Some(Rc::new(f));
    }

    /// Call when the text or the cursor changed while typing.
    pub fn update(&self) {
        let (start, end) = self.buffer.bounds();
        let text = self.buffer.text(&start, &end, true);
        let now = mention_at(&text, self.buffer.cursor_position() as usize);
        if *self.open.borrow() == now {
            return;
        }
        let query = now.as_ref().map(|(_, q)| q.clone());
        *self.open.borrow_mut() = now;
        match (query, self.on_search.borrow().clone()) {
            (Some(q), Some(search)) => search(q),
            _ => self.close(),
        }
    }

    pub fn set_files(&self, query: &str, files: Vec<String>) {
        if self.open.borrow().as_ref().is_none_or(|(_, q)| q != query) {
            return;
        }
        *self.files.borrow_mut() = files.into_iter().take(MAX_ROWS).collect();
        self.cursor.set(0);
        self.draw();
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn close(&self) {
        *self.open.borrow_mut() = None;
        self.files.borrow_mut().clear();
        self.root.set_visible(false);
    }

    pub fn step(&self, down: bool) {
        let n = self.files.borrow().len();
        self.cursor.set((self.cursor.get() + if down { 1 } else { n - 1 }) % n);
        self.draw();
    }

    pub fn accept(&self) {
        let Some(path) = self.files.borrow().get(self.cursor.get()).cloned() else { return };
        let Some((range, _)) = self.open.borrow().clone() else { return };
        self.close();
        let at = |offset: usize| self.buffer.iter_at_offset(offset as i32);
        self.buffer.delete(&mut at(range.start), &mut at(range.end));
        self.buffer.insert(&mut at(range.start), &format!("{} ", token(&path)));
    }

    fn draw(&self) {
        while let Some(c) = self.root.first_child() {
            self.root.remove(&c);
        }
        for (n, path) in self.files.borrow().iter().enumerate() {
            let row = label(path, &["mono", "completion"]);
            row.set_ellipsize(gtk::pango::EllipsizeMode::Start);
            if n == self.cursor.get() {
                row.add_css_class("cursor");
            }
            let click = gtk::GestureClick::new();
            let me = self.clone();
            click.connect_released(move |_, _, _, _| {
                me.cursor.set(n);
                me.accept();
            });
            row.add_controller(click);
            self.root.append(&row);
        }
        self.root.set_visible(!self.files.borrow().is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mention_starts_a_word_and_ends_at_the_cursor() {
        let at = |text: &str| mention_at(text, text.chars().count());
        assert_eq!(at("see @src/ma"), Some((4..11, "src/ma".into())));
        assert_eq!(at("é @"), Some((2..3, String::new())));
        assert_eq!(at("me@example.com"), None);
        assert_eq!(at("@done "), None);
        assert_eq!(mention_at("@main rest", 3), Some((0..3, "ma".into())));
    }

    #[test]
    fn paths_with_spaces_are_quoted() {
        assert_eq!(token("src/a.rs"), "@src/a.rs");
        assert_eq!(token("my notes.md"), "@\"my notes.md\"");
    }
}
