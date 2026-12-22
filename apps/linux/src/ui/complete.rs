//! Completion in the composer: `@path`, `/command`, and the values some
//! commands take. Only text goes to pi, as from its own TUI: the agent reads
//! an `@` file if it needs it, and pi expands its own commands.

use std::cell::{Cell, RefCell};
use std::ops::Range;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;

use super::{hbox, label, vbox};

const MAX_ROWS: usize = 8;

/// What is being typed at the cursor.
#[derive(Clone, Debug, PartialEq)]
pub enum Trigger {
    File(String),
    Command(String),
    Argument { command: String, typed: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub label: String,
    pub detail: String,
    /// Replaces what was typed.
    pub insert: String,
    /// How far before the end of `insert` the cursor goes.
    pub back: usize,
    /// Enter also sends the prompt.
    pub sends: bool,
}

impl Choice {
    /// A directory stays open for what is inside it.
    pub fn file(path: &str) -> Choice {
        let dir = path.ends_with('/');
        let quoted = path.contains(char::is_whitespace);
        Choice {
            label: path.into(),
            detail: String::new(),
            insert: if dir { token(path) } else { format!("{} ", token(path)) },
            back: usize::from(dir && quoted),
            sends: false,
        }
    }
}

/// The trigger that ends at `caret`, with its character range.
fn trigger_at(text: &str, caret: usize) -> Option<(Range<usize>, Trigger)> {
    let chars: Vec<char> = text.chars().collect();
    let before = &chars[..caret.min(chars.len())];
    if before.first() == Some(&'/') {
        let line: String = before[1..].iter().collect();
        return match line.split_once(char::is_whitespace) {
            None => Some((0..caret, Trigger::Command(line))),
            Some((command, typed)) if !typed.contains(char::is_whitespace) => {
                let start = caret - typed.chars().count();
                Some((start..caret, Trigger::Argument { command: command.into(), typed: typed.into() }))
            }
            // The rest of a command's line may still mention files.
            Some(_) => mention_at(&chars, caret),
        }
        .map(|t| match t {
            (_, Trigger::Argument { typed, .. }) if typed.starts_with('@') => mention_at(&chars, caret).unwrap_or((0..0, Trigger::File(typed))),
            other => other,
        });
    }
    mention_at(&chars, caret)
}

/// An `@` only counts at the start of a word, so an email address is left
/// alone. `@"` goes on over spaces until its closing quote.
fn mention_at(chars: &[char], caret: usize) -> Option<(Range<usize>, Trigger)> {
    let before = &chars[..caret];
    let starts_word = |at: usize| at == 0 || before[at - 1].is_whitespace();
    let query = |from: usize| Trigger::File(before[from..].iter().collect());

    let quotes: Vec<usize> = (0..caret).filter(|i| before[*i] == '"').collect();
    if let (1, Some(&open)) = (quotes.len() % 2, quotes.last()) {
        if open > 0 && before[open - 1] == '@' && starts_word(open - 1) {
            let closed = chars.get(caret) == Some(&'"');
            return Some((open - 1..caret + usize::from(closed), query(open + 1)));
        }
    }
    let start = before.iter().rposition(|c| c.is_whitespace()).map_or(0, |i| i + 1);
    (before.get(start) == Some(&'@') && before.get(start + 1) != Some(&'"')).then(|| (start..caret, query(start + 1)))
}

fn token(path: &str) -> String {
    if path.contains(char::is_whitespace) {
        format!("@\"{path}\"")
    } else {
        format!("@{path}")
    }
}

/// Puts a reference to `path` at the cursor, as a word of its own.
pub fn insert_mention(buffer: &gtk::TextBuffer, path: &str) {
    let mut before = buffer.iter_at_mark(&buffer.get_insert());
    let glued = before.backward_char() && !before.char().is_whitespace();
    buffer.insert_at_cursor(&format!("{}{} ", if glued { " " } else { "" }, token(path)));
}

type SearchCb = Rc<RefCell<Option<Rc<dyn Fn(Trigger)>>>>;

/// The list of choices, above the text being typed.
#[derive(Clone)]
pub struct Completions {
    pub root: gtk::Box,
    buffer: gtk::TextBuffer,
    open: Rc<RefCell<Option<(Range<usize>, Trigger)>>>,
    choices: Rc<RefCell<Vec<Choice>>>,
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
            choices: Rc::default(),
            cursor: Rc::default(),
            on_search: Rc::default(),
        }
    }

    /// Asked for choices as the text changes; answer with `set_choices`, at
    /// once or later.
    pub fn connect_search(&self, f: impl Fn(Trigger) + 'static) {
        *self.on_search.borrow_mut() = Some(Rc::new(f));
    }

    /// Call when the text or the cursor changed while typing.
    pub fn update(&self) {
        let (start, end) = self.buffer.bounds();
        let text = self.buffer.text(&start, &end, true);
        let now = trigger_at(&text, self.buffer.cursor_position() as usize);
        if *self.open.borrow() == now {
            return;
        }
        *self.open.borrow_mut() = now;
        self.search();
    }

    /// Asks again: what there is to choose from has changed.
    pub fn search(&self) {
        let trigger = self.open.borrow().as_ref().map(|(_, t)| t.clone());
        match (trigger, self.on_search.borrow().clone()) {
            (Some(t), Some(search)) => search(t),
            _ => self.close(),
        }
    }

    /// Ignored when something else has been typed since `trigger`.
    pub fn set_choices(&self, trigger: &Trigger, choices: Vec<Choice>) {
        if self.open.borrow().as_ref().is_none_or(|(_, t)| t != trigger) || *self.choices.borrow() == choices {
            return;
        }
        *self.choices.borrow_mut() = choices;
        self.cursor.set(0);
        self.draw();
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn close(&self) {
        *self.open.borrow_mut() = None;
        self.choices.borrow_mut().clear();
        self.root.set_visible(false);
    }

    pub fn step(&self, down: bool) {
        let n = self.choices.borrow().len();
        self.cursor.set((self.cursor.get() + if down { 1 } else { n - 1 }) % n);
        self.draw();
    }

    /// True when the choice completes the whole prompt.
    pub fn accept(&self) -> bool {
        let Some(choice) = self.choices.borrow().get(self.cursor.get()).cloned() else { return false };
        let Some((range, _)) = self.open.borrow().clone() else { return false };
        self.close();
        let at = |offset: usize| self.buffer.iter_at_offset(offset as i32);
        self.buffer.begin_user_action();
        self.buffer.delete(&mut at(range.start), &mut at(range.end));
        self.buffer.insert(&mut at(range.start), &choice.insert);
        self.buffer.end_user_action();
        self.buffer.place_cursor(&at(range.start + choice.insert.chars().count() - choice.back));
        choice.sends
    }

    fn draw(&self) {
        while let Some(c) = self.root.first_child() {
            self.root.remove(&c);
        }
        let choices = self.choices.borrow();
        let cursor = self.cursor.get();
        let first = (cursor + 1).saturating_sub(MAX_ROWS);
        for (n, choice) in choices.iter().enumerate().skip(first).take(MAX_ROWS) {
            let row = hbox(12);
            row.add_css_class("completion");
            let name = label(&choice.label, &["mono"]);
            name.set_ellipsize(gtk::pango::EllipsizeMode::Start);
            row.append(&name);
            if !choice.detail.is_empty() {
                let detail = label(choice.detail.lines().next().unwrap_or(""), &["muted"]);
                detail.set_ellipsize(gtk::pango::EllipsizeMode::End);
                detail.set_hexpand(true);
                name.set_ellipsize(gtk::pango::EllipsizeMode::None);
                row.append(&detail);
            }
            if n == cursor {
                row.add_css_class("cursor");
            }
            let click = gtk::GestureClick::new();
            let me = self.clone();
            click.connect_released(move |_, _, _, _| {
                me.cursor.set(n);
                me.accept();
            });
            row.add_controller(click);
            super::clickable(&row);
            self.root.append(&row);
        }
        if choices.len() > MAX_ROWS {
            self.root.append(&label(&format!("{} of {}", cursor + 1, choices.len()), &["muted", "completion"]));
        }
        self.root.set_visible(!choices.is_empty());
        // Rows swapped while it was hidden leave it at its old height.
        self.root.queue_resize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at_end(text: &str) -> Option<(Range<usize>, Trigger)> {
        trigger_at(text, text.chars().count())
    }

    fn file(range: Range<usize>, query: &str) -> Option<(Range<usize>, Trigger)> {
        Some((range, Trigger::File(query.into())))
    }

    #[test]
    fn a_mention_starts_a_word_and_ends_at_the_cursor() {
        assert_eq!(at_end("see @src/ma"), file(4..11, "src/ma"));
        assert_eq!(at_end("é @"), file(2..3, ""));
        assert_eq!(at_end("me@example.com"), None);
        assert_eq!(at_end("@done "), None);
        assert_eq!(trigger_at("@main rest", 3), file(0..3, "ma"));
    }

    #[test]
    fn a_quoted_mention_goes_on_over_spaces() {
        assert_eq!(at_end("see @\"my dir/no"), file(4..15, "my dir/no"));
        // The cursor sits before the closing quote after a directory is picked.
        assert_eq!(trigger_at("@\"my dir/\"", 9), file(0..10, "my dir/"));
        assert_eq!(at_end("@\"my notes.md\""), None);
        assert_eq!(at_end("say \"hi @"), file(8..9, ""));
    }

    #[test]
    fn a_command_starts_the_prompt() {
        assert_eq!(at_end("/rev"), Some((0..4, Trigger::Command("rev".into()))));
        assert_eq!(at_end("run /rev"), None);
        let argument = Trigger::Argument { command: "model".into(), typed: "op".into() };
        assert_eq!(at_end("/model op"), Some((7..9, argument)));
        assert_eq!(at_end("/review the @src/a"), file(12..18, "src/a"));
        assert_eq!(at_end("/review @a"), file(8..10, "a"));
        assert_eq!(at_end("/review the thing"), None);
    }

    #[test]
    fn files_end_the_word_and_directories_do_not() {
        assert_eq!(Choice::file("src/a.rs").insert, "@src/a.rs ");
        assert_eq!(Choice::file("src/").insert, "@src/");
        let spaced = Choice::file("my dir/");
        assert_eq!((spaced.insert.as_str(), spaced.back), ("@\"my dir/\"", 1));
    }
}
