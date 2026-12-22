//! Read-only code and diffs: coloured lines in one text view, scrolled by keys.

use std::cell::{Cell, RefCell};
use std::ops::Range;
use std::rc::Rc;

use gtk::glib;
use gtk4 as gtk;
use picode_core::theme::Theme;
use sourceview5::prelude::*;

use super::diff::{self, Line, LineKind, Token};
use super::marked_view::MarkedView;
use super::ui::rgba;
use crate::ui::scroll::SmoothScroll;

/// Later tags win, so code colours come after line colours, and changed words last.
struct DiffTags {
    add: gtk::TextTag,
    del: gtk::TextTag,
    file: gtk::TextTag,
    hunk: gtk::TextTag,
    meta: gtk::TextTag,
    tokens: Vec<(Token, &'static str, gtk::TextTag)>,
    /// The usual comment colour is too faint on a changed line's background.
    changed_comment: gtk::TextTag,
    added_words: gtk::TextTag,
    removed_words: gtk::TextTag,
    /// The line someone pointed at.
    pointed: gtk::TextTag,
}

impl DiffTags {
    fn new(table: &gtk::TextTagTable) -> DiffTags {
        let tag = || {
            let t = gtk::TextTag::new(None);
            table.add(&t);
            t
        };
        let tags = DiffTags {
            add: tag(),
            del: tag(),
            file: tag(),
            hunk: tag(),
            meta: tag(),
            tokens: [
                (Token::Keyword, "kw"),
                (Token::Type, "type"),
                (Token::Number, "num"),
                (Token::Comment, "comment"),
                (Token::String, "ok"),
                (Token::Function, "accent"),
            ]
            .map(|(token, colour)| (token, colour, tag()))
            .into(),
            changed_comment: tag(),
            added_words: tag(),
            removed_words: tag(),
            pointed: tag(),
        };
        tags.file.set_weight(700);
        tags
    }

    fn set_theme(&self, theme: &Theme) {
        let colour = |name: &str| theme.color(name).map(rgba);
        let stronger = |line: &str, towards: &str| Some(mix(colour(line)?, colour(towards)?, CHANGED_WORD_STRENGTH));
        self.add.set_paragraph_background_rgba(colour("add-bg").as_ref());
        self.del.set_paragraph_background_rgba(colour("del-bg").as_ref());
        self.added_words.set_background_rgba(stronger("add-bg", "ok").as_ref());
        self.removed_words.set_background_rgba(stronger("del-bg", "danger").as_ref());
        self.pointed.set_paragraph_background_rgba(colour("sel").as_ref());
        self.file.set_foreground_rgba(colour("text").as_ref());
        self.hunk.set_foreground_rgba(colour("accent").as_ref());
        self.meta.set_foreground_rgba(colour("muted").as_ref());
        self.changed_comment.set_foreground_rgba(colour("muted").as_ref());
        for (_, name, tag) in &self.tokens {
            tag.set_foreground_rgba(colour(name).as_ref());
        }
    }

    fn token(&self, token: Token, on: LineKind) -> &gtk::TextTag {
        if token == Token::Comment && on != LineKind::Ctx {
            return &self.changed_comment;
        }
        &self.tokens.iter().find(|(t, ..)| *t == token).expect("a tag for every token").2
    }

