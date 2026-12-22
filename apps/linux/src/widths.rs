//! Pane widths the user dragged to, kept across restarts. Without one, the
//! default comes from `config.toml`.

use std::path::{Path, PathBuf};

use picode_core::paths::Paths;
use serde::{Deserialize, Serialize};

const VERSION: u32 = 1;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Widths {
    version: u32,
    pub inbox: Option<i32>,
    pub panel: Option<i32>,
}

impl Default for Widths {
    fn default() -> Self {
        Widths { version: VERSION, inbox: None, panel: None }
    }
}

fn file(paths: &Paths) -> PathBuf {
    paths.client_state().join("widths.json")
}

impl Widths {
    /// Anything unreadable, or from another version, means the defaults.
    pub fn load(paths: &Paths) -> Widths {
        std::fs::read_to_string(file(paths))
            .ok()
            .and_then(|text| serde_json::from_str::<Widths>(&text).ok())
            .filter(|w| w.version == VERSION)
            .unwrap_or_default()
    }

    pub fn save(&self, paths: &Paths) {
        if let Err(e) = self.write(&file(paths)) {
            log::warn!("pane widths: {e}");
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
    fn round_trips_and_ignores_what_it_cannot_read() {
        let root = std::env::temp_dir().join(format!("picode-widths-{}", uuid::Uuid::new_v4()));
        let paths = Paths::at(&root);
        assert_eq!(Widths::load(&paths), Widths::default());
        let w = Widths { panel: Some(700), ..Widths::default() };
        w.save(&paths);
        assert_eq!(Widths::load(&paths), w);
        std::fs::write(file(&paths), r#"{"version":9,"inbox":1,"panel":1}"#).unwrap();
        assert_eq!(Widths::load(&paths), Widths::default());
        std::fs::remove_dir_all(root).unwrap();
    }
}
