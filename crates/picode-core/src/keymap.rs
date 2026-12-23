//! Keys, binds and the sequence resolver. Clients only map platform events to `Key`.

use crate::paths::Paths;
use std::fmt;
use std::sync::Arc;

pub const WHICH_KEY_DELAY_MS: u32 = 300;

const NAMED: &[&str] = &[
    "Space", "Enter", "Escape", "Tab", "Backspace", "Delete", "Up", "Down", "Left", "Right", "Home", "End",
    "PageUp", "PageDown", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
];

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Key {
    pub name: String,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub super_: bool,
}

const MODS: &[(&str, u8)] = &[("Ctrl-", 0), ("Alt-", 1), ("Shift-", 2), ("Super-", 3)];

impl Key {
    pub fn plain(name: impl Into<String>) -> Key {
        Key { name: name.into(), ctrl: false, alt: false, shift: false, super_: false }
    }

    pub fn ctrl(name: impl Into<String>) -> Key {
        Key { ctrl: true, ..Key::plain(name) }
    }

    /// One key like `j`, `Ctrl-h`, `Ctrl-Shift-Space`.
    pub fn parse(word: &str) -> Result<Key, String> {
        let mut k = Key::plain("");
        let mut rest = word;
        'outer: loop {
            for (p, i) in MODS {
                if let Some(r) = rest.strip_prefix(p) {
                    if r.is_empty() {
                        break;
                    }
                    match i {
                        0 => k.ctrl = true,
                        1 => k.alt = true,
                        2 => k.shift = true,
                        _ => k.super_ = true,
                    }
                    rest = r;
                    continue 'outer;
                }
            }
            break;
        }
        let name = if rest == "Esc" { "Escape" } else { rest };
        let single = name.chars().count() == 1;
        if !single && !NAMED.contains(&name) {
            return Err(format!("unknown key {word:?}"));
        }
        // Shift on a letter is just the uppercase letter.
        if single && k.shift && name.chars().all(|c| c.is_alphabetic()) {
            k.shift = false;
            k.name = name.to_uppercase();
        } else {
            k.name = name.to_string();
        }
        if single && !k.name.chars().next().unwrap().is_alphabetic() {
            k.shift = false;
        }
        Ok(k)
    }

    /// Space-separated keys. A run of plain characters without modifiers is split
    /// into single keys, so `gg` and `]g` work.
    pub fn parse_seq(s: &str) -> Result<Vec<Key>, String> {
        let mut out = Vec::new();
        for word in s.split_whitespace() {
            let has_mod = MODS.iter().any(|(p, _)| word.starts_with(p) && word.len() > p.len());
            let word_is_key = word == "Esc" || NAMED.contains(&word);
            if has_mod || word_is_key || word.chars().count() == 1 {
                out.push(Key::parse(word)?);
            } else {
                for c in word.chars() {
                    out.push(Key::parse(&c.to_string())?);
                }
            }
        }
        if out.is_empty() {
            return Err("empty key sequence".into());
        }
        Ok(out)
    }

    pub fn label(&self) -> String {
        let mut s = String::new();
        if self.ctrl {
            s.push_str("Ctrl-");
        }
        if self.alt {
            s.push_str("Alt-");
        }
        // A chord on a capital reads as it is pressed: Ctrl-Shift-n, not Ctrl-N.
        let caps = (self.ctrl || self.alt || self.super_)
            && self.name.chars().count() == 1
            && self.name.chars().all(|c| c.is_uppercase());
        if self.shift || caps {
            s.push_str("Shift-");
        }
        if self.super_ {
            s.push_str("Super-");
        }
        if caps {
            s.push_str(&self.name.to_lowercase());
        } else {
            s.push_str(&self.name);
        }
        s
    }
}

impl fmt::Display for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.label())
    }
}

pub fn seq_label(seq: &[Key]) -> String {
    seq.iter().map(Key::label).collect::<Vec<_>>().join(" ")
}

