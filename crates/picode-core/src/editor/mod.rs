//! picode's own vim-style editor, without a screen: keys in, text and what to
//! draw out. The clients draw it natively, so it behaves the same on each.
//!
//! The scope is the core of vim plus Alex's own habits. Plugins, macros, marks
//! and splits are left to nvim in the terminal.

mod buffer;
mod command;
mod insert;
mod motion;
mod normal;
mod operator;
mod plain;
mod prompt;
mod search;
#[cfg(test)]
mod tests;
mod visual;

use std::ops::Range;

use regex::Regex;

use crate::keymap::Key;

use buffer::Buffer;
pub use buffer::Edit;
use insert::Insertion;
use motion::Find;
use operator::{Operator, Register};
use prompt::Prompt;
pub use prompt::PromptView;

/// Lines kept between the cursor and the edge of the view.
pub const SCROLL_OFF: usize = 8;
const MAX_JUMPS: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Insert,
    Visual,
    VisualLine,
    VisualBlock,
}

impl Mode {
    pub fn is_visual(self) -> bool {
        matches!(self, Mode::Visual | Mode::VisualLine | Mode::VisualBlock)
    }
}

/// Something only the client can do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    /// Put this on the clipboard.
    Copy(String),
    /// Answer with `paste`.
    PasteClipboard { before: bool },
    /// `force`: even over a change someone else made to the file.
    Save { then_quit: bool, force: bool },
    /// Unsaved changes were already asked about.
    Quit,
    /// Escape with nothing left to cancel, outside vim: the keyboard goes back.
    Leave,
    Open(String),
    /// Read the file again and answer with `reload`.
    Reload,
    Scroll(Scroll),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scroll {
    CursorToCentre,
    CursorToTop,
    CursorToBottom,
    /// The view moves, and the cursor only to stay in it.
    Lines(isize),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Input {
    Key(Key),
    Text(String),
}

/// What the next key belongs to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
enum Wait {
    #[default]
    Nothing,
    G,
    Z,
    Find { forward: bool, till: bool },
    Replace,
    Object { around: bool },
    Register,
    /// `s`: the text typed so far, then a label.
    Label(String),
}

struct Search {
    regex: Regex,
    forward: bool,
}

/// The size of a selection, for repeating what was done to it elsewhere.
#[derive(Clone, Copy, Debug)]
struct Extent {
    mode: Mode,
    lines: usize,
    columns: usize,
}

#[derive(Clone, Default)]
struct Change {
    extent: Option<Extent>,
    inputs: Vec<Input>,
}

pub struct Editor {
    /// Off, it types all the time and `mode` stays Insert.
    vim: bool,
    /// Without vim, `anchor` to the cursor is selected.
    selecting: bool,
    buffer: Buffer,
    cursor: usize,
    /// Kept while moving over shorter lines; `usize::MAX` after `$`.
    wanted_column: Option<usize>,
    mode: Mode,
    /// Where the selection started.
    anchor: usize,
    last_selection: Option<(Mode, usize, usize)>,
    count: Option<usize>,
    operator: Option<(Operator, usize)>,
    wait: Wait,
    register: Register,
    register_name: Option<char>,
    last_find: Option<Find>,
    search: Option<Search>,
    highlight: bool,
    prompt: Option<Prompt>,
    message: Option<String>,
    jumps: Vec<usize>,
    /// Into `jumps`; its length when not travelling.
    jump_at: usize,
    insertion: Option<Insertion>,
    /// Lines in view: the first, and how many.
    view: (usize, usize),
    indent: String,
    /// Set for a block that repeats an earlier one, whatever lines it falls on.
    block_width: Option<usize>,
    /// Inputs of the command being typed, and of the last one that changed text.
    current: Change,
    /// The command is one `.` repeats, even if this time it changed nothing.
    is_change: bool,
    last_change: Option<Change>,
    /// Where the cursor was when this command began.
    began_at: usize,
    effects: Vec<Effect>,
}

impl Editor {
    pub fn new(text: &str) -> Editor {
        Editor {
            vim: true,
            selecting: false,
            buffer: Buffer::new(text),
            cursor: 0,
            wanted_column: None,
            mode: Mode::Normal,
            anchor: 0,
            last_selection: None,
            count: None,
            operator: None,
            wait: Wait::Nothing,
            register: Register::default(),
            register_name: None,
            last_find: None,
            search: None,
            highlight: false,
            prompt: None,
            message: None,
            jumps: Vec::new(),
            jump_at: 0,
            insertion: None,
            view: (0, 40),
            indent: insert::indent_unit(text),
            block_width: None,
            current: Change::default(),
            is_change: false,
            last_change: None,
            began_at: 0,
            effects: Vec::new(),
        }
    }

    // ---- input ----

    pub fn key(&mut self, key: &Key) -> Vec<Effect> {
        self.input(Input::Key(key.clone()))
    }

    /// Text that did not come from a single key: an input method, a paste
    /// while inserting, an accepted suggestion.
    pub fn insert_text(&mut self, text: &str) -> Vec<Effect> {
        if self.mode != Mode::Insert {
            return Vec::new();
        }
        self.input(Input::Text(text.to_string()))
    }

    /// The clipboard's text, as asked for by `PasteClipboard`.
    pub fn paste(&mut self, text: &str, before: bool) {
        self.begin_command();
        self.put(&Register::from_clipboard(text), before, 1);
        self.finish_command();
    }

    /// A click, or a drag from one place to another.
    pub fn point(&mut self, from: usize, to: usize) {
        if !self.vim {
            self.commit_typing();
            self.prompt = None;
            self.anchor = from.min(self.buffer.len());
            self.cursor = to.min(self.buffer.len());
            self.selecting = from != to;
            self.wanted_column = None;
            return;
        }
        if self.mode == Mode::Insert {
            self.leave_insert();
        }
        self.cancel_pending();
        self.prompt = None;
        self.mode = if from == to { Mode::Normal } else { Mode::Visual };
        self.anchor = from.min(self.buffer.len());
        self.cursor = to.min(self.buffer.len());
        self.wanted_column = None;
        self.finish_command();
    }

    fn input(&mut self, input: Input) -> Vec<Effect> {
        self.message = None;
        if !self.vim {
            self.plain_input(input);
            return std::mem::take(&mut self.effects);
        }
        if self.at_command_start() {
            self.begin_command();
        }
        self.current.inputs.push(input.clone());
        self.dispatch(input);
        if self.mode != Mode::Insert && self.wait == Wait::Nothing && self.operator.is_none() && self.prompt.is_none() {
            self.finish_command();
        }
        std::mem::take(&mut self.effects)
    }

    fn at_command_start(&self) -> bool {
        self.mode != Mode::Insert
            && self.wait == Wait::Nothing
            && self.operator.is_none()
            && self.count.is_none()
            && self.register_name.is_none()
            && self.prompt.is_none()
    }

    fn begin_command(&mut self) {
        self.began_at = self.cursor;
        self.is_change = false;
        self.current = Change { extent: self.mode.is_visual().then(|| self.extent()), inputs: Vec::new() };
    }

    fn dispatch(&mut self, input: Input) {
        match input {
            Input::Text(text) => self.type_text(&text),
            Input::Key(key) if self.prompt.is_some() => self.prompt_key(&key),
            Input::Key(key) => match self.mode {
                Mode::Insert => self.insert_key(&key),
                _ => self.command_key(&key),
            },
        }
    }

    fn finish_command(&mut self) {
        self.buffer.commit(self.began_at);
        if std::mem::take(&mut self.is_change) && !self.current.inputs.is_empty() {
            self.last_change = Some(self.current.clone());
        }
        self.keep_cursor_on_a_character();
    }

    fn keep_cursor_on_a_character(&mut self) {
        self.cursor = self.cursor.min(self.buffer.len());
        if self.mode != Mode::Insert {
            self.cursor = self.on_character(self.cursor);
        }
        self.anchor = self.anchor.min(self.buffer.len());
    }

    /// In Normal the cursor sits on the line's last character, not after it.
    /// A selection may reach the newline, to take it along.
    fn on_character(&self, pos: usize) -> usize {
        let line = self.buffer.line_of(pos);
        if self.mode.is_visual() {
            return pos.min(self.buffer.line_end(line));
        }
        pos.min(self.buffer.line_end(line).saturating_sub(1)).max(self.buffer.line_start(line))
    }

    fn cancel_pending(&mut self) {
        self.count = None;
        self.operator = None;
        self.register_name = None;
        self.wait = Wait::Nothing;
    }

    /// `.`
    fn repeat_change(&mut self, count: usize) {
        let Some(change) = self.last_change.clone() else { return };
        for _ in 0..count {
            if let Some(extent) = change.extent {
                self.select_extent(extent);
            }
            for input in &change.inputs {
                self.dispatch(input.clone());
            }
            self.keep_cursor_on_a_character();
        }
        // What `.` repeats next is this same change, not the `.`.
        self.current = change;
    }

    // ---- for the client ----

    /// Tells the editor which lines are in view, for `H`, `Ctrl-d` and labels.
    pub fn set_view(&mut self, first_line: usize, lines: usize) {
        self.view = (first_line, lines.max(1));
    }

    pub fn text(&self) -> String {
        self.buffer.text()
    }

    /// Changes since the last call, in order, for a view that mirrors the text.
    pub fn take_edits(&mut self) -> Vec<Edit> {
        self.buffer.take_edits()
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    /// Line and column, from 0.
    pub fn cursor_place(&self) -> (usize, usize) {
        (self.buffer.line_of(self.cursor), self.buffer.column(self.cursor))
    }

    /// Puts the cursor at the start of a line, counted from 0.
    pub fn go_to_line(&mut self, line: usize) {
        self.cursor = self.buffer.first_non_blank(line.min(self.buffer.last_line()));
        self.wanted_column = None;
        self.selecting = false;
        self.keep_cursor_on_a_character();
    }

    /// Selected text, one range per line for a block.
    pub fn selections(&self) -> Vec<Range<usize>> {
        if !self.mode.is_visual() {
            return self.plain_selection().into_iter().collect();
        }
        self.ranges_of(&self.selected_span())
    }

    /// Search matches within some lines, while they are highlighted.
    pub fn search_matches(&self) -> Vec<Range<usize>> {
        match &self.search {
            Some(search) if self.highlight => search::matches(&self.buffer, &search.regex),
            _ => Vec::new(),
        }
    }

    /// Where `s` can jump to, and the key that does it.
    pub fn labels(&self) -> Vec<(usize, char)> {
        match &self.wait {
            Wait::Label(pattern) => self.label_targets(pattern).1,
            _ => Vec::new(),
        }
    }

    pub fn prompt(&self) -> Option<PromptView> {
        self.prompt.as_ref().map(Prompt::view)
    }

    pub fn message(&self) -> Option<&str> {
        self.message.as_deref()
    }

    /// The next key is part of something begun, so none may be taken for a shortcut.
    pub fn is_mid_command(&self) -> bool {
        self.mode == Mode::Insert || self.wait != Wait::Nothing || self.operator.is_some() || self.prompt.is_some()
    }

    pub fn is_modified(&self) -> bool {
        self.buffer.is_modified()
    }

    pub fn mark_saved(&mut self) {
        self.buffer.mark_saved();
    }

    /// The file changed on disk. Only what differs is replaced, so the cursor
    /// stays with its text, and the change can be undone.
    pub fn reload(&mut self, text: &str) {
        if !self.vim {
            self.commit_typing();
            self.selecting = false;
        } else if self.mode == Mode::Insert {
            self.leave_insert();
            self.finish_command();
        }
        self.cancel_pending();
        self.prompt = None;
        self.mode = if self.vim { Mode::Normal } else { Mode::Insert };
        let (old, new): (Vec<char>, Vec<char>) = (self.buffer.text().chars().collect(), text.chars().collect());
        let head = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
        let most = old.len().min(new.len()) - head;
        let tail = old.iter().rev().zip(new.iter().rev()).take(most).take_while(|(a, b)| a == b).count();
        let (old_end, new_end) = (old.len() - tail, new.len() - tail);
        self.buffer.replace(head..old_end, &new[head..new_end].iter().collect::<String>());
        if self.cursor >= old_end {
            self.cursor = self.cursor - old_end + new_end;
        } else {
            self.cursor = self.cursor.min(new_end);
        }
        self.buffer.commit(self.cursor);
        self.buffer.mark_saved();
        self.keep_cursor_on_a_character();
    }

    /// Shown until the next key, as the editor's own messages are.
    pub fn say(&mut self, message: impl Into<String>) {
        self.message = Some(message.into());
    }
}
