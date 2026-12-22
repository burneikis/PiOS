//! Where keys move to, and what text objects cover. Nothing here changes text.

use std::ops::Range;

use super::buffer::Buffer;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Blank,
    Word,
    Other,
}

/// `big` words are anything between blanks, as in `W`.
fn class(b: &Buffer, pos: usize, big: bool) -> Class {
    match b.char_at(pos) {
        None => Class::Blank,
        Some(c) if c.is_whitespace() => Class::Blank,
        Some(c) if big || c.is_alphanumeric() || c == '_' => Class::Word,
        Some(_) => Class::Other,
    }
}

fn is_empty_line(b: &Buffer, pos: usize) -> bool {
    let line = b.line_of(pos);
    b.line_start(line) == pos && b.line_end(line) == pos
}

pub fn next_word(b: &Buffer, from: usize, big: bool) -> usize {
    let start = class(b, from, big);
    let mut p = from;
    if start != Class::Blank {
        while p < b.len() && class(b, p, big) == start {
            p += 1;
        }
    }
    while p < b.len() && class(b, p, big) == Class::Blank && !(p > from && is_empty_line(b, p)) {
        p += 1;
    }
    p
}

pub fn word_end(b: &Buffer, from: usize, big: bool) -> usize {
    let mut p = from + 1;
    while p < b.len() && class(b, p, big) == Class::Blank {
        p += 1;
    }
    while p + 1 < b.len() && class(b, p + 1, big) == class(b, p, big) {
        p += 1;
    }
    p.min(b.len())
}

pub fn prev_word(b: &Buffer, from: usize, big: bool) -> usize {
    let mut p = from.saturating_sub(1);
    while p > 0 && class(b, p, big) == Class::Blank && !is_empty_line(b, p) {
        p -= 1;
    }
    while p > 0 && class(b, p, big) != Class::Blank && class(b, p - 1, big) == class(b, p, big) {
        p -= 1;
    }
    p
}

pub fn prev_word_end(b: &Buffer, from: usize, big: bool) -> usize {
    let start = class(b, from, big);
    let mut p = from;
    while p > 0 && start != Class::Blank && class(b, p, big) == start {
        p -= 1;
    }
    while p > 0 && class(b, p, big) == Class::Blank && !(p < from && is_empty_line(b, p)) {
        p -= 1;
    }
    p
}

/// The next empty line, past any the cursor is already on.
pub fn next_paragraph(b: &Buffer, from: usize) -> usize {
    let mut line = b.line_of(from);
    while line < b.last_line() && b.line_len(line) == 0 {
        line += 1;
    }
    while line < b.last_line() && b.line_len(line) > 0 {
        line += 1;
    }
    if b.line_len(line) == 0 { b.line_start(line) } else { b.line_end(line) }
}

pub fn prev_paragraph(b: &Buffer, from: usize) -> usize {
    let mut line = b.line_of(from);
    while line > 0 && b.line_len(line) == 0 {
        line -= 1;
    }
    while line > 0 && b.line_len(line) > 0 {
        line -= 1;
    }
    b.line_start(line)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Find {
    pub target: char,
    pub forward: bool,
    /// `t` and `T` stop next to it.
    pub till: bool,
}

/// `again` is a repeat by `;`, which must get past the place `t` stopped at.
pub fn find(b: &Buffer, from: usize, find: Find, count: usize, again: bool) -> Option<usize> {
    let line = b.line_of(from);
    let skip = usize::from(find.till && again);
    let hit = |p: &usize| b.char_at(*p) == Some(find.target);
    if find.forward {
        let at = (from + 1 + skip..b.line_end(line)).filter(hit).nth(count - 1)?;
        Some(if find.till { at - 1 } else { at })
    } else {
        let at = (b.line_start(line)..from.saturating_sub(skip)).rev().filter(hit).nth(count - 1)?;
        Some(if find.till { at + 1 } else { at })
    }
}

const BRACKETS: [(char, char); 3] = [('(', ')'), ('{', '}'), ('[', ']')];

/// `%`: the partner of the first bracket at or after the cursor on its line.
pub fn matching_bracket(b: &Buffer, from: usize) -> Option<usize> {
    let end = b.line_end(b.line_of(from));
    (from..end).find_map(|p| {
        let c = b.char_at(p)?;
        let (open, close) = *BRACKETS.iter().find(|(open, close)| c == *open || c == *close)?;
        Some(if c == open { closing(b, p + 1, open, close) } else { opening(b, p, open, close) })
    })?
}

fn closing(b: &Buffer, from: usize, open: char, close: char) -> Option<usize> {
    let mut depth = 0;
    (from..b.len()).find(|p| {
        match b.char_at(*p) {
            Some(c) if c == close && depth == 0 => return true,
            Some(c) if c == close => depth -= 1,
            Some(c) if c == open => depth += 1,
            _ => {}
        }
        false
    })
}

fn opening(b: &Buffer, before: usize, open: char, close: char) -> Option<usize> {
    let mut depth = 0;
    (0..before).rev().find(|p| {
        match b.char_at(*p) {
            Some(c) if c == open && depth == 0 => return true,
            Some(c) if c == open => depth -= 1,
            Some(c) if c == close => depth += 1,
            _ => {}
        }
        false
    })
}

// ---- text objects ----

/// What an operator or a selection covers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Span {
    Chars(Range<usize>),
    /// Whole lines, both included.
    Lines(usize, usize),
    /// Lines and columns, both included; short lines have less or nothing in it.
    Block { lines: (usize, usize), columns: (usize, usize) },
}

