//! The text being edited, with undo. Positions are characters from the start,
//! as in GTK's and Apple's text views; a line's own newline is its end.

use std::ops::Range;

use ropey::Rope;

/// One replacement, in the order it happened, for a view that mirrors the text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Edit {
    pub at: usize,
    pub removed: String,
    pub inserted: String,
}

impl Edit {
    fn inverse(&self) -> Edit {
        Edit { at: self.at, removed: self.inserted.clone(), inserted: self.removed.clone() }
    }
}

#[derive(Default)]
struct Step {
    id: u64,
    edits: Vec<Edit>,
    cursor_before: usize,
}

pub struct Buffer {
    rope: Rope,
    done: Vec<Step>,
    undone: Vec<Step>,
    /// Edits made since the last `commit`, undone together.
    open: Step,
    next_id: u64,
    saved_id: u64,
    /// Not yet handed to the view.
    unseen: Vec<Edit>,
}

impl Buffer {
    pub fn new(text: &str) -> Buffer {
        Buffer {
            rope: Rope::from_str(text),
            done: Vec::new(),
            undone: Vec::new(),
            open: Step::default(),
            next_id: 1,
            saved_id: 0,
            unseen: Vec::new(),
        }
    }

    // ---- reading ----

    pub fn text(&self) -> String {
        self.rope.to_string()
    }

    pub fn len(&self) -> usize {
        self.rope.len_chars()
    }

    pub fn char_at(&self, pos: usize) -> Option<char> {
        self.rope.get_char(pos)
    }

    pub fn slice(&self, range: Range<usize>) -> String {
        self.rope.slice(range).to_string()
    }

    pub fn line_count(&self) -> usize {
        self.rope.len_lines()
    }

    pub fn last_line(&self) -> usize {
        self.line_count() - 1
    }

    pub fn line_of(&self, pos: usize) -> usize {
        self.rope.char_to_line(pos.min(self.len()))
    }

    pub fn line_start(&self, line: usize) -> usize {
        self.rope.line_to_char(line.min(self.last_line()))
    }

    /// Before the newline.
    pub fn line_end(&self, line: usize) -> usize {
        if line >= self.last_line() { self.len() } else { self.rope.line_to_char(line + 1) - 1 }
    }

    pub fn line_len(&self, line: usize) -> usize {
        self.line_end(line) - self.line_start(line)
    }

    pub fn line_text(&self, line: usize) -> String {
        self.slice(self.line_start(line)..self.line_end(line))
    }

    pub fn column(&self, pos: usize) -> usize {
        pos - self.line_start(self.line_of(pos))
    }

    pub fn is_blank(&self, line: usize) -> bool {
        self.first_non_blank(line) == self.line_end(line)
    }

    /// The line's end when it is all blank.
    pub fn first_non_blank(&self, line: usize) -> usize {
        let (start, end) = (self.line_start(line), self.line_end(line));
        (start..end).find(|p| !self.char_at(*p).is_some_and(char::is_whitespace)).unwrap_or(end)
    }

    pub fn indent_of(&self, line: usize) -> String {
        self.slice(self.line_start(line)..self.first_non_blank(line))
    }

    /// Where a byte of `text()`, which searches work in, is.
    pub fn position_of_byte(&self, byte: usize) -> usize {
        self.rope.byte_to_char(byte)
    }

    // ---- changing ----

    pub fn replace(&mut self, range: Range<usize>, inserted: &str) {
        let edit = Edit { at: range.start, removed: self.slice(range), inserted: inserted.to_string() };
        if edit.removed == edit.inserted {
            return;
        }
        self.apply(&edit);
        self.undone.clear();
        self.open.edits.push(edit);
    }

    pub fn insert(&mut self, at: usize, text: &str) {
        self.replace(at..at, text);
    }

    pub fn remove(&mut self, range: Range<usize>) {
        self.replace(range, "");
    }

    fn apply(&mut self, edit: &Edit) {
        self.rope.remove(edit.at..edit.at + edit.removed.chars().count());
        self.rope.insert(edit.at, &edit.inserted);
        self.unseen.push(edit.clone());
    }

    pub fn take_edits(&mut self) -> Vec<Edit> {
        std::mem::take(&mut self.unseen)
    }

    // ---- history ----

    /// Ends an undo step; true when it changed anything.
    pub fn commit(&mut self, cursor_before: usize) -> bool {
        if self.open.edits.is_empty() {
            return false;
        }
        let edits = std::mem::take(&mut self.open.edits);
        self.done.push(Step { id: self.next_id, edits, cursor_before });
        self.next_id += 1;
        true
    }

    pub fn has_uncommitted(&self) -> bool {
        !self.open.edits.is_empty()
    }

    /// Where the cursor was before the undone step.
    pub fn undo(&mut self) -> Option<usize> {
        let step = self.done.pop()?;
        for edit in step.edits.iter().rev() {
            self.apply(&edit.inverse());
        }
        let cursor = step.cursor_before;
        self.undone.push(step);
        Some(cursor)
    }

    /// Where the redone step begins.
    pub fn redo(&mut self) -> Option<usize> {
        let step = self.undone.pop()?;
        for edit in &step.edits {
            self.apply(edit);
        }
        let at = step.edits.first().map_or(0, |e| e.at);
        self.done.push(step);
        Some(at)
    }

    fn state_id(&self) -> u64 {
        self.done.last().map_or(0, |s| s.id)
    }

    pub fn is_modified(&self) -> bool {
        self.has_uncommitted() || self.state_id() != self.saved_id
    }

    pub fn mark_saved(&mut self) {
        self.saved_id = self.state_id();
    }
}
