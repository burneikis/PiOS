//! Commands of Normal and the Visual modes: counts, operators and motions.

use crate::keymap::Key;

use super::insert::{typed, Insertion};
use super::motion::{self, Find, Span};
use super::operator::{swap_case, Operator};
use super::prompt::PromptKind;
use super::{search, Editor, Effect, Mode, Scroll, Wait, MAX_JUMPS, SCROLL_OFF};

/// In the order they are handed out: easiest keys first.
const LABELS: &str = "asdfghjklqwertyuiopzxcvbnm";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Exclusive,
    Inclusive,
    Linewise,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Target {
    pub pos: usize,
    pub kind: Kind,
    /// Far enough for `Ctrl-o` to come back from.
    pub jump: bool,
}

/// A key that isn't a motion, or a motion that has nowhere to go.
enum Moved {
    To(Target),
    Nowhere,
    NotAMotion,
}

impl Editor {
    pub(super) fn command_key(&mut self, key: &Key) {
        match std::mem::take(&mut self.wait) {
            Wait::Nothing => self.fresh_key(key),
            // The rest of these take one key, and Escape is never it.
            _ if key.name == "Escape" => self.cancel_pending(),
            Wait::G => self.g_key(key),
            Wait::Z => self.z_key(key),
            Wait::Find { forward, till } => self.find_key(key, forward, till),
            Wait::Replace => self.replace_key(key),
            Wait::Object { around } => self.object_key(key, around),
            Wait::Register => self.register_name = typed(key),
            Wait::Label(pattern) => self.label_key(key, pattern),
        }
    }

    fn fresh_key(&mut self, key: &Key) {
        if key.name == "Escape" {
            return self.escape();
        }
        if key.ctrl {
            return self.ctrl_key(&key.name);
        }
        if key.alt {
            return self.alt_key(&key.name);
        }
        if let Some(digit) = typed(key).and_then(|c| c.to_digit(10)).filter(|d| *d > 0 || self.count.is_some()) {
            self.count = Some((self.count.unwrap_or(0) * 10 + digit as usize).min(100_000));
            return;
        }
        if self.operator.is_some() && self.operator_key(&key.name) {
            return;
        }
        let is_vertical = matches!(key.name.as_str(), "j" | "k" | "Down" | "Up");
        if is_vertical {
            self.want_this_column();
        }
        let wanted = self.wanted_column;
        let only_moving = self.operator.is_none();
        match self.motion(&key.name) {
            Moved::To(target) => {
                self.go(target);
                self.wanted_column = match key.name.as_str() {
                    "$" | "End" if only_moving => Some(usize::MAX),
                    _ => wanted.filter(|_| is_vertical),
                };
            }
            Moved::Nowhere => self.cancel_pending(),
            Moved::NotAMotion if self.operator.is_some() => self.cancel_pending(),
            Moved::NotAMotion if self.mode.is_visual() => self.visual_command(&key.name),
            Moved::NotAMotion => self.normal_command(&key.name),
        }
    }

    fn escape(&mut self) {
        let was_idle = self.at_command_start() && self.mode == Mode::Normal;
        self.cancel_pending();
        self.leave_visual();
        if was_idle {
            self.highlight = false;
        }
    }

    /// The count typed before the operator times the one after it.
    fn take_count(&mut self) -> Option<usize> {
        let count = self.count.take();
        match self.operator {
            Some((_, before)) if before > 1 => Some(before * count.unwrap_or(1)),
            _ => count,
        }
    }

    // ---- motions ----