/// The object named by the key after `i` or `a`.
pub fn text_object(b: &Buffer, at: usize, key: char, around: bool) -> Option<Span> {
    match key {
        'w' => Some(word_object(b, at, false, around)),
        'W' => Some(word_object(b, at, true, around)),
        'p' => Some(paragraph_object(b, at, around)),
        '"' | '\'' | '`' => quote_object(b, at, key, around),
        '(' | ')' | 'b' => bracket_object(b, at, '(', ')', around),
        '{' | '}' | 'B' => bracket_object(b, at, '{', '}', around),
        '[' | ']' => bracket_object(b, at, '[', ']', around),
        '<' | '>' => bracket_object(b, at, '<', '>', around),
        _ => None,
    }
}

fn word_object(b: &Buffer, at: usize, big: bool, around: bool) -> Span {
    let line = b.line_of(at);
    let (first, last) = (b.line_start(line), b.line_end(line));
    let run_end = |from: usize| (from..last).find(|p| class(b, *p, big) != class(b, from, big)).unwrap_or(last);
    let kind = class(b, at, big);
    let mut start = (first..at).rev().take_while(|p| class(b, *p, big) == kind).last().unwrap_or(at);
    let mut end = run_end(at);
    if around && end < last {
        let next_is_blank = class(b, end, big) == Class::Blank;
        if next_is_blank || kind == Class::Blank {
            return Span::Chars(start..run_end(end));
        }
    }
    if around && kind != Class::Blank {
        start = blanks_before(b, first, start);
    }
    end = end.max(start);
    Span::Chars(start..end)
}

/// With no blanks after an object, `a` takes those before it, but not a line's indent.
fn blanks_before(b: &Buffer, line_start: usize, start: usize) -> usize {
    let blanks = (line_start..start).rev().take_while(|p| class(b, *p, false) == Class::Blank).last();
    blanks.filter(|p| *p > line_start).unwrap_or(start)
}

fn paragraph_object(b: &Buffer, at: usize, around: bool) -> Span {
    let line = b.line_of(at);
    let blank = b.is_blank(line);
    let run_end = |from: usize, blank: bool| (from..=b.last_line()).take_while(|l| b.is_blank(*l) == blank).last();
    let run_start = |from: usize, blank: bool| (0..=from).rev().take_while(|l| b.is_blank(*l) == blank).last();
    let (mut start, mut end) = (run_start(line, blank).unwrap_or(line), run_end(line, blank).unwrap_or(line));
    if around {
        if let Some(further) = run_end(end + 1, !blank) {
            end = further;
        } else if let Some(earlier) = start.checked_sub(1).and_then(|l| run_start(l, !blank)) {
            start = earlier;
        }
    }
    Span::Lines(start, end)
}

fn quote_object(b: &Buffer, at: usize, quote: char, around: bool) -> Option<Span> {
    let line = b.line_of(at);
    let mut quotes = Vec::new();
    let mut p = b.line_start(line);
    while p < b.line_end(line) {
        match b.char_at(p) {
            Some('\\') => p += 1,
            Some(c) if c == quote => quotes.push(p),
            _ => {}
        }
        p += 1;
    }
    let (open, close) = quotes.chunks_exact(2).map(|pair| (pair[0], pair[1])).find(|(_, close)| *close >= at)?;
    if !around {
        return Some(Span::Chars(open + 1..close));
    }
    let after = (close + 1..b.line_end(line)).take_while(|p| class(b, *p, false) == Class::Blank).count();
    let start = if after > 0 { open } else { blanks_before(b, b.line_start(line), open) };
    Some(Span::Chars(start..close + 1 + after))
}

fn bracket_object(b: &Buffer, at: usize, open: char, close: char, around: bool) -> Option<Span> {
    let ahead = || (at..b.line_end(b.line_of(at))).find(|p| b.char_at(*p) == Some(open));
    let enclosing = if b.char_at(at) == Some(open) { Some(at) } else { opening(b, at, open, close) };
    let start = enclosing.or_else(ahead)?;
    let end = closing(b, start + 1, open, close)?;
    if around {
        return Some(Span::Chars(start..end + 1));
    }
    let (first, last) = (b.line_of(start), b.line_of(end));
    let opens_a_line = start + 1 == b.line_end(first);
    let ends_a_line = b.first_non_blank(last) == end;
    // A block over several lines is its lines, so the brackets stay where they are.
    if opens_a_line && ends_a_line && last > first + 1 {
        return Some(Span::Lines(first + 1, last - 1));
    }
    Some(Span::Chars(start + 1..end))
}
