//! Typing.

use crate::keymap::Key;

use super::{motion, Editor, Mode};

const DEFAULT_INDENT: &str = "  ";

/// One stay in Insert mode, from `i` or the like to Escape.
#[derive(Clone, Debug)]
pub(super) struct Insertion {
    start: usize,
    count: usize,
    block: Option<BlockInsertion>,
}

/// Lines that get the same text on Escape.
#[derive(Clone, Copy, Debug)]
pub(super) struct BlockInsertion {
    pub lines: (usize, usize),
    /// `usize::MAX` for the end of each line, however long.
    pub column: usize,
    /// Lines that don't reach the column are filled up to it, not skipped.
    pub fill: bool,
    pub cursor_after: usize,
}

impl Insertion {
    pub(super) fn at(start: usize) -> Insertion {
        Insertion { start, count: 1, block: None }
    }

    pub(super) fn times(self, count: usize) -> Insertion {
        Insertion { count, ..self }
    }

    pub(super) fn on_lines(self, block: BlockInsertion) -> Insertion {
        Insertion { block: Some(block), ..self }
    }
}

/// How this file indents; Alex's own two spaces when it doesn't say.
pub(super) fn indent_unit(text: &str) -> String {
    let indents = text.lines().filter(|l| !l.trim().is_empty()).map(|l| &l[..l.len() - l.trim_start().len()]);
    let (mut tabs, mut twos, mut fours) = (0, 0, 0);
    for indent in indents.filter(|i| !i.is_empty()).take(2000) {
        match indent.len() {
            _ if indent.starts_with('\t') => tabs += 1,
            n if n % 4 == 0 => fours += 1,
            n if n % 2 == 0 => twos += 1,
            _ => {}
        }
    }
    if tabs > twos + fours {
        "\t".into()
    } else if fours > 0 && twos * 10 < fours {
        "    ".into()
    } else {
        DEFAULT_INDENT.into()
    }
}

/// The text a key types, if it types any.
pub(super) fn typed(key: &Key) -> Option<char> {
    if key.ctrl || key.alt || key.super_ {
        return None;
    }
    if key.name == "Space" {
        return Some(' ');
    }
    let mut chars = key.name.chars();
    chars.next().filter(|_| chars.next().is_none())
}

fn closer_of(open: char) -> Option<char> {
    match open {
        '{' => Some('}'),
        '(' => Some(')'),
        '[' => Some(']'),
        _ => None,
    }
}

impl Editor {
    pub(super) fn enter_insert(&mut self, insertion: Insertion) {
        self.mode = Mode::Insert;
        self.is_change = true;
        self.began_at = self.began_at.max(insertion.start);
        self.insertion = Some(insertion);
        self.wanted_column = None;
    }

    pub(super) fn leave_insert(&mut self) {
        if let Some(insertion) = self.insertion.take() {
            self.copy_insertion(&insertion);
        }
        self.mode = Mode::Normal;
    }

    fn step_back(&mut self) {
        let start = self.buffer.line_start(self.buffer.line_of(self.cursor));
        self.cursor = self.cursor.saturating_sub(1).max(start);
    }

    /// Types it again for `3i`, or on every line of a block.
    fn copy_insertion(&mut self, insertion: &Insertion) {
        if self.cursor <= insertion.start {
            return self.step_back();
        }
        let typed = self.buffer.slice(insertion.start..self.cursor);
        if insertion.count > 1 {
            let more = typed.repeat(insertion.count - 1);
            self.buffer.insert(self.cursor, &more);
            self.cursor += more.chars().count();
        }
        let Some(block) = insertion.block.filter(|_| !typed.contains('\n')) else { return self.step_back() };
        for line in block.lines.0 + 1..=block.lines.1 {
            let length = self.buffer.line_len(line);
            let short_by = if block.column == usize::MAX { 0 } else { block.column.saturating_sub(length) };
            if short_by == 0 || block.fill {
                let at = self.buffer.line_start(line) + block.column.min(length);
                self.buffer.insert(at, &format!("{}{typed}", " ".repeat(short_by)));
            }
        }
        self.cursor = block.cursor_after;
    }