    fn motion(&mut self, name: &str) -> Moved {
        // These need another key first, and find their count still there.
        match name {
            "f" | "F" => return self.wait_for(Wait::Find { forward: name == "f", till: false }),
            "t" | "T" => return self.wait_for(Wait::Find { forward: name == "t", till: true }),
            "s" => return self.wait_for(Wait::Label(String::new())),
            "g" => return self.wait_for(Wait::G),
            "n" | "N" => {
                self.search_again(name == "n");
                return self.done_here();
            }
            "*" | "#" => {
                self.search_word_under_cursor(name == "*");
                return self.done_here();
            }
            "/" | "?" => {
                self.open_prompt(PromptKind::Search { forward: name == "/" });
                return self.done_here();
            }
            _ => {}
        }
        let given = self.count;
        let n = match self.operator {
            Some((_, before)) => before * given.unwrap_or(1),
            None => given.unwrap_or(1),
        };
        let b = &self.buffer;
        let at = self.cursor;
        let line = b.line_of(at);
        let repeat = |step: &dyn Fn(usize) -> usize| (0..n).fold(at, |p, _| step(p));
        use Kind::*;
        let (pos, kind) = match name {
            "h" | "Left" | "Backspace" => (at.saturating_sub(n).max(b.line_start(line)), Exclusive),
            "l" | "Right" => ((at + n).min(b.line_end(line)), Exclusive),
            "j" | "Down" if line < b.last_line() => (self.at_wanted_column((line + n).min(b.last_line())), Linewise),
            "k" | "Up" if line > 0 => (self.at_wanted_column(line.saturating_sub(n)), Linewise),
            "j" | "k" | "Down" | "Up" => return Moved::Nowhere,
            "Enter" | "+" if line == b.last_line() => return Moved::Nowhere,
            "Enter" | "+" => (b.first_non_blank((line + n).min(b.last_line())), Linewise),
            "_" => (b.first_non_blank((line + n - 1).min(b.last_line())), Linewise),
            "0" | "Home" => (b.line_start(line), Exclusive),
            "^" => (b.first_non_blank(line), Exclusive),
            "$" | "End" => {
                let line = (line + n - 1).min(b.last_line());
                let end = b.line_end(line);
                let on_newline = self.mode.is_visual() || end == b.line_start(line);
                (if on_newline { end } else { end - 1 }, Inclusive)
            }
            "w" | "W" => return Moved::To(self.word_target(n, name == "W")),
            "b" | "B" if at == 0 => return Moved::Nowhere,
            "b" | "B" => (repeat(&|p| motion::prev_word(b, p, name == "B")), Exclusive),
            "e" | "E" => (repeat(&|p| motion::word_end(b, p, name == "E")), Inclusive),
            "}" => (repeat(&|p| motion::next_paragraph(b, p)), Exclusive),
            "{" => (repeat(&|p| motion::prev_paragraph(b, p)), Exclusive),
            "G" => (b.first_non_blank(given.map_or(b.last_line(), |g| (g - 1).min(b.last_line()))), Linewise),
            "%" => match motion::matching_bracket(b, at) {
                Some(pos) => (pos, Inclusive),
                None => return Moved::Nowhere,
            },
            ";" | "," => match self.find_again(name == ";", n) {
                Some((pos, forward)) => (pos, if forward { Inclusive } else { Exclusive }),
                None => return Moved::Nowhere,
            },
            "H" | "M" | "L" => (b.first_non_blank(self.line_in_view(name, n)), Linewise),
            _ => return Moved::NotAMotion,
        };
        Moved::To(Target { pos, kind, jump: matches!(name, "G" | "%" | "{" | "}" | "H" | "M" | "L") })
    }

    /// The motion took care of itself; `NotAMotion` would run a command instead.
    fn done_here(&self) -> Moved {
        Moved::To(Target { pos: self.cursor, kind: Kind::Exclusive, jump: false })
    }

    fn wait_for(&mut self, wait: Wait) -> Moved {
        self.wait = wait;
        self.done_here()
    }

