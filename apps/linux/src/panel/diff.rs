//! A unified diff made readable, in the way of delta: git's headers reduced to
//! what matters, code coloured by its language, and the words that changed
//! marked inside changed lines. Pure, so it can run off the main thread.

use std::ops::Range;
use std::sync::LazyLock;

use similar::{ChangeTag, TextDiff};
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet};

/// Past these a diff is shown without colours rather than late.
const MAX_COLOURED_LINES: usize = 3000;
const MAX_COLOURED_FILE_LINES: usize = 8000;
const MAX_COLOURED_LINE_BYTES: usize = 600;
/// Lines less alike than this were replaced, not edited.
const MIN_SIMILARITY: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    File,
    Meta,
    Hunk,
    Add,
    Del,
    Ctx,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Token {
    Keyword,
    Type,
    Number,
    Comment,
    String,
    Function,
}

#[derive(Debug, PartialEq)]
pub struct Line {
    pub kind: LineKind,
    pub text: String,
    /// Byte ranges of `text`.
    pub tokens: Vec<(Range<usize>, Token)>,
    pub changed: Vec<Range<usize>>,
}

impl Line {
    pub fn new(kind: LineKind, text: impl Into<String>) -> Line {
        Line { kind, text: text.into(), tokens: Vec::new(), changed: Vec::new() }
    }
}

/// A whole file, coloured by the language its path suggests.
pub fn render_file(text: &str, path: &str) -> Vec<Line> {
    let text = without_odd_breaks(text);
    let mut lines: Vec<Line> = text.lines().map(|l| Line::new(LineKind::Ctx, l)).collect();
    let Some(syntax) = syntax_for(path).filter(|_| lines.len() <= MAX_COLOURED_FILE_LINES) else { return lines };
    let mut highlighter = Highlighter::new(syntax);
    for line in lines.iter_mut().filter(|l| l.text.len() <= MAX_COLOURED_LINE_BYTES) {
        line.tokens = highlighter.line(&line.text, 0);
    }
    lines
}

/// GTK would break lines at these, and every line number after would be off.
fn without_odd_breaks(text: &str) -> String {
    text.chars().filter(|c| !matches!(c, '\r' | '\0' | '\u{2028}' | '\u{2029}')).collect()
}

/// Files are named unless `title` already names the only one.
pub fn render(diff: &str, title: &str) -> Vec<Line> {
    let diff = without_odd_breaks(diff);
    let mut lines = Vec::new();
    let mut languages = Vec::new();
    let files = split_files(&diff);
    let named = files.len() > 1 || files.first().and_then(|f| path_of(f)) != Some(title);
    for file in &files {
        let first = lines.len();
        push_file(&mut lines, file, named);
        languages.push((first..lines.len(), path_of(file)));
    }
    mark_changed_words(&mut lines);
    if lines.len() <= MAX_COLOURED_LINES {
        for (range, path) in languages {
            if let Some(syntax) = path.and_then(syntax_for) {
                colour(&mut lines[range], syntax);
            }
        }
    }
    lines
}

pub fn hunk_lines(lines: &[Line]) -> Vec<usize> {
    lines.iter().enumerate().filter(|(_, l)| l.kind == LineKind::Hunk).map(|(i, _)| i).collect()
}

/// First hunk header below `line`.
pub fn next_hunk(hunks: &[usize], line: usize) -> Option<usize> {
    hunks.iter().copied().find(|h| *h > line)
}

/// Last hunk header above `line`.
pub fn prev_hunk(hunks: &[usize], line: usize) -> Option<usize> {
    hunks.iter().copied().rev().find(|h| *h < line)
}

// ---- structure ----

/// Each file's lines, from its "diff --git"; a commit's own header comes first.
fn split_files(diff: &str) -> Vec<Vec<&str>> {
    let mut files: Vec<Vec<&str>> = Vec::new();
    for line in diff.lines() {
        if files.is_empty() || line.starts_with("diff ") {
            files.push(Vec::new());
        }
        files.last_mut().expect("pushed above").push(line);
    }
    files
}

fn header<'a>(file: &[&'a str]) -> impl Iterator<Item = &'a str> {
    file.iter().copied().take_while(|l| !l.starts_with("@@")).collect::<Vec<_>>().into_iter()
}

