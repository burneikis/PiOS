//! Editing without vim: always typing, Shift selects, and the usual Ctrl keys.

use std::ops::Range;

use crate::keymap::Key;

use super::insert::typed;
use super::motion::{self, Span};
use super::operator::Operator;
use super::prompt::PromptKind;
use super::{Editor, Effect, Input, Mode};

impl Editor {
    /// Switches between vim and plain editing, keeping text, cursor and undo.
    pub fn set_vim(&mut self, on: bool) {
        if self.vim == on {
            return;
        }
        self.prompt = None;
        self.cancel_pending();
        if on {
            self.commit_typing();
            self.insertion = None;
            self.mode = Mode::Normal;
        } else {
            if self.mode == Mode::Insert {
                self.leave_insert();
            }
            self.leave_visual();
            self.mode = Mode::Insert;
            self.finish_command();
        }
        self.selecting = false;
        self.vim = on;
        self.keep_cursor_on_a_character();
    }

    pub fn vim(&self) -> bool {
        self.vim
    }

    pub(super) fn plain_input(&mut self, input: Input) {
        match input {
            Input::Text(text) if self.prompt.is_some() => self.type_in_prompt(&text),
            Input::Key(key) if self.prompt.is_some() => self.prompt_key(&key),
            Input::Text(text) => {
                self.commit_typing();
                self.began_at = self.cursor;
                self.remove_selected();
                self.type_text(&text);
                self.wanted_column = None;
                self.commit_typing();
            }
            Input::Key(key) => self.plain_key(&key),
        }
        self.keep_cursor_on_a_character();
    }

    /// Ends what one undo takes back.
    pub(super) fn commit_typing(&mut self) {
        self.buffer.commit(self.began_at);
    }

    pub(super) fn plain_selection(&self) -> Option<Range<usize>> {
        let range = self.anchor.min(self.cursor)..self.anchor.max(self.cursor);
        (self.selecting && !range.is_empty()).then_some(range)
    }

    fn remove_selected(&mut self) -> bool {
        let selected = self.plain_selection();
        self.selecting = false;
        if let Some(range) = &selected {
            self.cursor = range.start;
            self.buffer.remove(range.clone());
        }
        selected.is_some()
    }

    fn plain_key(&mut self, key: &Key) {
        // A word is undone as one; anything else on its own.
        let in_word = typed(key).is_some_and(|c| c != ' ') || (key.name == "Backspace" && !key.ctrl);
        if !in_word || self.plain_selection().is_some() {
            self.commit_typing();
        }
        if !self.buffer.has_uncommitted() {
            self.began_at = self.cursor;
        }
        let is_vertical = !key.ctrl && matches!(key.name.as_str(), "Up" | "Down" | "PageUp" | "PageDown");
        if is_vertical {
            self.want_this_column();
        } else {
            self.wanted_column = None;
        }
        match self.plain_motion(key) {
            Some(pos) => {
                if key.shift && !self.selecting {
                    self.anchor = self.cursor;
                }
                self.selecting = key.shift;
                self.cursor = pos;
            }
            None => self.plain_command(key),
        }
        if !in_word {
            self.commit_typing();
        }
    }

    fn plain_motion(&self, key: &Key) -> Option<usize> {
        let b = &self.buffer;
        let at = self.cursor;
        let line = b.line_of(at);
        let page = self.view.1.saturating_sub(2).max(1);
        let selected = self.plain_selection().filter(|_| !key.shift);
        if key.alt || key.super_ {
            return None;
        }
        Some(match (key.ctrl, key.name.as_str()) {
            (false, "Left") => selected.map_or(at.saturating_sub(1), |s| s.start),
            (false, "Right") => selected.map_or((at + 1).min(b.len()), |s| s.end),
            (true, "Left") => motion::prev_word(b, at, false),
            (true, "Right") => motion::next_word(b, at, false),
            (false, "Up") if line == 0 => 0,
            (false, "Down") if line == b.last_line() => b.len(),
            (false, "Up") => self.at_wanted_column(line - 1),
            (false, "Down") => self.at_wanted_column(line + 1),
            (false, "PageUp") => self.at_wanted_column(line.saturating_sub(page)),
            (false, "PageDown") => self.at_wanted_column((line + page).min(b.last_line())),
            (false, "Home") => b.line_start(line),
            (false, "End") => b.line_end(line),
            (true, "Home") => 0,
            (true, "End") => b.len(),
            _ => return None,
        })
    }

