//! CommonMark (plus tables, strikethrough and task lists) into pieces a chat row
//! can draw: Pango markup for text, structure for lists, quotes and tables.

use gtk4::glib::markup_escape_text;
use pulldown_cmark::{Alignment, Event, HeadingLevel, Options, Parser, Tag, TagEnd, TextMergeStream};

use crate::theme::hex;

/// Room inside inline code's background. Not a plain space, so that copying can
/// tell it from the text.
pub const CODE_PADDING: &str = "\u{2060}\u{a0}";

#[derive(Debug, PartialEq)]
pub struct Piece {
    pub quoted: bool,
    pub kind: PieceKind,
}

#[derive(Debug, PartialEq)]
pub enum PieceKind {
    Text(String),
    /// `marker` is empty for a later paragraph of the same item.
    Item { depth: usize, marker: String, markup: String },
    /// The first row is the header.
    Table { aligns: Vec<Alignment>, rows: Vec<Vec<String>> },
    Rule,
}

pub fn parse(text: &str) -> Vec<Piece> {
    let (indent, text) = dedent(text);
    let mut b = Builder { base_depth: indent / 2, ..Builder::default() };
    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    // Merged, since the parser cuts text at every character that might be markup.
    for event in TextMergeStream::new(Parser::new_ext(&text, options)) {
        b.event(event);
    }
    b.flush();
    b.pieces
}

/// Escaped text with its web addresses as links.
pub fn linkify(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = next_url(rest) {
        let url = &rest[start..][..url_len(&rest[start..])];
        out.push_str(&markup_escape_text(&rest[..start]));
        let shown = markup_escape_text(url);
        out.push_str(&format!("<a href=\"{shown}\">{shown}</a>"));
        rest = &rest[start + url.len()..];
    }
    out.push_str(&markup_escape_text(rest));
    out
}

/// Where the next address starts: a scheme that begins a word, with a host after it.
fn next_url(text: &str) -> Option<usize> {
    text.match_indices("http").map(|(i, _)| i).find(|&i| {
        let host = text[i..].strip_prefix("https://").or_else(|| text[i..].strip_prefix("http://"));
        let begins_word = !text[..i].ends_with(char::is_alphanumeric);
        begins_word && host.is_some_and(|h| h.starts_with(|c: char| c.is_alphanumeric() || c == '['))
    })
}

/// Without the punctuation of the sentence around it. A bracket belongs to the
/// address only when it was opened there.
fn url_len(text: &str) -> usize {
    let ends = |c: char| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '"' | '`' | '|' | '\\' | '{' | '}');
    let mut url = &text[..text.find(ends).unwrap_or(text.len())];
    while let Some(last) = url.chars().last() {
        let unopened = |open: char| url.matches(last).count() > url.matches(open).count();
        let around = match last {
            '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '*' | '\u{2026}' => true,
            ')' => unopened('('),
            ']' => unopened('['),
            _ => false,
        };
        if !around {
            break;
        }
        url = &url[..url.len() - last.len_utf8()];
    }
    url.len()
}

/// The transcript splits replies on blank lines, so a nested list item can arrive
/// on its own, where CommonMark would read its indent as a code block.
fn dedent(text: &str) -> (usize, String) {
    let indent_of = |l: &str| l.len() - l.trim_start_matches(' ').len();
    let indent = text.lines().filter(|l| !l.trim().is_empty()).map(indent_of).min().unwrap_or(0);
    let lines: Vec<&str> = text.lines().map(|l| l.get(indent..).unwrap_or("")).collect();
    (indent, lines.join("\n"))
}

#[derive(Default)]
struct Builder {
    pieces: Vec<Piece>,
    markup: String,
    base_depth: usize,
    /// One entry per open list: the next number, or None for bullets.
    lists: Vec<Option<u64>>,
    marker: Option<String>,
    quotes: usize,
    link_ends: Vec<&'static str>,
}

impl Builder {
    fn event(&mut self, event: Event) {
        match event {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(t) if self.link_ends.is_empty() => self.markup.push_str(&linkify(&t)),
            Event::Text(t) | Event::Html(t) | Event::InlineHtml(t) => self.markup.push_str(&markup_escape_text(&t)),
            Event::Code(t) => self.markup.push_str(&format!(
                "<span font_family=\"JetBrains Mono, monospace\" size=\"92%\" background=\"{}\">{CODE_PADDING}{}{CODE_PADDING}</span>",
                hex("raised"),
                if self.link_ends.is_empty() { linkify(&t) } else { markup_escape_text(&t).to_string() }
            )),
            Event::SoftBreak | Event::HardBreak => self.markup.push('\n'),
            Event::Rule => {
                self.flush();
                self.push(PieceKind::Rule);
            }
            Event::TaskListMarker(done) => self.marker = Some(if done { "\u{2611}" } else { "\u{2610}" }.into()),
            _ => {}
        }
    }

