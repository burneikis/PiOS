//! `config.toml` and a live watcher for it.

use crate::paths::Paths;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Deserialize;
use std::sync::mpsc;
use std::time::Duration;

/// How a prompt sent while the agent runs goes in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MidRun {
    /// After the current tool calls.
    #[default]
    Steer,
    /// When the run is over.
    FollowUp,
}

impl MidRun {
    pub fn other(self) -> MidRun {
        match self {
            MidRun::Steer => MidRun::FollowUp,
            MidRun::FollowUp => MidRun::Steer,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Config {
    pub theme: String,
    pub ask_user_timeout_hours: u64,
    /// Desktop pane widths in px, until the user drags a divider.
    pub inbox_width: u32,
    pub panel_width: u32,
    /// What Enter does while the agent runs; Alt-Enter does the other.
    pub enter_while_running: MidRun,
    /// Vim's modes in the prompt.
    pub vim_mode: bool,
    /// Vim's modes in the file editor; unset follows `vim_mode`, which used to
    /// cover both.
    pub editor_vim_mode: Option<bool>,
}

impl Default for Config {
    fn default() -> Self {
        Self { theme: "minimal".into(), ask_user_timeout_hours: 24, inbox_width: 296, panel_width: 580, enter_while_running: MidRun::Steer, vim_mode: true, editor_vim_mode: None }
    }
}

impl Config {
    pub fn editor_vim(&self) -> bool {
        self.editor_vim_mode.unwrap_or(self.vim_mode)
    }

    /// Defaults for a missing file; on a parse error also the error text.
    pub fn load_checked(paths: &Paths) -> (Config, Option<String>) {
        match std::fs::read_to_string(paths.config()) {
            Ok(text) => match toml::from_str::<Config>(&text) {
                Ok(c) => (c, None),
                Err(e) => (Config::default(), Some(format!("config.toml: {e}"))),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Config::default(), None),
            Err(e) => (Config::default(), Some(format!("config.toml: {e}"))),
        }
    }

    /// Never fails: a broken file logs a warning and yields defaults.
    pub fn load(paths: &Paths) -> Config {
        let (c, err) = Self::load_checked(paths);
        if let Some(e) = err {
            log::warn!("{e}");
        }
        c
    }

    /// Sets one key in `config.toml` and leaves the rest of the file as it is,
    /// which is all of it when it doesn't parse.
    pub fn store(paths: &Paths, key: &str, value: impl Into<toml_edit::Value>) -> Result<(), String> {
        let failed = |e: &dyn std::fmt::Display| format!("config.toml: {e}");
        let text = match std::fs::read_to_string(paths.config()) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(failed(&e)),
        };
        let mut doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| failed(&e.message()))?;
        let mut value = value.into();
        if let Some(old) = doc.get(key).and_then(|item| item.as_value()) {
            // The comment behind it, too.
            *value.decor_mut() = old.decor().clone();
        }
        doc[key] = toml_edit::Item::Value(value);
        // A link into someone's dotfiles stays a link.
        let target = std::fs::canonicalize(paths.config()).unwrap_or_else(|_| paths.config());
        let next = target.with_extension("toml.new");
        std::fs::create_dir_all(&paths.root).map_err(|e| failed(&e))?;
        std::fs::write(&next, doc.to_string()).and_then(|()| std::fs::rename(&next, &target)).map_err(|e| failed(&e))
    }
}

/// Keeps the watcher thread and the notify handle alive; dropping stops both.
pub struct ConfigWatcher {
    _watcher: Option<RecommendedWatcher>,
    _stop: mpsc::Sender<()>,
}

const DEBOUNCE: Duration = Duration::from_millis(100);

impl ConfigWatcher {
    /// Calls `callback` with the new config whenever the parsed value changes.
    /// Watches the directory, since editors replace the file instead of writing it.
    pub fn spawn(paths: Paths, callback: impl Fn(Config) + Send + 'static) -> ConfigWatcher {
        let (tx, rx) = mpsc::channel::<Option<()>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let _ = std::fs::create_dir_all(&paths.root);
        let target = paths.config();
        let ev_tx = tx.clone();
        let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(ev) = res {
                if ev.paths.iter().any(|p| p.file_name() == target.file_name()) {
                    let _ = ev_tx.send(Some(()));
                }
            }
        })
        .and_then(|mut w| w.watch(&paths.root, RecursiveMode::NonRecursive).map(|_| w));
        let watcher = match watcher {
            Ok(w) => Some(w),
            Err(e) => {
                log::warn!("config watcher: {e}");
                None
            }
        };
        // Stop signal wakes the loop through the same channel.
        std::thread::spawn(move || {
            let _ = stop_rx.recv();
            let _ = tx.send(None);
        });
        std::thread::spawn(move || {
            let mut last = Config::load(&paths);
            while let Ok(Some(())) = rx.recv() {
                // Debounce: swallow the burst, stop if told to.
                loop {
                    match rx.recv_timeout(DEBOUNCE) {
                        Ok(Some(())) => continue,
                        Ok(None) => return,
                        Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }
                let (now, err) = Config::load_checked(&paths);
                if let Some(e) = err {
                    // Keep the last good config rather than flipping to defaults mid-edit.
                    log::warn!("{e}");
                    continue;
                }
                if now != last {
                    last = now.clone();
                    callback(now);
                }
            }
        });
        ConfigWatcher { _watcher: watcher, _stop: stop_tx }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn defaults_when_missing() {
        let d = tempfile::tempdir().unwrap();
        let (c, err) = Config::load_checked(&Paths::at(d.path()));
        assert_eq!(c, Config::default());
        assert!(err.is_none());
        assert_eq!(c.theme, "minimal");
        assert_eq!(c.ask_user_timeout_hours, 24);
    }

    #[test]
    fn partial_file_and_parse_error() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        std::fs::write(paths.config(), "theme = \"nord\"\n").unwrap();
        let c = Config::load(&paths);
        assert_eq!((c.theme.as_str(), c.ask_user_timeout_hours), ("nord", 24));
        std::fs::write(paths.config(), "enter_while_running = \"follow-up\"\n").unwrap();
        assert_eq!(Config::load(&paths).enter_while_running, MidRun::FollowUp);
        std::fs::write(paths.config(), "theme = [").unwrap();
        let (c, err) = Config::load_checked(&paths);
        assert_eq!(c, Config::default());
        assert!(err.is_some());
    }

