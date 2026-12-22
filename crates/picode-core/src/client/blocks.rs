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
    /// `text` holds the full output for when it is expanded, and `command` all
    /// of what a shell call ran.
    Tool { name: String, summary: String, command: Option<String>, status: ToolStatus, detail: Option<String>, time: ToolTime },
    /// Retry, compaction, errors and other notices from pi.
    Notice { error: bool },
    /// One the user attached, or one a tool call above it returned.
    Image { image: BlockImage, from_user: bool },
}

#[derive(Clone, Debug, PartialEq)]
pub struct BlockImage {
    pub source: ImageSource,
    /// Pixels, when the daemon knew them.
    pub size: Option<(u32, u32)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ImageSource {
    /// Base64.
    Inline(String),
    /// The daemon has the bytes, at `/image?name=`.
    Stored(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolStatus {
    Running,
    Ok,
    Error,
}

/// How long a tool call has been at it, or took. Neither is in pi's history, so
/// a call is only timed when this client saw it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ToolTime {
    /// Unix time in ms on this machine's clock, moved past any wait for the user.
    pub started_at: Option<f64>,
    pub took_ms: Option<u64>,
    /// The limit the call set itself.
    pub timeout_secs: Option<f64>,
    /// A question to the user holds it up.
    pub waiting: bool,
}

impl ToolTime {
    /// `running 12s of 2m`, for a call that runs.
    pub fn running_text(&self, now_ms: f64) -> String {
        if self.waiting {
            return "waiting for you".into();
        }
        let elapsed = self.started_at.map(|at| (now_ms - at).max(0.0)).filter(|ms| *ms >= WORTH_SAYING_MS);
        let limit = self.timeout_secs.map(|secs| format!(" of {}", duration_text(secs * 1000.0))).unwrap_or_default();
        elapsed.map_or("running".into(), |ms| format!("running {}{limit}", duration_text(ms)))
    }

    /// What it took, unless that was next to nothing.
    pub fn took_text(&self) -> Option<String> {
        self.took_ms.map(|ms| ms as f64).filter(|ms| *ms >= WORTH_SAYING_MS).map(duration_text)
    }
}

const WORTH_SAYING_MS: f64 = 1000.0;

/// `12s`, `1m 5s`, `2m`, `1h 2m`.
fn duration_text(ms: f64) -> String {
    let secs = (ms / 1000.0) as u64;
    let (big, small) = match secs {
        0..=59 => return format!("{secs}s"),
        60..=3599 => ((secs / 60, "m"), (secs % 60, "s")),
        _ => ((secs / 3600, "h"), (secs / 60 % 60, "m")),
    };
    if small.0 == 0 { format!("{}{}", big.0, big.1) } else { format!("{}{} {}{}", big.0, big.1, small.0, small.1) }
}

pub fn unix_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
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

// ---------------------------------------------------------------------------
// The builder: entries and live events in, blocks and changes out.
// ---------------------------------------------------------------------------

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;

/// Tool output beyond this is cut: one runaway `cat` must not cost a phone its memory.
pub const DETAIL_CAP: usize = 64 * 1024;

#[derive(PartialEq)]
struct ToolInfo {
    status: ToolStatus,
    detail: Option<String>,
    images: Vec<BlockImage>,
    started_at: Option<f64>,
    took_ms: Option<u64>,
}

struct EntryRec {
    id: String,
    value: Value,
    blocks: Vec<Block>,
    tool_ids: Vec<String>,
}

enum Part {
    Text { text: String, done: bool },
    Thinking { text: String, done: bool },
    Tool { id: Option<String>, name: Option<String>, args: Value, done: bool },
}

/// An assistant message still arriving, assembled from `contentIndex` deltas.
struct Stream {
    seq: u64,
    timestamp: Option<Value>,
    parts: BTreeMap<u64, Part>,
}

struct LiveMessage {
    seq: u64,
    value: Value,
}

struct LiveNotice {
    key: String,
    text: String,
    error: bool,
}

/// One session's transcript: persisted entries (durable, from `get_entries`)
/// followed by what only live events know yet. Entries win: a live message
/// that also arrived as an entry is dropped from the live part.
#[derive(Default)]
pub struct Transcript {
    entries: Vec<EntryRec>,
    entry_keys: HashSet<String>,
    /// Index of the first held entry within the whole transcript.
    offset: usize,
    total: usize,
    live_msgs: Vec<LiveMessage>,
    stream: Option<Stream>,
    tools: HashMap<String, ToolInfo>,
    notices: Vec<LiveNotice>,
    running: bool,
    /// Since when a question to the user has been open.
    waiting_since: Option<f64>,
    next_seq: u64,
    notice_seq: u64,
    base: Vec<Block>,
    live: Vec<Block>,
}

impl Transcript {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn blocks(&self) -> Vec<Block> {
        let mut v = Vec::with_capacity(self.base.len() + self.live.len());
        v.extend(self.base.iter().cloned());
        v.extend(self.live.iter().cloned());
        v
    }

    pub fn len(&self) -> usize {
        self.base.len() + self.live.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn last_entry_id(&self) -> Option<&str> {
        self.entries.last().map(|e| e.id.as_str())
    }

    pub fn has_entry(&self, id: &str) -> bool {
        self.entries.iter().any(|e| e.id == id)
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Where the held entries start in the whole transcript (the next page's `before`).
    pub fn offset(&self) -> usize {
        self.offset
    }

    pub fn total(&self) -> usize {
        self.total
    }

    pub fn has_older(&self) -> bool {
        self.offset > 0
    }

    pub fn running(&self) -> bool {
        self.running
    }

    /// Replaces every entry (open, resync, recovery).
    pub fn replace_entries(&mut self, entries: &[Value], offset: usize, total: usize) -> Vec<SessionChange> {
        self.entries.clear();
        self.entry_keys.clear();
        self.offset = offset;
        self.total = total.max(offset + entries.len());
        let mut changed = HashSet::new();
        for e in entries {
            self.note_tool_result(e, &mut changed);
        }
        let recs: Vec<EntryRec> = entries.iter().filter_map(|e| self.make_rec(e)).collect();
        for r in &recs {
            self.index(r);
        }
        self.entries = recs;
        self.rebuild();
        vec![SessionChange::Reset]
    }

    /// Entries after the last one held (`get_entries since`).
    pub fn append_entries(&mut self, entries: &[Value], total: usize) -> Vec<SessionChange> {
        let known: HashSet<&str> = self.entries.iter().map(|e| e.id.as_str()).collect();
        let fresh: Vec<&Value> =
            entries.iter().filter(|e| e.get("id").and_then(Value::as_str).is_some_and(|id| !known.contains(id))).collect();
        self.total = self.total.max(total).max(self.offset + self.entries.len() + fresh.len());
        if fresh.is_empty() {
            return Vec::new();
        }
        let mut changed = HashSet::new();
        for e in &fresh {
            self.note_tool_result(e, &mut changed);
        }
        let recs: Vec<EntryRec> = fresh.iter().filter_map(|e| self.make_rec(e)).collect();
        for r in &recs {
            self.index(r);
        }
        self.entries.extend(recs);
        self.rerender_tools(&changed);
        self.refresh_all()
    }

    /// A page of older entries, whose first index in the transcript is `offset`.
    pub fn prepend_entries(&mut self, entries: &[Value], offset: usize) -> Vec<SessionChange> {
        let known: HashSet<String> = self.entries.iter().map(|e| e.id.clone()).collect();
        let fresh: Vec<&Value> = entries
            .iter()
            .filter(|e| e.get("id").and_then(Value::as_str).is_some_and(|id| !known.contains(id)))
            .collect();
        self.offset = offset;
        if fresh.is_empty() {
            return Vec::new();
        }
        let mut changed = HashSet::new();
        for e in &fresh {
            self.note_tool_result(e, &mut changed);
        }
        let mut recs: Vec<EntryRec> = fresh.iter().filter_map(|e| self.make_rec(e)).collect();
        for r in &recs {
            self.index(r);
        }
        recs.append(&mut self.entries);
        self.entries = recs;
        self.rerender_tools(&changed);
        self.refresh_all()
    }

    /// The live part is stale (a gap in the event stream, or a new process).
    pub fn clear_live(&mut self) -> Vec<SessionChange> {
        self.live_msgs.clear();
        self.stream = None;
        self.notices.clear();
        self.abandon_tools();
        self.refresh_all()
    }

    pub fn set_running(&mut self, running: bool) -> Vec<SessionChange> {
        if self.running == running {
            return Vec::new();
        }
        self.running = running;
        if !running {
            self.stream = None;
            self.abandon_tools();
        }
        let all: HashSet<String> = self.entries.iter().flat_map(|e| e.tool_ids.iter().cloned()).collect();
        self.rerender_tools(&all);
        self.refresh_all()
    }

    /// While the user is asked something nothing runs, so no call's clock does.
    pub fn set_waiting(&mut self, waiting: bool, now_ms: f64) -> Vec<SessionChange> {
        if waiting == self.waiting_since.is_some() {
            return Vec::new();
        }
        let since = std::mem::replace(&mut self.waiting_since, waiting.then_some(now_ms));
        let mut ids = HashSet::new();
        for (id, tool) in self.tools.iter_mut().filter(|(_, t)| t.status == ToolStatus::Running) {
            if let (Some(since), Some(at)) = (since, tool.started_at.as_mut()) {
                *at += (now_ms - since.max(*at)).max(0.0);
            }
            ids.insert(id.clone());
        }
        self.rerender_tools(&ids);
        self.refresh_all()
    }

    pub fn apply_event(&mut self, event: &Value) -> Vec<SessionChange> {
        self.apply_event_at(event, None, unix_ms())
    }

    /// `sent_at` is when the daemon published it, by its own clock.
    pub fn apply_event_at(&mut self, event: &Value, sent_at: Option<f64>, now_ms: f64) -> Vec<SessionChange> {
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "agent_start" => return self.set_running(true),
            "agent_settled" => {
                self.remove_notice("retry");
                self.remove_notice("summarize");
                self.remove_notice("compaction");
                return self.set_running(false);
            }
            "message_start" => {
                let msg = &event["message"];
                if msg.get("role").and_then(Value::as_str) == Some("assistant") {
                    let seq = self.bump();
                    self.stream = Some(Stream { seq, timestamp: msg.get("timestamp").cloned(), parts: BTreeMap::new() });
                    return self.refresh_live();
                }
            }
            "message_update" => {
                self.stream_update(&event["assistantMessageEvent"]);
                return self.refresh_live();
            }
            "message_end" => return self.message_end(&event["message"]),
            "tool_execution_start" => {
                let Some(id) = event.get("toolCallId").and_then(Value::as_str) else { return Vec::new() };
                // A clock ahead of ours shows as an event from the future. One behind
                // looks just like an old event replayed, so that is left alone.
                let ahead = sent_at.map_or(0.0, |at| (at - now_ms).max(0.0));
                let started_at = event.get("startedAt").and_then(Value::as_f64).map(|at| at - ahead);
                let info = ToolInfo { status: ToolStatus::Running, detail: None, images: Vec::new(), started_at, took_ms: None };
                self.tools.insert(id.to_string(), info);
                return self.tool_changed(id);
            }
            "tool_execution_update" => {
                let Some(id) = event.get("toolCallId").and_then(Value::as_str) else { return Vec::new() };
                let detail = result_text(event.get("partialResult"));
                let images = images_of(event.get("partialResult"));
                self.update_tool(id, ToolStatus::Running, detail, images);
                return self.tool_changed(id);
            }
            "tool_execution_end" => {
                let Some(id) = event.get("toolCallId").and_then(Value::as_str) else { return Vec::new() };
                let error = event.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let detail = result_text(event.get("result"));
                let status = if error { ToolStatus::Error } else { ToolStatus::Ok };
                let images = images_of(event.get("result"));
                self.update_tool(id, status, detail, images);
                if let Some(tool) = self.tools.get_mut(id) {
                    tool.took_ms = event.get("durationMs").and_then(Value::as_f64).map(|ms| ms as u64);
                }
                return self.tool_changed(id);
            }
            "compaction_start" => {
                let reason = event.get("reason").and_then(Value::as_str).unwrap_or("");
                self.upsert_notice("compaction", format!("Compacting context ({reason})"), false);
                return self.refresh_live();
            }
            "compaction_end" => {
                self.remove_notice("compaction");
                if let Some(err) = event.get("errorMessage").and_then(Value::as_str) {
                    self.push_error_notice(format!("Compaction failed: {err}"));
                }
                return self.refresh_live();
            }
            "auto_retry_start" => {
                let attempt = event.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                let of = event.get("maxAttempts").and_then(Value::as_u64).map(|m| format!("/{m}")).unwrap_or_default();
                let err = event.get("errorMessage").and_then(Value::as_str).unwrap_or("request failed");
                self.upsert_notice("retry", format!("Retrying (attempt {attempt}{of}): {err}"), false);
                return self.refresh_live();
            }
            "auto_retry_end" => {
                self.remove_notice("retry");
                if event.get("success").and_then(Value::as_bool) == Some(false) {
                    let err = event.get("finalError").and_then(Value::as_str).unwrap_or("gave up");
                    self.push_error_notice(format!("Retry failed: {err}"));
                }
                return self.refresh_live();
            }
            "summarization_retry_scheduled" => {
                let err = event.get("errorMessage").and_then(Value::as_str).unwrap_or("request failed");
                self.upsert_notice("summarize", format!("Retrying summary: {err}"), false);
                return self.refresh_live();
            }
            "summarization_retry_finished" => {
                self.remove_notice("summarize");
                return self.refresh_live();
            }
            "extension_error" => {
                let err = event.get("error").and_then(Value::as_str).unwrap_or("extension error");
                self.push_error_notice(format!("Extension error: {err}"));
                return self.refresh_live();
            }
            _ => {}
        }
        Vec::new()
    }

    // -- internals ---------------------------------------------------------

    /// Keeps what is known of its timing. True when anything changed.
    fn update_tool(&mut self, id: &str, status: ToolStatus, detail: Option<String>, images: Vec<BlockImage>) -> bool {
        let before = self.tools.get(id);
        let (started_at, took_ms) = before.map_or((None, None), |t| (t.started_at, t.took_ms));
        let info = ToolInfo { status, detail, images, started_at, took_ms };
        let changed = before != Some(&info);
        self.tools.insert(id.to_string(), info);
        changed
    }

    fn bump(&mut self) -> u64 {
        self.next_seq += 1;
        self.next_seq
    }

    fn index(&mut self, rec: &EntryRec) {
        if let Some(k) = rec.value.get("message").and_then(msg_key) {
            self.entry_keys.insert(k);
        }
    }

    fn make_rec(&self, entry: &Value) -> Option<EntryRec> {
        let id = entry.get("id")?.as_str()?.to_string();
        let mut rec = EntryRec { id, value: entry.clone(), blocks: Vec::new(), tool_ids: Vec::new() };
        rec.tool_ids = tool_ids_of(entry.get("message"));
        rec.blocks = self.render_entry(&rec);
        Some(rec)
    }

    /// A persisted tool result settles its call.
    fn note_tool_result(&mut self, entry: &Value, changed: &mut HashSet<String>) {
        let Some(msg) = entry.get("message") else { return };
        if msg.get("role").and_then(Value::as_str) != Some("toolResult") {
            return;
        }
        let Some(id) = msg.get("toolCallId").and_then(Value::as_str) else { return };
        let error = msg.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let status = if error { ToolStatus::Error } else { ToolStatus::Ok };
        if self.update_tool(id, status, result_text(Some(msg)), images_of(Some(msg))) {
            changed.insert(id.to_string());
        }
    }

    fn render_entry(&self, rec: &EntryRec) -> Vec<Block> {
        let ctx = Ctx { tools: &self.tools, running: self.running, waiting: self.waiting_since.is_some() };
        match rec.value.get("type").and_then(Value::as_str) {
            Some("compaction") => {
                let tokens = rec.value.get("tokensBefore").and_then(Value::as_u64);
                let text = match tokens {
                    Some(t) => format!("Context compacted ({t} tokens before)"),
                    None => "Context compacted".to_string(),
                };
                vec![Block { id: format!("{}:0", rec.id), kind: BlockKind::Notice { error: false }, text, live: false }]
            }
            _ => match rec.value.get("message") {
                Some(m) => render_message(m, &rec.id, &ctx),
                None => Vec::new(),
            },
        }
    }

    fn rerender_tools(&mut self, ids: &HashSet<String>) {
        if ids.is_empty() {
            return;
        }
        for i in 0..self.entries.len() {
            if self.entries[i].tool_ids.iter().any(|t| ids.contains(t)) {
                let blocks = self.render_entry(&self.entries[i]);
                self.entries[i].blocks = blocks;
            }
        }
    }

    fn tool_changed(&mut self, id: &str) -> Vec<SessionChange> {
        let ids: HashSet<String> = std::iter::once(id.to_string()).collect();
        self.rerender_tools(&ids);
        self.refresh_all()
    }

    fn abandon_tools(&mut self) {
        let mut ids = HashSet::new();
        for (id, t) in self.tools.iter_mut() {
            if t.status == ToolStatus::Running {
                t.status = ToolStatus::Error;
                t.detail.get_or_insert_with(|| "no result (interrupted)".into());
                ids.insert(id.clone());
            }
        }
        self.rerender_tools(&ids);
    }

    /// The context the last finished reply used; none after a compaction.
    pub fn context_tokens(&self) -> Option<u64> {
        let live = self.live_msgs.iter().rev().map(|m| (false, &m.value));
        let settled = self.entries.iter().rev().map(|e| (e.value["type"] == "compaction", &e.value["message"]));
        for (compacted, msg) in live.chain(settled) {
            if compacted {
                return None;
            }
            // pi reports nothing useful for a reply that was cut off.
            if msg["role"] != "assistant" || matches!(msg["stopReason"].as_str(), Some("error" | "aborted")) {
                continue;
            }
            let usage = &msg["usage"];
            let count = |k: &str| usage[k].as_u64().unwrap_or(0);
            let parts = count("input") + count("output") + count("cacheRead") + count("cacheWrite");
            match count("totalTokens") {
                0 if parts == 0 => continue,
                0 => return Some(parts),
                total => return Some(total),
            }
        }
        None
    }

    fn stream_update(&mut self, ev: &Value) {
        if self.stream.is_none() {
            let seq = self.bump();
            self.stream = Some(Stream { seq, timestamp: None, parts: BTreeMap::new() });
        }
        let Some(stream) = self.stream.as_mut() else { return };
        let Some(ix) = ev.get("contentIndex").and_then(Value::as_u64) else { return };
        let delta = ev.get("delta").and_then(Value::as_str).unwrap_or("");
        let content = ev.get("content").and_then(Value::as_str);
        match ev.get("type").and_then(Value::as_str).unwrap_or("") {
            "text_start" => {
                stream.parts.insert(ix, Part::Text { text: String::new(), done: false });
            }
            "text_delta" => {
                if let Part::Text { text, .. } = stream.parts.entry(ix).or_insert(Part::Text { text: String::new(), done: false }) {
                    text.push_str(delta);
                }
            }
            "text_end" => {
                let p = stream.parts.entry(ix).or_insert(Part::Text { text: String::new(), done: false });
                if let Part::Text { text, done } = p {
                    if let Some(c) = content {
                        *text = c.to_string();
                    }
                    *done = true;
                }
            }
            "thinking_start" => {
                stream.parts.insert(ix, Part::Thinking { text: String::new(), done: false });
            }
            "thinking_delta" => {
                if let Part::Thinking { text, .. } = stream.parts.entry(ix).or_insert(Part::Thinking { text: String::new(), done: false }) {
                    text.push_str(delta);
                }
            }
            "thinking_end" => {
                let p = stream.parts.entry(ix).or_insert(Part::Thinking { text: String::new(), done: false });
                if let Part::Thinking { text, done } = p {
                    if let Some(c) = content {
                        *text = c.to_string();
                    }
                    *done = true;
                }
            }
            "toolcall_start" => {
                stream.parts.insert(ix, Part::Tool { id: None, name: None, args: Value::Null, done: false });
            }
            "toolcall_end" => {
                let call = &ev["toolCall"];
                stream.parts.insert(
                    ix,
                    Part::Tool {
                        id: call.get("id").and_then(Value::as_str).map(str::to_string),
                        name: call.get("name").and_then(Value::as_str).map(str::to_string),
                        args: call.get("arguments").cloned().unwrap_or(Value::Null),
                        done: true,
                    },
                );
            }
            // `toolcall_delta` is partial JSON: nothing to show until the end.
            _ => {}
        }
    }

    fn message_end(&mut self, msg: &Value) -> Vec<SessionChange> {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "system" || role.is_empty() {
            return Vec::new();
        }
        let seq = if role == "assistant" {
            match self.stream.take() {
                Some(s) => s.seq,
                None => self.bump(),
            }
        } else {
            self.bump()
        };
        let mut changed = HashSet::new();
        if role == "toolResult" {
            self.note_tool_result(&serde_json::json!({ "message": msg }), &mut changed);
        }
        let dup = msg_key(msg).is_some_and(|k| self.live_msgs.iter().any(|m| msg_key(&m.value).as_deref() == Some(&k)));
        if !dup {
            self.live_msgs.push(LiveMessage { seq, value: msg.clone() });
        }
        self.rerender_tools(&changed);
        self.refresh_all()
    }

    fn upsert_notice(&mut self, key: &str, text: String, error: bool) {
        match self.notices.iter_mut().find(|n| n.key == key) {
            Some(n) => {
                n.text = text;
                n.error = error;
            }
            None => self.notices.push(LiveNotice { key: key.to_string(), text, error }),
        }
    }

    fn push_error_notice(&mut self, text: String) {
        self.notice_seq += 1;
        let key = format!("err{}", self.notice_seq);
        self.notices.push(LiveNotice { key, text, error: true });
    }

    fn remove_notice(&mut self, key: &str) {
        self.notices.retain(|n| n.key != key);
    }

    fn render_base(&self) -> Vec<Block> {
        self.entries.iter().flat_map(|e| e.blocks.iter().cloned()).collect()
    }

    fn render_live(&self) -> Vec<Block> {
        let ctx = Ctx { tools: &self.tools, running: self.running, waiting: self.waiting_since.is_some() };
        let mut out = Vec::new();
        for m in &self.live_msgs {
            if msg_key(&m.value).is_some_and(|k| self.entry_keys.contains(&k)) {
                continue;
            }
            out.extend(render_message(&m.value, &format!("live:{}", m.seq), &ctx));
        }
        if let Some(s) = &self.stream {
            let landed = s.timestamp.as_ref().is_some_and(|t| {
                let head = format!("assistant:{t}:");
                self.entry_keys.iter().any(|k| k.starts_with(&head))
            });
            if !landed {
                out.extend(render_stream(s, &ctx));
            }
        }
        for n in &self.notices {
            out.push(Block {
                id: format!("live:notice:{}", n.key),
                kind: BlockKind::Notice { error: n.error },
                text: n.text.clone(),
                live: false,
            });
        }
        out
    }

    /// Re-renders from scratch after a bulk change (entries landed).
    fn rebuild(&mut self) {
        let keys = &self.entry_keys;
        self.live_msgs.retain(|m| !msg_key(&m.value).is_some_and(|k| keys.contains(&k)));
        self.base = self.render_base();
        self.live = self.render_live();
    }

    fn refresh_all(&mut self) -> Vec<SessionChange> {
        let keys = &self.entry_keys;
        self.live_msgs.retain(|m| !msg_key(&m.value).is_some_and(|k| keys.contains(&k)));
        let mut old = std::mem::take(&mut self.base);
        old.extend(std::mem::take(&mut self.live));
        self.base = self.render_base();
        self.live = self.render_live();
        let mut new = Vec::with_capacity(self.base.len() + self.live.len());
        new.extend(self.base.iter().cloned());
        new.extend(self.live.iter().cloned());
        diff(&old, &new)
    }

    /// Text deltas only touch the live part, so only that is compared.
    fn refresh_live(&mut self) -> Vec<SessionChange> {
        let old = std::mem::take(&mut self.live);
        self.live = self.render_live();
        let base = self.base.len();
        diff(&old, &self.live)
            .into_iter()
            .map(|c| match c {
                SessionChange::Insert { index, count } => SessionChange::Insert { index: index + base, count },
                SessionChange::Update { index } => SessionChange::Update { index: index + base },
                SessionChange::Remove { index, count } => SessionChange::Remove { index: index + base, count },
                SessionChange::Reset => SessionChange::Reset,
            })
            .collect()
    }
}

/// The smallest edit list between two block lists that a list view can apply
/// in order: common head and tail are untouched, the middle is updated in
/// place and then grown or shrunk.
pub fn diff(old: &[Block], new: &[Block]) -> Vec<SessionChange> {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let max_suffix = old.len().min(new.len()) - prefix;
    let suffix = old.iter().rev().zip(new.iter().rev()).take(max_suffix).take_while(|(a, b)| a == b).count();
    let old_mid = old.len() - prefix - suffix;
    let new_mid = new.len() - prefix - suffix;
    let shared = old_mid.min(new_mid);
    let mut out: Vec<SessionChange> = (0..shared).map(|i| SessionChange::Update { index: prefix + i }).collect();
    if new_mid > shared {
        out.push(SessionChange::Insert { index: prefix + shared, count: new_mid - shared });
    } else if old_mid > shared {
        out.push(SessionChange::Remove { index: prefix + shared, count: old_mid - shared });
    }
    out
}

struct Ctx<'a> {
    tools: &'a HashMap<String, ToolInfo>,
    running: bool,
    waiting: bool,
}

impl Ctx<'_> {
    fn images(&self, tool_id: &str) -> &[BlockImage] {
        self.tools.get(tool_id).map_or(&[], |t| &t.images)
    }
}

/// Identity of a message that has no id of its own: events carry none, so
/// role, timestamp and content are what a live copy shares with its entry.
fn msg_key(msg: &Value) -> Option<String> {
    let role = msg.get("role").and_then(Value::as_str)?;
    let ts = msg.get("timestamp").map(|t| t.to_string()).unwrap_or_default();
    let tail = if role == "toolResult" {
        msg.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string()
    } else {
        message_text(msg)
    };
    Some(format!("{role}:{ts}:{tail}"))
}

fn message_text(msg: &Value) -> String {
    match msg.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => msg.get("output").and_then(Value::as_str).unwrap_or("").to_string(),
    }
}

fn tool_ids_of(msg: Option<&Value>) -> Vec<String> {
    let Some(msg) = msg else { return Vec::new() };
    let Some(parts) = msg.get("content").and_then(Value::as_array) else { return Vec::new() };
    parts
        .iter()
        .filter(|p| p.get("type").and_then(Value::as_str) == Some("toolCall"))
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Text of a tool result (`{ content: [{type: "text", text}] }`), capped.
fn result_text(result: Option<&Value>) -> Option<String> {
    let parts = result?.get("content")?.as_array()?;
    let text: Vec<String> = parts
        .iter()
        .filter_map(|p| match p.get("type").and_then(Value::as_str) {
            Some("text") => p.get("text").and_then(Value::as_str).map(str::to_string),
            _ => None,
        })
        .collect();
    if text.is_empty() {
        return None;
    }
    Some(cap(text.join("\n")))
}

fn cap(mut s: String) -> String {
    if s.len() > DETAIL_CAP {
        let mut end = DETAIL_CAP;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
        s.push_str("\n... (truncated)");
    }
    s
}

fn render_message(msg: &Value, prefix: &str, ctx: &Ctx) -> Vec<Block> {
    let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
    let mut out = Vec::new();
    let push = |kind: BlockKind, text: String, out: &mut Vec<Block>| {
        let id = next_id(prefix, out);
        out.push(Block { id, kind, text, live: false });
    };
    match role {
        "user" => {
            let text = message_text(msg);
            if !text.trim().is_empty() {
                push(BlockKind::User, text, &mut out);
            }
            push_images(prefix, &images_of(Some(msg)), true, &mut out);
        }
        "assistant" => {
            for part in msg.get("content").and_then(Value::as_array).into_iter().flatten() {
                match part.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        for p in split_text(part.get("text").and_then(Value::as_str).unwrap_or("")) {
                            push(p.kind, p.text, &mut out);
                        }
                    }
                    Some("thinking") => {
                        let t = part.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if !t.trim().is_empty() {
                            push(BlockKind::Thinking, t.to_string(), &mut out);
                        }
                    }
                    Some("toolCall") => {
                        let id = part.get("id").and_then(Value::as_str).unwrap_or("");
                        let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let (kind, text) = tool_block(id, name, part.get("arguments"), ctx);
                        push(kind, text, &mut out);
                        push_images(prefix, ctx.images(id), false, &mut out);
                    }
                    _ => {}
                }
            }
            match msg.get("stopReason").and_then(Value::as_str) {
                Some("error") => {
                    let raw = msg.get("errorMessage").and_then(Value::as_str).unwrap_or("");
                    let text = if raw.trim().is_empty() { "The model request failed.".to_string() } else { readable_error(raw) };
                    push(BlockKind::Notice { error: true }, text, &mut out);
                }
                Some("aborted") => push(BlockKind::Notice { error: false }, "Interrupted".into(), &mut out),
                _ => {}
            }
        }
        "bashExecution" => {
            let command = msg.get("command").and_then(Value::as_str).unwrap_or("");
            let output = cap(msg.get("output").and_then(Value::as_str).unwrap_or("").to_string());
            let code = msg.get("exitCode").and_then(Value::as_i64);
            let status = if code.unwrap_or(1) == 0 { ToolStatus::Ok } else { ToolStatus::Error };
            let kind = BlockKind::Tool {
                name: "bash".into(),
                summary: format!("$ {}", one_line(command)),
                command: Some(cap(command.to_string())),
                status,
                detail: Some(output.clone()).filter(|o| !o.is_empty()),
                time: ToolTime::default(),
            };
            push(kind, output, &mut out);
        }
        _ => {}
    }
    out
}