    fn start(&mut self, tag: Tag) {
        match tag {
            Tag::Heading { level, .. } => {
                self.flush();
                let size = match level {
                    HeadingLevel::H1 => "x-large",
                    HeadingLevel::H2 => "large",
                    _ => "medium",
                };
                self.markup.push_str(&format!("<span size=\"{size}\" weight=\"bold\">"));
            }
            Tag::BlockQuote(_) => {
                self.flush();
                self.quotes += 1;
            }
            Tag::CodeBlock(_) => {
                self.flush();
                self.markup.push_str("<tt>");
            }
            Tag::List(first) => {
                self.flush();
                self.lists.push(first);
            }
            Tag::Item => {
                self.flush();
                self.marker = Some(match self.lists.last_mut() {
                    Some(Some(n)) => {
                        *n += 1;
                        format!("{}.", *n - 1)
                    }
                    _ => "\u{2022}".into(),
                });
            }
            Tag::Table(aligns) => {
                self.flush();
                self.push(PieceKind::Table { aligns, rows: Vec::new() });
            }
            Tag::TableHead | Tag::TableRow => {
                if let Some(rows) = self.table_rows() {
                    rows.push(Vec::new());
                }
            }
            Tag::Emphasis => self.markup.push_str("<i>"),
            Tag::Strong => self.markup.push_str("<b>"),
            Tag::Strikethrough => self.markup.push_str("<s>"),
            Tag::Link { dest_url, .. } => {
                // Models link to repo files too, and those have nowhere to open.
                let opens = ["http://", "https://", "mailto:"].iter().any(|s| dest_url.starts_with(s));
                if opens {
                    self.markup.push_str(&format!("<a href=\"{}\">", markup_escape_text(&dest_url)));
                } else {
                    self.markup.push_str("<u>");
                }
                self.link_ends.push(if opens { "</a>" } else { "</u>" });
            }
            _ => {}
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph | TagEnd::HtmlBlock => self.flush(),
            TagEnd::Heading(_) => {
                self.markup.push_str("</span>");
                self.flush();
            }
            TagEnd::BlockQuote(_) => {
                self.flush();
                self.quotes -= 1;
            }
            TagEnd::CodeBlock => {
                self.markup.truncate(self.markup.trim_end().len());
                self.markup.push_str("</tt>");
                self.flush();
            }
            TagEnd::List(_) => {
                self.flush();
                self.lists.pop();
            }
            TagEnd::Item => {
                self.flush();
                self.marker = None;
            }
            TagEnd::TableCell => {
                let cell = std::mem::take(&mut self.markup);
                if let Some(row) = self.table_rows().and_then(|rows| rows.last_mut()) {
                    row.push(cell);
                }
            }
            TagEnd::Emphasis => self.markup.push_str("</i>"),
            TagEnd::Strong => self.markup.push_str("</b>"),
            TagEnd::Strikethrough => self.markup.push_str("</s>"),
            TagEnd::Link => self.markup.push_str(self.link_ends.pop().unwrap_or("")),
            _ => {}
        }
    }

    fn table_rows(&mut self) -> Option<&mut Vec<Vec<String>>> {
        match self.pieces.last_mut().map(|p| &mut p.kind) {
            Some(PieceKind::Table { rows, .. }) => Some(rows),
            _ => None,
        }
    }

    fn push(&mut self, kind: PieceKind) {
        self.pieces.push(Piece { quoted: self.quotes > 0, kind });
    }

