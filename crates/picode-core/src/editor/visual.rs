//! Selections.

use super::insert::{BlockInsertion, Insertion};
use super::motion::Span;
use super::{Editor, Extent, Mode};

impl Editor {
    pub(super) fn toggle_visual(&mut self, mode: Mode) {
        if self.mode == mode {
            return self.leave_visual();
        }
        if !self.mode.is_visual() {
            self.anchor = self.cursor;
        }
        self.mode = mode;
    }

    pub(super) fn leave_visual(&mut self) {
        if self.mode.is_visual() {
            self.last_selection = Some((self.mode, self.anchor, self.cursor));
            self.block_width = None;
            self.mode = Mode::Normal;
        }
    }

    /// `gv`
    pub(super) fn select_again(&mut self) {
        if let Some((mode, anchor, cursor)) = self.last_selection {
            self.mode = mode;
            self.anchor = anchor.min(self.buffer.len());
            self.cursor = cursor.min(self.buffer.len());
        }
    }

    pub(super) fn selected_lines(&self) -> (usize, usize) {
        let (a, b) = (self.buffer.line_of(self.anchor), self.buffer.line_of(self.cursor));
        (a.min(b), a.max(b))
    }

    pub(super) fn selected_span(&self) -> Span {
        let (first, last) = (self.anchor.min(self.cursor), self.anchor.max(self.cursor));
        match self.mode {
            Mode::VisualLine => {
                let (first, last) = self.selected_lines();
                Span::Lines(first, last)
            }
            Mode::VisualBlock => {
                let (a, b) = (self.buffer.column(self.anchor), self.buffer.column(self.cursor));
                let to_line_ends = self.wanted_column == Some(usize::MAX);
                let right = match self.block_width {
                    _ if to_line_ends => usize::MAX,
                    Some(width) => a.saturating_add(width),
                    None => a.max(b),
                };
                let left = if self.block_width.is_some() { a } else { a.min(b) };
                Span::Block { lines: self.selected_lines(), columns: (left, right) }
            }
            _ => Span::Chars(first..(last + 1).min(self.buffer.len())),
        }
    }

    pub(super) fn extent(&self) -> Extent {
        let (first, last) = self.selected_lines();
        let (a, b) = (self.buffer.column(self.anchor), self.buffer.column(self.cursor));
        let columns = match self.mode {
            Mode::VisualBlock if self.wanted_column == Some(usize::MAX) => usize::MAX,
            Mode::Visual if first != last => if self.cursor > self.anchor { b } else { a },
            _ => a.abs_diff(b),
        };
        Extent { mode: self.mode, lines: last - first, columns }
    }

    /// Selects as much from the cursor as was selected then.
    pub(super) fn select_extent(&mut self, extent: Extent) {
        self.anchor = self.cursor;
        self.mode = extent.mode;
        let line = (self.buffer.line_of(self.cursor) + extent.lines).min(self.buffer.last_line());
        if extent.mode == Mode::VisualBlock {
            self.block_width = Some(extent.columns);
            self.wanted_column = (extent.columns == usize::MAX).then_some(usize::MAX);
            self.cursor = self.buffer.line_start(line) + self.buffer.column(self.cursor).min(self.buffer.line_len(line));
            return;
        }
        let from_column = if extent.mode == Mode::Visual && extent.lines > 0 { 0 } else { self.buffer.column(self.cursor) };
        let column = (from_column + extent.columns).min(self.buffer.line_len(line).saturating_sub(1));
        self.cursor = self.buffer.line_start(line) + column;
    }

    pub(super) fn select(&mut self, span: &Span) {
        match span {
            Span::Lines(first, last) => {
                self.mode = Mode::VisualLine;
                self.anchor = self.buffer.line_start(*first);
                self.cursor = self.buffer.line_start(*last);
            }
            Span::Chars(range) if !range.is_empty() => {
                self.anchor = range.start;
                self.cursor = range.end - 1;
            }
            _ => {}
        }
    }

    /// `I` and `A`: typing at one side of the selection, on each line of a block.
    pub(super) fn insert_beside_selection(&mut self, after: bool) {
        let span = self.selected_span();
        self.leave_visual();
        let ranges = self.ranges_of(&span);
        match span {
            Span::Block { lines, columns } => {
                let column = if after { columns.1.saturating_add(1) } else { columns.0 };
                let block = BlockInsertion { lines, column, fill: after, cursor_after: ranges[0].start };
                let length = self.buffer.line_len(lines.0);
                if after && column != usize::MAX && column > length {
                    self.buffer.insert(self.buffer.line_end(lines.0), &" ".repeat(column - length));
                }
                self.cursor = self.buffer.line_start(lines.0) + column.min(self.buffer.line_len(lines.0));
                self.enter_insert(Insertion::at(self.cursor).on_lines(block));
            }
            _ => {
                self.cursor = if after { ranges[0].end } else { ranges[0].start };
                self.enter_insert(Insertion::at(self.cursor));
            }
        }
    }
}
