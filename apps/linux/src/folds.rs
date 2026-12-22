//! Inbox groups the user folded, kept across restarts.

use std::path::{Path, PathBuf};

use picode_core::paths::Paths;
use picode_protocol::InboxState;
use serde::{Deserialize, Serialize};

const VERSION: u32 = 1;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Folds {
    version: u32,
    pub groups: Vec<InboxState>,
}

impl Default for Folds {
    /// Resolved only ever grows, and nothing in it waits for anyone.
    fn default() -> Self {
        Folds { version: VERSION, groups: vec![InboxState::Idle] }
    }
}

fn file(paths: &Paths) -> PathBuf {
    paths.client_state().join("folds.json")
}

impl Folds {
    /// Anything unreadable, or from another version, means the defaults.
    pub fn load(paths: &Paths) -> Folds {
        std::fs::read_to_string(file(paths))
            .ok()
            .and_then(|text| serde_json::from_str::<Folds>(&text).ok())
            .filter(|f| f.version == VERSION)
            .unwrap_or_default()
    }

    pub fn toggle(&mut self, group: InboxState) {
        let before = self.groups.len();
        self.groups.retain(|g| *g != group);
        if self.groups.len() == before {
            self.groups.push(group);
        }
    }

    pub fn save(&self, paths: &Paths) {
        if let Err(e) = self.write(&file(paths)) {
            log::warn!("folded groups: {e}");
        }
    }

    fn write(&self, file: &Path) -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(file, serde_json::to_vec(self)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggles_and_round_trips() {
        let root = std::env::temp_dir().join(format!("picode-folds-{}", uuid::Uuid::new_v4()));
        let paths = Paths::at(&root);
        let mut folds = Folds::load(&paths);
        assert_eq!(folds.groups, [InboxState::Idle]);
        folds.toggle(InboxState::Idle);
        folds.toggle(InboxState::Running);
        folds.save(&paths);
        assert_eq!(Folds::load(&paths).groups, [InboxState::Running]);
        std::fs::write(file(&paths), r#"{"version":9,"groups":[]}"#).unwrap();
        assert_eq!(Folds::load(&paths), Folds::default());
        std::fs::remove_dir_all(root).unwrap();
    }
}