/// Numbered without the images: those arrive after a call's result does, and
/// must not rename the blocks behind them.
fn next_id(prefix: &str, out: &[Block]) -> String {
    let n = out.iter().filter(|b| !matches!(b.kind, BlockKind::Image { .. })).count();
    format!("{prefix}:{n}")
}

fn push_images(prefix: &str, images: &[BlockImage], from_user: bool, out: &mut Vec<Block>) {
    let after = next_id(prefix, out);
    for (n, image) in images.iter().enumerate() {
        out.push(Block {
            id: format!("{after}:image{n}"),
            kind: BlockKind::Image { image: image.clone(), from_user },
            text: "[image]".into(),
            live: false,
        });
    }
}

/// The images among a message's or tool result's content.
fn images_of(content_of: Option<&Value>) -> Vec<BlockImage> {
    let parts = content_of.and_then(|c| c.get("content")).and_then(Value::as_array);
    let images = parts.into_iter().flatten().filter(|p| p.get("type").and_then(Value::as_str) == Some("image"));
    images
        .filter_map(|p| {
            let text = |k: &str| p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
            let px = |k: &str| p.get(k).and_then(Value::as_u64).map(|n| n as u32);
            let source = text("ref").map(ImageSource::Stored).or_else(|| text("data").map(ImageSource::Inline))?;
            Some(BlockImage { source, size: px("width").zip(px("height")) })
        })
        .collect()
}