    pub(super) fn insert_key(&mut self, key: &Key) {
        let line = self.buffer.line_of(self.cursor);
        let line_start = self.buffer.line_start(line);
        match (key.ctrl, key.name.as_str()) {
            (_, "Escape") | (true, "c" | "[") => self.leave_insert(),
            (true, "w") => {
                let word = motion::prev_word(&self.buffer, self.cursor, false).max(line_start);
                self.erase_back_to(if self.cursor == line_start { line_start.saturating_sub(1) } else { word });
            }
            (true, "u") => self.erase_back_to(line_start),
            (false, "Backspace") => self.backspace(),
            (false, "Delete") if self.cursor < self.buffer.len() => self.buffer.remove(self.cursor..self.cursor + 1),
            (false, "Enter") => self.new_line(),
            (false, "Tab") => self.type_text(&self.indent_to_next_stop()),
            (false, "Left") => self.step_to(self.cursor.saturating_sub(1).max(line_start)),
            (false, "Right") => self.step_to((self.cursor + 1).min(self.buffer.line_end(line))),
            (false, "Home") => self.step_to(line_start),
            (false, "End") => self.step_to(self.buffer.line_end(line)),
            (false, "Up") if line > 0 => self.step_to(self.at_wanted_column(line - 1)),
            (false, "Down") if line < self.buffer.last_line() => self.step_to(self.at_wanted_column(line + 1)),
            _ => {
                if let Some(c) = typed(key) {
                    self.type_char(c);
                }
            }
        }
    }

    /// Moving on ends the text that `3i` or a block would repeat.
    fn step_to(&mut self, pos: usize) {
        self.cursor = pos;
        self.insertion = Some(Insertion::at(pos));
    }

    pub(super) fn type_text(&mut self, text: &str) {
        self.buffer.insert(self.cursor, text);
        self.cursor += text.chars().count();
    }

    fn type_char(&mut self, c: char) {
        let line = self.buffer.line_of(self.cursor);
        let closes = matches!(c, '}' | ')' | ']');
        // A closing bracket that starts its line belongs one level out.
        if closes && self.cursor > self.buffer.line_start(line) && self.buffer.first_non_blank(line) >= self.cursor {
            let width = self.outdent_width(line);
            self.erase_back_to(self.cursor - width);
        }
        self.type_text(c.encode_utf8(&mut [0; 4]));
    }

    fn erase_back_to(&mut self, start: usize) {
        self.buffer.remove(start..self.cursor);
        self.cursor = start;
        if let Some(insertion) = &mut self.insertion {
            insertion.start = insertion.start.min(start);
        }
    }

    fn backspace(&mut self) {
        let line = self.buffer.line_of(self.cursor);
        let before = self.buffer.slice(self.buffer.line_start(line)..self.cursor);
        let level = self.indent.len();
        let in_indent = !before.is_empty() && before.chars().all(|c| c == ' ') && self.indent != "\t";
        let width = if in_indent { (before.len() - 1) % level + 1 } else { 1 };
        self.erase_back_to(self.cursor.saturating_sub(width));
    }

    fn indent_to_next_stop(&self) -> String {
        if self.indent == "\t" {
            return self.indent.clone();
        }
        let level = self.indent.len();
        " ".repeat(level - self.buffer.column(self.cursor) % level)
    }

    fn new_line(&mut self) {
        let line = self.buffer.line_of(self.cursor);
        let start = self.buffer.line_start(line);
        let before = self.buffer.slice(start..self.cursor);
        let indent = self.indent_after(&before);
        // Spaces nobody typed anything after are not worth keeping.
        if !before.is_empty() && before.trim().is_empty() {
            self.buffer.remove(start..self.cursor);
            self.cursor = start;
        }
        let next = self.buffer.char_at(self.cursor);
        let opened = before.trim_end().chars().last().and_then(closer_of);
        self.type_text(&format!("\n{indent}"));
        if opened.is_some() && opened == next {
            let outer: String = before.chars().take_while(|c| c.is_whitespace()).collect();
            self.buffer.insert(self.cursor, &format!("\n{outer}"));
        }
    }

    /// For the line after `text`: as deep, or one deeper after an open bracket.
    pub(super) fn indent_after(&self, text: &str) -> String {
        let indent: String = text.chars().take_while(|c| c.is_whitespace()).collect();
        let opens = text.trim_end().chars().last().and_then(closer_of).is_some();
        if opens { indent + &self.indent } else { indent }
    }
}