    /// Moves there, or runs the waiting operator on the way.
    pub(super) fn go(&mut self, target: Target) {
        // A key that only asked for more, or already did its own moving.
        let still_going = self.wait != Wait::Nothing || self.prompt.is_some();
        if still_going {
            return;
        }
        if let Some((operator, _)) = self.operator {
            let span = self.span_to(target);
            let span = if operator == Operator::Delete { self.whole_lines_if_blank_around(span) } else { span };
            if operator != Operator::Change && span == Span::Chars(self.cursor..self.cursor) {
                return self.cancel_pending();
            }
            self.operator = None;
            self.count = None;
            return self.operate(operator, span);
        }
        if target.jump {
            self.remember_jump();
        }
        self.count = None;
        self.cursor = target.pos;
    }

    fn span_to(&self, target: Target) -> Span {
        let b = &self.buffer;
        let (start, end) = (self.cursor.min(target.pos), self.cursor.max(target.pos));
        match target.kind {
            Kind::Linewise => Span::Lines(b.line_of(start), b.line_of(end)),
            Kind::Inclusive if end == b.line_end(b.line_of(end)) => Span::Chars(start..end),
            Kind::Inclusive => Span::Chars(start..end + 1),
            Kind::Exclusive => {
                let (first, last) = (b.line_of(start), b.line_of(end));
                // Up to the start of a line means up to the end of the one before.
                if first == last || end != b.line_start(last) {
                    return Span::Chars(start..end);
                }
                if start <= b.first_non_blank(first) {
                    return Span::Lines(first, last - 1);
                }
                Span::Chars(start..b.line_end(last - 1))
            }
        }
    }

    /// A delete over several lines that leaves nothing of them takes the lines.
    fn whole_lines_if_blank_around(&self, span: Span) -> Span {
        let Span::Chars(range) = &span else { return span };
        let b = &self.buffer;
        let (first, last) = (b.line_of(range.start), b.line_of(range.end));
        let rest_is_blank = b.slice(range.end..b.line_end(last)).trim().is_empty();
        if first < last && range.start <= b.first_non_blank(first) && rest_is_blank {
            return Span::Lines(first, last);
        }
        span
    }

    /// From here on, vertical moves aim for the column the cursor is in now.
    pub(super) fn want_this_column(&mut self) {
        let column = self.buffer.column(self.cursor);
        self.wanted_column.get_or_insert(column);
    }

    pub(super) fn at_wanted_column(&self, line: usize) -> usize {
        let column = self.wanted_column.unwrap_or_else(|| self.buffer.column(self.cursor));
        self.buffer.line_start(line) + column.min(self.buffer.line_len(line))
    }

    /// `w`, which stops short for an operator: `dw` stays on its line and
    /// `cw` leaves the blanks after the word.
    fn word_target(&self, count: usize, big: bool) -> Target {
        let b = &self.buffer;
        let exclusive = |pos| Target { pos, kind: Kind::Exclusive, jump: false };
        let on_word = b.char_at(self.cursor).is_some_and(|c| !c.is_whitespace());
        if on_word && matches!(self.operator, Some((Operator::Change, _))) {
            let word = motion::text_object(b, self.cursor, if big { 'W' } else { 'w' }, false);
            let Some(Span::Chars(word)) = word else { return exclusive(self.cursor) };
            let end = (1..count).fold(word.end - 1, |p, _| motion::word_end(b, p, big));
            return Target { pos: end, kind: Kind::Inclusive, jump: false };
        }
        let before_last = (1..count).fold(self.cursor, |p, _| motion::next_word(b, p, big));
        let pos = motion::next_word(b, before_last, big);
        let line = b.line_of(before_last);
        if self.operator.is_some() && b.line_of(pos) > line {
            let from_empty_line = b.line_len(line) == 0;
            return exclusive(if from_empty_line { b.line_start(line + 1) } else { b.line_end(line) });
        }
        exclusive(pos)
    }

    fn find_key(&mut self, key: &Key, forward: bool, till: bool) {
        let Some(target) = typed(key) else { return self.cancel_pending() };
        let find = Find { target, forward, till };
        self.last_find = Some(find);
        let count = self.take_count().unwrap_or(1);
        match motion::find(&self.buffer, self.cursor, find, count, false) {
            Some(pos) => {
                let kind = if forward { Kind::Inclusive } else { Kind::Exclusive };
                self.go(Target { pos, kind, jump: false });
            }
            None => self.cancel_pending(),
        }
    }