fn tool_block(id: &str, name: &str, args: Option<&Value>, ctx: &Ctx) -> (BlockKind, String) {
    let info = ctx.tools.get(id);
    let status = match info {
        Some(i) => i.status,
        None if ctx.running => ToolStatus::Running,
        None => ToolStatus::Error,
    };
    let detail = info.and_then(|i| i.detail.clone());
    let text = detail.clone().unwrap_or_default();
    let is_bash = name == "bash";
    let command = if is_bash { bash_command(&parsed_args(args)).map(|c| cap(c.to_string())) } else { None };
    let time = ToolTime {
        started_at: info.and_then(|i| i.started_at),
        took_ms: info.and_then(|i| i.took_ms),
        // In seconds for bash; another tool may mean something else by it.
        timeout_secs: parsed_args(args).get("timeout").and_then(Value::as_f64).filter(|_| is_bash),
        waiting: ctx.waiting && status == ToolStatus::Running,
    };
    (BlockKind::Tool { name: name.to_string(), summary: tool_summary(name, args), command, status, detail, time }, text)
}

fn render_stream(s: &Stream, ctx: &Ctx) -> Vec<Block> {
    let prefix = format!("live:{}", s.seq);
    let mut out: Vec<Block> = Vec::new();
    let last = s.parts.len().saturating_sub(1);
    for (n, part) in s.parts.values().enumerate() {
        let is_last = n == last;
        let start = out.len();
        match part {
            Part::Text { text, done } => {
                for p in split_text(text) {
                    let id = next_id(&prefix, &out);
                    out.push(Block { id, kind: p.kind, text: p.text, live: false });
                }
                if is_last && !done {
                    if let Some(b) = out[start..].last_mut() {
                        b.live = true;
                    }
                }
            }
            Part::Thinking { text, done } => {
                if !text.trim().is_empty() {
                    let id = next_id(&prefix, &out);
                    out.push(Block { id, kind: BlockKind::Thinking, text: text.clone(), live: is_last && !done });
                }
            }
            Part::Tool { id, name, args, done } => {
                // The name is only known at `toolcall_end`.
                if let (true, Some(name)) = (*done, name) {
                    let (kind, text) = tool_block(id.as_deref().unwrap_or(""), name, Some(args), ctx);
                    let bid = next_id(&prefix, &out);
                    out.push(Block { id: bid, kind, text, live: false });
                    push_images(&prefix, ctx.images(id.as_deref().unwrap_or("")), false, &mut out);
                }
            }
        }
    }
    out
}

