//! Patterns for `/`, `*` and `:s`.

use std::ops::Range;

use regex::{Regex, RegexBuilder};

use super::buffer::Buffer;

/// Rust's regex syntax, with smartcase. What doesn't parse is taken literally,
/// so that searching for `foo(` works.
pub fn compile(pattern: &str, ignore_case: Option<bool>) -> Regex {
    let ignore = ignore_case.unwrap_or_else(|| !has_uppercase(pattern));
    let build = |p: &str| RegexBuilder::new(p).case_insensitive(ignore).multi_line(true).build();
    build(pattern).or_else(|_| build(&regex::escape(pattern))).expect("an escaped pattern is valid")
}

/// `\S` and the like are not capitals.
fn has_uppercase(pattern: &str) -> bool {
    let mut escaped = false;
    pattern.chars().any(|c| {
        let counts = !escaped && c.is_uppercase();
        escaped = c == '\\' && !escaped;
        counts
    })
}

pub fn whole_word(word: &str) -> String {
    format!(r"\b{}\b", regex::escape(word))
}

/// Every match, as positions. Empty ones can't be seen or jumped to.
pub fn matches(b: &Buffer, regex: &Regex) -> Vec<Range<usize>> {
    let text = b.text();
    let hits = regex.find_iter(&text).filter(|m| !m.is_empty());
    hits.map(|m| b.position_of_byte(m.start())..b.position_of_byte(m.end())).collect()
}

/// The `count`th match from `from`, wrapping around the ends.
pub fn nth_from(matches: &[Range<usize>], from: usize, forward: bool, count: usize) -> Option<usize> {
    if matches.is_empty() {
        return None;
    }
    let n = matches.len();
    let index = if forward {
        (matches.partition_point(|m| m.start <= from) + count - 1) % n
    } else {
        let before = matches.partition_point(|m| m.start < from);
        (before + n * count - count) % n
    };
    Some(matches[index].start)
}
