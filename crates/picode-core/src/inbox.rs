//! Inbox rows keyed by id, in display order, with navigation helpers.

use picode_protocol::{InboxState, SessionRow, WireServer};
use std::collections::{HashMap, HashSet};

pub struct Group<'a> {
    pub state: InboxState,
    pub label: &'static str,
    /// Empty when folded.
    pub rows: Vec<&'a SessionRow>,
    /// Sessions in it, folded or not, without the agents under them.
    pub count: usize,
    pub is_folded: bool,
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
    (InboxState::DoneUnread, "Done"),
    (InboxState::Running, "Running"),
    (InboxState::Idle, "Resolved"),
];

fn rank(s: &InboxState) -> usize {
    ORDER.iter().position(|(o, _)| o == s).unwrap_or(ORDER.len())
}

#[derive(Default, Clone)]
pub struct InboxModel {
    rows: HashMap<String, SessionRow>,
    /// Sessions whose agents are listed under them.
    expanded: HashSet<String>,
    /// Sessions with a shell running on the host.
    with_terminal: HashSet<String>,
    folded: Vec<InboxState>,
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

    /// Groups that show their heading only; their rows are out of the display order.
    pub fn set_folded(&mut self, groups: &[InboxState]) {
        self.folded = groups.to_vec();
    }

    /// Lists a session's agents under it, or folds them away again.
    /// Given an agent, folds the session it belongs to.
    pub fn toggle_agents(&mut self, id: &str) -> bool {
        let owner = self.rows.get(id).and_then(|r| self.parent(r)).unwrap_or(id).to_string();
        if self.agents(&owner).is_empty() {
            return false;
        }
        if !self.expanded.remove(&owner) {
            self.expanded.insert(owner);
        }
        true
    }