    fn line(&self, kind: LineKind) -> Option<&gtk::TextTag> {
        match kind {
            LineKind::Add => Some(&self.add),
            LineKind::Del => Some(&self.del),
            LineKind::File => Some(&self.file),
            LineKind::Hunk => Some(&self.hunk),
            LineKind::Meta => Some(&self.meta),
            LineKind::Ctx => None,
        }
    }
}

const CHANGED_WORD_STRENGTH: f32 = 0.3;
const POINTED_LINE_FROM_TOP: f64 = 0.3;
const SIDE_MARGIN: f64 = 64.0;
const SETTLED_FRAMES: u32 = 5;
const MAX_REVEAL_FRAMES: u32 = 120;

fn mix(a: gtk::gdk::RGBA, b: gtk::gdk::RGBA, t: f32) -> gtk::gdk::RGBA {
    let m = |x: f32, y: f32| x + (y - x) * t;
    gtk::gdk::RGBA::new(m(a.red(), b.red()), m(a.green(), b.green()), m(a.blue(), b.blue()), 1.0)
}

pub struct CodeView {
    pub scroller: gtk::ScrolledWindow,
    pub scroll: SmoothScroll,
    view: MarkedView,
    tags: DiffTags,
    hunks: RefCell<Vec<usize>>,
    /// Counts them, so that a new one ends the one before.
    reveals: Rc<Cell<u32>>,
}

impl CodeView {
    pub fn new() -> CodeView {
        let table = gtk::TextTagTable::new();
        let tags = DiffTags::new(&table);
        let buffer = sourceview5::Buffer::new(Some(&table));
        // Its own colours would hide the theme's.
        buffer.set_style_scheme(None);
        let view = MarkedView::new(&buffer);
        view.set_editable(false);
        view.set_cursor_visible(false);
        view.set_focusable(false);
        view.set_monospace(true);
        view.set_wrap_mode(gtk::WrapMode::None);
        view.set_left_margin(8);
        // Room to scroll to for a cursor at the end of the longest line.
        view.set_right_margin(SIDE_MARGIN as i32);
        view.set_top_margin(4);
        view.set_bottom_margin(4);
        view.add_css_class("git-diff-view");
        let scroller = gtk::ScrolledWindow::new();
        scroller.set_child(Some(&view));
        scroller.set_vexpand(true);
        scroller.set_focusable(false);
        CodeView { scroll: SmoothScroll::new(&scroller), scroller, view, tags, hunks: RefCell::default(), reveals: Rc::default() }
    }

    pub fn view(&self) -> &MarkedView {
        &self.view
    }

    pub fn line_height(&self) -> f64 {
        self.view.line_yrange(&self.view.buffer().start_iter()).1.max(12) as f64
    }

    pub fn show_line_numbers(&self, on: bool) {
        self.view.set_show_line_numbers(on);
    }

    pub fn set_theme(&self, theme: &Theme) {
        self.tags.set_theme(theme);
    }

    pub fn set_message(&self, text: &str) {
        self.set_lines(&[Line::new(LineKind::Meta, text)]);
    }

