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
}

impl Default for Config {
    fn default() -> Self {
        Self { theme: "minimal".into(), ask_user_timeout_hours: 24, inbox_width: 296, panel_width: 580, enter_while_running: MidRun::Steer }
    }
}

impl Config {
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
