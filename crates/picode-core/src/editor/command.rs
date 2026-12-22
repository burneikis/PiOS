//! What is typed after `:`.

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Write { force: bool },
    Quit { force: bool },
    WriteQuit,
    Edit { path: String },
    /// `:e!`: back to what is on disk.
    Reload,
    Goto(usize),
    ClearSearch,
    Substitute { lines: Lines, pattern: String, replacement: String, all: bool, ignore_case: Option<bool> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Lines {
    Current,
    All,
    Selected,
    /// From 1, both included.
    Between(usize, usize),
}

pub fn parse(text: &str) -> Result<Command, String> {
    let text = text.trim();
    let (lines, rest) = parse_lines(text);
    if let Some(substitute) = parse_substitute(rest) {
        return substitute.map(|(pattern, replacement, all, ignore_case)| Command::Substitute {
            lines,
            pattern,
            replacement,
            all,
            ignore_case,
        });
    }
    if rest.is_empty() {
        if let Lines::Between(line, _) = lines {
            return Ok(Command::Goto(line));
        }
    }
    let (name, argument) = text.split_once(' ').unwrap_or((text, ""));
    match (name, argument.trim()) {
        ("w" | "write", "") => Ok(Command::Write { force: false }),
        ("w!" | "write!", "") => Ok(Command::Write { force: true }),
        ("q" | "quit", "") => Ok(Command::Quit { force: false }),
        ("q!" | "quit!", "") => Ok(Command::Quit { force: true }),
        ("wq" | "x", "") => Ok(Command::WriteQuit),
        ("e!" | "edit!", "") => Ok(Command::Reload),
        ("e" | "edit", path) if !path.is_empty() => Ok(Command::Edit { path: path.to_string() }),
        ("noh" | "nohlsearch", "") => Ok(Command::ClearSearch),
        _ => Err(format!("Not a command here: {text}")),
    }
}

fn parse_lines(text: &str) -> (Lines, &str) {
    if let Some(rest) = text.strip_prefix('%') {
        return (Lines::All, rest);
    }
    if let Some(rest) = text.strip_prefix("'<,'>") {
        return (Lines::Selected, rest);
    }
    let number = |s: &str| {
        let digits = s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        s[..digits].parse::<usize>().ok().map(|n| (n, digits))
    };
    let Some((first, len)) = number(text) else { return (Lines::Current, text) };
    let rest = &text[len..];
    match rest.strip_prefix(',').and_then(|r| number(r).map(|(last, len)| (last, &r[len..]))) {
        Some((last, rest)) => (Lines::Between(first.min(last), first.max(last)), rest),
        None => (Lines::Between(first, first), rest),
    }
}

type Substitution = (String, String, bool, Option<bool>);

/// None when this isn't `s` followed by a delimiter.
fn parse_substitute(text: &str) -> Option<Result<Substitution, String>> {
    let rest = text.strip_prefix('s')?;
    let delimiter = rest.chars().next().filter(|c| c.is_ascii_punctuation())?;
    let mut parts = vec![String::new()];
    let mut chars = rest[1..].chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' && chars.peek() == Some(&delimiter) {
            parts.last_mut()?.extend(chars.next());
        } else if c == '\\' {
            parts.last_mut()?.push(c);
            parts.last_mut()?.extend(chars.next());
        } else if c == delimiter && parts.len() < 3 {
            parts.push(String::new());
        } else {
            parts.last_mut()?.push(c);
        }
    }
    parts.resize(3, String::new());
    let [pattern, replacement, flags] = <[String; 3]>::try_from(parts).ok()?;
    if pattern.is_empty() {
        return Some(Err("Nothing to replace".into()));
    }
    if let Some(unknown) = flags.chars().find(|c| !"giI".contains(*c)) {
        return Some(Err(format!("Unknown flag: {unknown}")));
    }
    let ignore_case = if flags.contains('i') { Some(true) } else { flags.contains('I').then_some(false) };
    Some(Ok((pattern, expansion(&replacement), flags.contains('g'), ignore_case)))
}

/// Vim's `&` and `\1` in the regex crate's own terms.
fn expansion(vim: &str) -> String {
    let mut out = String::new();
    let mut chars = vim.chars();
    while let Some(c) = chars.next() {
        match c {
            '&' => out.push_str("${0}"),
            '$' => out.push_str("$$"),
            '\\' => match chars.next() {
                Some(d) if d.is_ascii_digit() => out.push_str(&format!("${{{d}}}")),
                Some('n' | 'r') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some(other) => out.push(other),
                None => out.push('\\'),
            },
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn substitute(text: &str) -> (Lines, String, String, bool) {
        match parse(text) {
            Ok(Command::Substitute { lines, pattern, replacement, all, .. }) => (lines, pattern, replacement, all),
            other => panic!("{text}: {other:?}"),
        }
    }

    #[test]
    fn commands() {
        assert_eq!(parse("w"), Ok(Command::Write { force: false }));
        assert_eq!(parse("q!"), Ok(Command::Quit { force: true }));
        assert_eq!(parse("e src/a b.rs"), Ok(Command::Edit { path: "src/a b.rs".into() }));
        assert_eq!(parse("42"), Ok(Command::Goto(42)));
        assert!(parse("set wrap").is_err());
        assert!(parse("e").is_err());
    }

    #[test]
    fn substitutions() {
        assert_eq!(substitute("s/a/b"), (Lines::Current, "a".into(), "b".into(), false));
        assert_eq!(substitute("%s/a\\/b/c/g"), (Lines::All, "a/b".into(), "c".into(), true));
        assert_eq!(substitute("'<,'>s#(x)#[\\1&$]#"), (Lines::Selected, "(x)".into(), "[${1}${0}$$]".into(), false));
        assert_eq!(substitute("9,3s/a//").0, Lines::Between(3, 9));
        assert!(parse("s//x/").is_err());
        assert!(parse("s/a/b/z").is_err());
    }
}