    fn find_again(&self, same_way: bool, count: usize) -> Option<(usize, bool)> {
        let last = self.last_find?;
        let find = Find { forward: last.forward == same_way, ..last };
        motion::find(&self.buffer, self.cursor, find, count, true).map(|pos| (pos, find.forward))
    }

    fn line_in_view(&self, name: &str, count: usize) -> usize {
        let (first, lines) = self.view;
        let last = (first + lines - 1).min(self.buffer.last_line());
        let edge = |at_file_edge: bool| if at_file_edge { count - 1 } else { (count - 1).max(SCROLL_OFF) };
        match name {
            "H" => (first + edge(first == 0)).min(last),
            "L" => last.saturating_sub(edge(last == self.buffer.last_line())).max(first),
            _ => (first + last) / 2,
        }
    }

    fn search_word_under_cursor(&mut self, forward: bool) {
        let word = if self.mode == Mode::Visual {
            let Span::Chars(range) = self.selected_span() else { return };
            let text = self.buffer.slice(range.clone());
            self.leave_visual();
            self.cursor = range.start;
            regex::escape(&text)
        } else {
            let b = &self.buffer;
            let end = b.line_end(b.line_of(self.cursor));
            let solid = (self.cursor..end).find(|p| b.char_at(*p).is_some_and(|c| c.is_alphanumeric() || c == '_'));
            let at = solid.unwrap_or(self.cursor);
            let Some(Span::Chars(range)) = motion::text_object(b, at, 'w', false) else { return };
            let text = self.buffer.slice(range.clone());
            if text.trim().is_empty() {
                return self.cancel_pending();
            }
            self.cursor = range.start;
            let is_word = text.chars().all(|c| c.is_alphanumeric() || c == '_');
            if is_word { search::whole_word(&text) } else { regex::escape(&text) }
        };
        self.set_search(&format!("(?i){word}"), forward);
        self.search_again(true);
    }

    // ---- jumps ----

    fn remember_jump(&mut self) {
        self.jumps.truncate(self.jump_at);
        if self.jumps.last() != Some(&self.cursor) {
            self.jumps.push(self.cursor);
        }
        if self.jumps.len() > MAX_JUMPS {
            self.jumps.remove(0);
        }
        self.jump_at = self.jumps.len();
    }

    fn travel_jumps(&mut self, back: bool) {
        if back && self.jump_at == self.jumps.len() {
            self.remember_jump();
            self.jump_at = self.jumps.len() - 1;
        }
        let next = if back { self.jump_at.checked_sub(1) } else { Some(self.jump_at + 1) };
        if let Some((at, pos)) = next.and_then(|at| Some((at, *self.jumps.get(at)?))) {
            self.jump_at = at;
            self.cursor = pos.min(self.buffer.len());
            self.wanted_column = None;
        }
    }

    // ---- labels ----

    fn label_key(&mut self, key: &Key, mut pattern: String) {
        let (places, labels) = self.label_targets(&pattern);
        let Some(c) = typed(key) else {
            return match key.name.as_str() {
                "Enter" if !places.is_empty() => self.go_to_label(places[0]),
                "Backspace" if !pattern.is_empty() => {
                    pattern.pop();
                    self.wait = Wait::Label(pattern);
                }
                _ => self.cancel_pending(),
            };
        };
        if let Some((pos, _)) = labels.iter().find(|(_, label)| *label == c) {
            return self.go_to_label(*pos);
        }
        pattern.push(c);
        if self.label_targets(&pattern).0.is_empty() {
            return self.cancel_pending();
        }
        self.wait = Wait::Label(pattern);
    }

    fn go_to_label(&mut self, pos: usize) {
        self.count = None;
        self.go(Target { pos, kind: Kind::Exclusive, jump: true });
    }