fn path_of<'a>(file: &[&'a str]) -> Option<&'a str> {
    let named = |prefix: &str, side: &str| {
        header(file)
            .filter_map(|l| l.strip_prefix(prefix))
            .map(|p| p.trim_end_matches('\t').trim_matches('"'))
            .find(|p| *p != "/dev/null")
            .map(|p| p.strip_prefix(side).unwrap_or(p))
    };
    named("+++ ", "b/")
        .or_else(|| named("--- ", "a/"))
        .or_else(|| named("rename to ", ""))
        // Binary and mode-only changes name the file nowhere else.
        .or_else(|| file.first()?.strip_prefix("diff --git ")?.split_once(" b/").map(|(_, p)| p))
}

fn push_file(out: &mut Vec<Line>, file: &[&str], named: bool) {
    if named && file[0].starts_with("diff ") {
        if !out.is_empty() {
            out.push(Line::new(LineKind::Ctx, ""));
        }
        out.push(Line::new(LineKind::File, path_of(file).unwrap_or(file[0])));
    }
    let mut in_hunk = false;
    for line in file {
        if line.starts_with("@@") {
            in_hunk = true;
            out.push(Line::new(LineKind::Hunk, hunk_title(line)));
        } else if in_hunk {
            let kind = match line.as_bytes().first() {
                Some(b'+') => LineKind::Add,
                Some(b'-') => LineKind::Del,
                Some(b'\\') => LineKind::Meta,
                _ => LineKind::Ctx,
            };
            out.push(Line::new(kind, *line));
        } else if !["diff ", "index ", "--- ", "+++ ", "new file mode", "deleted file mode", "similarity index"]
            .iter()
            .any(|p| line.starts_with(p))
        {
            out.push(Line::new(LineKind::Meta, *line));
        } else if line.starts_with("new file") || line.starts_with("deleted file") {
            out.push(Line::new(LineKind::Meta, line.split(" mode").next().unwrap_or(line)));
        }
    }
}

/// `@@ -10,2 +11,2 @@ fn x` as `11: fn x`.
fn hunk_title(line: &str) -> String {
    let start = line.split(" +").nth(1).map(|s| s.chars().take_while(char::is_ascii_digit).collect::<String>());
    let context = line.get(2..).and_then(|l| l.split_once("@@")).map_or("", |(_, c)| c.trim_matches(['@', ' ']));
    match start {
        Some(n) if !n.is_empty() && context.is_empty() => format!("{n}:"),
        Some(n) if !n.is_empty() => format!("{n}: {context}"),
        _ => line.to_string(),
    }
}

// ---- changed words ----

fn mark_changed_words(lines: &mut [Line]) {
    let mut i = 0;
    while i < lines.len() {
        let run = |from: usize, kind| from + lines[from..].iter().take_while(|l| l.kind == kind).count();
        let dels = i..run(i, LineKind::Del);
        let adds = dels.end..run(dels.end, LineKind::Add);
        i = adds.end.max(i + 1);
        for (d, a) in dels.zip(adds) {
            if let Some((old, new)) = changed_words(&lines[d].text, &lines[a].text) {
                lines[d].changed = old;
                lines[a].changed = new;
            }
        }
    }
}

type Ranges = Vec<Range<usize>>;

/// Ranges that differ between a removed and an added line, markers included in the offsets.
fn changed_words(old: &str, new: &str) -> Option<(Ranges, Ranges)> {
    if old.len().max(new.len()) > MAX_COLOURED_LINE_BYTES {
        return None;
    }
    let (old_words, new_words) = (words(&old[1..]), words(&new[1..]));
    let diff = TextDiff::from_slices(&old_words, &new_words);
    if diff.ratio() < MIN_SIMILARITY {
        return None;
    }
    let (mut removed, mut added) = (Vec::new(), Vec::new());
    let (mut old_at, mut new_at) = (1, 1);
    for change in diff.iter_all_changes() {
        let len = change.value().len();
        match change.tag() {
            ChangeTag::Equal => {
                old_at += len;
                new_at += len;
            }
            ChangeTag::Delete => {
                extend(&mut removed, old_at..old_at + len);
                old_at += len;
            }
            ChangeTag::Insert => {
                extend(&mut added, new_at..new_at + len);
                new_at += len;
            }
        }
    }
    Some((removed, added))
}