    fn plain_command(&mut self, key: &Key) {
        if key.alt {
            return self.alt_key(&key.name);
        }
        match (key.ctrl, key.name.as_str()) {
            (_, "Escape") => self.plain_escape(),
            (true, "c" | "x") => match self.plain_selection() {
                Some(range) => {
                    self.effects.push(Effect::Copy(self.buffer.slice(range)));
                    if key.name == "x" {
                        self.remove_selected();
                    }
                }
                None => self.say("Select some text first"),
            },
            (true, "a") => {
                self.anchor = 0;
                self.cursor = self.buffer.len();
                self.selecting = true;
            }
            (true, "z") => self.travel_history(true),
            (true, "Z" | "y") => self.travel_history(false),
            (true, "s" | "S") => self.save(false, key.name == "S"),
            (true, "r") => self.effects.push(Effect::Reload),
            (true, "f") => {
                self.selecting = false;
                self.open_prompt(PromptKind::Search { forward: true });
            }
            (false, "F3") => {
                self.selecting = false;
                self.search_again(!key.shift);
            }
            (_, "Backspace" | "Delete") if self.remove_selected() => {}
            (true, "Backspace") => {
                let start = motion::prev_word(&self.buffer, self.cursor, false);
                self.buffer.remove(start..self.cursor);
                self.cursor = start;
            }
            (true, "Delete") => {
                let end = motion::next_word(&self.buffer, self.cursor, false);
                self.buffer.remove(self.cursor..end);
            }
            (false, "Tab") if key.shift || self.selects_lines() => self.shift_selected(!key.shift),
            (false, "Tab" | "Enter") => {
                self.remove_selected();
                self.insert_key(key);
            }
            (true, "w" | "u") => {
                if !self.remove_selected() {
                    self.insert_key(key);
                }
            }
            (true, _) => {}
            _ => {
                if typed(key).is_some() {
                    self.remove_selected();
                }
                self.insert_key(key);
            }
        }
    }

    fn plain_escape(&mut self) {
        if self.plain_selection().is_some() {
            self.selecting = false;
        } else if self.highlight {
            self.highlight = false;
        } else {
            self.effects.push(Effect::Leave);
        }
    }

    fn travel_history(&mut self, back: bool) {
        self.selecting = false;
        match if back { self.buffer.undo() } else { self.buffer.redo() } {
            Some(cursor) => self.cursor = cursor,
            None => self.say(if back { "Nothing to undo" } else { "Nothing to redo" }),
        }
    }

    fn selects_lines(&self) -> bool {
        self.plain_selection().is_some_and(|s| self.buffer.line_of(s.start) != self.buffer.line_of(s.end))
    }

    fn shift_selected(&mut self, deeper: bool) {
        let selected = self.plain_selection();
        let range = selected.clone().unwrap_or(self.cursor..self.cursor);
        let first = self.buffer.line_of(range.start);
        let mut last = self.buffer.line_of(range.end);
        // A selection up to the start of a line has nothing of that line.
        if last > first && range.end == self.buffer.line_start(last) {
            last -= 1;
        }
        let from_end = self.buffer.line_end(last).saturating_sub(self.cursor);
        self.operate(if deeper { Operator::Indent } else { Operator::Outdent }, Span::Lines(first, last));
        if selected.is_some() {
            self.anchor = self.buffer.line_start(first);
            self.cursor = self.buffer.line_end(last);
        } else {
            self.cursor = self.buffer.line_end(last).saturating_sub(from_end).max(self.buffer.line_start(last));
        }
    }
}