/// A call still streaming has its arguments as JSON text.
fn parsed_args(args: Option<&Value>) -> Cow<'_, Value> {
    match args {
        Some(Value::String(s)) => Cow::Owned(serde_json::from_str(s).unwrap_or(Value::Null)),
        Some(v) => Cow::Borrowed(v),
        None => Cow::Owned(Value::Null),
    }
}

fn bash_command(args: &Value) -> Option<&str> {
    ["command", "cmd"].iter().find_map(|k| args.get(*k).and_then(Value::as_str))
}

/// The one-line form of a tool call: what it did, to what.
pub fn tool_summary(name: &str, args: Option<&Value>) -> String {
    let args = &*parsed_args(args);
    let field = |keys: &[&str]| keys.iter().find_map(|k| args.get(*k).and_then(Value::as_str)).map(str::to_string);
    match name {
        "read" | "edit" | "write" => {
            if let Some(path) = field(&["path", "file_path", "filePath"]) {
                return format!("{name} {path}");
            }
        }
        "bash" => {
            if let Some(command) = bash_command(args) {
                return format!("bash {}", one_line(command));
            }
        }
        // The question is the point; its options show on the card.
        "ask_user" => {
            if let Some(question) = field(&["question"]) {
                return format!("ask_user {}", first_line(&question));
            }
        }
        "panel" => {
            if let Some(action) = field(&["action"]) {
                let subject = field(&["path", "title", "id"]).unwrap_or_default();
                return format!("panel {action} {subject}").trim_end().to_string();
            }
        }
        "agent" => {
            if let Some(action) = field(&["action"]) {
                let subject = field(&["prompt", "id"]).unwrap_or_default();
                return format!("agent {action} {}", first_line(&subject)).trim_end().to_string();
            }
        }
        _ => {}
    }
    let compact = match args {
        Value::Null => String::new(),
        Value::Object(o) if o.is_empty() => String::new(),
        v => v.to_string(),
    };
    if compact.is_empty() {
        return name.to_string();
    }
    let mut s = format!("{name} {compact}");
    if s.chars().count() > 100 {
        s = s.chars().take(99).collect::<String>() + "…";
    }
    s
}

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("").trim()
}