fn extend(ranges: &mut Ranges, next: Range<usize>) {
    match ranges.last_mut() {
        Some(last) if last.end == next.start => last.end = next.end,
        _ => ranges.push(next),
    }
}

/// Identifiers whole, everything else a character at a time.
fn words(s: &str) -> Vec<&str> {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(c) = rest.chars().next() {
        let len = if is_word(c) { rest.find(|c| !is_word(c)).unwrap_or(rest.len()) } else { c.len_utf8() };
        let (word, tail) = rest.split_at(len);
        out.push(word);
        rest = tail;
    }
    out
}

// ---- syntax ----

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);

/// Scope prefixes and what they are; the innermost scope that matches wins.
static TOKENS: LazyLock<Vec<(Scope, Option<Token>)>> = LazyLock::new(|| {
    [
        ("comment", Some(Token::Comment)),
        ("punctuation.definition.comment", Some(Token::Comment)),
        // Code inside a string is code again.
        ("meta.interpolation", None),
        ("meta.template.expression", None),
        ("string", Some(Token::String)),
        ("constant", Some(Token::Number)),
        ("keyword.operator", None),
        ("keyword", Some(Token::Keyword)),
        ("storage.type.numeric", Some(Token::Number)),
        ("storage", Some(Token::Keyword)),
        ("entity.name.function", Some(Token::Function)),
        ("support.function", Some(Token::Function)),
        ("variable.function", Some(Token::Function)),
        ("markup.heading", Some(Token::Function)),
        ("entity.name", Some(Token::Type)),
        ("entity.other.inherited-class", Some(Token::Type)),
        ("entity.other.attribute-name", Some(Token::Function)),
        ("support.type", Some(Token::Type)),
        ("support.class", Some(Token::Type)),
    ]
    .into_iter()
    .map(|(s, t)| (Scope::new(s).expect("valid scope"), t))
    .collect()
});

fn syntax_for(path: &str) -> Option<&'static SyntaxReference> {
    let name = path.rsplit('/').next().unwrap_or(path);
    // Whole names first, for the likes of Makefile and Dockerfile.
    SYNTAXES
        .find_syntax_by_extension(name)
        .or_else(|| SYNTAXES.find_syntax_by_extension(name.rsplit_once('.')?.1))
}

fn token_of(stack: &ScopeStack) -> Option<Token> {
    stack
        .as_slice()
        .iter()
        .rev()
        .find_map(|scope| TOKENS.iter().find(|(prefix, _)| prefix.is_prefix_of(*scope)))
        .and_then(|(_, token)| *token)
}

struct Highlighter {
    parser: ParseState,
    stack: ScopeStack,
}

impl Highlighter {
    fn new(syntax: &SyntaxReference) -> Highlighter {
        Highlighter { parser: ParseState::new(syntax), stack: ScopeStack::new() }
    }

    /// Ranges are moved `indent` bytes right, past a diff's marker.
    fn line(&mut self, code: &str, indent: usize) -> Vec<(Range<usize>, Token)> {
        let mut out: Vec<(Range<usize>, Token)> = Vec::new();
        let Ok(parsed) = self.parser.parse_line(&format!("{code}\n"), &SYNTAXES) else { return out };
        let mut from = 0;
        let mut push = |range: Range<usize>, stack: &ScopeStack| {
            let range = range.start.min(code.len())..range.end.min(code.len());
            if let (false, Some(token)) = (range.is_empty(), token_of(stack)) {
                out.push((range.start + indent..range.end + indent, token));
            }
        };
        for (at, op) in &parsed {
            push(from..*at, &self.stack);
            from = *at;
            if self.stack.apply(op).is_err() {
                return out;
            }
        }
        push(from..code.len(), &self.stack);
        out
    }
}