pub const ACTIONS: &[(&str, &str)] = &[
    ("side.toggle", "switch between chat and panel"),
    ("type", "start typing here"),
    ("keys.release", "stop typing"),
    ("session.next", "next session"),
    ("session.prev", "previous session"),
    ("session.pick_1", "session 1"),
    ("session.pick_2", "session 2"),
    ("session.pick_3", "session 3"),
    ("session.pick_4", "session 4"),
    ("session.pick_5", "session 5"),
    ("session.pick_6", "session 6"),
    ("session.pick_7", "session 7"),
    ("session.pick_8", "session 8"),
    ("session.pick_9", "session 9"),
    ("tab.prev", "previous tab"),
    ("tab.next", "next tab"),
    ("session.new", "new session"),
    ("new.folder", "folder"),
    ("new.branch", "branch"),
    ("new.mode", "mode"),
    ("hosts.show", "host list"),
    ("panel.git", "git tab"),
    ("panel.terminal", "terminal tab"),
    ("panel.browser", "browser tab"),
    ("panel.files", "open a file"),
    ("panel.close_tab", "close tab"),
    ("panel.maximize", "maximize panel"),
    ("pane.wider", "widen pane"),
    ("pane.narrower", "narrow pane"),
    ("pane.reset", "default pane widths"),
    ("settings.show", "settings"),
    ("settings.next", "next choice"),
    ("settings.prev", "previous choice"),
    ("settings.close", "close"),
    ("keys.cycle", "key hints, then all keys"),
    ("view.back", "leave"),
    ("list.down", "down"),
    ("list.up", "up"),
    ("list.top", "top"),
    ("list.bottom", "bottom"),
    ("list.half_down", "half page down"),
    ("list.half_up", "half page up"),
    ("hosts.open", "open host"),
    ("hosts.pair", "pair a device"),
    ("hosts.pick_1", "host 1"),
    ("hosts.pick_2", "host 2"),
    ("hosts.pick_3", "host 3"),
    ("hosts.pick_4", "host 4"),
    ("hosts.pick_5", "host 5"),
    ("hosts.pick_6", "host 6"),
    ("hosts.pick_7", "host 7"),
    ("hosts.pick_8", "host 8"),
    ("hosts.pick_9", "host 9"),
    ("inbox.next_needs_you", "next needing you"),
    ("inbox.prev_needs_you", "previous needing you"),
    ("inbox.toggle_agents", "show or hide agents"),
    ("inbox.toggle_group", "fold or unfold section"),
    ("session.resolve", "resolve"),
    ("session.archive", "archive (hide)"),
    ("session.mark_unread", "mark unread"),
    ("text.delete_word", "delete the word before"),
    ("composer.send", "send"),
    ("composer.send_other", "send the other way while a run is on"),
    ("composer.newline", "new line"),
    ("picker.next", "next choice"),
    ("picker.prev", "previous choice"),
    ("picker.pick", "pick"),
    ("picker.accept", "take the choice"),
    ("picker.close", "close"),
    ("confirm.yes", "yes"),
    ("confirm.no", "no"),
    ("help.close", "close"),
    ("chat.abort", "clear selection, or abort run"),
    ("queue.edit", "edit waiting prompts"),
    ("chat.copy", "copy selected text"),
    ("chat.expand", "expand or fold a tool call"),
    ("chat.open_in_panel", "open tool output in panel"),
    ("view.copy", "copy selection, or all"),
    ("view.edit", "edit the file"),
    ("view.next_hunk", "next change"),
    ("view.prev_hunk", "previous change"),
    ("ask.yes", "yes"),
    ("ask.no", "no"),
    ("ask.pick_1", "option 1"),
    ("ask.pick_2", "option 2"),
    ("ask.pick_3", "option 3"),
    ("ask.pick_4", "option 4"),
    ("ask.pick_5", "option 5"),
    ("ask.pick_6", "option 6"),
    ("ask.pick_7", "option 7"),
    ("ask.pick_8", "option 8"),
    ("ask.pick_9", "option 9"),
    ("ask.later", "answer later"),
    ("ask.submit", "send the picked options"),
    ("terminal.vi_toggle", "terminal vi mode"),
    ("browser.address", "address bar"),
    ("browser.reload", "reload"),
    ("browser.back", "back in history"),
];

/// Actions and contexts of the keymap before the Dec 23 reset, with what took
/// their place, so an old `keymap.toml` says what to change instead of "unknown".
const RENAMED_ACTIONS: &[(&str, &str)] = &[
    ("focus.left", "side.toggle"),
    ("focus.right", "side.toggle"),
    ("focus.up", "type"),
    ("focus.down", "type"),
    ("composer.focus", "type"),
    ("terminal.focus", "type"),
    ("editor.focus", "type"),
    ("browser.focus", "type"),
    ("ask.type", "type"),
    ("ask.send", "composer.send"),
    ("ask.send_line", "composer.send"),
    ("mode.normal", "keys.release"),
    ("view.close", "view.back"),
    ("keys.show", "keys.cycle"),
    ("hints.toggle", "keys.cycle"),
    ("inbox.open", "session.next"),
    ("session.mode", "new.mode"),
    ("mode.full", "new.mode"),
    ("mode.plain", "new.mode"),
    ("mode.bare", "new.mode"),
];

const RENAMED_CONTEXTS: &[(&str, &str)] = &[
    ("inbox", "chat"),
    ("composer", "text"),
    ("ask.multi", "ask"),
    ("ask.input", "text"),
    ("new.composer", "new.text"),
    ("panel.lazygit", "panel.terminal"),
    // Escape leaves a shell with two quick presses now, whatever its mode.
    ("panel.terminal.idle", ""),
    ("panel.editor", "panel.view"),
    // The git tab is lazygit everywhere it has keys; lazygit keeps its own.
    ("panel.git", ""),
    ("panel.git.diff", ""),
    ("panel.git.commit", ""),
];

fn is_chord(k: &Key) -> bool {
    k.ctrl || k.alt || k.super_
}

/// Moving: every bind. Typing: the text box's own binds, and global chords.
fn is_usable(ctx: Context, (seq, _): &Bind, focus: &Focus) -> bool {
    match focus.mode {
        Mode::Normal => true,
        Mode::Typing => ctx.is_text_field() || (ctx == Context::Global && is_chord(&seq[0])),
    }
}