const ONE_LINE_MAX: usize = 300;

/// Every line of a command, as the first is often only a `cd`.
fn one_line(command: &str) -> String {
    let lines: Vec<_> = command.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let joined = lines.join(" \u{23ce} ");
    match joined.char_indices().nth(ONE_LINE_MAX) {
        Some((end, _)) => format!("{}\u{2026}", &joined[..end]),
        None => joined,
    }
}

/// pi reports HTTP failures as `<status>: <json body>`; the body's message is the sentence a person needs.
fn readable_error(raw: &str) -> String {
    let t = raw.trim();
    let digits = t.chars().take_while(char::is_ascii_digit).count();
    if digits == 3 {
        let rest = t[3..].trim_start_matches(':').trim();
        if let Ok(v) = serde_json::from_str::<Value>(rest) {
            let msg = v.pointer("/error/message").or_else(|| v.get("message")).and_then(Value::as_str);
            if let Some(m) = msg.filter(|m| !m.trim().is_empty()) {
                return format!("{}: {}", &t[..3], m.trim());
            }
        }
    }
    t.to_string()
}

/// A markdown document as the blocks a reply with the same text would have.
pub fn document(text: &str) -> Vec<Block> {
    let pieces = split_text(text).into_iter().enumerate();
    pieces.map(|(n, p)| Block { id: n.to_string(), kind: p.kind, text: p.text, live: false }).collect()
}

struct Piece {
    kind: BlockKind,
    text: String,
}