    /// Matches in view, nearest first, and labels for them that can't be
    /// mistaken for more of the text being typed.
    pub(super) fn label_targets(&self, pattern: &str) -> (Vec<usize>, Vec<(usize, char)>) {
        if pattern.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let b = &self.buffer;
        let last_line = (self.view.0 + self.view.1 - 1).min(b.last_line());
        let (from, to) = (b.line_start(self.view.0), b.line_end(last_line));
        let regex = search::compile(&regex::escape(pattern), Some(!pattern.chars().any(char::is_uppercase)));
        let text = b.slice(from..to);
        let mut found: Vec<(usize, usize)> = Vec::new();
        let (mut bytes, mut chars) = (0, from);
        for hit in regex.find_iter(&text) {
            chars += text[bytes..hit.start()].chars().count();
            bytes = hit.start();
            found.push((chars, chars + hit.as_str().chars().count()));
        }
        found.sort_by_key(|(start, _)| start.abs_diff(self.cursor));
        let could_follow: Vec<char> =
            found.iter().filter_map(|(_, end)| b.char_at(*end)).flat_map(char::to_lowercase).collect();
        let free = LABELS.chars().filter(|l| !could_follow.contains(l));
        let places: Vec<usize> = found.into_iter().map(|(start, _)| start).collect();
        let labels = places.iter().copied().zip(free).collect();
        (places, labels)
    }

    // ---- operators ----

    /// Keys that mean something else once an operator is waiting.
    fn operator_key(&mut self, name: &str) -> bool {
        let Some((operator, _)) = self.operator else { return false };
        if name == "i" || name == "a" {
            self.wait = Wait::Object { around: name == "a" };
            return true;
        }
        // Doubled, it takes whole lines: `dd`, `>>`, `gUU`.
        let doubled = match operator {
            Operator::Delete => "d",
            Operator::Change => "c",
            Operator::Yank => "y",
            Operator::Indent => ">",
            Operator::Outdent => "<",
            Operator::Uppercase => "U",
            Operator::Lowercase => "u",
            Operator::SwapCase => "~",
        };
        if name != doubled {
            return false;
        }
        let count = self.take_count().unwrap_or(1);
        self.operator = None;
        self.operate_on_lines(operator, count);
        if matches!(operator, Operator::Uppercase | Operator::Lowercase | Operator::SwapCase) {
            self.cursor = self.cursor.min(self.buffer.first_non_blank(self.buffer.line_of(self.cursor)));
        }
        true
    }

    fn operate_on_lines(&mut self, operator: Operator, count: usize) {
        let first = self.buffer.line_of(self.cursor);
        self.operate(operator, Span::Lines(first, (first + count - 1).min(self.buffer.last_line())));
    }

    fn begin_operator(&mut self, operator: Operator) {
        if self.mode.is_visual() {
            return self.operate_on_selection(operator);
        }
        self.operator = Some((operator, self.count.take().unwrap_or(1)));
    }

    fn operate_on_selection(&mut self, operator: Operator) {
        let count = self.count.take().unwrap_or(1);
        let span = self.selected_span();
        let shifts = matches!(operator, Operator::Indent | Operator::Outdent);
        if shifts {
            let lines = self.selected_lines();
            for _ in 0..count {
                self.operate(operator, span.clone());
            }
            // Kept, so that it can be shifted again.
            self.mode = Mode::VisualLine;
            self.anchor = self.buffer.line_start(lines.0);
            self.cursor = self.buffer.line_start(lines.1);
            return;
        }
        self.leave_visual();
        self.operate(operator, span);
    }

    fn object_key(&mut self, key: &Key, around: bool) {
        self.take_count();
        let object = typed(key).and_then(|c| motion::text_object(&self.buffer, self.cursor, c, around));
        let Some(span) = object else { return self.cancel_pending() };
        match self.operator.take() {
            Some((operator, _)) => self.operate(operator, span),
            None => self.select(&span),
        }
    }

    // ---- g, z, Ctrl, Alt ----