    pub fn set_lines(&self, lines: &[Line]) {
        *self.hunks.borrow_mut() = diff::hunk_lines(lines);
        let buf = self.view.buffer();
        buf.set_text(&lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n"));
        self.colour(lines, 0..lines.len());
    }

    /// The text is these lines already; `changed` ones get their colours anew.
    pub fn recolour(&self, lines: &[Line], changed: Range<usize>) {
        if changed.is_empty() {
            return;
        }
        let buf = self.view.buffer();
        let start = buf.iter_at_line(changed.start as i32).unwrap_or(buf.end_iter());
        let end = buf.iter_at_line(changed.end as i32).unwrap_or(buf.end_iter());
        for (_, _, tag) in &self.tags.tokens {
            buf.remove_tag(tag, &start, &end);
        }
        self.colour(lines, changed);
    }

    fn colour(&self, lines: &[Line], which: Range<usize>) {
        let buf = self.view.buffer();
        for (n, line) in lines.iter().enumerate().take(which.end).skip(which.start) {
            let tag = |tag: &gtk::TextTag, range: &Range<usize>| {
                let at = |byte: usize| buf.iter_at_line_index(n as i32, byte as i32);
                if let (Some(from), Some(to)) = (at(range.start), at(range.end)) {
                    buf.apply_tag(tag, &from, &to);
                }
            };
            if let Some(t) = self.tags.line(line.kind) {
                tag(t, &(0..line.text.len()));
            }
            for (range, token) in &line.tokens {
                tag(self.tags.token(*token, line.kind), range);
            }
            let words = if line.kind == LineKind::Add { &self.tags.added_words } else { &self.tags.removed_words };
            for range in &line.changed {
                tag(words, range);
            }
        }
    }

    /// Marks a line and brings it into view.
    pub fn point_at(&self, line: usize) {
        let buf = self.view.buffer();
        let Some(start) = buf.iter_at_line(line as i32) else { return };
        let mut end = start;
        end.forward_line();
        buf.remove_tag(&self.tags.pointed, &buf.start_iter(), &buf.end_iter());
        buf.apply_tag(&self.tags.pointed, &start, &end);
        self.reveal(line, POINTED_LINE_FROM_TOP);
    }

    /// Puts a line `from_top` of the way down the view. GTK measures new text
    /// over some frames, moving the line meanwhile, so this follows it there.
    pub fn reveal(&self, line: usize, from_top: f64) {
        self.scroll_until_still(move |view, adjustment| {
            let at = view.buffer().iter_at_line(line as i32)?;
            Some(view.line_yrange(&at).0 as f64 - adjustment.page_size() * from_top)
        });
    }

    /// Scrolls no more than it takes to have `margin` lines around a position.
    pub fn keep_in_view(&self, pos: usize, margin: usize) {
        let across = self.scroller.hadjustment();
        self.scroll_until_still(move |view, adjustment| {
            // Sideways too, as a line just typed in gets its width late as well.
            let x = view.iter_location(&view.buffer().iter_at_offset(pos as i32)).x() as f64;
            across.clamp_page(x - SIDE_MARGIN, x + SIDE_MARGIN);
            let (y, height) = view.line_yrange(&view.buffer().iter_at_offset(pos as i32));
            let (y, height, page) = (y as f64, height as f64, adjustment.page_size());
            let margin = (margin as f64 * height).min((page - height) / 2.0).max(0.0);
            Some(adjustment.value().max(y + height + margin - page).min(y - margin))
        });
    }

    fn scroll_until_still(&self, target: impl Fn(&MarkedView, &gtk::Adjustment) -> Option<f64> + 'static) {
        self.scroll.cancel();
        let (adjustment, scroll) = (self.scroller.vadjustment(), self.scroll.clone());
        let turn = self.reveals.get() + 1;
        self.reveals.set(turn);
        let reveals = self.reveals.clone();
        let (last, still, frames) = (Cell::new(-1.0), Cell::new(0), Cell::new(0));
        self.view.add_tick_callback(move |view, _| {
            if reveals.get() != turn || scroll.is_moving() {
                return glib::ControlFlow::Break;
            }
            let Some(y) = target(view, &adjustment) else { return glib::ControlFlow::Break };
            let target = y.clamp(0.0, (adjustment.upper() - adjustment.page_size()).max(0.0));
            adjustment.set_value(target);
            still.set(if target == last.replace(target) { still.get() + 1 } else { 0 });
            frames.set(frames.get() + 1);
            if still.get() >= SETTLED_FRAMES || frames.get() >= MAX_REVEAL_FRAMES {
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
    }

    pub fn selected_text(&self) -> Option<String> {
        let buf = self.view.buffer();
        buf.selection_bounds().map(|(from, to)| buf.text(&from, &to, false).to_string())
    }

    pub fn top_line(&self) -> usize {
        self.view.line_at_y(self.scroll.destination() as i32).0.line().max(0) as usize
    }

    pub fn jump_to_top(&self) {
        self.reveal(0, 0.0);
    }

    pub fn jump_hunk(&self, forward: bool) {
        let top = self.top_line();
        let hunk = {
            let hunks = self.hunks.borrow();
            if forward { diff::next_hunk(&hunks, top) } else { diff::prev_hunk(&hunks, top) }
        };
        if let Some(at) = hunk.and_then(|line| self.view.buffer().iter_at_line(line as i32)) {
            self.scroll.to(self.view.line_yrange(&at).0 as f64);
        }
    }

    pub fn scroll_lines(&self, lines: f64) {
        self.scroll.by(lines * self.line_height());
    }
}
