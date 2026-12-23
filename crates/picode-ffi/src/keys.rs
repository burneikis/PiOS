use std::sync::{Arc, Mutex};

use picode_core::keymap as km;

use crate::config::Paths;

#[derive(uniffi::Record, Clone)]
pub struct Key {
    /// Names as in docs/picode/core-api.md: `j`, `J`, `]`, `Space`, `Enter`, `Escape`, `Up`, `F5`...
    pub name: String,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub cmd: bool,
}

impl From<Key> for km::Key {
    fn from(k: Key) -> Self {
        km::Key { name: k.name, ctrl: k.ctrl, alt: k.alt, shift: k.shift, super_: k.cmd }
    }
}

impl From<&km::Key> for Key {
    fn from(k: &km::Key) -> Self {
        Key { name: k.name.clone(), ctrl: k.ctrl, alt: k.alt, shift: k.shift, cmd: k.super_ }
    }
}

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum KeyContext {
    Global,
    Hosts,
    Inbox,
    Chat,
    Composer,
    New,
    Ask,
    Help,
    Panel,
    PanelGit,
    PanelTerminal,
    PanelBrowser,
    PanelView,
    PanelEditor,
}

impl From<KeyContext> for km::Context {
    fn from(c: KeyContext) -> Self {
        use km::Context as C;
        match c {
            KeyContext::Global => C::Global,
            KeyContext::Hosts => C::Hosts,
            KeyContext::Inbox => C::Inbox,
            KeyContext::Chat => C::Chat,
            KeyContext::Composer => C::Composer,
            KeyContext::New => C::New,
            KeyContext::Ask => C::Ask,
            KeyContext::Help => C::Help,
            KeyContext::Panel => C::Panel,
            KeyContext::PanelGit => C::PanelGit,
            KeyContext::PanelTerminal => C::PanelTerminal,
            KeyContext::PanelBrowser => C::PanelBrowser,
            KeyContext::PanelView => C::PanelView,
            KeyContext::PanelEditor => C::PanelEditor,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum KeyMode {
    Normal,
    Insert,
    Passthrough,
}

#[derive(uniffi::Record, Clone)]
pub struct Focus {
    /// Most specific first; `Global` is appended when missing.
    pub contexts: Vec<KeyContext>,
    pub mode: KeyMode,
}

#[derive(uniffi::Record, Clone)]
pub struct WhichKeyEntry {
    pub key_label: String,
    pub action: String,
    pub description: String,
}

#[derive(uniffi::Enum, Clone)]
pub enum Outcome {
    Action { action: String },
    Pending { prefix: Vec<String>, next: Vec<WhichKeyEntry> },
    Unhandled,
    Cancelled,
}

#[derive(uniffi::Record, Clone)]
pub struct Bind {
    pub keys: String,
    pub action: String,
    pub description: String,
}

/// The shared key resolver; one per window.
#[derive(uniffi::Object)]
pub struct KeyResolver {
    state: Mutex<km::KeyState>,
    keymap: Mutex<Arc<km::Keymap>>,
    warnings: Mutex<Vec<String>>,
}

#[uniffi::export]
impl KeyResolver {
    #[uniffi::constructor]
    pub fn load(paths: &Paths) -> Arc<KeyResolver> {
        let (map, warn) = km::Keymap::load(&paths.inner);
        let map = Arc::new(map);
        Arc::new(KeyResolver {
            state: Mutex::new(km::KeyState::new(map.clone())),
            keymap: Mutex::new(map),
            warnings: Mutex::new(warn.into_iter().map(|w| w.message).collect()),
        })
    }

    /// Re-reads keymap.toml; pending keys are dropped.
    pub fn reload(&self, paths: &Paths) {
        let (map, warn) = km::Keymap::load(&paths.inner);
        let map = Arc::new(map);
        self.state.lock().unwrap().set_keymap(map.clone());
        *self.keymap.lock().unwrap() = map;
        *self.warnings.lock().unwrap() = warn.into_iter().map(|w| w.message).collect();
    }

    pub fn warnings(&self) -> Vec<String> {
        self.warnings.lock().unwrap().clone()
    }

    pub fn feed(&self, key: Key, focus: Focus) -> Outcome {
        let mut contexts: Vec<km::Context> = focus.contexts.into_iter().map(Into::into).collect();
        if !contexts.contains(&km::Context::Global) {
            contexts.push(km::Context::Global);
        }
        let mode = match focus.mode {
            KeyMode::Normal => km::Mode::Normal,
            KeyMode::Insert => km::Mode::Insert,
            KeyMode::Passthrough => km::Mode::Passthrough,
        };
        let out = self.state.lock().unwrap().feed(key.into(), &km::Focus { contexts, mode });
        match out {
            km::Outcome::Action(a) => Outcome::Action { action: a },
            km::Outcome::Pending { prefix, next } => Outcome::Pending {
                prefix: prefix.iter().map(|k| k.label()).collect(),
                next: next
                    .into_iter()
                    .map(|e| WhichKeyEntry {
                        key_label: e.key_label,
                        action: e.action,
                        description: e.description,
                    })
                    .collect(),
            },
            km::Outcome::Unhandled => Outcome::Unhandled,
            km::Outcome::Cancelled => Outcome::Cancelled,
        }
    }

    pub fn reset(&self) {
        self.state.lock().unwrap().reset();
    }

    pub fn has_pending(&self) -> bool {
        !self.state.lock().unwrap().pending().is_empty()
    }

    pub fn which_key_delay_ms(&self) -> u32 {
        km::WHICH_KEY_DELAY_MS
    }

    /// For the all-keys sheet.
    pub fn binds_for(&self, context: KeyContext) -> Vec<Bind> {
        self.keymap
            .lock()
            .unwrap()
            .binds_for(context.into())
            .into_iter()
            .map(|(seq, action)| Bind {
                keys: km::seq_label(&seq),
                description: km::action_description(&action).unwrap_or("").to_string(),
                action,
            })
            .collect()
    }
}