    fn g_key(&mut self, key: &Key) {
        let b = &self.buffer;
        let n = self.count.unwrap_or(1);
        let target = match key.name.as_str() {
            "g" => Target { pos: b.first_non_blank((n - 1).min(b.last_line())), kind: Kind::Linewise, jump: true },
            "e" | "E" if self.cursor == 0 => return self.cancel_pending(),
            "e" | "E" => {
                let pos = (0..n).fold(self.cursor, |p, _| motion::prev_word_end(b, p, key.name == "E"));
                Target { pos, kind: Kind::Inclusive, jump: false }
            }
            "_" => {
                let line = b.line_of(self.cursor);
                let text = b.line_text(line);
                let pos = b.line_start(line) + text.trim_end().chars().count().saturating_sub(1);
                Target { pos, kind: Kind::Inclusive, jump: false }
            }
            "v" => return self.select_again(),
            "u" => return self.begin_operator(Operator::Lowercase),
            "U" => return self.begin_operator(Operator::Uppercase),
            "~" => return self.begin_operator(Operator::SwapCase),
            _ => return self.cancel_pending(),
        };
        self.go(target);
    }

    fn z_key(&mut self, key: &Key) {
        self.count = None;
        let scroll = match key.name.as_str() {
            "z" | "." => Scroll::CursorToCentre,
            "t" => Scroll::CursorToTop,
            "b" => Scroll::CursorToBottom,
            _ => return,
        };
        self.effects.push(Effect::Scroll(scroll));
    }

    fn ctrl_key(&mut self, name: &str) {
        let (_, lines) = self.view;
        let count = self.count.take();
        match name {
            "d" => self.half_page(true),
            "u" => self.half_page(false),
            "f" | "b" => {
                let page = lines.saturating_sub(2).max(1);
                self.move_lines_and_centre(name == "f", page * count.unwrap_or(1));
            }
            "e" => self.effects.push(Effect::Scroll(Scroll::Lines(count.unwrap_or(1) as isize))),
            "y" => self.effects.push(Effect::Scroll(Scroll::Lines(-(count.unwrap_or(1) as isize)))),
            "r" => {
                for _ in 0..count.unwrap_or(1) {
                    match self.buffer.redo() {
                        Some(at) => self.cursor = at,
                        None => return self.say("Nothing to redo"),
                    }
                }
            }
            "o" => self.travel_jumps(true),
            "i" => self.travel_jumps(false),
            "v" => self.toggle_visual(Mode::VisualBlock),
            "c" | "[" => self.escape(),
            _ => self.cancel_pending(),
        }
    }

    fn half_page(&mut self, down: bool) {
        self.move_lines_and_centre(down, (self.view.1 / 2).max(1));
    }

    fn move_lines_and_centre(&mut self, down: bool, lines: usize) {
        self.operator = None;
        self.want_this_column();
        let line = self.buffer.line_of(self.cursor);
        let to = if down { (line + lines).min(self.buffer.last_line()) } else { line.saturating_sub(lines) };
        self.cursor = self.at_wanted_column(to);
        self.effects.push(Effect::Scroll(Scroll::CursorToCentre));
    }

    pub(super) fn alt_key(&mut self, name: &str) {
        match name {
            "j" => self.carry_lines(true),
            "k" => self.carry_lines(false),
            _ => self.cancel_pending(),
        }
    }

    /// Moves the line, or the selected ones, past its neighbour.
    fn carry_lines(&mut self, down: bool) {
        self.is_change = true;
        self.count = None;
        let (first, last) = if self.mode.is_visual() {
            self.selected_lines()
        } else {
            let line = self.buffer.line_of(self.cursor);
            (line, line)
        };
        if (down && last == self.buffer.last_line()) || (!down && first == 0) {
            return;
        }
        let b = &self.buffer;
        let range = b.line_start(if down { first } else { first - 1 })..b.line_end(if down { last + 1 } else { last });
        let carried = b.slice(b.line_start(first)..b.line_end(last));
        let passed = b.line_text(if down { last + 1 } else { first - 1 });
        let swapped = if down { format!("{passed}\n{carried}") } else { format!("{carried}\n{passed}") };
        self.buffer.replace(range, &swapped);
        let shift = passed.chars().count() + 1;
        let moved = |pos: usize| if down { pos + shift } else { pos - shift };
        self.cursor = moved(self.cursor);
        self.anchor = moved(self.anchor.max(shift * usize::from(!down)));
    }

