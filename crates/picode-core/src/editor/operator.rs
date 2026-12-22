//! What happens to a span of text: delete, change, yank, indent, change case.

use std::ops::Range;

use super::insert::{BlockInsertion, Insertion};
use super::motion::Span;
use super::{Editor, Effect};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Operator {
    Delete,
    Change,
    Yank,
    Indent,
    Outdent,
    Uppercase,
    Lowercase,
    SwapCase,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Shape {
    #[default]
    Chars,
    Lines,
    Block,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Register {
    text: String,
    shape: Shape,
}

impl Register {
    pub(super) fn from_clipboard(text: &str) -> Register {
        let text = text.replace("\r\n", "\n");
        match text.strip_suffix('\n') {
            Some(lines) => Register { text: lines.to_string(), shape: Shape::Lines },
            None => Register { text, shape: Shape::Chars },
        }
    }

    /// As other programs expect it: whole lines end in a newline.
    fn for_clipboard(&self) -> String {
        if self.shape == Shape::Lines { format!("{}\n", self.text) } else { self.text.clone() }
    }
}

impl Editor {
    pub(super) fn operate(&mut self, operator: Operator, span: Span) {
        self.is_change |= operator != Operator::Yank;
        // Undoing it comes back to what was changed.
        self.began_at = match span {
            Span::Lines(first, _) => self.buffer.first_non_blank(first),
            _ => self.start_of(&span),
        };
        match operator {
            Operator::Yank => self.yank(&span),
            Operator::Delete => {
                self.take(&span);
                self.delete(&span);
            }
            Operator::Change => {
                self.take(&span);
                self.change(&span);
            }
            Operator::Indent => self.shift_lines(&span, true),
            Operator::Outdent => self.shift_lines(&span, false),
            Operator::Uppercase => self.map_text(&span, |c| c.to_uppercase().collect()),
            Operator::Lowercase => self.map_text(&span, |c| c.to_lowercase().collect()),
            Operator::SwapCase => self.map_text(&span, swap_case),
        }
        self.wanted_column = None;
    }

    /// The ranges a span covers, newlines between lines left out for a block.
    pub(super) fn ranges_of(&self, span: &Span) -> Vec<Range<usize>> {
        let b = &self.buffer;
        match span {
            Span::Chars(range) => vec![range.clone()],
            Span::Lines(first, last) => vec![b.line_start(*first)..b.line_end(*last)],
            Span::Block { lines, columns } => (lines.0..=lines.1)
                .map(|line| {
                    let at = |column: usize| b.line_start(line) + column.min(b.line_len(line));
                    at(columns.0)..at(columns.1.saturating_add(1))
                })
                .collect(),
        }
    }

    fn start_of(&self, span: &Span) -> usize {
        self.ranges_of(span)[0].start
    }

    fn lines_of(&self, span: &Span) -> (usize, usize) {
        match span {
            Span::Lines(first, last) => (*first, *last),
            Span::Block { lines, .. } => *lines,
            Span::Chars(range) => {
                (self.buffer.line_of(range.start), self.buffer.line_of(range.end.saturating_sub(1).max(range.start)))
            }
        }
    }

    /// Copies a span into the register, unless `"_` said not to.
    fn take(&mut self, span: &Span) {
        let name = self.register_name.take();
        if name == Some('_') {
            return;
        }
        let texts: Vec<String> = self.ranges_of(span).into_iter().map(|r| self.buffer.slice(r)).collect();
        let shape = match span {
            Span::Chars(_) => Shape::Chars,
            Span::Lines(..) => Shape::Lines,
            Span::Block { .. } => Shape::Block,
        };
        self.register = Register { text: texts.join("\n"), shape };
        if name == Some('+') {
            self.effects.push(Effect::Copy(self.register.for_clipboard()));
        }
    }

    /// Yanks go to the clipboard too; what is deleted stays in the register.
    fn yank(&mut self, span: &Span) {
        self.register_name = Some('+');
        self.take(span);
        let lines = self.lines_of(span);
        match span {
            Span::Lines(..) if self.buffer.line_of(self.cursor) == lines.0 => {}
            Span::Lines(first, _) => {
                let column = self.buffer.column(self.cursor).min(self.buffer.line_len(*first));
                self.cursor = self.buffer.line_start(*first) + column;
            }
            _ => self.cursor = self.start_of(span),
        }
        if lines.1 - lines.0 >= 2 {
            self.say(format!("{} lines yanked", lines.1 - lines.0 + 1));
        }
    }

    pub(super) fn delete(&mut self, span: &Span) {
        if let Span::Lines(first, last) = *span {
            let b = &self.buffer;
            let range = if last < b.last_line() {
                b.line_start(first)..b.line_start(last + 1)
            } else if first > 0 {
                b.line_end(first - 1)..b.line_end(last)
            } else {
                0..b.len()
            };
            self.buffer.remove(range);
            self.cursor = self.buffer.first_non_blank(first.min(self.buffer.last_line()));
            return;
        }
        let ranges = self.ranges_of(span);
        for range in ranges.iter().rev() {
            self.buffer.remove(range.clone());
        }
        self.cursor = ranges[0].start;
    }

    fn change(&mut self, span: &Span) {
        match *span {
            Span::Lines(first, last) => {
                let start = self.buffer.first_non_blank(first).min(self.buffer.line_end(first));
                self.buffer.remove(start..self.buffer.line_end(last));
                self.cursor = start;
                self.enter_insert(Insertion::at(start));
            }
            Span::Block { lines, columns } => {
                self.delete(span);
                let block = BlockInsertion { lines, column: columns.0, fill: false, cursor_after: self.cursor };
                self.enter_insert(Insertion::at(self.cursor).on_lines(block));
            }
            Span::Chars(_) => {
                self.delete(span);
                self.enter_insert(Insertion::at(self.cursor));
            }
        }
    }

    fn shift_lines(&mut self, span: &Span, deeper: bool) {
        let (first, last) = self.lines_of(span);
        for line in first..=last {
            let start = self.buffer.line_start(line);
            if deeper && !self.buffer.is_blank(line) {
                self.buffer.insert(start, &self.indent.clone());
            } else if !deeper {
                let width = self.outdent_width(line);
                self.buffer.remove(start..start + width);
            }
        }
        self.cursor = self.buffer.first_non_blank(first);
    }

    /// Characters to drop from the front of a line to bring it out one level.
    pub(super) fn outdent_width(&self, line: usize) -> usize {
        let indent = self.buffer.indent_of(line);
        if indent.starts_with('\t') {
            return 1;
        }
        let level = if self.indent == "\t" { 4 } else { self.indent.len() };
        indent.chars().take(level).take_while(|c| *c == ' ').count()
    }

    fn map_text(&mut self, span: &Span, change: impl Fn(char) -> String) {
        let cursor = self.cursor;
        for range in self.ranges_of(span).into_iter().rev() {
            let changed: String = self.buffer.slice(range.clone()).chars().map(&change).collect();
            self.buffer.replace(range, &changed);
        }
        let on_first_line = matches!(span, Span::Lines(first, _) if self.buffer.line_of(cursor) == *first);
        self.cursor = if on_first_line { cursor } else { self.start_of(span) };
    }

    // ---- putting back ----

    pub(super) fn put_register(&mut self, before: bool, count: usize) {
        if self.register_name.take() == Some('+') {
            return self.effects.push(Effect::PasteClipboard { before });
        }
        self.put(&self.register.clone(), before, count);
    }

    pub(super) fn put(&mut self, register: &Register, before: bool, count: usize) {
        self.is_change = true;
        if register.text.is_empty() && register.shape == Shape::Chars {
            return;
        }
        let line = self.buffer.line_of(self.cursor);
        match register.shape {
            Shape::Chars => {
                let at = if before { self.cursor } else { (self.cursor + 1).min(self.buffer.line_end(line)) };
                let text = register.text.repeat(count);
                self.buffer.insert(at, &text);
                let one_line = !text.contains('\n');
                self.cursor = if one_line { at + text.chars().count() - 1 } else { at };
            }
            Shape::Lines => {
                let text = vec![register.text.as_str(); count].join("\n");
                let first = if before {
                    self.buffer.insert(self.buffer.line_start(line), &format!("{text}\n"));
                    line
                } else {
                    self.buffer.insert(self.buffer.line_end(line), &format!("\n{text}"));
                    line + 1
                };
                self.cursor = self.buffer.first_non_blank(first);
            }
            Shape::Block => self.put_block(&register.text, before, count),
        }
        self.wanted_column = None;
    }

    fn put_block(&mut self, text: &str, before: bool, count: usize) {
        let (first, column) = self.cursor_place();
        let column = if before || self.buffer.line_len(first) == 0 { column } else { column + 1 };
        let width = text.split('\n').map(|l| l.chars().count()).max().unwrap_or(0);
        for (n, piece) in text.split('\n').enumerate() {
            let line = first + n;
            if line > self.buffer.last_line() {
                self.buffer.insert(self.buffer.len(), "\n");
            }
            let short_by = column.saturating_sub(self.buffer.line_len(line));
            let at = self.buffer.line_start(line) + column.min(self.buffer.line_len(line));
            // Later columns stay aligned, but nothing is left hanging at a line's end.
            let fill = " ".repeat(width - piece.chars().count());
            let pieces = format!("{piece}{fill}").repeat(count);
            let pieces = if at == self.buffer.line_end(line) { pieces.strip_suffix(&fill).unwrap_or(&pieces) } else { &pieces };
            self.buffer.insert(at, &format!("{}{pieces}", " ".repeat(short_by)));
        }
        self.cursor = self.buffer.line_start(first) + column;
    }

    /// `p` over a selection swaps the two.
    pub(super) fn put_over(&mut self, span: Span, count: usize) {
        self.is_change = true;
        let register = self.register.clone();
        self.take(&span);
        let whole_lines = matches!(span, Span::Lines(..));
        if register.shape == Shape::Lines && !whole_lines {
            let start = self.start_of(&span);
            self.delete(&span);
            self.buffer.insert(start, &format!("\n{}\n", register.text));
            self.cursor = self.buffer.first_non_blank(self.buffer.line_of(start) + 1);
            return;
        }
        if whole_lines {
            // Replaced in place, so the last line needs no care of its own.
            let range = self.ranges_of(&span)[0].clone();
            self.buffer.replace(range.clone(), &vec![register.text.as_str(); count].join("\n"));
            self.cursor = self.buffer.first_non_blank(self.buffer.line_of(range.start));
            return;
        }
        self.delete(&span);
        self.put(&register, true, count);
    }
}

pub(super) fn swap_case(c: char) -> String {
    if c.is_uppercase() { c.to_lowercase().collect() } else { c.to_uppercase().collect() }
}
