//! The line at the bottom: `/`, `?` and `:`.

use crate::keymap::Key;

use super::command::{self, Command, Lines};
use super::insert::typed;
use super::normal::{Kind, Target};
use super::{search, Editor, Effect, Mode, Search};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PromptKind {
    Search { forward: bool },
    Command,
}

#[derive(Clone, Debug)]
pub(super) struct Prompt {
    kind: PromptKind,
    text: String,
    /// The cursor shows the first match while typing, and comes back here.
    origin: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptView {
    /// `/`, `?` or `:`.
    pub sign: char,
    pub text: String,
}

impl Prompt {
    pub(super) fn view(&self) -> PromptView {
        let sign = match self.kind {
            PromptKind::Search { forward: true } => '/',
            PromptKind::Search { forward: false } => '?',
            PromptKind::Command => ':',
        };
        PromptView { sign, text: self.text.clone() }
    }
}

impl Editor {
    pub(super) fn open_prompt(&mut self, kind: PromptKind) {
        let on_selection = kind == PromptKind::Command && self.mode.is_visual();
        let text = if on_selection { "'<,'>" } else { "" };
        self.prompt = Some(Prompt { kind, text: text.into(), origin: self.cursor });
    }

    pub(super) fn prompt_key(&mut self, key: &Key) {
        let Some(prompt) = &mut self.prompt else { return };
        match (key.ctrl, key.name.as_str()) {
            (_, "Escape") | (true, "c" | "[") => return self.close_prompt(),
            (_, "Enter") => return self.accept_prompt(),
            (false, "Backspace") if prompt.text.is_empty() => return self.close_prompt(),
            (false, "Backspace") => {
                prompt.text.pop();
            }
            (true, "u") => prompt.text.clear(),
            (true, "w") => {
                let kept = prompt.text.trim_end().rfind(' ').map_or(0, |at| at + 1);
                prompt.text.truncate(kept);
            }
            _ => match typed(key) {
                Some(c) => prompt.text.push(c),
                None => return,
            },
        }
        self.preview_search();
    }

    /// A paste: only its first line fits.
    pub(super) fn type_in_prompt(&mut self, text: &str) {
        if let Some(prompt) = &mut self.prompt {
            prompt.text.push_str(text.lines().next().unwrap_or(""));
        }
        self.preview_search();
    }

    fn close_prompt(&mut self) {
        if let Some(prompt) = self.prompt.take() {
            self.cursor = prompt.origin;
        }
        self.cancel_pending();
    }

    fn preview_search(&mut self) {
        let Some(Prompt { kind: PromptKind::Search { forward }, text, origin }) = self.prompt.clone() else { return };
        self.cursor = origin;
        if text.is_empty() {
            return;
        }
        self.set_search(&text, forward);
        if let Some(at) = self.nth_match(forward, 1) {
            self.cursor = at;
        }
    }

    pub(super) fn set_search(&mut self, pattern: &str, forward: bool) {
        self.search = Some(Search { regex: search::compile(pattern, None), forward });
        self.highlight = true;
    }

    pub(super) fn nth_match(&self, forward: bool, count: usize) -> Option<usize> {
        let matches = search::matches(&self.buffer, &self.search.as_ref()?.regex);
        search::nth_from(&matches, self.cursor, forward, count)
    }

    fn accept_prompt(&mut self) {
        let Some(prompt) = self.prompt.take() else { return };
        self.cursor = prompt.origin;
        match prompt.kind {
            PromptKind::Command => self.run_command(&prompt.text),
            PromptKind::Search { forward } => {
                if !prompt.text.is_empty() {
                    self.set_search(&prompt.text, forward);
                } else if let Some(search) = &mut self.search {
                    search.forward = forward;
                }
                self.search_again(true);
            }
        }
    }