    // ---- commands ----

    /// Commands that mean the same with and without a selection.
    fn shared_command(&mut self, name: &str) -> bool {
        match name {
            "d" => self.begin_operator(Operator::Delete),
            "c" => self.begin_operator(Operator::Change),
            "y" => self.begin_operator(Operator::Yank),
            ">" => self.begin_operator(Operator::Indent),
            "<" => self.begin_operator(Operator::Outdent),
            "v" => self.toggle_visual(Mode::Visual),
            "V" => self.toggle_visual(Mode::VisualLine),
            "z" => self.wait = Wait::Z,
            "r" => self.wait = Wait::Replace,
            "\"" => self.wait = Wait::Register,
            ":" => self.open_prompt(PromptKind::Command),
            _ => return false,
        }
        true
    }

    fn visual_command(&mut self, name: &str) {
        if self.shared_command(name) {
            return;
        }
        match name {
            "i" | "a" => self.wait = Wait::Object { around: name == "a" },
            "I" | "A" => self.insert_beside_selection(name == "A"),
            "x" | "Delete" => self.operate_on_selection(Operator::Delete),
            "u" => self.operate_on_selection(Operator::Lowercase),
            "U" => self.operate_on_selection(Operator::Uppercase),
            "~" => self.operate_on_selection(Operator::SwapCase),
            "o" => std::mem::swap(&mut self.anchor, &mut self.cursor),
            "J" => {
                let (first, last) = self.selected_lines();
                self.leave_visual();
                self.cursor = self.buffer.line_start(first);
                self.join_lines((last - first).max(1));
            }
            "p" | "P" => {
                let span = self.selected_span();
                let count = self.count.take().unwrap_or(1);
                self.leave_visual();
                self.put_over(span, count);
            }
            "D" | "X" | "C" | "S" | "R" | "Y" => {
                let (first, last) = self.selected_lines();
                self.leave_visual();
                let operator = match name {
                    "D" | "X" => Operator::Delete,
                    "Y" => Operator::Yank,
                    _ => Operator::Change,
                };
                self.operate(operator, Span::Lines(first, last));
            }
            _ => self.cancel_pending(),
        }
    }

    fn normal_command(&mut self, name: &str) {
        if self.shared_command(name) {
            return;
        }
        let given = self.count.take();
        let n = given.unwrap_or(1);
        let line = self.buffer.line_of(self.cursor);
        let (start, end) = (self.buffer.line_start(line), self.buffer.line_end(line));
        let insert_at = |editor: &mut Editor, pos: usize| {
            editor.cursor = pos;
            editor.enter_insert(Insertion::at(pos).times(n));
        };
        let to_line_end = || Span::Chars(self.cursor..end);
        match name {
            "i" => insert_at(self, self.cursor),
            "a" => insert_at(self, (self.cursor + 1).min(end)),
            "I" => insert_at(self, self.buffer.first_non_blank(line)),
            "A" => insert_at(self, end),
            "o" | "O" => self.open_line(line, name == "o"),
            "x" | "Delete" if self.cursor < end => {
                self.operate(Operator::Delete, Span::Chars(self.cursor..(self.cursor + n).min(end)))
            }
            "X" if self.cursor > start => {
                self.operate(Operator::Delete, Span::Chars(self.cursor.saturating_sub(n).max(start)..self.cursor))
            }
            "D" => self.operate(Operator::Delete, to_line_end()),
            "C" => self.operate(Operator::Change, to_line_end()),
            "Y" => {
                let cursor = self.cursor;
                self.operate(Operator::Yank, to_line_end());
                self.cursor = cursor;
            }
            "S" => self.operate_on_lines(Operator::Change, n),
            "p" | "P" => self.put_register(name == "P", n),
            "J" => self.join_lines(n.max(2) - 1),
            "~" if self.cursor < end => {
                let range = self.cursor..(self.cursor + n).min(end);
                let swapped: String = self.buffer.slice(range.clone()).chars().map(swap_case).collect();
                self.buffer.replace(range.clone(), &swapped);
                self.is_change = true;
                self.cursor = range.end;
            }
            "u" => {
                for _ in 0..n {
                    match self.buffer.undo() {
                        Some(cursor) => self.cursor = cursor,
                        None => return self.say("Nothing to undo"),
                    }
                }
            }
            "." => self.repeat_change(n),
            "Tab" => self.travel_jumps(false),
            "q" | "@" | "m" | "`" | "'" => self.say("No macros or marks here: use nvim in the terminal"),
            _ => self.cancel_pending(),
        }
    }

