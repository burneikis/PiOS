//! Frames that change something, written to disk before they are sent and
//! removed only when the daemon answers. Replayed in order after a reconnect.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

pub const OUTBOX_VERSION: u64 = 1;

/// Frame types that may wait here. Everything else is stale by the time a
/// reconnect could send it (dialog answers, terminal input, http).
pub const QUEUED_TYPES: &[&str] =
    &["session_create", "prompt", "interrupt", "session_resolve", "session_archive", "session_mark_unread", "panel_set_layout"];

pub struct Outbox {
    path: Option<PathBuf>,
    entries: Vec<Value>,
}

impl Outbox {
    /// In memory only (tests, hosts with no state dir).
    pub fn memory() -> Self {
        Self { path: None, entries: Vec::new() }
    }

    /// Reads the file; a missing one is an empty outbox. A file from a newer
    /// version is moved aside rather than overwritten, so a downgrade can't
    /// destroy what the newer client queued.
    pub fn load(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref().to_path_buf();
        let entries = match fs::read_to_string(&path) {
            Ok(text) => match parse(&text) {
                Ok(entries) => entries,
                Err(why) => {
                    log::error!("outbox {}: {why}; starting empty", path.display());
                    let aside = path.with_extension("json.unreadable");
                    let _ = fs::rename(&path, aside);
                    Vec::new()
                }
            },
            Err(_) => Vec::new(),
        };
        Self { path: Some(path), entries }
    }

    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Appends and persists. A repeated `commandId` is ignored; a new
    /// `panel_set_layout` replaces an older one for the session, since only the
    /// latest layout matters.
    pub fn push(&mut self, frame: Value) {
        let id = command_id(&frame);
        if id.is_some() && self.entries.iter().any(|e| command_id(e) == id) {
            return;
        }
        if frame.get("type").and_then(Value::as_str) == Some("panel_set_layout") {
            let session = frame.get("sessionId").cloned();
            self.entries.retain(|e| {
                !(e.get("type").and_then(Value::as_str) == Some("panel_set_layout") && e.get("sessionId") == session.as_ref())
            });
        }
        self.entries.push(frame);
        self.save();
    }

    /// Removes the entry with this `commandId`; true if there was one.
    pub fn remove(&mut self, command_id_: &str) -> bool {
        let before = self.entries.len();
        self.entries.retain(|e| command_id(e) != Some(command_id_));
        let removed = self.entries.len() != before;
        if removed {
            self.save();
        }
        removed
    }

    /// Removes and returns a session's prompts, oldest first.
    pub fn take_prompts(&mut self, session_id: &str) -> Vec<Value> {
        let is_its_prompt = |e: &Value| e["type"] == "prompt" && e["sessionId"] == session_id;
        let (taken, kept) = std::mem::take(&mut self.entries).into_iter().partition(is_its_prompt);
        self.entries = kept;
        if !Vec::is_empty(&taken) {
            self.save();
        }
        taken
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        if let Err(e) = write_atomic(path, &json!({ "version": OUTBOX_VERSION, "entries": self.entries })) {
            log::error!("outbox {}: {e}", path.display());
        }
    }
}

fn command_id(frame: &Value) -> Option<&str> {
    frame.get("commandId").and_then(Value::as_str)
}

fn parse(text: &str) -> Result<Vec<Value>, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    match v.get("version").and_then(Value::as_u64) {
        Some(OUTBOX_VERSION) => {}
        other => return Err(format!("unsupported version {other:?}")),
    }
    let entries = v.get("entries").and_then(Value::as_array).ok_or("no entries array")?;
    Ok(entries.iter().filter(|e| command_id(e).is_some()).cloned().collect())
}

/// Write-then-rename, so a crash leaves the old file or the new one.
fn write_atomic(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(value)?)?;
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(id: &str, text: &str) -> Value {
        json!({ "v": 2, "type": "prompt", "commandId": id, "sessionId": "s1", "messageId": format!("m-{id}"), "text": text })
    }

    #[test]
    fn persists_in_order_and_survives_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client/local/outbox.json");
        let mut o = Outbox::load(&path);
        o.push(prompt("a", "one"));
        o.push(prompt("b", "two"));
        o.push(prompt("c", "three"));
        let again = Outbox::load(&path);
        let ids: Vec<_> = again.entries().iter().map(|e| e["commandId"].as_str().unwrap()).collect();
        assert_eq!(ids, ["a", "b", "c"]);
        let on_disk: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk["version"], 1);
    }

    #[test]
    fn removal_leaves_the_rest_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outbox.json");
        let mut o = Outbox::load(&path);
        for id in ["a", "b", "c"] {
            o.push(prompt(id, id));
        }
        assert!(o.remove("b"));
        assert!(!o.remove("b"));
        assert!(!o.remove("nope"));
        let again = Outbox::load(&path);
        let ids: Vec<_> = again.entries().iter().map(|e| e["commandId"].as_str().unwrap()).collect();
        assert_eq!(ids, ["a", "c"]);
        assert_eq!(again.len(), 2);
    }

    #[test]
    fn a_repeated_command_id_is_kept_once() {
        let mut o = Outbox::memory();
        o.push(prompt("a", "one"));
        o.push(prompt("a", "one"));
        assert_eq!(o.len(), 1);
    }

    #[test]
    fn newer_layout_replaces_older_one_for_the_same_session() {
        let mut o = Outbox::memory();
        let layout = |id: &str, s: &str| json!({ "type": "panel_set_layout", "commandId": id, "sessionId": s, "layout": {} });
        o.push(layout("l1", "s1"));
        o.push(layout("l2", "s2"));
        o.push(layout("l3", "s1"));
        let ids: Vec<_> = o.entries().iter().map(|e| e["commandId"].as_str().unwrap()).collect();
        assert_eq!(ids, ["l2", "l3"]);
    }

    #[test]
    fn taking_prompts_leaves_other_sessions_and_other_frames() {
        let mut o = Outbox::memory();
        o.push(prompt("a", "one"));
        o.push(json!({ "type": "interrupt", "commandId": "b", "sessionId": "s1" }));
        o.push(json!({ "type": "prompt", "commandId": "c", "sessionId": "s2", "text": "other" }));
        o.push(prompt("d", "two"));
        let texts: Vec<Value> = o.take_prompts("s1").iter().map(|e| e["text"].clone()).collect();
        assert_eq!(texts, ["one", "two"]);
        assert_eq!(o.len(), 2);
    }

    #[test]
    fn unknown_version_is_set_aside_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outbox.json");
        fs::write(&path, r#"{"version":9,"entries":[{"commandId":"x"}]}"#).unwrap();
        let mut o = Outbox::load(&path);
        assert!(o.is_empty());
        o.push(prompt("a", "one"));
        let aside = fs::read_to_string(dir.path().join("outbox.json.unreadable")).unwrap();
        assert!(aside.contains("\"version\":9"));
        assert_eq!(Outbox::load(&path).len(), 1);
    }

    #[test]
    fn garbage_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outbox.json");
        fs::write(&path, "not json").unwrap();
        assert!(Outbox::load(&path).is_empty());
        assert!(dir.path().join("outbox.json.unreadable").exists());
    }
}
