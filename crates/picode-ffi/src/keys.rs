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
    Chat,
    Ask,
    New,
    Text,
    NewText,
    Picker,
    Confirm,
    Help,
    Settings,
    Panel,
    PanelTerminal,
    PanelBrowser,
    PanelView,
}

impl From<KeyContext> for km::Context {
    fn from(c: KeyContext) -> Self {
        use km::Context as C;
        match c {
            KeyContext::Global => C::Global,
            KeyContext::Hosts => C::Hosts,
            KeyContext::Chat => C::Chat,
            KeyContext::Ask => C::Ask,
            KeyContext::New => C::New,
            KeyContext::Text => C::Text,
            KeyContext::NewText => C::NewText,
            KeyContext::Picker => C::Picker,
            KeyContext::Confirm => C::Confirm,
            KeyContext::Help => C::Help,
            KeyContext::Settings => C::Settings,
            KeyContext::Panel => C::Panel,
            KeyContext::PanelTerminal => C::PanelTerminal,
            KeyContext::PanelBrowser => C::PanelBrowser,
            KeyContext::PanelView => C::PanelView,
        }
    }
}

/// Moving, or typing: a text box, the terminal or a page has the keyboard and
/// only global chords and the box's own binds are picode's.
#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum KeyMode {
    Normal,
    Typing,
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
            KeyMode::Typing => km::Mode::Typing,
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

/// The numbers on inbox rows; see `picode_core::numbers`.
#[derive(uniffi::Object)]
pub struct SessionNumbers {
    inner: Mutex<picode_core::numbers::SessionNumbers>,
}

#[uniffi::export]
impl SessionNumbers {
    #[uniffi::constructor]
    pub fn new() -> Arc<SessionNumbers> {
        Arc::new(SessionNumbers { inner: Mutex::new(Default::default()) })
    }

    /// `shown`: the sessions on display, top to bottom. True if a number changed hands.
    pub fn update(&self, shown: Vec<String>, now_ms: u64) -> bool {
        let shown: Vec<&str> = shown.iter().map(String::as_str).collect();
        self.inner.lock().unwrap().update(&shown, now_ms)
    }

    pub fn number_of(&self, session_id: String) -> Option<u8> {
        self.inner.lock().unwrap().number_of(&session_id)
    }

    pub fn session(&self, number: u8) -> Option<String> {
        self.inner.lock().unwrap().session(number).map(str::to_string)
    }

    /// When to call `update` again for a number that is cooling down.
    pub fn next_ready_in(&self, now_ms: u64) -> Option<u64> {
        self.inner.lock().unwrap().next_ready_in(now_ms)
    }
}
