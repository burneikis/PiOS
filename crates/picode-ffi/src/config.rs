use std::collections::HashMap;
use std::sync::Arc;

use picode_core::{config as cfg, paths, theme};

/// Root of picode's files (`$PICODE_HOME`, else `~/.picode`), or an explicit dir.
#[derive(uniffi::Object)]
pub struct Paths {
    pub(crate) inner: paths::Paths,
}

#[uniffi::export]
impl Paths {
    #[uniffi::constructor]
    pub fn new(root: Option<String>) -> Arc<Paths> {
        let inner = match root {
            Some(r) => paths::Paths::at(r),
            None => paths::Paths::from_env(),
        };
        Arc::new(Paths { inner })
    }
    pub fn root(&self) -> String {
        self.inner.root.display().to_string()
    }
    pub fn socket(&self) -> String {
        self.inner.socket().display().to_string()
    }
    pub fn hosts_file(&self) -> String {
        self.inner.hosts().display().to_string()
    }
    pub fn config_file(&self) -> String {
        self.inner.config().display().to_string()
    }
}

#[derive(uniffi::Record, Clone)]
pub struct Config {
    pub theme: String,
    pub ask_user_timeout_hours: u64,
}

impl From<cfg::Config> for Config {
    fn from(c: cfg::Config) -> Self {
        Config { theme: c.theme, ask_user_timeout_hours: c.ask_user_timeout_hours }
    }
}

#[uniffi::export]
pub fn load_config(paths: &Paths) -> Config {
    cfg::Config::load(&paths.inner).into()
}

#[uniffi::export(with_foreign)]
pub trait ConfigListener: Send + Sync {
    fn on_config(&self, config: Config);
}

/// Dropping (or `stop`) ends the file watch.
#[derive(uniffi::Object)]
pub struct ConfigWatcher {
    inner: std::sync::Mutex<Option<cfg::ConfigWatcher>>,
}

#[uniffi::export]
impl ConfigWatcher {
    #[uniffi::constructor]
    pub fn new(paths: &Paths, listener: Arc<dyn ConfigListener>) -> Arc<ConfigWatcher> {
        let w = cfg::ConfigWatcher::spawn(paths.inner.clone(), move |c| listener.on_config(c.into()));
        Arc::new(ConfigWatcher { inner: std::sync::Mutex::new(Some(w)) })
    }
    pub fn stop(&self) {
        self.inner.lock().unwrap().take();
    }
}

/// A resolved theme: interface tokens as `#rrggbb`, plus the terminal palette.
#[derive(uniffi::Record, Clone)]
pub struct Theme {
    pub id: String,
    pub name: String,
    pub colors: HashMap<String, String>,
    pub ansi: Vec<String>,
    pub term_fg: String,
    pub term_bg: String,
    pub term_cursor: String,
    pub term_selection: String,
}

fn theme_of(t: &theme::Theme) -> Theme {
    Theme {
        id: t.id.clone(),
        name: t.name.clone(),
        colors: t.colors.iter().map(|(k, v)| (k.clone(), v.hex())).collect(),
        ansi: t.terminal.ansi.iter().map(|c| c.hex()).collect(),
        term_fg: t.terminal.fg.hex(),
        term_bg: t.terminal.bg.hex(),
        term_cursor: t.terminal.cursor.hex(),
        term_selection: t.terminal.selection.hex(),
    }
}

#[derive(uniffi::Object)]
pub struct ThemeSet {
    inner: theme::ThemeSet,
}

#[uniffi::export]
impl ThemeSet {
    #[uniffi::constructor]
    pub fn load(paths: &Paths) -> Arc<ThemeSet> {
        Arc::new(ThemeSet { inner: theme::ThemeSet::load(&paths.inner) })
    }
    pub fn ids(&self) -> Vec<String> {
        self.inner.ids().to_vec()
    }
    pub fn errors(&self) -> Vec<String> {
        self.inner.errors.iter().map(|e| e.to_string()).collect()
    }
    /// Unknown ids fall back to `minimal`.
    pub fn resolve(&self, id: String) -> Theme {
        theme_of(&self.inner.resolve(&id))
    }
}