    /// `n`, or `N` when not `same_way`.
    pub(super) fn search_again(&mut self, same_way: bool) {
        let count = self.count.take().unwrap_or(1);
        let Some(search) = &self.search else {
            self.cancel_pending();
            return self.say("No search yet");
        };
        let forward = search.forward == same_way;
        self.highlight = true;
        match self.nth_match(forward, count) {
            Some(pos) => {
                let wrapped = (pos <= self.cursor) == forward;
                self.go(Target { pos, kind: Kind::Exclusive, jump: true });
                self.effects.push(Effect::Scroll(super::Scroll::CursorToCentre));
                if wrapped {
                    self.say("Search wrapped around");
                }
            }
            None => {
                self.cancel_pending();
                self.say("Not found");
            }
        }
    }

    // ---- : ----

    fn run_command(&mut self, text: &str) {
        let selected = self.mode.is_visual().then(|| self.selected_lines());
        self.leave_visual();
        self.cancel_pending();
        if text.trim().is_empty() {
            return;
        }
        match command::parse(text) {
            Err(problem) => self.say(problem),
            Ok(Command::Write { force }) => self.save(false, force),
            Ok(Command::WriteQuit) => self.save(true, false),
            Ok(Command::Quit { force: false }) if self.is_modified() => self.say("Not saved: :w saves, :q! discards"),
            Ok(Command::Quit { .. }) => self.effects.push(Effect::Quit),
            Ok(Command::Edit { path }) => self.effects.push(Effect::Open(path)),
            Ok(Command::Reload) => self.effects.push(Effect::Reload),
            Ok(Command::ClearSearch) => self.highlight = false,
            Ok(Command::Goto(line)) => {
                let pos = self.buffer.first_non_blank(line.saturating_sub(1).min(self.buffer.last_line()));
                self.go(Target { pos, kind: Kind::Linewise, jump: true });
            }
            Ok(Command::Substitute { lines, pattern, replacement, all, ignore_case }) => {
                let here = self.buffer.line_of(self.cursor);
                let last = self.buffer.last_line();
                let (first, last) = match lines {
                    Lines::Current => (here, here),
                    Lines::All => (0, last),
                    Lines::Selected => selected.unwrap_or((here, here)),
                    Lines::Between(from, to) => (from.saturating_sub(1).min(last), to.saturating_sub(1).min(last)),
                };
                self.substitute((first, last), &pattern, &replacement, all, ignore_case);
            }
        }
    }

    /// Trailing blanks go, as Alex's nvim does on every write.
    pub(super) fn save(&mut self, then_quit: bool, force: bool) {
        for line in 0..self.buffer.line_count() {
            let text = self.buffer.line_text(line);
            let kept = text.trim_end().chars().count();
            let start = self.buffer.line_start(line);
            if kept < self.buffer.line_len(line) {
                self.buffer.remove(start + kept..self.buffer.line_end(line));
                let dropped = text.chars().count() - kept;
                if self.cursor > start + kept {
                    self.cursor = self.cursor.saturating_sub(dropped).max(start + kept);
                }
            }
        }
        self.effects.push(Effect::Save { then_quit, force });
    }

    fn substitute(&mut self, lines: (usize, usize), pattern: &str, with: &str, all: bool, ignore_case: Option<bool>) {
        let regex = search::compile(pattern, ignore_case);
        let (mut places, mut changed_lines, mut last_changed) = (0, 0, None);
        // From the bottom, since a replacement may add lines.
        for line in (lines.0..=lines.1).rev() {
            let text = self.buffer.line_text(line);
            let hits = if all { regex.find_iter(&text).count() } else { usize::from(regex.is_match(&text)) };
            if hits == 0 {
                continue;
            }
            let replaced = regex.replacen(&text, usize::from(!all), with);
            self.buffer.replace(self.buffer.line_start(line)..self.buffer.line_end(line), &replaced);
            places += hits;
            changed_lines += 1;
            last_changed.get_or_insert(line);
        }
        match last_changed {
            None => self.say(format!("Not found: {pattern}")),
            Some(line) => {
                self.cursor = self.buffer.first_non_blank(line.min(self.buffer.last_line()));
                let plural = |n: usize| if n == 1 { "" } else { "s" };
                self.say(format!("{places} change{} on {changed_lines} line{}", plural(places), plural(changed_lines)));
            }
        }
        debug_assert!(self.mode == Mode::Normal);
    }
}
