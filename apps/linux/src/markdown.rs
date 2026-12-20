//! Light markdown to Pango markup for assistant paragraphs: bold, italic,
//! inline code, headings, lists, links. Anything unterminated stays literal.

use gtk4::glib::markup_escape_text;

use crate::theme::hex;

pub fn to_pango(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 32);
    for (i, line) in text.lines().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(&line_to_pango(line));
    }
    out
}

fn line_to_pango(line: &str) -> String {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
        let size = match hashes {
            1 => "x-large",
            2 => "large",
            _ => "medium",
        };
        return format!(
            "<span size=\"{size}\" weight=\"bold\">{}</span>",
            inline(trimmed[hashes..].trim())
        );
    }
    for bullet in ["- ", "* ", "+ "] {
        if let Some(rest) = trimmed.strip_prefix(bullet) {
            return format!("{}\u{2022}  {}", " ".repeat(indent + 1), inline(rest));
        }
    }
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits > 0 && digits < 4 && trimmed[digits..].starts_with(". ") {
        return format!(
            "{}{}.  {}",
            " ".repeat(indent + 1),
            &trimmed[..digits],
            inline(&trimmed[digits + 2..])
        );
    }
    if let Some(rest) = trimmed.strip_prefix("> ") {
        return format!("<span foreground=\"{}\">\u{258f} {}</span>", hex("muted"), inline(rest));
    }
    inline(line)
}

fn esc(s: &str) -> String {
    markup_escape_text(s).to_string()
}

fn closing(s: &str, delim: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(p) = s[from..].find(delim) {
        let at = from + p;
        let before = s[..at].chars().next_back();
        if at > 0 && !before.is_some_and(char::is_whitespace) {
            return Some(at);
        }
        from = at + delim.len();
    }
    None
}

pub fn inline(s: &str) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < s.len() {
        let rest = &s[i..];
        let c = rest.chars().next().unwrap();
        if c == '`' {
            if let Some(end) = rest[1..].find('`') {
                out.push_str(&format!(
                    "<span font_family=\"JetBrains Mono, monospace\" size=\"92%\" background=\"{}\"> {} </span>",
                    hex("raised"),
                    esc(&rest[1..1 + end])
                ));
                i += end + 2;
                continue;
            }
        } else if rest.starts_with("**") {
            if let Some(end) = closing(&rest[2..], "**") {
                out.push_str(&format!("<b>{}</b>", inline(&rest[2..2 + end])));
                i += end + 4;
                continue;
            }
        } else if c == '*' || (c == '_' && !s[..i].chars().next_back().is_some_and(char::is_alphanumeric)) {
            let d = c.to_string();
            let next_ws = rest[1..].chars().next().is_none_or(char::is_whitespace);
            if !next_ws {
                if let Some(end) = closing(&rest[1..], &d) {
                    out.push_str(&format!("<i>{}</i>", inline(&rest[1..1 + end])));
                    i += end + 2;
                    continue;
                }
            }
        } else if c == '[' {
            if let Some(mid) = rest.find("](") {
                if let Some(end) = rest[mid..].find(')') {
                    out.push_str(&format!(
                        "<span underline=\"single\">{}</span>",
                        inline(&rest[1..mid])
                    ));
                    i += mid + end + 1;
                    continue;
                }
            }
        }
        out.push_str(&esc(&c.to_string()));
        i += c.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_up_bold_and_escapes() {
        let s = inline("a **b** <c> *d* x*y");
        assert!(s.contains("<b>b</b>"));
        assert!(s.contains("&lt;c&gt;"));
        assert!(s.contains("<i>d</i>"));
        assert!(s.contains("x*y"));
    }

    #[test]
    fn unterminated_stays_literal() {
        assert_eq!(inline("**open"), "**open");
        assert_eq!(inline("`open"), "`open");
    }

    #[test]
    fn list_and_heading() {
        assert!(line_to_pango("- item").contains('\u{2022}'));
        assert!(line_to_pango("## Hi").contains("bold"));
    }
}
