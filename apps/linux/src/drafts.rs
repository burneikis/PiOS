//! Prompts typed but not sent, for sessions and for ones not started yet,
//! kept across restarts.

use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use picode_core::paths::Paths;
use picode_protocol::SessionMode;
use serde::{Deserialize, Serialize};

use crate::ui::composer::Draft;
use crate::ui::newsession::BranchChoice;

const VERSION: u32 = 1;

/// A session that hasn't started, with what it will start with.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NewDraft {
    pub id: String,
    pub host: String,
    pub folder: String,
    pub branch: BranchChoice,
    pub mode: SessionMode,
    pub draft: Draft,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Drafts {
    version: u32,
    /// By session id.
    pub sessions: BTreeMap<String, Draft>,
    /// Last left first.
    pub new: Vec<NewDraft>,
}

impl Default for Drafts {
    fn default() -> Self {
        Drafts { version: VERSION, sessions: BTreeMap::new(), new: Vec::new() }
    }
}

fn file(paths: &Paths) -> PathBuf {
    paths.client_state().join("drafts.json")
}

impl Drafts {
    /// What can't be read is set aside, not written over: someone typed it.
    pub fn load(paths: &Paths) -> Drafts {
        let path = file(paths);
        let Ok(text) = std::fs::read_to_string(&path) else { return Drafts::default() };
        match serde_json::from_str::<Drafts>(&text) {
            Ok(drafts) if drafts.version == VERSION => drafts,
            _ => {
                log::error!("{} can't be read; starting without drafts", path.display());
                let _ = std::fs::rename(&path, path.with_extension("json.unreadable"));
                Drafts::default()
            }
        }
    }

    pub fn save(&self, paths: &Paths) {
        if let Err(e) = self.write(&file(paths)) {
            log::warn!("drafts: {e}");
        }
    }

    /// Write-then-rename, so a crash leaves the old file or the new one.
    fn write(&self, file: &Path) -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = file.with_extension("json.tmp");
        let mut out = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        out.write_all(&serde_json::to_vec(self)?)?;
        std::fs::rename(&tmp, file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use picode_core::client::PromptImage;

    #[test]
    fn round_trips_and_sets_aside_what_it_cannot_read() {
        let root = std::env::temp_dir().join(format!("picode-drafts-{}", uuid::Uuid::new_v4()));
        let paths = Paths::at(&root);
        assert_eq!(Drafts::load(&paths), Drafts::default());
        let mut drafts = Drafts::default();
        let image = PromptImage { data: "aGk=".into(), mime_type: "image/png".into() };
        drafts.sessions.insert("s1".into(), Draft { text: "and then".into(), images: vec![image] });
        drafts.new.push(NewDraft {
            id: "d1".into(),
            host: "This machine".into(),
            folder: "/w".into(),
            branch: BranchChoice::Existing("wip".into()),
            mode: SessionMode::Plain,
            draft: Draft { text: "fix it".into(), images: vec![] },
        });
        drafts.save(&paths);
        assert_eq!(Drafts::load(&paths), drafts);
        std::fs::write(file(&paths), r#"{"version":9}"#).unwrap();
        assert_eq!(Drafts::load(&paths), Drafts::default());
        assert!(file(&paths).with_extension("json.unreadable").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
