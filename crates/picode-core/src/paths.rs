use std::path::{Path, PathBuf};

/// Where picode keeps its own files. Never pi's: those stay in `~/.pi`.
#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
}

impl Paths {
    /// `$PICODE_HOME`, else `~/.picode`.
    pub fn from_env() -> Self {
        let root = std::env::var_os("PICODE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp")).join(".picode"));
        Self { root }
    }

    pub fn at(root: impl AsRef<Path>) -> Self {
        Self { root: root.as_ref().to_path_buf() }
    }

    pub fn socket(&self) -> PathBuf {
        self.root.join("run").join("picode.sock")
    }
    pub fn logs(&self) -> PathBuf {
        self.root.join("logs")
    }
    pub fn config(&self) -> PathBuf {
        self.root.join("config.toml")
    }
    pub fn keymap(&self) -> PathBuf {
        self.root.join("keymap.toml")
    }
    pub fn modes(&self) -> PathBuf {
        self.root.join("modes.toml")
    }
    pub fn themes(&self) -> PathBuf {
        self.root.join("themes")
    }
    pub fn hosts(&self) -> PathBuf {
        self.root.join("hosts.toml")
    }
    pub fn client_state(&self) -> PathBuf {
        self.root.join("client")
    }
}
