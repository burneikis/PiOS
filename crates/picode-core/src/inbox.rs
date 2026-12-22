//! Inbox rows keyed by id, in display order, with navigation helpers.

use picode_protocol::{InboxState, SessionRow, WireServer};
use std::collections::HashMap;

pub struct Group<'a> {
    pub state: InboxState,
    pub label: &'static str,
    pub rows: Vec<&'a SessionRow>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub needs_you: usize,
    pub running: usize,
    pub done_unread: usize,
    pub idle: usize,
}

const ORDER: [(InboxState, &str); 4] = [
    (InboxState::NeedsYou, "Needs you"),
    (InboxState::DoneUnread, "Done, unread"),
    (InboxState::Running, "Running"),
    (InboxState::Idle, "Idle"),
];

fn rank(s: &InboxState) -> usize {
    ORDER.iter().position(|(o, _)| o == s).unwrap_or(ORDER.len())
}

#[derive(Default, Clone)]
pub struct InboxModel {
    rows: HashMap<String, SessionRow>,
    pub show_archived: bool,
}

impl InboxModel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Applies inbox frames; true if the model changed.
    pub fn apply(&mut self, frame: &WireServer) -> bool {
        match frame {
            WireServer::InboxSnapshot { rows, .. } => self.replace(rows.clone()),
            WireServer::InboxUpsert { row, .. } => self.upsert(row.clone()),
            WireServer::InboxRemove { session_id, .. } => self.remove(session_id),
            _ => false,
        }
    }

    pub fn replace(&mut self, rows: Vec<SessionRow>) -> bool {
        let new: HashMap<String, SessionRow> = rows.into_iter().map(|r| (r.id.clone(), r)).collect();
        let changed = new.len() != self.rows.len()
            || new.iter().any(|(k, v)| self.rows.get(k).is_none_or(|o| differs(o, v)));
        self.rows = new;
        changed
    }

    pub fn upsert(&mut self, row: SessionRow) -> bool {
        let changed = self.rows.get(&row.id).is_none_or(|o| differs(o, &row));
        if changed {
            self.rows.insert(row.id.clone(), row);
        }
        changed
    }

    pub fn remove(&mut self, id: &str) -> bool {
        self.rows.remove(id).is_some()
    }

    pub fn get(&self, id: &str) -> Option<&SessionRow> {
        self.rows.get(id)
    }

    pub fn set_show_archived(&mut self, show: bool) {
        self.show_archived = show;
    }

    /// Display order: state group, then newest `updatedAt`; id breaks ties for stability.
    pub fn rows(&self) -> Vec<&SessionRow> {
        let mut v: Vec<&SessionRow> =
            self.rows.values().filter(|r| self.show_archived || !r.archived).collect();
        v.sort_by(|a, b| {
            rank(&a.state)
                .cmp(&rank(&b.state))
                .then(b.updated_at.total_cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        v
    }

    pub fn groups(&self) -> Vec<Group<'_>> {
        let rows = self.rows();
        ORDER
            .iter()
            .filter_map(|(state, label)| {
                let rows: Vec<_> = rows.iter().copied().filter(|r| r.state == *state).collect();
                (!rows.is_empty()).then_some(Group { state: *state, label, rows })
            })
            .collect()
    }

    pub fn counts(&self) -> Counts {
        let mut c = Counts::default();
        for r in self.rows.values().filter(|r| self.show_archived || !r.archived) {
            match r.state {
                InboxState::NeedsYou => c.needs_you += 1,
                InboxState::Running => c.running += 1,
                InboxState::DoneUnread => c.done_unread += 1,
                InboxState::Idle => c.idle += 1,
            }
        }
        c
    }

    /// Row after `id` in display order, wrapping. Unknown id gives the first row.
    pub fn next(&self, id: &str) -> Option<&SessionRow> {
        step(&self.rows(), id, 1, |_| true)
    }

    pub fn prev(&self, id: &str) -> Option<&SessionRow> {
        step(&self.rows(), id, -1, |_| true)
    }

    /// Next row that needs you after `after` (None = from the top), wrapping.
    pub fn next_needs_you(&self, after: Option<&str>) -> Option<&SessionRow> {
        step(&self.rows(), after.unwrap_or(""), 1, |r| r.state == InboxState::NeedsYou)
    }

    pub fn prev_needs_you(&self, before: Option<&str>) -> Option<&SessionRow> {
        step(&self.rows(), before.unwrap_or(""), -1, |r| r.state == InboxState::NeedsYou)
    }
}

fn differs(a: &SessionRow, b: &SessionRow) -> bool {
    // SessionRow has no PartialEq; its JSON form is the wire identity.
    serde_json::to_value(a).ok() != serde_json::to_value(b).ok()
}

/// Walks the display order from `id` in `dir`, wrapping, and returns the first row
/// that passes `ok`. The starting row itself is considered last.
fn step<'a>(
    rows: &[&'a SessionRow],
    id: &str,
    dir: isize,
    ok: impl Fn(&SessionRow) -> bool,
) -> Option<&'a SessionRow> {
    let n = rows.len() as isize;
    if n == 0 {
        return None;
    }
    let start = match rows.iter().position(|r| r.id == id) {
        Some(i) => i as isize,
        // Unknown id: begin just outside the list so the first/last row comes up.
        None if dir > 0 => -1,
        None => n,
    };
    (1..=n)
        .map(|k| (start + dir * k).rem_euclid(n) as usize)
        .map(|i| rows[i])
        .find(|r| ok(r))
}