    fn open_line(&mut self, line: usize, below: bool) {
        let text = self.buffer.line_text(line);
        if below {
            let indent = self.indent_after(&text);
            self.cursor = self.buffer.line_end(line);
            self.type_text(&format!("\n{indent}"));
        } else {
            let indent = self.buffer.indent_of(line);
            let start = self.buffer.line_start(line);
            self.buffer.insert(start, &format!("{indent}\n"));
            self.cursor = start + indent.chars().count();
        }
        self.enter_insert(Insertion::at(self.cursor));
    }

    fn join_lines(&mut self, times: usize) {
        self.is_change = true;
        let line = self.buffer.line_of(self.cursor);
        for _ in 0..times {
            if line == self.buffer.last_line() {
                break;
            }
            let end = self.buffer.line_end(line);
            let next = self.buffer.first_non_blank(line + 1);
            let nothing_follows = next == self.buffer.line_end(line + 1) || self.buffer.char_at(next) == Some(')');
            let spaced = end > 0 && self.buffer.char_at(end - 1).is_some_and(char::is_whitespace);
            let gap = if nothing_follows || spaced || self.buffer.line_len(line) == 0 { "" } else { " " };
            self.buffer.replace(end..next, gap);
            self.cursor = end;
        }
    }

    fn replace_key(&mut self, key: &Key) {
        self.is_change = true;
        let count = self.count.take().unwrap_or(1);
        let with = if key.name == "Enter" { Some('\n') } else { typed(key) };
        let Some(with) = with else { return self.cancel_pending() };
        if self.mode.is_visual() {
            let span = self.selected_span();
            self.leave_visual();
            let ranges = self.ranges_of(&span);
            for range in ranges.iter().rev() {
                let kept = |c: char| if c == '\n' { c } else { with };
                let text: String = self.buffer.slice(range.clone()).chars().map(kept).collect();
                self.buffer.replace(range.clone(), &text);
            }
            self.cursor = ranges[0].start;
            return;
        }
        let end = self.buffer.line_end(self.buffer.line_of(self.cursor));
        if self.cursor + count > end {
            return;
        }
        if with == '\n' {
            let indent = self.buffer.indent_of(self.buffer.line_of(self.cursor));
            let blanks = |p: &usize| self.buffer.char_at(*p).is_some_and(|c| c == ' ' || c == '\t');
            let next = self.cursor + count + (self.cursor + count..end).take_while(blanks).count();
            let depth = if next == end { 0 } else { self.buffer.column(self.cursor) };
            let kept: String = indent.chars().take(depth).collect();
            self.buffer.replace(self.cursor..next, &format!("\n{kept}"));
            self.cursor += 1 + kept.chars().count();
            return;
        }
        self.buffer.replace(self.cursor..self.cursor + count, &with.to_string().repeat(count));
        self.cursor += count - 1;
    }
}