    fn flush(&mut self) {
        let markup = std::mem::take(&mut self.markup).trim_end().to_string();
        if markup.is_empty() {
            return;
        }
        let depth = self.base_depth + self.lists.len();
        let kind = if depth == 0 {
            PieceKind::Text(markup)
        } else {
            PieceKind::Item { depth: depth.saturating_sub(1), marker: self.marker.take().unwrap_or_default(), markup }
        };
        self.push(kind);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(text: &str) -> Vec<PieceKind> {
        parse(text).into_iter().map(|p| p.kind).collect()
    }

    fn text(markup: &str) -> PieceKind {
        PieceKind::Text(markup.into())
    }

    fn item(depth: usize, marker: &str, markup: &str) -> PieceKind {
        PieceKind::Item { depth, marker: marker.into(), markup: markup.into() }
    }

    #[test]
    fn inline_styles_nest_and_escape() {
        assert_eq!(kinds("a **b *c*** ~~d~~ x*y <e> & f"), [text("a <b>b <i>c</i></b> <s>d</s> x*y &lt;e&gt; &amp; f")]);
    }

    #[test]
    fn unterminated_markup_stays_literal_while_streaming() {
        assert_eq!(kinds("**open"), [text("**open")]);
        assert_eq!(kinds("`open"), [text("`open")]);
        assert_eq!(kinds("[label](notes.md"), [text("[label](notes.md")]);
    }

    #[test]
    fn line_breaks_are_kept() {
        assert_eq!(kinds("one\ntwo"), [text("one\ntwo")]);
    }

    #[test]
    fn lists_keep_numbers_depth_and_tasks() {
        assert_eq!(
            kinds("3. three\n   - nested\n4. four"),
            [item(0, "3.", "three"), item(1, "\u{2022}", "nested"), item(0, "4.", "four")]
        );
        assert_eq!(kinds("- [x] done\n- [ ] todo"), [item(0, "\u{2611}", "done"), item(0, "\u{2610}", "todo")]);
    }

    #[test]
    fn an_indented_item_on_its_own_is_not_code() {
        assert_eq!(kinds("    - nested"), [item(2, "\u{2022}", "nested")]);
    }

    #[test]
    fn only_web_and_mail_links_open() {
        assert_eq!(kinds("[a](https://x.y/?a=1&b=2)"), [text("<a href=\"https://x.y/?a=1&amp;b=2\">a</a>")]);
        assert_eq!(kinds("[a](src/main.rs)"), [text("<u>a</u>")]);
    }

    #[test]
    fn bare_addresses_are_links_without_the_sentence_around_them() {
        let link = |url: &str| format!("<a href=\"{url}\">{url}</a>");
        let cases = [
            ("see https://a.b/c.", format!("see {}.", link("https://a.b/c"))),
            ("(http://localhost:3000)", format!("({})", link("http://localhost:3000"))),
            ("https://en.wiki/Rope_(data)", link("https://en.wiki/Rope_(data)")),
            ("http://[::1]:80/ ok", format!("{} ok", link("http://[::1]:80/"))),
            ("https://a.b/?x=1&y=2", link("https://a.b/?x=1&amp;y=2")),
            ("'https://a.b', then https://c.d", format!("&apos;{}&apos;, then {}", link("https://a.b"), link("https://c.d"))),
        ];
        for (text, markup) in cases {
            assert_eq!(linkify(text).replace("&#39;", "&apos;"), markup, "{text}");
        }
        for plain in ["https://", "xhttps://a.b", "http is a protocol", "https:// a"] {
            assert_eq!(linkify(plain), plain);
        }
    }

    #[test]
    fn addresses_in_markdown_are_whole_and_linked_once() {
        assert_eq!(kinds("https://a.b/c_d_e*f"), [text("<a href=\"https://a.b/c_d_e*f\">https://a.b/c_d_e*f</a>")]);
        assert_eq!(kinds("[https://a.b](https://a.b)"), [text("<a href=\"https://a.b\">https://a.b</a>")]);
        assert_eq!(kinds("**https://a.b**"), [text("<b><a href=\"https://a.b\">https://a.b</a></b>")]);
        let PieceKind::Text(code) = &kinds("`http://localhost:80`")[0] else { panic!() };
        assert!(code.contains("<a href=\"http://localhost:80\">"), "{code}");
    }

    #[test]
    fn tables_have_a_header_row_and_alignment() {
        assert_eq!(
            kinds("| a | b |\n|---|--:|\n| **1** | 2 |"),
            [PieceKind::Table {
                aligns: vec![Alignment::None, Alignment::Right],
                rows: vec![vec!["a".into(), "b".into()], vec!["<b>1</b>".into(), "2".into()]],
            }]
        );
    }

    #[test]
    fn quotes_rules_and_headings() {
        assert!(parse("> said")[0].quoted);
        assert_eq!(kinds("---"), [PieceKind::Rule]);
        assert_eq!(kinds("## Hi"), [text("<span size=\"large\" weight=\"bold\">Hi</span>")]);
    }
}