    #[test]
    fn storing_a_setting_leaves_the_rest_of_the_file_alone() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path().join("new"));
        Config::store(&paths, "vim_mode", false).unwrap();
        assert!(!Config::load(&paths).vim_mode);
        assert!(!Config::load(&paths).editor_vim(), "follows vim_mode until set");
        Config::store(&paths, "editor_vim_mode", true).unwrap();
        assert!(Config::load(&paths).editor_vim());
        assert!(!Config::load(&paths).vim_mode);
        let text = "# mine\nvim_mode = true # hm\nauto_resolve = [\"agent\"]\n\n[other]\na = 1\n";
        std::fs::write(paths.config(), text).unwrap();
        Config::store(&paths, "vim_mode", false).unwrap();
        Config::store(&paths, "theme", "nord").unwrap();
        let now = std::fs::read_to_string(paths.config()).unwrap();
        assert!(now.starts_with("# mine\nvim_mode = false # hm\nauto_resolve = [\"agent\"]\n"), "{now}");
        assert!(now.ends_with("[other]\na = 1\n"), "{now}");
        assert_eq!(Config::load(&paths).theme, "nord");
        std::fs::write(paths.config(), "theme = [").unwrap();
        assert!(Config::store(&paths, "theme", "nord").is_err());
        assert_eq!(std::fs::read_to_string(paths.config()).unwrap(), "theme = [");
    }

    #[cfg(unix)]
    #[test]
    fn storing_through_a_link_keeps_the_link() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path().join("home"));
        std::fs::create_dir_all(&paths.root).unwrap();
        let real = d.path().join("dotfile.toml");
        std::fs::write(&real, "theme = \"nord\"\n").unwrap();
        std::os::unix::fs::symlink(&real, paths.config()).unwrap();
        Config::store(&paths, "vim_mode", false).unwrap();
        assert!(std::fs::symlink_metadata(paths.config()).unwrap().is_symlink());
        assert!(std::fs::read_to_string(&real).unwrap().contains("vim_mode = false"));
    }

    #[test]
    fn watcher_reports_changes() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        std::fs::write(paths.config(), "theme = \"minimal\"\n").unwrap();
        let (tx, rx) = mpsc::channel();
        let _w = ConfigWatcher::spawn(paths.clone(), move |c| {
            let _ = tx.send(c);
        });
        std::thread::sleep(Duration::from_millis(200));
        // Rewrite with the same value: no callback.
        std::fs::write(paths.config(), "theme = \"minimal\"\n").unwrap();
        std::fs::write(paths.config(), "theme = \"nord\"\n").unwrap();
        let start = Instant::now();
        let got = rx.recv_timeout(Duration::from_secs(2)).expect("callback");
        assert_eq!(got.theme, "nord");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(rx.recv_timeout(Duration::from_millis(400)).is_err());
    }
}