#[cfg(test)]
mod tests {
    use super::*;
    use picode_protocol::{SessionMode, SessionOrigin};

    fn row(id: &str, state: InboxState, at: f64) -> SessionRow {
        SessionRow {
            archived: false,
            branch: None,
            cwd: "/tmp".into(),
            id: id.into(),
            last_line: "".parse().unwrap(),
            mode: SessionMode::Full,
            needs_reason: None,
            origin: SessionOrigin::Alex,
            parent_id: None,
            source: None,
            state,
            title: id.into(),
            unread: false,
            updated_at: at,
            worktree: None,
        }
    }

    fn ids(m: &InboxModel) -> Vec<&str> {
        m.rows().iter().map(|r| r.id.as_str()).collect()
    }

    fn sample() -> InboxModel {
        use InboxState::*;
        let mut m = InboxModel::new();
        m.replace(vec![
            row("i1", Idle, 50.0),
            row("r1", Running, 10.0),
            row("n1", NeedsYou, 5.0),
            row("d1", DoneUnread, 1.0),
            row("n2", NeedsYou, 9.0),
            row("r2", Running, 20.0),
            row("d2", DoneUnread, 3.0),
            row("i2", Idle, 60.0),
        ]);
        m
    }

    #[test]
    fn sort_order() {
        assert_eq!(ids(&sample()), ["n2", "n1", "d2", "d1", "r2", "r1", "i2", "i1"]);
    }

    #[test]
    fn archived_hidden_unless_shown() {
        let mut m = sample();
        let mut r = row("n2", InboxState::NeedsYou, 9.0);
        r.archived = true;
        assert!(m.upsert(r));
        assert!(!ids(&m).contains(&"n2"));
        assert_eq!(m.counts().needs_you, 1);
        m.set_show_archived(true);
        assert!(ids(&m).contains(&"n2"));
        assert_eq!(m.counts().needs_you, 2);
    }

    #[test]
    fn groups_and_counts() {
        let mut m = sample();
        let g = m.groups();
        let labels: Vec<_> = g.iter().map(|g| (g.label, g.rows.len())).collect();
        assert_eq!(labels, [("Needs you", 2), ("Done, unread", 2), ("Running", 2), ("Idle", 2)]);
        assert_eq!(m.counts(), Counts { needs_you: 2, running: 2, done_unread: 2, idle: 2 });
        for id in ["i1", "i2"] {
            m.remove(id);
        }
        assert_eq!(m.groups().len(), 3);
        assert_eq!(m.counts().idle, 0);
    }

    #[test]
    fn next_prev_wrap() {
        let m = sample();
        assert_eq!(m.next("n2").unwrap().id, "n1");
        assert_eq!(m.next("i1").unwrap().id, "n2");
        assert_eq!(m.prev("n2").unwrap().id, "i1");
        assert_eq!(m.prev("d2").unwrap().id, "n1");
        assert_eq!(m.next("gone").unwrap().id, "n2");
        assert_eq!(m.prev("gone").unwrap().id, "i1");
        assert!(InboxModel::new().next("x").is_none());
    }

    #[test]
    fn needs_you_navigation() {
        let m = sample();
        assert_eq!(m.next_needs_you(None).unwrap().id, "n2");
        assert_eq!(m.next_needs_you(Some("n2")).unwrap().id, "n1");
        assert_eq!(m.next_needs_you(Some("n1")).unwrap().id, "n2");
        assert_eq!(m.next_needs_you(Some("r1")).unwrap().id, "n2");
        assert_eq!(m.prev_needs_you(Some("n1")).unwrap().id, "n2");
        assert_eq!(m.prev_needs_you(Some("n2")).unwrap().id, "n1");
        assert_eq!(m.prev_needs_you(Some("d1")).unwrap().id, "n1");
        assert_eq!(m.prev_needs_you(None).unwrap().id, "n1");
        let mut one = InboxModel::new();
        one.upsert(row("n", InboxState::NeedsYou, 1.0));
        assert_eq!(one.next_needs_you(Some("n")).unwrap().id, "n");
        let mut none = InboxModel::new();
        none.upsert(row("i", InboxState::Idle, 1.0));
        assert!(none.next_needs_you(None).is_none());
    }

    #[test]
    fn frames_apply_and_report_change() {
        let mut m = InboxModel::new();
        let snap = WireServer::InboxSnapshot {
            command_id: None,
            rows: vec![row("a", InboxState::Idle, 1.0)],
            session_id: None,
            v: 1.0,
        };
        assert!(m.apply(&snap));
        assert!(!m.apply(&snap));
        let up = WireServer::InboxUpsert { command_id: None, row: row("a", InboxState::Running, 2.0), session_id: None, v: 1.0 };
        assert!(m.apply(&up));
        assert!(!m.apply(&up));
        assert_eq!(m.get("a").unwrap().state, InboxState::Running);
        let rm = WireServer::InboxRemove { command_id: None, session_id: "a".into(), v: 1.0 };
        assert!(m.apply(&rm));
        assert!(!m.apply(&rm));
        assert!(m.rows().is_empty());
    }

    #[test]
    fn snapshot_replaces() {
        let mut m = sample();
        assert!(m.replace(vec![row("z", InboxState::Idle, 1.0)]));
        assert_eq!(ids(&m), ["z"]);
    }
}