/// A hunk holds two versions of the code, so each side is parsed on its own.
fn colour(lines: &mut [Line], syntax: &SyntaxReference) {
    let mut sides = (Highlighter::new(syntax), Highlighter::new(syntax));
    for line in lines {
        if line.kind == LineKind::Hunk {
            sides = (Highlighter::new(syntax), Highlighter::new(syntax));
        }
        if line.text.len() > MAX_COLOURED_LINE_BYTES {
            continue;
        }
        let code = line.text.get(1..).unwrap_or("");
        line.tokens = match line.kind {
            LineKind::Add => sides.1.line(code, 1),
            LineKind::Del => sides.0.line(code, 1),
            LineKind::Ctx => {
                sides.0.line(code, 1);
                sides.1.line(code, 1)
            }
            _ => continue,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIFF: &str = "diff --git a/f.rs b/f.rs\nindex 1..2 100644\n--- a/f.rs\n+++ b/f.rs\n@@ -1,3 +1,4 @@ fn x\n ctx\n-let old = 1;\n+let new = 1;\n+more\n@@ -10,2 +11,2 @@\n a\n--- b\n+c\n";

    fn shown(diff: &str) -> Vec<(LineKind, String)> {
        render(diff, "f.rs").into_iter().map(|l| (l.kind, l.text)).collect()
    }

    #[test]
    fn one_file_shows_only_its_hunks() {
        use LineKind::*;
        let lines = shown(DIFF);
        assert_eq!(lines[0], (Hunk, "1: fn x".into()));
        let kinds: Vec<_> = lines.iter().map(|l| l.0).collect();
        // A removed line that starts with dashes is not a header.
        assert_eq!(kinds, [Hunk, Ctx, Del, Add, Add, Hunk, Ctx, Del, Add]);
    }

    #[test]
    fn several_files_are_named_and_say_what_happened_to_them() {
        use LineKind::*;
        let more = "diff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 0..1\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+a\ndiff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\n";
        let lines = shown(&format!("{DIFF}{more}"));
        assert_eq!(lines[0], (File, "f.rs".into()));
        assert!(lines.contains(&(File, "n.txt".into())) && lines.contains(&(Meta, "new file".into())));
        assert!(lines.contains(&(File, "i.png".into())));
    }

    #[test]
    fn a_commit_names_even_its_only_file() {
        assert_eq!(render(DIFF, "1a2b3c4  fix")[0].text, "f.rs");
    }

    #[test]
    fn hunk_navigation() {
        let h = hunk_lines(&render(DIFF, "f.rs"));
        assert_eq!(h, [0, 5]);
        assert_eq!((next_hunk(&h, 0), next_hunk(&h, 5)), (Some(5), None));
        assert_eq!((prev_hunk(&h, 5), prev_hunk(&h, 0)), (Some(0), None));
    }

    #[test]
    fn only_the_changed_word_is_marked() {
        let lines = render(DIFF, "f.rs");
        assert_eq!(&lines[2].text[lines[2].changed[0].clone()], "old");
        assert_eq!(&lines[3].text[lines[3].changed[0].clone()], "new");
        assert!(changed_words("-fn alpha() {}", "+// nothing alike here").is_none());
        assert_eq!(changed_words("-é a", "+é b").unwrap().1, [4..5]);
    }

    #[test]
    fn code_is_coloured_by_language() {
        let diff = "--- a/f.rs\n+++ b/f.rs\n@@ -1 +1,3 @@\n+fn go() -> u8 { 7 } // é\n+let s = \"hi\";\n é\n";
        let lines = render(diff, "f.rs");
        let has = |n: usize, text: &str, token| {
            lines[n].tokens.iter().any(|(r, t)| *t == token && lines[n].text[r.clone()].contains(text))
        };
        assert!(has(1, "fn", Token::Keyword) && has(1, "go", Token::Function));
        assert!(has(1, "7", Token::Number) && has(1, "é", Token::Comment));
        assert!(has(2, "hi", Token::String));
        for path in ["a.ts", "a.tsx", "a.py", "a.php", "a.toml", "Makefile", "x/Dockerfile", "a.scss"] {
            assert!(syntax_for(path).is_some(), "{path}");
        }
    }

    #[test]
    fn a_file_is_coloured_without_a_marker() {
        let lines = render_file("/* a\nb */ fn go() {}\n", "f.rs");
        assert_eq!(lines.len(), 2);
        let (first, token) = &lines[1].tokens[0];
        assert_eq!((first.start, *token), (0, Token::Comment));
        assert!(lines[1].tokens.iter().any(|(r, t)| *t == Token::Keyword && &lines[1].text[r.clone()] == "fn"));
        assert!(render_file("fn go() {}", "notes.unknown")[0].tokens.is_empty());
    }

    #[test]
    fn line_breaks_gtk_would_add_are_dropped() {
        assert_eq!(shown("@@ -1 +1 @@\n+a\rb\u{2029}c\n")[1].1, "+abc");
    }
}
