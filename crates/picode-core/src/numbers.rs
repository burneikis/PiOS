//! The numbers on inbox rows, for jumping straight to a session.
//!
//! A number belongs to the session, not to the row: it stays while the list
//! reorders, nobody shifts up when a numbered session leaves, and a freed number
//! waits before another session gets it, so a press aimed at a session that
//! just went does nothing rather than open the wrong one.

pub const COUNT: usize = 9;
/// How long a freed number stays unused.
pub const COOLDOWN_MS: u64 = 5000;

#[derive(Clone, Debug, Default)]
pub struct SessionNumbers {
    slots: [Option<String>; COUNT],
    freed_at: [Option<u64>; COUNT],
}

impl SessionNumbers {
    pub fn new() -> Self {
        Self::default()
    }

    /// `shown`: the sessions on display, top to bottom. `now_ms`: any clock that
    /// only goes forward. True if a number changed hands.
    pub fn update(&mut self, shown: &[&str], now_ms: u64) -> bool {
        let mut changed = false;
        for i in 0..COUNT {
            if self.slots[i].as_deref().is_some_and(|id| !shown.contains(&id)) {
                self.slots[i] = None;
                self.freed_at[i] = Some(now_ms);
                changed = true;
            }
        }
        for id in shown {
            if self.number_of(id).is_some() {
                continue;
            }
            let ready = |i: &usize| self.slots[*i].is_none() && self.freed_at[*i].is_none_or(|t| now_ms.saturating_sub(t) >= COOLDOWN_MS);
            let Some(i) = (0..COUNT).find(ready) else { break };
            self.slots[i] = Some(id.to_string());
            self.freed_at[i] = None;
            changed = true;
        }
        changed
    }

    /// 1 to 9.
    pub fn number_of(&self, id: &str) -> Option<u8> {
        self.slots.iter().position(|s| s.as_deref() == Some(id)).map(|i| i as u8 + 1)
    }

    /// The session with this number, 1 to 9.
    pub fn session(&self, n: u8) -> Option<&str> {
        self.slots.get((n as usize).checked_sub(1)?)?.as_deref()
    }

    /// How long until a cooling number can be given out, if one is cooling.
    pub fn next_ready_in(&self, now_ms: u64) -> Option<u64> {
        let left = |t: &u64| COOLDOWN_MS.saturating_sub(now_ms.saturating_sub(*t));
        (0..COUNT).filter(|i| self.slots[*i].is_none()).filter_map(|i| self.freed_at[i].as_ref().map(left)).filter(|l| *l > 0).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nums(n: &SessionNumbers, ids: &[&str]) -> Vec<Option<u8>> {
        ids.iter().map(|id| n.number_of(id)).collect()
    }

    #[test]
    fn the_first_nine_get_numbers_in_order() {
        let mut n = SessionNumbers::new();
        let ids: Vec<String> = (0..11).map(|i| format!("s{i}")).collect();
        let shown: Vec<&str> = ids.iter().map(String::as_str).collect();
        assert!(n.update(&shown, 0));
        assert_eq!(n.number_of("s0"), Some(1));
        assert_eq!(n.number_of("s8"), Some(9));
        assert_eq!(n.number_of("s9"), None);
        assert_eq!(n.session(3), Some("s2"));
        assert_eq!(n.session(0), None);
        assert_eq!(n.session(10), None);
        assert!(!n.update(&shown, 10), "nothing changed");
    }

    #[test]
    fn a_reorder_keeps_every_number() {
        let mut n = SessionNumbers::new();
        n.update(&["a", "b", "c"], 0);
        // b needs you now and goes to the top; a new one arrives above it all.
        n.update(&["new", "b", "a", "c"], 100);
        assert_eq!(nums(&n, &["a", "b", "c", "new"]), [Some(1), Some(2), Some(3), Some(4)]);
    }

    #[test]
    fn a_freed_number_waits_before_anyone_gets_it() {
        let mut n = SessionNumbers::new();
        n.update(&["a", "b", "c"], 0);
        n.update(&["a", "c", "d"], 1000);
        // b's 2 cools down: d takes 4, nobody shifts.
        assert_eq!(nums(&n, &["a", "b", "c", "d"]), [Some(1), None, Some(3), Some(4)]);
        assert_eq!(n.session(2), None);
        assert_eq!(n.next_ready_in(1000), Some(COOLDOWN_MS));
        n.update(&["a", "c", "d", "e"], 3000);
        assert_eq!(n.number_of("e"), Some(5));
        assert_eq!(n.next_ready_in(3000), Some(COOLDOWN_MS - 2000));
        n.update(&["a", "c", "d", "e", "f"], 1000 + COOLDOWN_MS);
        assert_eq!(n.number_of("f"), Some(2));
        assert_eq!(n.next_ready_in(1000 + COOLDOWN_MS), None);
    }

    #[test]
    fn with_every_number_cooling_or_taken_a_new_session_waits() {
        let mut n = SessionNumbers::new();
        let ids: Vec<String> = (0..9).map(|i| format!("s{i}")).collect();
        let shown: Vec<&str> = ids.iter().map(String::as_str).collect();
        n.update(&shown, 0);
        let mut later = shown.clone();
        later.remove(0);
        later.push("late");
        n.update(&later, 10);
        assert_eq!(n.number_of("late"), None);
        n.update(&later, 10 + COOLDOWN_MS);
        assert_eq!(n.number_of("late"), Some(1));
    }
}