    /// Takes the ids of the host's running shells; true if that changed the model.
    pub fn set_terminals<'a>(&mut self, ids: impl Iterator<Item = &'a str>) -> bool {
        let sessions = ids.filter_map(|id| id.split_once(":term:")).map(|(session, _)| session.to_string()).collect();
        let changed = self.with_terminal != sessions;
        self.with_terminal = sessions;
        changed
    }

    pub fn has_terminal(&self, id: &str) -> bool {
        self.with_terminal.contains(id)
    }

    pub fn is_expanded(&self, id: &str) -> bool {
        self.expanded.contains(id)
    }

    /// The sessions this one started, newest first.
    pub fn agents(&self, id: &str) -> Vec<&SessionRow> {
        let mut v: Vec<_> = self.listed().filter(|r| r.parent_id.as_deref() == Some(id)).collect();
        v.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at).then_with(|| a.id.cmp(&b.id)));
        v
    }

    /// "▸ 3 agents · 1 asking · 1 running", for a session that started some.
    /// The states name what is folded away, so a parent shows its agents' news.
    pub fn agents_label(&self, id: &str) -> Option<String> {
        let agents = self.agents(id);
        if agents.is_empty() {
            return None;
        }
        let arrow = if self.is_expanded(id) { "\u{25be}" } else { "\u{25b8}" };
        let noun = if agents.len() == 1 { "agent" } else { "agents" };
        let mut label = format!("{arrow} {} {noun}", agents.len());
        // A child's failure isn't needs-you, so needs-you here is always a question.
        let named = [(InboxState::NeedsYou, "asking"), (InboxState::DoneUnread, "done"), (InboxState::Running, "running")];
        for (state, word) in named {
            let n = agents.iter().filter(|a| a.state == state).count();
            if n > 0 {
                label.push_str(&format!(" \u{b7} {n} {word}"));
            }
        }
        Some(label)
    }

    /// Whether the row is drawn under its parent rather than on its own.
    pub fn is_nested(&self, r: &SessionRow) -> bool {
        r.state != InboxState::NeedsYou && self.parent(r).is_some()
    }

    fn parent<'a>(&self, r: &'a SessionRow) -> Option<&'a str> {
        let id = r.parent_id.as_deref()?;
        self.rows.get(id).filter(|p| self.show_archived || !p.archived).map(|_| id)
    }

    fn listed(&self) -> impl Iterator<Item = &SessionRow> {
        self.rows.values().filter(|r| self.show_archived || !r.archived)
    }

    /// Display order: every open group's rows, top to bottom.
    pub fn rows(&self) -> Vec<&SessionRow> {
        self.groups().into_iter().flat_map(|g| g.rows).collect()
    }

    /// The sessions of every group, folded ones too.
    pub fn sessions(&self) -> Vec<&SessionRow> {
        self.top_level()
    }

    /// The group whose rows on display include this one.
    pub fn group_of(&self, id: &str) -> Option<InboxState> {
        self.groups().iter().find(|g| g.rows.iter().any(|r| r.id == id)).map(|g| g.state)
    }

    /// Rows that stand on their own: state group, then newest; id breaks ties for stability.
    fn top_level(&self) -> Vec<&SessionRow> {
        let mut v: Vec<&SessionRow> = self.listed().filter(|r| !self.is_nested(r)).collect();
        v.sort_by(|a, b| {
            rank(&a.state)
                .cmp(&rank(&b.state))
                .then(b.updated_at.total_cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        v
    }

    pub fn groups(&self) -> Vec<Group<'_>> {
        let rows = self.top_level();
        ORDER
            .iter()
            .filter_map(|(state, label)| {
                let own: Vec<_> = rows.iter().filter(|r| r.state == *state).collect();
                let is_folded = self.folded.contains(state);
                let rows = if is_folded { vec![] } else { own.iter().flat_map(|r| self.with_agents(r)).collect() };
                (!own.is_empty()).then_some(Group { state: *state, label, rows, count: own.len(), is_folded })
            })
            .collect()
    }

    fn with_agents<'a>(&'a self, r: &'a SessionRow) -> Vec<&'a SessionRow> {
        let mut v = vec![r];
        if self.is_expanded(&r.id) {
            v.extend(self.agents(&r.id).into_iter().filter(|a| self.is_nested(a)));
        }
        v
    }

    /// Sessions in each state; agents count only while they need you.
    pub fn counts(&self) -> Counts {
        let mut c = Counts::default();
        for r in self.top_level() {
            match r.state {
                InboxState::NeedsYou => c.needs_you += 1,
                InboxState::Running => c.running += 1,
                InboxState::DoneUnread => c.done_unread += 1,
                InboxState::Idle => c.idle += 1,
            }
        }
        c
    }

    /// Sessions that wait on the user, to answer or to look at what they did.
    /// Agents only while they need you: a finished one is its parent's.
    pub fn waiting(&self) -> HashMap<String, InboxState> {
        let waits = |r: &&&SessionRow| matches!(r.state, InboxState::NeedsYou | InboxState::DoneUnread);
        self.top_level().iter().filter(waits).map(|r| (r.id.clone(), r.state)).collect()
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

/// Whether a session began to wait, or waits for something else, since `before`.
pub fn has_new_waiting(before: &HashMap<String, InboxState>, now: &HashMap<String, InboxState>) -> bool {
    now.iter().any(|(id, state)| before.get(id) != Some(state))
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
    fn a_shell_belongs_to_the_session_in_its_id() {
        let mut m = InboxModel::new();
        assert!(m.set_terminals(["s1:term:1", "term:from-the-phone"].into_iter()));
        assert!(m.has_terminal("s1") && !m.has_terminal("s2"));
        assert!(!m.set_terminals(["s1:term:1"].into_iter()));
        assert!(m.set_terminals([].into_iter()));
        assert!(!m.has_terminal("s1"));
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
        assert_eq!(labels, [("Needs you", 2), ("Done", 2), ("Running", 2), ("Resolved", 2)]);
        assert_eq!(m.counts(), Counts { needs_you: 2, running: 2, done_unread: 2, idle: 2 });
        for id in ["i1", "i2"] {
            m.remove(id);
        }
        assert_eq!(m.groups().len(), 3);
        assert_eq!(m.counts().idle, 0);
    }

    #[test]
    fn a_folded_group_keeps_its_heading_and_leaves_the_order() {
        let mut m = sample();
        m.set_folded(&[InboxState::Idle]);
        let groups = m.groups();
        let resolved = groups.last().unwrap();
        assert_eq!((resolved.label, resolved.count, resolved.is_folded, resolved.rows.len()), ("Resolved", 2, true, 0));
        assert_eq!(m.rows().len(), 6);
        assert_eq!(m.sessions().len(), 8);
        assert_eq!(m.counts().idle, 2);
        assert_eq!((m.group_of("d1"), m.group_of("i1")), (Some(InboxState::DoneUnread), None));
        let last = m.rows().last().unwrap().id.clone();
        assert_eq!(m.next(&last).unwrap().id, m.rows()[0].id, "stepping goes past it");
        m.set_folded(&[]);
        assert_eq!(m.rows().len(), 8);
    }

    fn agent(id: &str, parent: &str, state: InboxState, at: f64) -> SessionRow {
        SessionRow { parent_id: Some(parent.into()), ..row(id, state, at) }
    }

    #[test]
    fn agents_fold_under_their_parent() {
        use InboxState::*;
        let mut m = InboxModel::new();
        m.replace(vec![row("p", Running, 5.0), row("q", Running, 1.0), agent("a1", "p", Running, 1.0), agent("a2", "p", Idle, 2.0)]);
        assert_eq!(ids(&m), ["p", "q"]);
        assert_eq!(m.counts(), Counts { running: 2, ..Default::default() });
        assert!(m.toggle_agents("p"));
        assert_eq!(ids(&m), ["p", "a2", "a1", "q"]);
        assert_eq!(m.counts(), Counts { running: 2, ..Default::default() });
        // On an agent, the same key folds its parent.
        assert!(m.toggle_agents("a1"));
        assert_eq!(ids(&m), ["p", "q"]);
        assert!(!m.toggle_agents("q"));
    }

    #[test]
    fn an_agent_that_needs_you_stands_on_its_own() {
        use InboxState::*;
        let mut m = InboxModel::new();
        m.replace(vec![row("p", Running, 5.0), agent("a", "p", NeedsYou, 1.0)]);
        assert_eq!(ids(&m), ["a", "p"]);
        m.toggle_agents("p");
        assert_eq!(ids(&m), ["a", "p"]);
        assert_eq!(m.next_needs_you(None).unwrap().id, "a");
    }

    #[test]
    fn a_parent_says_what_its_agents_are_doing() {
        use InboxState::*;
        let mut m = InboxModel::new();
        m.replace(vec![row("p", Running, 5.0), row("q", Idle, 1.0), agent("a1", "p", NeedsYou, 1.0)]);
        assert_eq!(m.agents_label("p").unwrap(), "\u{25b8} 1 agent \u{b7} 1 asking");
        assert!(m.agents_label("q").is_none());
        m.replace(vec![
            row("p", Running, 5.0),
            agent("a1", "p", NeedsYou, 1.0),
            agent("a2", "p", Running, 2.0),
            agent("a3", "p", DoneUnread, 3.0),
            agent("a4", "p", Idle, 4.0),
        ]);
        m.toggle_agents("p");
        assert_eq!(m.agents_label("p").unwrap(), "\u{25be} 4 agents \u{b7} 1 asking \u{b7} 1 done \u{b7} 1 running");
    }

    #[test]
    fn an_agent_without_its_parent_is_an_ordinary_row() {
        let mut m = InboxModel::new();
        m.replace(vec![agent("a", "gone", InboxState::Idle, 1.0)]);
        assert_eq!(ids(&m), ["a"]);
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

    #[test]
    fn waiting_begins_when_a_session_asks_or_finishes() {
        use InboxState::*;
        let agent = |state| SessionRow { parent_id: Some("p".into()), ..row("a", state, 1.0) };
        let waiting = |rows: Vec<SessionRow>| {
            let mut m = InboxModel::new();
            m.replace(rows);
            m.waiting()
        };
        let running = waiting(vec![row("p", Running, 1.0), agent(Running)]);
        let done = waiting(vec![row("p", DoneUnread, 2.0), agent(Running)]);
        let asks = waiting(vec![row("p", NeedsYou, 3.0), agent(Running)]);
        assert!(has_new_waiting(&running, &done));
        assert!(has_new_waiting(&running, &asks));
        assert!(has_new_waiting(&done, &asks));
        assert!(!has_new_waiting(&done, &done));
        assert!(!has_new_waiting(&done, &waiting(vec![row("p", Idle, 4.0)])), "resolved");
        assert!(!has_new_waiting(&running, &waiting(vec![row("p", Running, 1.0), agent(DoneUnread)])), "its parent reads it");
        assert!(has_new_waiting(&running, &waiting(vec![row("p", Running, 1.0), agent(NeedsYou)])));
    }
}