pub fn action_description(id: &str) -> Option<&'static str> {
    ACTIONS.iter().find(|(a, _)| *a == id).map(|(_, d)| *d)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Context {
    Global,
    Hosts,
    /// The chat side: transcript, prompt (while moving) and the inbox.
    Chat,
    /// An ask on the chat side, on top of `Chat`.
    Ask,
    New,
    /// Any text box picode draws.
    Text,
    /// The prompt of a new session, on top of `Text`.
    NewText,
    /// A list to choose from, driven from a text field.
    Picker,
    Confirm,
    Help,
    Settings,
    /// The panel side, under its tab's own context.
    Panel,
    PanelTerminal,
    PanelBrowser,
    PanelView,
}

impl Context {
    pub const ALL: [Context; 15] = [
        Context::Global,
        Context::Hosts,
        Context::Chat,
        Context::Ask,
        Context::New,
        Context::Text,
        Context::NewText,
        Context::Picker,
        Context::Confirm,
        Context::Help,
        Context::Settings,
        Context::Panel,
        Context::PanelTerminal,
        Context::PanelBrowser,
        Context::PanelView,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Context::Global => "global",
            Context::Hosts => "hosts",
            Context::Chat => "chat",
            Context::Ask => "ask",
            Context::New => "new",
            Context::Text => "text",
            Context::NewText => "new.text",
            Context::Picker => "picker",
            Context::Confirm => "confirm",
            Context::Help => "help",
            Context::Settings => "settings",
            Context::Panel => "panel",
            Context::PanelTerminal => "panel.terminal",
            Context::PanelBrowser => "panel.browser",
            Context::PanelView => "panel.view",
        }
    }

    /// Its binds are meant for typing, so they all work there.
    fn is_text_field(self) -> bool {
        matches!(self, Context::Text | Context::NewText | Context::Picker)
    }

    pub fn from_name(s: &str) -> Option<Context> {
        Context::ALL.into_iter().find(|c| c.name() == s)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Moving: nothing has the keyboard but picode.
    Normal,
    /// A text box, the prompt, the terminal, lazygit, a page or the file editor
    /// has the keyboard: only global chords and the field's own binds are picode's.
    Typing,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Warning {
    pub message: String,
}

impl fmt::Display for Warning {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

type Bind = (Vec<Key>, String);

#[derive(Clone, Debug, Default)]
pub struct Keymap {
    binds: Vec<(Context, Vec<Bind>)>,
}

const DEFAULTS: &str = include_str!("keymap_defaults.toml");

impl Keymap {
    pub fn defaults() -> Keymap {
        let mut km = Keymap::default();
        let warnings = km.apply(DEFAULTS, "defaults");
        debug_assert!(warnings.is_empty(), "{warnings:?}");
        km
    }

    /// Defaults, then `keymap.toml`. A missing file is fine; problems become warnings.
    pub fn load(paths: &Paths) -> (Keymap, Vec<Warning>) {
        let mut km = Keymap::defaults();
        let warnings = match std::fs::read_to_string(paths.keymap()) {
            Ok(text) => km.apply(&text, "keymap.toml"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => vec![Warning { message: format!("keymap.toml: {e}") }],
        };
        (km, warnings)
    }

    /// Layers a keymap file over the current binds.
    pub fn with_overrides(mut self, text: &str) -> (Keymap, Vec<Warning>) {
        let w = self.apply(text, "keymap.toml");
        (self, w)
    }

    fn apply(&mut self, text: &str, src: &str) -> Vec<Warning> {
        let mut warnings = Vec::new();
        match text.parse::<toml::Table>() {
            Ok(t) => self.walk("", &t, src, &mut warnings),
            Err(e) => warnings.push(Warning { message: format!("{src}: {}", e.message()) }),
        }
        warnings
    }

    // `[panel.git]` is the nested table panel -> git, so recurse and join names.
    fn walk(&mut self, prefix: &str, table: &toml::Table, src: &str, w: &mut Vec<Warning>) {
        for (k, v) in table {
            match v {
                toml::Value::Table(sub) => {
                    let name = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                    self.walk(&name, sub, src, w);
                }
                toml::Value::String(action) if !prefix.is_empty() => {
                    let Some(ctx) = Context::from_name(prefix) else {
                        let message = match RENAMED_CONTEXTS.iter().find(|(old, _)| *old == prefix) {
                            Some((_, "")) => format!("{src}: [{prefix}] is gone"),
                            Some((_, new)) => format!("{src}: [{prefix}] is now [{new}]"),
                            None => format!("{src}: unknown context [{prefix}]"),
                        };
                        w.push(Warning { message });
                        continue;
                    };
                    let seq = match Key::parse_seq(k) {
                        Ok(s) => s,
                        Err(e) => {
                            w.push(Warning { message: format!("{src}: [{prefix}] {k:?}: {e}") });
                            continue;
                        }
                    };
                    if action == "none" {
                        self.unbind(ctx, &seq);
                    } else if action_description(action).is_none() {
                        let message = match RENAMED_ACTIONS.iter().find(|(old, _)| *old == action.as_str()) {
                            Some((_, new)) => format!("{src}: [{prefix}] {k:?}: {action:?} is now {new:?}"),
                            None => format!("{src}: [{prefix}] {k:?}: unknown action {action:?}"),
                        };
                        w.push(Warning { message });
                    } else {
                        self.bind(ctx, seq, action.clone());
                    }
                }
                _ => w.push(Warning { message: format!("{src}: [{prefix}] {k:?}: expected an action name") }),
            }
        }
    }

    fn slot(&mut self, ctx: Context) -> &mut Vec<Bind> {
        if let Some(i) = self.binds.iter().position(|(c, _)| *c == ctx) {
            return &mut self.binds[i].1;
        }
        self.binds.push((ctx, Vec::new()));
        &mut self.binds.last_mut().unwrap().1
    }

    pub fn bind(&mut self, ctx: Context, seq: Vec<Key>, action: String) {
        let slot = self.slot(ctx);
        match slot.iter_mut().find(|(s, _)| *s == seq) {
            Some(b) => b.1 = action,
            None => slot.push((seq, action)),
        }
    }

    pub fn unbind(&mut self, ctx: Context, seq: &[Key]) {
        self.slot(ctx).retain(|(s, _)| s != seq);
    }

    /// All binds of one context, in file order, for help screens.
    pub fn binds_for(&self, ctx: Context) -> Vec<(Vec<Key>, String)> {
        self.slice(ctx).to_vec()
    }

    /// The keys that run `actions` with this focus, short enough for a hint:
    /// `j k`, `Ctrl-h l`, `1-9`. None when no key does.
    pub fn hint(&self, focus: &Focus, actions: &[&str]) -> Option<String> {
        let seqs: Vec<&[Key]> = actions.iter().filter_map(|a| self.reachable(focus, a)).collect();
        (!seqs.is_empty()).then(|| short_label(&seqs))
    }

    /// The first bind of an action that no more specific context takes the keys of.
    fn reachable(&self, focus: &Focus, action: &str) -> Option<&[Key]> {
        focus.contexts.iter().enumerate().find_map(|(i, ctx)| {
            let is_taken = |seq: &[Key]| {
                focus.contexts[..i].iter().any(|c| {
                    let mut binds = self.slice(*c).iter().filter(|b| is_usable(*c, b, focus));
                    binds.any(|(s, _)| s.starts_with(seq) || seq.starts_with(s))
                })
            };
            let mut binds = self.slice(*ctx).iter().filter(|b| b.1 == action && is_usable(*ctx, b, focus));
            binds.find(|(seq, _)| !is_taken(seq)).map(|(seq, _)| seq.as_slice())
        })
    }

    fn slice(&self, ctx: Context) -> &[Bind] {
        self.binds.iter().find(|(c, _)| *c == ctx).map(|(_, b)| b.as_slice()).unwrap_or(&[])
    }
}

fn short_label(seqs: &[&[Key]]) -> String {
    let digit = |s: &&[Key]| match s {
        [k] if *k == Key::plain(k.name.clone()) => k.name.parse::<u8>().ok(),
        _ => None,
    };
    let digits: Vec<u8> = seqs.iter().filter_map(digit).collect();
    if digits.len() == seqs.len() && digits.len() > 2 && digits.windows(2).all(|d| d[0] + 1 == d[1]) {
        return format!("{}-{}", digits[0], digits[digits.len() - 1]);
    }
    let mods = |k: &Key| (k.ctrl, k.alt, k.shift, k.super_);
    let is_chord = |k: &Key| mods(k) != (false, false, false, false);
    let mut out: Vec<String> = Vec::new();
    for (i, seq) in seqs.iter().enumerate() {
        // A modifier shared with the key before is said once.
        let shared = i > 0 && matches!((seqs[i - 1], seq), ([a], [b]) if is_chord(a) && mods(a) == mods(b));
        // Letters typed one after the other are written as one: `gg`, `]g`.
        let is_word = seq.iter().all(|k| !is_chord(k) && k.name.chars().count() == 1);
        out.push(match (shared, is_word) {
            (true, _) => match seq[0].label().rsplit_once('-') {
                Some((_, n)) if !n.is_empty() => n.to_string(),
                _ => seq[0].name.clone(),
            },
            (_, true) => seq.iter().map(|k| k.name.as_str()).collect(),
            _ => seq_label(seq),
        });
    }
    out.join(" ").replace("Escape", "Esc")
}

/// Which contexts are active, most specific first (global last), and the input mode.
#[derive(Clone, Debug)]
pub struct Focus {
    pub contexts: Vec<Context>,
    pub mode: Mode,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WhichKeyEntry {
    pub key_label: String,
    /// Empty for a group that needs more keys.
    pub action: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Action(String),
    Pending { prefix: Vec<Key>, next: Vec<WhichKeyEntry> },
    /// The widget gets the key; swallowed prefix keys are not replayed.
    Unhandled,
    /// Escape during a pending prefix.
    Cancelled,
}

pub struct KeyState {
    keymap: Arc<Keymap>,
    pending: Vec<Key>,
}

impl KeyState {
    pub fn new(keymap: Arc<Keymap>) -> Self {
        Self { keymap, pending: Vec::new() }
    }

    pub fn set_keymap(&mut self, keymap: Arc<Keymap>) {
        self.keymap = keymap;
        self.pending.clear();
    }

    pub fn pending(&self) -> &[Key] {
        &self.pending
    }

    pub fn reset(&mut self) {
        self.pending.clear();
    }

    pub fn which_key_delay_ms(&self) -> u32 {
        WHICH_KEY_DELAY_MS
    }

    pub fn feed(&mut self, key: Key, focus: &Focus) -> Outcome {
        if !self.pending.is_empty() && key == Key::plain("Escape") {
            self.pending.clear();
            return Outcome::Cancelled;
        }
        let mut seq = std::mem::take(&mut self.pending);
        seq.push(key);
        for ctx in &focus.contexts {
            let usable = |b: &&Bind| is_usable(*ctx, b, focus);
            let binds = self.keymap.slice(*ctx);
            let exact = binds.iter().filter(usable).find(|(s, _)| *s == seq);
            let longer: Vec<&Bind> = binds
                .iter()
                .filter(usable)
                .filter(|(s, _)| s.len() > seq.len() && s.starts_with(&seq))
                .collect();
            if !longer.is_empty() {
                let next = which_key(&longer, seq.len());
                self.pending = seq.clone();
                return Outcome::Pending { prefix: seq, next };
            }
            if let Some((_, action)) = exact {
                return Outcome::Action(action.clone());
            }
        }
        Outcome::Unhandled
    }
}

fn which_key(longer: &[&Bind], depth: usize) -> Vec<WhichKeyEntry> {
    let mut out: Vec<WhichKeyEntry> = Vec::new();
    for (seq, action) in longer {
        let label = seq[depth].label();
        let leaf = seq.len() == depth + 1;
        match out.iter_mut().find(|e| e.key_label == label) {
            Some(e) if leaf => {
                e.action = action.clone();
                e.description = action_description(action).unwrap_or("").to_string();
            }
            Some(_) => {}
            None => out.push(WhichKeyEntry {
                key_label: label,
                action: if leaf { action.clone() } else { String::new() },
                description: if leaf {
                    action_description(action).unwrap_or("").to_string()
                } else {
                    "+more".to_string()
                },
            }),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(s: &str) -> Key {
        Key::parse(s).unwrap()
    }

    fn state() -> KeyState {
        KeyState::new(Arc::new(Keymap::defaults()))
    }

    fn focus(ctxs: &[Context], mode: Mode) -> Focus {
        Focus { contexts: ctxs.to_vec(), mode }
    }

    fn act(s: &str) -> Outcome {
        Outcome::Action(s.into())
    }

    #[test]
    fn parsing_and_labels() {
        let s = Key::parse_seq("Ctrl-\\ Ctrl-n").unwrap();
        assert_eq!(s, vec![Key::ctrl("\\"), Key::ctrl("n")]);
        assert_eq!(seq_label(&s), "Ctrl-\\ Ctrl-n");
        let v = k("Ctrl-Shift-Space");
        assert!(v.ctrl && v.shift && v.name == "Space");
        assert_eq!(v.label(), "Ctrl-Shift-Space");
        assert_eq!(Key::parse_seq("gg").unwrap(), vec![k("g"), k("g")]);
        assert_eq!(Key::parse_seq("g g").unwrap(), Key::parse_seq("gg").unwrap());
        assert_eq!(Key::parse_seq("]g").unwrap(), vec![k("]"), k("g")]);
        assert_eq!(Key::parse_seq("Space n").unwrap(), vec![k("Space"), k("n")]);
        assert_ne!(k("G"), k("g"));
        assert!(!k("G").shift);
        assert_eq!(k("Shift-g"), k("G"));
        assert_eq!(k("Esc"), k("Escape"));
        assert_eq!(k("-").name, "-");
        assert!(Key::parse("Ctrl-").is_err() || Key::parse("Ctrl-").unwrap().name == "Ctrl-");
        assert!(Key::parse("Bogus").is_err());
        assert!(Key::parse_seq("").is_err());
        for src in ["Ctrl-\\ Ctrl-n", "Ctrl-Shift-Space", "g g", "] g", "Space n", "Alt-Enter", "F5", "G"] {
            let seq = Key::parse_seq(src).unwrap();
            assert_eq!(Key::parse_seq(&seq_label(&seq)).unwrap(), seq, "{src}");
        }
    }

    #[test]
    fn defaults_are_clean_and_known() {
        let km = Keymap::defaults();
        let mut n = 0;
        for ctx in Context::ALL {
            for (_, action) in km.binds_for(ctx) {
                n += 1;
                assert!(action_description(&action).is_some(), "{action}");
            }
        }
        assert!(n > 100);
        let (_, w) = Keymap::load(&Paths::at("/nonexistent/picode-test"));
        assert!(w.is_empty(), "{w:?}");
    }

    #[test]
    fn actions_registry_is_unique_and_described() {
        let mut seen = std::collections::HashSet::new();
        for (a, d) in ACTIONS {
            assert!(seen.insert(*a), "dup {a}");
            assert!(!d.is_empty());
        }
        for (old, new) in RENAMED_ACTIONS {
            assert!(!seen.contains(old), "{old} is still an action");
            assert!(seen.contains(new), "{old} points at no action {new}");
        }
        for (old, new) in RENAMED_CONTEXTS {
            assert!(Context::from_name(old).is_none(), "{old} is still a context");
            assert!(new.is_empty() || Context::from_name(new).is_some(), "{new}");
        }
    }

    #[test]
    fn context_precedence() {
        let mut ks = state();
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("j"), &chat), act("list.down"));
        assert_eq!(ks.feed(k("]"), &chat), act("inbox.next_needs_you"));
        assert_eq!(ks.feed(k("r"), &chat), act("session.resolve"));
        assert_eq!(ks.feed(k("x"), &chat), act("session.archive"));
        assert_eq!(ks.feed(k("Escape"), &chat), act("chat.abort"));
        assert_eq!(ks.feed(k("J"), &chat), act("session.next"));
        let ask = focus(&[Context::Ask, Context::Chat, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("3"), &ask), act("ask.pick_3"));
        assert_eq!(ks.feed(k("y"), &ask), act("ask.yes"));
        assert_eq!(ks.feed(k("Escape"), &ask), act("ask.later"));
        // The same key means the same thing on the panel side, for the thing there.
        let term = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("x"), &term), act("panel.close_tab"));
        assert_eq!(ks.feed(k("v"), &term), act("terminal.vi_toggle"));
        assert_eq!(ks.feed(k("3"), &term), Outcome::Unhandled);
        let view = focus(&[Context::PanelView, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("]"), &view), act("view.next_hunk"));
    }

    #[test]
    fn pending_prefix_and_which_key() {
        let mut ks = state();
        let f = focus(&[Context::Chat, Context::Global], Mode::Normal);
        let Outcome::Pending { prefix, next } = ks.feed(k("Space"), &f) else { panic!() };
        assert_eq!(prefix, vec![k("Space")]);
        let got: Vec<_> = next.iter().map(|e| (e.key_label.as_str(), e.description.as_str())).collect();
        assert_eq!(&got[..8], [
            ("n", "new session"),
            ("g", "git tab"),
            ("t", "terminal tab"),
            ("b", "browser tab"),
            ("e", "open a file"),
            ("h", "host list"),
            ("z", "maximize panel"),
            (",", "settings"),
        ]);
        assert_eq!(got[8..].iter().map(|(k, _)| *k).collect::<String>(), "123456789");
        assert_eq!(next[0].action, "session.new");
        assert_eq!(ks.feed(k("n"), &f), act("session.new"));
        assert!(ks.pending().is_empty());

        ks.feed(k("Space"), &f);
        assert_eq!(ks.feed(k("Escape"), &f), Outcome::Cancelled);
        assert!(ks.pending().is_empty());
        ks.feed(k("Space"), &f);
        assert_eq!(ks.feed(k("q"), &f), Outcome::Unhandled);
        assert!(ks.pending().is_empty());
        // Not replayed: the next key starts fresh.
        assert_eq!(ks.feed(k("j"), &f), act("list.down"));
        ks.feed(k("Space"), &f);
        assert_eq!(ks.feed(k("4"), &f), act("session.pick_4"));
    }

    #[test]
    fn multi_key_binds() {
        let mut ks = state();
        let view = focus(&[Context::PanelView, Context::Panel, Context::Global], Mode::Normal);
        assert!(matches!(ks.feed(k("g"), &view), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("g"), &view), act("list.top"));
        assert_eq!(ks.feed(k("G"), &view), act("list.bottom"));
    }

    #[test]
    fn full_match_that_is_also_a_prefix_waits() {
        let mut km = Keymap::defaults();
        km.bind(Context::Chat, Key::parse_seq("g").unwrap(), "list.top".into());
        let mut ks = KeyState::new(Arc::new(km));
        let f = focus(&[Context::Chat, Context::Global], Mode::Normal);
        assert!(matches!(ks.feed(k("g"), &f), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("g"), &f), act("list.top"));
        // The shorter bind is not fired by an unrelated next key.
        ks.feed(k("g"), &f);
        assert_eq!(ks.feed(k("q"), &f), Outcome::Unhandled);
    }

    /// Everything that types: the prompt, a text box, the terminal, lazygit, a page,
    /// the file editor. Only the field's own binds and the global chords are picode's.
    fn typing_focuses() -> Vec<Focus> {
        vec![
            focus(&[Context::Text, Context::Global], Mode::Typing),
            focus(&[Context::NewText, Context::Text, Context::Global], Mode::Typing),
            focus(&[Context::Picker, Context::Text, Context::Global], Mode::Typing),
            focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Typing),
            focus(&[Context::PanelBrowser, Context::Panel, Context::Global], Mode::Typing),
            focus(&[Context::PanelView, Context::Panel, Context::Global], Mode::Typing),
        ]
    }

    #[test]
    fn global_chords_work_from_anywhere() {
        let mut ks = state();
        let mut all = typing_focuses();
        all.push(focus(&[Context::Chat, Context::Global], Mode::Normal));
        all.push(focus(&[Context::Hosts, Context::Global], Mode::Normal));
        all.push(focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal));
        for f in &all {
            for (keys, action) in [
                ("Ctrl-Shift-n", "session.new"),
                ("Ctrl-Shift-g", "panel.git"),
                ("Ctrl-Shift-t", "panel.terminal"),
                ("Ctrl-Shift-b", "panel.browser"),
                ("Ctrl-Shift-e", "panel.files"),
                ("Ctrl-Shift-h", "hosts.show"),
                ("Ctrl-Shift-z", "panel.maximize"),
                ("Ctrl-,", "settings.show"),
                ("Ctrl-Shift-j", "session.next"),
                ("Ctrl-Shift-k", "session.prev"),
                ("Ctrl-Tab", "tab.next"),
                ("Ctrl-Shift-Tab", "tab.prev"),
                ("Ctrl-Shift-Space", "terminal.vi_toggle"),
                ("Ctrl-7", "session.pick_7"),
            ] {
                assert_eq!(ks.feed(k(keys), f), act(action), "{keys} in {f:?}");
            }
        }
    }

    #[test]
    fn typing_gives_every_plain_key_to_the_field() {
        let mut ks = state();
        for f in typing_focuses() {
            for key in ["Space", "j", "J", "H", "i", "x", "Tab", "?", ">", "1", "v", "Ctrl-d", "Ctrl-u", "Ctrl-c", "Ctrl-o"] {
                let got = ks.feed(k(key), &f);
                let own = f.contexts[0].is_text_field() && got != Outcome::Unhandled;
                assert!(got == Outcome::Unhandled || own, "{key} in {f:?}: {got:?}");
            }
        }
        // The shell keeps every Ctrl key picode doesn't name: Ctrl-h, Ctrl-l, Ctrl-w, Ctrl-d.
        let shell = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Typing);
        for key in ["Ctrl-h", "Ctrl-j", "Ctrl-k", "Ctrl-l", "Ctrl-w", "Ctrl-d", "Ctrl-r", "Escape", "Ctrl-\\", "Alt-h"] {
            assert_eq!(ks.feed(k(key), &shell), Outcome::Unhandled, "{key}");
        }
    }

    #[test]
    fn a_text_box_has_its_own_keys() {
        let mut ks = state();
        let text = focus(&[Context::Text, Context::Global], Mode::Typing);
        assert_eq!(ks.feed(k("Enter"), &text), act("composer.send"));
        assert_eq!(ks.feed(k("Shift-Enter"), &text), act("composer.newline"));
        assert_eq!(ks.feed(k("Ctrl-Enter"), &text), act("composer.send_other"));
        assert_eq!(ks.feed(k("Ctrl-w"), &text), act("text.delete_word"));
        assert_eq!(ks.feed(k("Escape"), &text), act("keys.release"));
        let new = focus(&[Context::NewText, Context::Text, Context::Global], Mode::Typing);
        assert_eq!(ks.feed(k("Ctrl-o"), &new), act("new.folder"));
        let picker = focus(&[Context::Picker, Context::Text, Context::Global], Mode::Typing);
        assert_eq!(ks.feed(k("Escape"), &picker), act("picker.close"));
        assert_eq!(ks.feed(k("Enter"), &picker), act("picker.pick"));
        assert_eq!(ks.feed(k("Tab"), &picker), act("picker.accept"));
    }

    #[test]
    fn moving_keys_are_the_same_on_every_side() {
        let mut ks = state();
        for f in [
            focus(&[Context::Chat, Context::Global], Mode::Normal),
            focus(&[Context::Ask, Context::Chat, Context::Global], Mode::Normal),
            focus(&[Context::New, Context::Global], Mode::Normal),
            focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal),
            focus(&[Context::PanelBrowser, Context::Panel, Context::Global], Mode::Normal),
            focus(&[Context::PanelView, Context::Panel, Context::Global], Mode::Normal),
        ] {
            assert_eq!(ks.feed(k("Tab"), &f), act("side.toggle"), "{f:?}");
            assert_eq!(ks.feed(k("i"), &f), act("type"), "{f:?}");
            assert_eq!(ks.feed(k("L"), &f), act("tab.next"), "{f:?}");
            assert_eq!(ks.feed(k("K"), &f), act("session.prev"), "{f:?}");
            assert!(matches!(ks.feed(k("Space"), &f), Outcome::Pending { .. }), "{f:?}");
            assert_eq!(ks.feed(k("t"), &f), act("panel.terminal"), "{f:?}");
        }
    }

    #[test]
    fn ctrl_shift_letters_read_as_written() {
        assert_eq!(k("Ctrl-Shift-n").label(), "Ctrl-Shift-n");
        assert_eq!(k("Ctrl-N"), k("Ctrl-Shift-n"));
        assert_eq!(k("J").label(), "J");
        let km = Keymap::defaults();
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        let text = focus(&[Context::Text, Context::Global], Mode::Typing);
        assert_eq!(km.hint(&chat, &["session.new"]).as_deref(), Some("Space n"));
        assert_eq!(km.hint(&text, &["session.new"]).as_deref(), Some("Ctrl-Shift-n"));
        assert_eq!(km.hint(&text, &["session.next", "session.prev"]).as_deref(), Some("Ctrl-Shift-j k"));
    }

    #[test]
    fn hints_name_only_keys_that_work() {
        let km = Keymap::defaults();
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        let term = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Typing);
        let ask = focus(&[Context::Ask, Context::Chat, Context::Global], Mode::Normal);
        let hint = |f: &Focus, actions: &[&str]| km.hint(f, actions);
        assert_eq!(hint(&chat, &["list.down", "list.up"]).as_deref(), Some("j k"));
        assert_eq!(hint(&chat, &["side.toggle"]).as_deref(), Some("Tab"));
        assert_eq!(hint(&chat, &["tab.prev", "tab.next"]).as_deref(), Some("H L"));
        assert_eq!(hint(&chat, &["chat.abort"]).as_deref(), Some("Esc"));
        assert_eq!(hint(&chat, &["session.new"]).as_deref(), Some("Space n"));
        assert_eq!(hint(&term, &["tab.next", "tab.prev"]).as_deref(), Some("Ctrl-Tab Ctrl-Shift-Tab"));
        assert_eq!(hint(&term, &["side.toggle"]), None);
        // The ask took Escape and y.
        assert_eq!(hint(&ask, &["chat.abort"]), None);
        assert_eq!(hint(&chat, &["chat.copy"]).as_deref(), Some("y"));
        assert_eq!(hint(&ask, &["chat.copy"]).as_deref(), Some("Ctrl-c"), "y answers yes");
        let (moved, _) = Keymap::defaults().with_overrides("[chat]\nj = \"none\"\nn = \"list.down\"\n");
        assert_eq!(moved.hint(&chat, &["list.down", "list.up"]).as_deref(), Some("n k"));
    }

    #[test]
    fn a_user_chord_works_while_typing_and_a_plain_key_does_not() {
        let (km, w) = Keymap::defaults().with_overrides("[global]\n\"Ctrl-x\" = \"side.toggle\"\nq = \"side.toggle\"\n");
        assert!(w.is_empty());
        let mut ks = KeyState::new(Arc::new(km));
        let f = focus(&[Context::Text, Context::Global], Mode::Typing);
        assert_eq!(ks.feed(k("Ctrl-x"), &f), act("side.toggle"));
        assert_eq!(ks.feed(k("q"), &f), Outcome::Unhandled);
    }

    #[test]
    fn overrides_from_file() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        std::fs::write(
            paths.keymap(),
            r#"
[global]
"Space x" = "session.new"
"Space n" = "none"
"Space q" = "no.such.action"
"Ctrl-Bogus" = "session.new"

[panel.terminal]
"Space" = "terminal.vi_toggle"

[nonsense]
a = "session.new"
"#,
        )
        .unwrap();
        let (km, warnings) = Keymap::load(&paths);
        assert_eq!(warnings.len(), 3, "{warnings:?}");
        assert!(warnings.iter().any(|w| w.message.contains("no.such.action")));
        assert!(warnings.iter().any(|w| w.message.contains("nonsense")));
        let mut ks = KeyState::new(Arc::new(km));
        let term = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal);
        let g = focus(&[Context::Global], Mode::Normal);
        ks.feed(k("Space"), &g);
        assert_eq!(ks.feed(k("x"), &g), act("session.new"));
        ks.feed(k("Space"), &g);
        assert_eq!(ks.feed(k("n"), &g), Outcome::Unhandled);
        // A pane's own Space beats the global leader.
        assert_eq!(ks.feed(k("Space"), &term), act("terminal.vi_toggle"));
    }

    #[test]
    fn an_old_keymap_file_says_what_took_its_place() {
        let (_, w) = Keymap::defaults().with_overrides(
            "[composer]\nq = \"composer.send\"\n[panel.git]\nq = \"list.down\"\n[chat]\nq = \"composer.focus\"\n",
        );
        let msgs: Vec<_> = w.iter().map(|w| w.message.as_str()).collect();
        assert!(msgs.contains(&"keymap.toml: [composer] is now [text]"), "{msgs:?}");
        assert!(msgs.contains(&"keymap.toml: [panel.git] is gone"), "{msgs:?}");
        assert!(msgs.contains(&"keymap.toml: [chat] \"q\": \"composer.focus\" is now \"type\""), "{msgs:?}");
    }

    #[test]
    fn broken_keymap_file_warns_and_keeps_defaults() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        std::fs::write(paths.keymap(), "[global\n").unwrap();
        let (km, w) = Keymap::load(&paths);
        assert_eq!(w.len(), 1);
        assert!(!km.binds_for(Context::Global).is_empty());
    }

    #[test]
    fn spec_table_is_bound() {
        let km = Keymap::defaults();
        let has = |ctx: Context, keys: &str, action: &str| {
            let seq = Key::parse_seq(keys).unwrap();
            assert!(km.binds_for(ctx).iter().any(|(s, a)| *s == seq && a == action), "{ctx:?} {keys} {action}");
        };
        has(Context::Global, "Space b", "panel.browser");
        has(Context::Global, "?", "keys.cycle");
        has(Context::Help, "?", "keys.cycle");
        has(Context::Help, "Escape", "help.close");
        has(Context::Hosts, "9", "hosts.pick_9");
        has(Context::Global, "i", "type");
        has(Context::Chat, "Ctrl-d", "list.half_down");
        has(Context::Chat, "Ctrl-u", "list.half_up");
        has(Context::New, "f", "new.folder");
        has(Context::Ask, "9", "ask.pick_9");
        has(Context::Ask, "Escape", "ask.later");
        has(Context::Text, "Escape", "keys.release");
        has(Context::PanelBrowser, "Ctrl-o", "browser.back");
        assert_eq!(KeyState::new(Arc::new(km)).which_key_delay_ms(), 300);
    }
}
