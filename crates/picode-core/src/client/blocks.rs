//! A session's transcript as a flat list of small blocks: the unit both
//! clients draw as one row. Small on purpose: GTK measures a row's text every
//! time it scrolls into view, so a reply is many paragraph rows, not one.

/// One row of transcript. `id` is stable across updates (entry id + index).
#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub id: String,
    pub kind: BlockKind,
    /// Markdown for prose, raw text for code and tool output.
    pub text: String,
    /// Still streaming.
    pub live: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum BlockKind {
    /// The user's prompt (one block per prompt).
    User,
    /// A paragraph, heading, list or quote of the assistant's prose.
    Assistant,
    /// A fenced code block in the assistant's prose.
    Code { lang: Option<String> },
    Thinking,
    /// A tool call, collapsed to one line: `summary` is e.g. `read src/inbox.rs`.
    /// `text` holds the full output for when it is expanded.
    Tool { name: String, summary: String, status: ToolStatus, detail: Option<String> },
    /// Retry, compaction, errors and other notices from pi.
    Notice { error: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolStatus {
    Running,
    Ok,
    Error,
}

/// How a session's block list changed, in terms a list view can apply.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionChange {
    /// Everything was replaced (open, resync, recovery).
    Reset,
    /// `count` blocks were inserted at `index`.
    Insert { index: usize, count: usize },
    /// The block at `index` changed in place.
    Update { index: usize },
    /// `count` blocks were removed at `index`.
    Remove { index: usize, count: usize },
}