/// Assistant prose into paragraphs and fenced code, splitting on blank lines
/// outside fences. An unclosed fence (a streaming reply) is a code block so far.
fn split_text(text: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let mut para: Vec<&str> = Vec::new();
    let mut fence: Option<(char, usize, Option<String>, Vec<&str>)> = None;

    fn flush(para: &mut Vec<&str>, pieces: &mut Vec<Piece>) {
        if !para.is_empty() {
            pieces.push(Piece { kind: BlockKind::Assistant, text: para.join("\n") });
            para.clear();
        }
    }

    for line in text.split('\n') {
        let trimmed = line.trim_start();
        if let Some((ch, len, _, body)) = fence.as_mut() {
            let run = trimmed.chars().take_while(|c| c == ch).count();
            if run >= *len && trimmed[run * ch.len_utf8()..].trim().is_empty() {
                let (_, _, lang, body) = fence.take().unwrap();
                pieces.push(Piece { kind: BlockKind::Code { lang }, text: body.join("\n") });
            } else {
                body.push(line);
            }
            continue;
        }
        let marker = trimmed.chars().next().filter(|c| *c == '`' || *c == '~');
        if let Some(ch) = marker {
            let run = trimmed.chars().take_while(|c| *c == ch).count();
            if run >= 3 {
                flush(&mut para, &mut pieces);
                let info = trimmed[run * ch.len_utf8()..].trim();
                let lang = info.split_whitespace().next().map(str::to_string);
                fence = Some((ch, run, lang, Vec::new()));
                continue;
            }
        }
        if line.trim().is_empty() {
            flush(&mut para, &mut pieces);
        } else {
            para.push(line);
        }
    }
    flush(&mut para, &mut pieces);
    if let Some((_, _, lang, body)) = fence {
        pieces.push(Piece { kind: BlockKind::Code { lang }, text: body.join("\n") });
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(id: &str, text: &str, ts: u64) -> Value {
        json!({ "id": id, "type": "message", "message": { "role": "user", "content": [{ "type": "text", "text": text }], "timestamp": ts } })
    }

    fn assistant(id: &str, content: Value, ts: u64) -> Value {
        json!({ "id": id, "type": "message", "message": { "role": "assistant", "content": content, "timestamp": ts } })
    }

    fn texts(t: &Transcript) -> Vec<String> {
        t.blocks().iter().map(|b| b.text.clone()).collect()
    }

    #[test]
    fn prose_splits_on_blank_lines_and_fences() {
        let body = "First para\nstill first\n\nSecond\n\n```rust\nfn main() {\n\n    println!();\n}\n```\n\nAfter";
        let mut t = Transcript::new();
        t.replace_entries(&[assistant("e1", json!([{ "type": "text", "text": body }]), 1)], 0, 1);
        let b = t.blocks();
        assert_eq!(b.len(), 4);
        assert_eq!(b[0].text, "First para\nstill first");
        assert_eq!(b[1].text, "Second");
        assert_eq!(b[2].kind, BlockKind::Code { lang: Some("rust".into()) });
        assert_eq!(b[2].text, "fn main() {\n\n    println!();\n}");
        assert_eq!(b[3].kind, BlockKind::Assistant);
        let ids: Vec<_> = b.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["e1:0", "e1:1", "e1:2", "e1:3"]);
    }

    #[test]
    fn thinking_and_error_turns() {
        let mut t = Transcript::new();
        let mut failed = assistant("e2", json!([]), 2);
        failed["message"]["stopReason"] = json!("error");
        failed["message"]["errorMessage"] = json!("429: {\"error\":{\"message\":\"slow down\"}}");
        t.replace_entries(
            &[
                user("e0", "hi", 0),
                assistant("e1", json!([{ "type": "thinking", "thinking": "hmm" }, { "type": "text", "text": "yo" }]), 1),
                failed,
            ],
            0,
            3,
        );
        let b = t.blocks();
        assert_eq!(b[0].kind, BlockKind::User);
        assert_eq!(b[1].kind, BlockKind::Thinking);
        assert_eq!(b[2].kind, BlockKind::Assistant);
        assert_eq!(b[3].kind, BlockKind::Notice { error: true });
        assert_eq!(b[3].text, "429: slow down");
    }

    #[test]
    fn tool_calls_summarise_and_take_status_from_results() {
        let calls = json!([
            { "type": "toolCall", "id": "t1", "name": "read", "arguments": { "path": "src/inbox.rs" } },
            { "type": "toolCall", "id": "t2", "name": "bash", "arguments": { "command": "ls -la\necho hi" } },
            { "type": "toolCall", "id": "t3", "name": "edit", "arguments": { "path": "a.rs", "edits": [] } },
            { "type": "toolCall", "id": "t4", "name": "grep", "arguments": { "pattern": "x" } },
        ]);
        let result = |id: &str, call: &str, text: &str, err: bool| {
            json!({ "id": id, "type": "message", "message": { "role": "toolResult", "toolCallId": call, "toolName": "x",
                "content": [{ "type": "text", "text": text }], "isError": err } })
        };
        let mut t = Transcript::new();
        t.replace_entries(
            &[
                assistant("e1", calls, 1),
                result("e2", "t1", "file body", false),
                result("e3", "t2", "boom", true),
                result("e4", "t3", "ok", false),
            ],
            0,
            4,
        );
        let tools: Vec<_> = t
            .blocks()
            .into_iter()
            .filter_map(|b| match b.kind {
                BlockKind::Tool { summary, status, detail, .. } => Some((summary, status, detail)),
                _ => None,
            })
            .collect();
        assert_eq!(tools[0], ("read src/inbox.rs".into(), ToolStatus::Ok, Some("file body".into())));
        assert_eq!(tools[1], ("bash ls -la \u{23ce} echo hi".into(), ToolStatus::Error, Some("boom".into())));
        assert_eq!(tools[2].0, "edit a.rs");
        // No result and the agent idle: it can never finish.
        assert_eq!(tools[3].0, "grep {\"pattern\":\"x\"}");
        assert_eq!(tools[3].1, ToolStatus::Error);
        // Results are not blocks of their own.
        assert_eq!(t.blocks().len(), 4);
    }

    #[test]
    fn a_shell_call_keeps_its_whole_command() {
        let script = "cd ~/Code/PiOS\n\n  cargo test";
        let command_and_summary = |entry: Value| {
            let mut t = Transcript::new();
            t.replace_entries(&[entry], 0, 1);
            match t.blocks()[0].kind.clone() {
                BlockKind::Tool { command, summary, .. } => (command, summary),
                k => panic!("{k:?}"),
            }
        };
        let call = |name: &str, args: Value| assistant("e", json!([{ "type": "toolCall", "id": "c", "name": name, "arguments": args }]), 1);

        let (command, summary) = command_and_summary(call("bash", json!({ "command": script })));
        assert_eq!(command.as_deref(), Some(script));
        assert_eq!(summary, "bash cd ~/Code/PiOS \u{23ce} cargo test");

        let by_user = json!({ "id": "e", "type": "message", "message": { "role": "bashExecution", "command": script, "output": "", "exitCode": 0 } });
        let (command, summary) = command_and_summary(by_user);
        assert_eq!(command.as_deref(), Some(script));
        assert_eq!(summary, "$ cd ~/Code/PiOS \u{23ce} cargo test");

        assert_eq!(command_and_summary(call("read", json!({ "path": "a.rs" }))).0, None);
    }

    #[test]
    fn a_long_command_is_cut_in_its_summary_only() {
        let long = "\u{e9}".repeat(ONE_LINE_MAX + 1);
        assert_eq!(one_line(&long), format!("{}\u{2026}", "\u{e9}".repeat(ONE_LINE_MAX)));
    }

    fn live_turn(t: &mut Transcript) -> Vec<Vec<SessionChange>> {
        let mut out = Vec::new();
        let mut ev = |t: &mut Transcript, v: Value| out.push(t.apply_event(&v));
        ev(t, json!({ "type": "agent_start" }));
        ev(t, json!({ "type": "message_start", "message": { "role": "user", "content": [{ "type": "text", "text": "go" }], "timestamp": 10 } }));
        ev(t, json!({ "type": "message_end", "message": { "role": "user", "content": [{ "type": "text", "text": "go" }], "timestamp": 10 } }));
        ev(t, json!({ "type": "message_start", "message": { "role": "assistant", "content": [], "timestamp": 11 } }));
        ev(t, json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_start", "contentIndex": 0 } }));
        for d in ["Hello ", "world\n\n", "second ", "para"] {
            ev(t, json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": d } }));
        }
        out
    }

    #[test]
    fn streaming_touches_only_the_tail_and_ids_stay_put() {
        let mut t = Transcript::new();
        t.replace_entries(&[user("e0", "earlier", 1), assistant("e1", json!([{ "type": "text", "text": "ok" }]), 2)], 0, 2);
        let changes = live_turn(&mut t);
        let b = t.blocks();
        assert_eq!(texts(&t), ["earlier", "ok", "go", "Hello world", "second para"]);
        assert!(b[4].live && !b[3].live);
        assert_eq!(b[3].id, b[3].id.clone());
        assert!(b[2].id.starts_with("live:") && b[3].id.starts_with("live:"));
        // Every change after the first two blocks is at index >= 2.
        for c in changes.iter().flatten() {
            match c {
                SessionChange::Insert { index, .. } | SessionChange::Update { index } | SessionChange::Remove { index, .. } => {
                    assert!(*index >= 2, "{c:?} touched settled history")
                }
                SessionChange::Reset => panic!("live events never reset"),
            }
        }
        // One more delta changes exactly the last block.
        let ids_before: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        let c = t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": "!" } }));
        assert_eq!(c, vec![SessionChange::Update { index: 4 }]);
        let ids_after: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        assert_eq!(ids_before, ids_after);
    }

    #[test]
    fn a_new_paragraph_appends_an_insert() {
        let mut t = Transcript::new();
        live_turn(&mut t);
        let c = t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": "\n\nthird" } }));
        assert!(c.contains(&SessionChange::Insert { index: 3, count: 1 }), "{c:?}");
    }

    #[test]
    fn unclosed_fence_streams_as_code_then_closes() {
        let mut t = Transcript::new();
        t.apply_event(&json!({ "type": "message_start", "message": { "role": "assistant", "content": [], "timestamp": 1 } }));
        let delta = |t: &mut Transcript, d: &str| {
            t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_delta", "contentIndex": 0, "delta": d } }))
        };
        delta(&mut t, "Look:\n```py\nprint(1)");
        let b = t.blocks();
        assert_eq!(b[1].kind, BlockKind::Code { lang: Some("py".into()) });
        assert_eq!(b[1].text, "print(1)");
        delta(&mut t, "\n```\ndone");
        let b = t.blocks();
        assert_eq!(b.len(), 3);
        assert_eq!(b[2].text, "done");
    }

    #[test]
    fn landed_entries_replace_live_blocks_in_place() {
        let mut t = Transcript::new();
        t.replace_entries(&[user("e0", "earlier", 1)], 0, 1);
        live_turn(&mut t);
        t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "text_end", "contentIndex": 0, "content": "Hello world\n\nsecond para" } }));
        t.apply_event(&json!({ "type": "message_end", "message": { "role": "assistant", "content": [{ "type": "text", "text": "Hello world\n\nsecond para" }], "timestamp": 11 } }));
        let live_ids: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        assert!(live_ids[1].starts_with("live:"), "{live_ids:?}");
        t.apply_event(&json!({ "type": "agent_settled" }));

        let changes = t.append_entries(
            &[
                user("e1", "go", 10),
                assistant("e2", json!([{ "type": "text", "text": "Hello world\n\nsecond para" }]), 11),
            ],
            3,
        );
        let ids: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        assert_eq!(ids, ["e0:0", "e1:0", "e2:0", "e2:1"]);
        assert_eq!(texts(&t), ["earlier", "go", "Hello world", "second para"]);
        assert!(changes.iter().all(|c| !matches!(c, SessionChange::Reset)));
        assert!(t.blocks().iter().all(|b| !b.live));
        // Applying the same delta again changes nothing.
        assert!(t.append_entries(&[user("e1", "go", 10)], 3).is_empty());
    }

    #[test]
    fn live_tool_call_runs_then_ends() {
        let mut t = Transcript::new();
        t.apply_event(&json!({ "type": "agent_start" }));
        t.apply_event(&json!({ "type": "message_start", "message": { "role": "assistant", "content": [], "timestamp": 5 } }));
        t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "toolcall_start", "contentIndex": 0 } }));
        t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "toolcall_delta", "contentIndex": 0, "delta": "{\"pa" } }));
        assert!(t.blocks().is_empty(), "no name yet, nothing to show");
        t.apply_event(&json!({ "type": "message_update", "assistantMessageEvent": { "type": "toolcall_end", "contentIndex": 0,
            "toolCall": { "id": "c1", "name": "read", "arguments": { "path": "x.txt" } } } }));
        let status = |t: &Transcript| match &t.blocks()[0].kind {
            BlockKind::Tool { status, summary, .. } => (*status, summary.clone()),
            k => panic!("{k:?}"),
        };
        assert_eq!(status(&t), (ToolStatus::Running, "read x.txt".into()));
        t.apply_event(&json!({ "type": "message_end", "message": { "role": "assistant", "content": [
            { "type": "toolCall", "id": "c1", "name": "read", "arguments": { "path": "x.txt" } }], "timestamp": 5 } }));
        t.apply_event(&json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "read" }));
        let id_before = t.blocks()[0].id.clone();
        let c = t.apply_event(&json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "read",
            "result": { "content": [{ "type": "text", "text": "contents" }] } }));
        assert_eq!(c, vec![SessionChange::Update { index: 0 }]);
        assert_eq!(status(&t).0, ToolStatus::Ok);
        assert_eq!(t.blocks()[0].id, id_before);
    }

    #[test]
    fn a_call_is_timed_without_the_wait_for_the_user() {
        let mut t = Transcript::new();
        t.set_running(true);
        let call = json!([{ "type": "toolCall", "id": "c1", "name": "bash", "arguments": { "command": "make", "timeout": 120 } }]);
        t.replace_entries(&[assistant("e1", call, 1)], 0, 1);
        let time = |t: &Transcript| match &t.blocks()[0].kind {
            BlockKind::Tool { time, .. } => *time,
            k => panic!("{k:?}"),
        };
        assert_eq!(time(&t).running_text(9e12), "running", "not seen to start");
        let start = json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash", "startedAt": 100_000 });
        // Replayed a minute later: its age is the call's, not the clocks'.
        t.apply_event_at(&start, Some(100_000.0), 160_000.0);
        assert_eq!(time(&t).running_text(165_000.0), "running 1m 5s of 2m");
        // From a machine whose clock is ten seconds ahead.
        t.apply_event_at(&start, Some(100_000.0), 90_000.0);
        assert_eq!(time(&t).running_text(93_000.0), "running 3s of 2m");
        assert_eq!(time(&t).running_text(90_200.0), "running", "too soon to say");

        assert!(!t.set_waiting(true, 95_000.0).is_empty());
        assert_eq!(time(&t).running_text(99_000.0), "waiting for you");
        t.set_waiting(false, 195_000.0);
        assert_eq!(time(&t).running_text(196_000.0), "running 6s of 2m");

        let update = json!({ "type": "tool_execution_update", "toolCallId": "c1", "partialResult": { "content": [{ "type": "text", "text": "cc" }] } });
        t.apply_event(&update);
        assert_eq!(time(&t).running_text(197_000.0), "running 7s of 2m", "output doesn't restart it");
        t.apply_event(&json!({ "type": "tool_execution_end", "toolCallId": "c1", "durationMs": 7_400, "result": { "content": [] } }));
        assert_eq!(time(&t).took_text().as_deref(), Some("7s"));
        let result = json!({ "id": "e2", "type": "message", "message": { "role": "toolResult", "toolCallId": "c1", "content": [] } });
        t.append_entries(&[result], 2);
        assert_eq!(time(&t).took_text().as_deref(), Some("7s"), "the entry has no timing of its own");
        let took = |ms| ToolTime { took_ms: Some(ms), ..Default::default() }.took_text();
        assert_eq!((took(300), took(3_720_000)), (None, Some("1h 2m".into())));
    }

    #[test]
    fn a_tool_in_persisted_history_updates_when_its_live_result_lands() {
        let mut t = Transcript::new();
        t.set_running(true);
        t.replace_entries(
            &[assistant("e1", json!([{ "type": "toolCall", "id": "c9", "name": "bash", "arguments": { "command": "sleep 5" } }]), 1)],
            0,
            1,
        );
        let kind = |t: &Transcript| match &t.blocks()[0].kind {
            BlockKind::Tool { status, .. } => *status,
            _ => panic!(),
        };
        assert_eq!(kind(&t), ToolStatus::Running);
        let c = t.apply_event(&json!({ "type": "tool_execution_end", "toolCallId": "c9", "toolName": "bash", "isError": true,
            "result": { "content": [{ "type": "text", "text": "nope" }] } }));
        assert_eq!(c, vec![SessionChange::Update { index: 0 }]);
        assert_eq!(kind(&t), ToolStatus::Error);
    }

    #[test]
    fn images_follow_their_tool_call_or_prompt_and_leave_ids_alone() {
        let image = json!({ "type": "image", "data": "", "ref": "ab.png", "mimeType": "image/png", "width": 800, "height": 450 });
        let call = |id: &str| json!({ "type": "toolCall", "id": id, "name": "read", "arguments": { "path": "a.png" } });
        let mut t = Transcript::new();
        t.set_running(true);
        t.replace_entries(&[assistant("e1", json!([call("c1"), { "type": "text", "text": "and" }]), 1)], 0, 1);
        let ids = |t: &Transcript| t.blocks().iter().map(|b| b.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&t), ["e1:0", "e1:1"]);
        let c = t.apply_event(&json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "read",
            "result": { "content": [{ "type": "text", "text": "Read image file" }, image] } }));
        assert_eq!(ids(&t), ["e1:0", "e1:1:image0", "e1:1"]);
        assert!(c.contains(&SessionChange::Insert { index: 1, count: 1 }), "{c:?}");
        let shown = BlockImage { source: ImageSource::Stored("ab.png".into()), size: Some((800, 450)) };
        assert_eq!(t.blocks()[1].kind, BlockKind::Image { image: shown, from_user: false });

        let small = json!({ "type": "image", "data": "aGk=", "mimeType": "image/png" });
        let prompt = json!({ "id": "e2", "type": "message", "message": { "role": "user", "content": [{ "type": "text", "text": "" }, small], "timestamp": 2 } });
        t.replace_entries(&[prompt], 0, 1);
        let shown = BlockImage { source: ImageSource::Inline("aGk=".into()), size: None };
        assert_eq!(t.blocks().len(), 1, "no empty bubble");
        assert_eq!(t.blocks()[0].kind, BlockKind::Image { image: shown, from_user: true });
    }

    #[test]
    fn context_comes_from_the_last_whole_reply_since_a_compaction() {
        let reply = |id: &str, usage: Value, stop: &str| {
            json!({ "id": id, "type": "message", "message": { "role": "assistant", "content": [], "timestamp": 1, "usage": usage, "stopReason": stop } })
        };
        let first = reply("e1", json!({ "input": 10, "output": 5, "cacheRead": 100, "cacheWrite": 0 }), "stop");
        let cut_off = reply("e2", json!({ "totalTokens": 7 }), "aborted");
        let mut t = Transcript::new();
        t.replace_entries(&[first.clone(), cut_off], 0, 2);
        assert_eq!(t.context_tokens(), Some(115));
        t.replace_entries(&[first, json!({ "id": "c", "type": "compaction", "summary": "s" })], 0, 2);
        assert_eq!(t.context_tokens(), None);
        t.apply_event(&json!({ "type": "message_end", "message": { "role": "assistant", "content": [], "timestamp": 3, "usage": { "totalTokens": 40 } } }));
        assert_eq!(t.context_tokens(), Some(40));
    }

    #[test]
    fn long_tool_output_is_capped() {
        let big = "x".repeat(DETAIL_CAP + 500);
        let mut t = Transcript::new();
        t.apply_event(&json!({ "type": "tool_execution_end", "toolCallId": "c", "toolName": "bash",
            "result": { "content": [{ "type": "text", "text": big }] } }));
        t.replace_entries(&[assistant("e", json!([{ "type": "toolCall", "id": "c", "name": "bash", "arguments": {} }]), 1)], 0, 1);
        match &t.blocks()[0].kind {
            BlockKind::Tool { detail: Some(d), .. } => assert!(d.len() < DETAIL_CAP + 40 && d.ends_with("(truncated)")),
            k => panic!("{k:?}"),
        }
    }

    #[test]
    fn retries_and_compaction_are_notices() {
        let mut t = Transcript::new();
        t.apply_event(&json!({ "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "errorMessage": "overloaded" }));
        assert_eq!(t.blocks()[0].kind, BlockKind::Notice { error: false });
        assert!(t.blocks()[0].text.contains("attempt 1/3"));
        t.apply_event(&json!({ "type": "auto_retry_end", "success": false, "finalError": "gave up" }));
        assert_eq!(t.blocks().len(), 1);
        assert_eq!(t.blocks()[0].kind, BlockKind::Notice { error: true });
        t.apply_event(&json!({ "type": "compaction_start", "reason": "threshold" }));
        assert_eq!(t.blocks().len(), 2);
        t.apply_event(&json!({ "type": "compaction_end" }));
        assert_eq!(t.blocks().len(), 1);
        let entry = json!({ "id": "c1", "type": "compaction", "tokensBefore": 9000, "summary": "s" });
        t.replace_entries(&[entry], 0, 1);
        assert_eq!(t.blocks()[0].kind, BlockKind::Notice { error: false });
        assert!(t.blocks()[0].text.contains("compacted"));
    }

    #[test]
    fn older_pages_prepend_without_moving_ids() {
        let mut t = Transcript::new();
        t.replace_entries(&[user("e5", "five", 5), user("e6", "six", 6)], 5, 7);
        assert!(t.has_older());
        let before: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        let c = t.prepend_entries(&[user("e3", "three", 3), user("e4", "four", 4)], 3);
        assert_eq!(c, vec![SessionChange::Insert { index: 0, count: 2 }]);
        let after: Vec<_> = t.blocks().iter().map(|b| b.id.clone()).collect();
        assert_eq!(&after[2..], &before[..]);
        assert_eq!(t.offset(), 3);
        t.prepend_entries(&[user("e0", "z", 0), user("e1", "o", 1), user("e2", "t", 2)], 0);
        assert!(!t.has_older());
        assert_eq!(t.blocks().len(), 7);
    }

    #[test]
    fn replacing_entries_is_a_reset_and_dedupes_live_copies() {
        let mut t = Transcript::new();
        t.apply_event(&json!({ "type": "message_end", "message": { "role": "user", "content": "go", "timestamp": 7 } }));
        assert_eq!(t.blocks().len(), 1);
        let c = t.replace_entries(&[user("e1", "go", 7)], 0, 1);
        assert_eq!(c, vec![SessionChange::Reset]);
        assert_eq!(t.blocks().len(), 1);
        assert_eq!(t.blocks()[0].id, "e1:0");
    }

    #[test]
    fn diff_cases() {
        let b = |id: &str, text: &str| Block { id: id.into(), kind: BlockKind::User, text: text.into(), live: false };
        let a = vec![b("1", "a"), b("2", "b"), b("3", "c")];
        assert!(diff(&a, &a).is_empty());
        let mut c = a.clone();
        c[1].text = "B".into();
        assert_eq!(diff(&a, &c), vec![SessionChange::Update { index: 1 }]);
        assert_eq!(diff(&a, &a[..1]), vec![SessionChange::Remove { index: 1, count: 2 }]);
        assert_eq!(diff(&a[..2], &a), vec![SessionChange::Insert { index: 2, count: 1 }]);
        assert_eq!(diff(&[], &a), vec![SessionChange::Insert { index: 0, count: 3 }]);
    }

    #[test]
    fn bad_events_do_not_panic() {
        let mut t = Transcript::new();
        for v in [json!({}), json!({ "type": "message_update" }), json!({ "type": "tool_execution_end" }), json!(null), json!({ "type": 5 }),
            json!({ "type": "message_end", "message": 3 })] {
            t.apply_event(&v);
        }
        t.replace_entries(&[json!({ "nope": 1 }), json!({ "id": "x", "type": "message", "message": { "role": "assistant", "content": "str" } })], 0, 2);
        assert!(t.blocks().is_empty());
    }
}

#[cfg(test)]
mod ask_summary_tests {
    #[test]
    fn ask_user_shows_its_question() {
        let args = serde_json::json!({"question": "Which order?\nmore", "options": ["a", "b"]});
        assert_eq!(super::tool_summary("ask_user", Some(&args)), "ask_user Which order?");
        let args = serde_json::json!({ "action": "spawn", "prompt": "Find the test\nthat flakes", "worktree": true });
        assert_eq!(super::tool_summary("agent", Some(&args)), "agent spawn Find the test");
        assert_eq!(super::tool_summary("agent", Some(&serde_json::json!({ "action": "status" }))), "agent status");
        let args = serde_json::json!({ "action": "show", "path": "src/a.rs:3" });
        assert_eq!(super::tool_summary("panel", Some(&args)), "panel show src/a.rs:3");
    }
}
