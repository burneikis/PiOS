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
        if self.shift {
            s.push_str("Shift-");
        }
        if self.super_ {
            s.push_str("Super-");
        }
        s.push_str(&self.name);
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
    ("focus.left", "focus left"),
    ("focus.down", "focus down"),
    ("focus.up", "focus up"),
    ("focus.right", "focus right"),
    ("session.next", "next session"),
    ("session.prev", "previous session"),
    ("tab.prev", "previous tab"),
    ("tab.next", "next tab"),
    ("session.new", "new session"),
    ("new.folder", "folder"),
    ("new.branch", "branch"),
    ("new.mode", "mode"),
    ("session.mode", "change mode"),
    ("hosts.show", "host list"),
    ("panel.git", "git panel"),
    ("panel.terminal", "terminal panel"),
    ("panel.browser", "browser panel"),
    ("panel.files", "open a file"),
    ("panel.close_tab", "close tab"),
    ("panel.maximize", "maximize panel"),
    ("pane.wider", "widen pane"),
    ("pane.narrower", "narrow pane"),
    ("pane.reset", "default pane widths"),
    ("view.close", "close view"),
    ("keys.show", "all keys"),
    ("settings.show", "settings"),
    ("settings.next", "next choice"),
    ("settings.prev", "previous choice"),
    ("settings.close", "close"),
    ("hints.toggle", "show or hide key hints"),
    ("keys.cycle", "key hints, then all keys"),
    ("view.back", "back"),
    ("list.down", "down"),
    ("list.up", "up"),
    ("list.top", "top"),
    ("list.bottom", "bottom"),
    ("list.half_down", "half page down"),
    ("list.half_up", "half page up"),
    ("hosts.open", "open host"),
    ("hosts.pick_1", "host 1"),
    ("hosts.pick_2", "host 2"),
    ("hosts.pick_3", "host 3"),
    ("hosts.pick_4", "host 4"),
    ("hosts.pick_5", "host 5"),
    ("hosts.pick_6", "host 6"),
    ("hosts.pick_7", "host 7"),
    ("hosts.pick_8", "host 8"),
    ("hosts.pick_9", "host 9"),
    ("inbox.open", "open session"),
    ("inbox.next_needs_you", "next needing you"),
    ("inbox.prev_needs_you", "previous needing you"),
    ("inbox.toggle_agents", "show or hide agents"),
    ("inbox.toggle_group", "fold or unfold section"),
    ("session.resolve", "resolve"),
    ("session.archive", "archive (hide)"),
    ("session.mark_unread", "mark unread"),
    ("composer.focus", "write a prompt"),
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
    ("chat.abort", "abort run"),
    ("queue.edit", "edit waiting prompts"),
    ("chat.copy", "copy selected text"),
    ("chat.expand", "expand or fold a tool call"),
    ("chat.open_in_panel", "open tool output in panel"),
    ("view.copy", "copy selection, or all"),
    ("view.edit", "edit the file"),
    ("editor.focus", "type in the editor"),
    ("editor.line_down", "move line down"),
    ("editor.line_up", "move line up"),
    ("view.next_hunk", "next change"),
    ("view.prev_hunk", "previous change"),
    ("mode.normal", "normal mode"),
    ("mode.full", "full mode"),
    ("mode.plain", "plain mode"),
    ("mode.bare", "bare mode"),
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
    ("ask.type", "type an answer"),
    ("ask.later", "answer later"),
    ("ask.submit", "send the picked options"),
    ("ask.send", "send the answer"),
    ("ask.send_line", "send a one-line answer"),
    ("panel.tab_1", "tab 1"),
    ("panel.tab_2", "tab 2"),
    ("panel.tab_3", "tab 3"),
    ("panel.tab_4", "tab 4"),
    ("panel.tab_5", "tab 5"),
    ("panel.tab_6", "tab 6"),
    ("panel.tab_7", "tab 7"),
    ("panel.tab_8", "tab 8"),
    ("panel.tab_9", "tab 9"),
    ("git.status", "status"),
    ("git.files", "files"),
    ("git.branches", "branches"),
    ("git.commits", "commits"),
    ("git.stash", "stash"),
    ("git.open", "open"),
    ("git.stage", "stage or unstage"),
    ("git.stage_all", "stage all"),
    ("git.commit", "commit"),
    ("git.commit_send", "commit with this message"),
    ("git.commit_cancel", "cancel the commit"),
    ("git.leave_diff", "back to the list"),
    ("git.pull", "pull"),
    ("git.push", "push"),
    ("git.discard", "discard"),
    ("git.next_hunk", "next hunk"),
    ("git.prev_hunk", "previous hunk"),
    ("git.merge_base", "diff against merge base"),
    ("keys.release", "hand keys back"),
    ("terminal.vi_toggle", "terminal vi mode"),
    ("terminal.focus", "focus terminal"),
    ("browser.focus", "focus page"),
    ("browser.address", "address bar"),
    ("browser.reload", "reload"),
    ("browser.back", "back in history"),
];

/// Actions that still work while a widget owns the keyboard (Insert, terminal, webview).
const ESCAPE_ACTIONS: &[&str] = &[
    "focus.left", "focus.down", "focus.up", "focus.right", "mode.normal", "keys.release",
    "queue.edit",
];

/// Actions that work there too, but only on a chord: their plain keys are text.
const CHORD_ESCAPE_ACTIONS: &[&str] =
    &["session.next", "session.prev", "session.new", "panel.git", "tab.next", "tab.prev", "editor.line_down", "editor.line_up", "terminal.vi_toggle"];

fn reaches_past_typing((seq, action): &Bind) -> bool {
    let is_chord = seq.first().is_some_and(|k| k.ctrl || k.alt || k.super_);
    ESCAPE_ACTIONS.contains(&action.as_str()) || (is_chord && CHORD_ESCAPE_ACTIONS.contains(&action.as_str()))
}

/// Ctrl-w deletes a word where one types, so it works in a modal pane's Normal
/// mode but not past typing.
fn closes_by_chord((seq, action): &Bind) -> bool {
    action == "panel.close_tab" && seq[0].ctrl
}

/// The global focus moves give way to what the same keys do where one types:
/// Ctrl-Left and Ctrl-Right go by word, and a shell has its own Ctrl-h
/// (backspace), Ctrl-l (clear) and friends. A bind in a more specific context doesn't.
fn is_for_typing(ctx: Context, (seq, action): &Bind, focus: &Focus) -> bool {
    let k = &seq[0];
    let is_shell = |c: &Context| matches!(c, Context::PanelTerminal | Context::PanelLazygit);
    let in_shell = focus.mode == Mode::Passthrough && focus.contexts.iter().any(is_shell);
    let is_arrow = matches!(k.name.as_str(), "Left" | "Right" | "Up" | "Down");
    ctx == Context::Global
        && action.starts_with("focus.")
        && k.ctrl
        && !(k.alt || k.super_ || k.shift)
        && (matches!(k.name.as_str(), "Left" | "Right") || (in_shell && (is_arrow || k.name.chars().count() == 1)))
}

fn is_usable(ctx: Context, bind: &Bind, focus: &Focus) -> bool {
    match focus.mode {
        Mode::Normal => true,
        Mode::Modal => bind.0[0] == Key::plain("Space") || reaches_past_typing(bind) || closes_by_chord(bind),
        Mode::Insert | Mode::Passthrough => {
            ctx.is_text_field() || (reaches_past_typing(bind) && !is_for_typing(ctx, bind, focus))
        }
    }
}

pub fn action_description(id: &str) -> Option<&'static str> {
    ACTIONS.iter().find(|(a, _)| *a == id).map(|(_, d)| *d)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Context {
    Global,
    Hosts,
    Inbox,
    Chat,
    Composer,
    New,
    /// The prompt of a new session, on top of `Composer`.
    NewComposer,
    Ask,
    /// An ask with several options to pick, on top of `Ask`.
    AskMulti,
    AskInput,
    /// A list to choose from, driven from a text field.
    Picker,
    Confirm,
    Help,
    Settings,
    Panel,
    PanelGit,
    PanelGitDiff,
    PanelGitCommit,
    PanelLazygit,
    PanelTerminal,
    /// On top of `PanelTerminal` while its shell has no use for Escape.
    PanelTerminalIdle,
    PanelBrowser,
    PanelView,
    PanelEditor,
}

impl Context {
    pub const ALL: [Context; 24] = [
        Context::Global,
        Context::Hosts,
        Context::Inbox,
        Context::Chat,
        Context::Composer,
        Context::New,
        Context::NewComposer,
        Context::Ask,
        Context::AskMulti,
        Context::AskInput,
        Context::Picker,
        Context::Confirm,
        Context::Help,
        Context::Settings,
        Context::Panel,
        Context::PanelGit,
        Context::PanelGitDiff,
        Context::PanelGitCommit,
        Context::PanelLazygit,
        Context::PanelTerminal,
        Context::PanelTerminalIdle,
        Context::PanelBrowser,
        Context::PanelView,
        Context::PanelEditor,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Context::Global => "global",
            Context::Hosts => "hosts",
            Context::Inbox => "inbox",
            Context::Chat => "chat",
            Context::Composer => "composer",
            Context::New => "new",
            Context::NewComposer => "new.composer",
            Context::Ask => "ask",
            Context::AskMulti => "ask.multi",
            Context::AskInput => "ask.input",
            Context::Picker => "picker",
            Context::Confirm => "confirm",
            Context::Help => "help",
            Context::Settings => "settings",
            Context::Panel => "panel",
            Context::PanelGit => "panel.git",
            Context::PanelGitDiff => "panel.git.diff",
            Context::PanelGitCommit => "panel.git.commit",
            Context::PanelLazygit => "panel.lazygit",
            Context::PanelTerminal => "panel.terminal",
            Context::PanelTerminalIdle => "panel.terminal.idle",
            Context::PanelBrowser => "panel.browser",
            Context::PanelView => "panel.view",
            Context::PanelEditor => "panel.editor",
        }
    }

    /// Its binds are meant for typing, so they all work there.
    fn is_text_field(self) -> bool {
        use Context::*;
        matches!(self, Composer | NewComposer | AskInput | Picker | PanelGitCommit)
    }

    pub fn from_name(s: &str) -> Option<Context> {
        Context::ALL.into_iter().find(|c| c.name() == s)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Normal,
    Insert,
    /// A terminal or webview owns the keyboard.
    Passthrough,
    /// The pane has a Normal mode of its own: it gives up only the leader and
    /// what works from anywhere.
    Modal,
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
                        w.push(Warning { message: format!("{src}: unknown context [{prefix}]") });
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
                        w.push(Warning { message: format!("{src}: [{prefix}] {k:?}: unknown action {action:?}") });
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
            (true, _) => seq[0].name.clone(),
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
        for e in ESCAPE_ACTIONS.iter().chain(CHORD_ESCAPE_ACTIONS) {
            assert!(seen.contains(e));
        }
    }

    #[test]
    fn context_precedence() {
        let mut ks = state();
        let inbox = focus(&[Context::Inbox, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("j"), &inbox), act("list.down"));
        assert_eq!(ks.feed(k("]"), &inbox), act("inbox.next_needs_you"));
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("r"), &chat), act("session.resolve"));
        assert_eq!(ks.feed(k("Escape"), &chat), act("chat.abort"));
        assert_eq!(ks.feed(k("J"), &chat), act("session.next"));
        // Pane Space beats the global leader.
        let git = focus(&[Context::PanelGit, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("Space"), &git), act("git.stage"));
        assert_eq!(ks.feed(k("3"), &git), act("git.branches"));
        let term = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("3"), &term), Outcome::Unhandled);
        assert!(matches!(ks.feed(k("Space"), &term), Outcome::Pending { .. }));
    }

    #[test]
    fn pending_prefix_and_which_key() {
        let mut ks = state();
        let f = focus(&[Context::Inbox, Context::Global], Mode::Normal);
        let Outcome::Pending { prefix, next } = ks.feed(k("Space"), &f) else { panic!() };
        assert_eq!(prefix, vec![k("Space")]);
        let got: Vec<_> = next.iter().map(|e| (e.key_label.as_str(), e.description.as_str())).collect();
        assert_eq!(
            got,
            [
                ("n", "new session"),
                ("m", "change mode"),
                ("h", "host list"),
                ("g", "git panel"),
                ("t", "terminal panel"),
                ("b", "browser panel"),
                ("e", "open a file"),
                ("z", "maximize panel"),
                (",", "settings"),
                ("?", "all keys"),
            ]
        );
        assert_eq!(next[0].action, "session.new");
        assert_eq!(ks.feed(k("n"), &f), act("session.new"));
        assert!(ks.pending().is_empty());

        ks.feed(k("Space"), &f);
        assert_eq!(ks.feed(k("Escape"), &f), Outcome::Cancelled);
        assert!(ks.pending().is_empty());
        ks.feed(k("Space"), &f);
        assert_eq!(ks.feed(k("x"), &f), Outcome::Unhandled);
        assert!(ks.pending().is_empty());
        // Not replayed: the next key starts fresh.
        assert_eq!(ks.feed(k("j"), &f), act("list.down"));
    }

    #[test]
    fn multi_key_binds() {
        let mut ks = state();
        let git = focus(&[Context::PanelGit, Context::Panel, Context::Global], Mode::Normal);
        assert!(matches!(ks.feed(k("g"), &git), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("g"), &git), act("list.top"));
        ks.feed(k("g"), &git);
        assert_eq!(ks.feed(k("m"), &git), act("git.merge_base"));
        assert!(matches!(ks.feed(k("]"), &git), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("g"), &git), act("git.next_hunk"));
        ks.feed(k("["), &git);
        assert_eq!(ks.feed(k("g"), &git), act("git.prev_hunk"));
        assert_eq!(ks.feed(k("G"), &git), act("list.bottom"));
    }

    #[test]
    fn full_match_that_is_also_a_prefix_waits() {
        let mut km = Keymap::defaults();
        km.bind(Context::Inbox, Key::parse_seq("g").unwrap(), "list.top".into());
        let mut ks = KeyState::new(Arc::new(km));
        let f = focus(&[Context::Inbox, Context::Global], Mode::Normal);
        assert!(matches!(ks.feed(k("g"), &f), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("g"), &f), act("list.top"));
        // The shorter bind is not fired by an unrelated next key.
        ks.feed(k("g"), &f);
        assert_eq!(ks.feed(k("x"), &f), Outcome::Unhandled);
    }

    #[test]
    fn insert_mode_only_escape_actions() {
        let mut ks = state();
        let f = focus(&[Context::Composer, Context::Global], Mode::Insert);
        assert_eq!(ks.feed(k("j"), &f), Outcome::Unhandled);
        assert_eq!(ks.feed(k("J"), &f), Outcome::Unhandled);
        assert_eq!(ks.feed(k("Space"), &f), Outcome::Unhandled);
        assert_eq!(ks.feed(k("Ctrl-h"), &f), act("focus.left"));
        assert_eq!(ks.feed(k("Ctrl-l"), &f), act("focus.right"));
        assert_eq!(ks.feed(k("Escape"), &f), act("mode.normal"));
        // Normal mode composer context still has Escape too.
        let n = focus(&[Context::Composer, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("Escape"), &n), act("mode.normal"));
    }

    #[test]
    fn passthrough_terminal() {
        let mut ks = state();
        let f = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        for c in ["a", "j", "i", "1", "q", "Enter", "Escape"] {
            assert_eq!(ks.feed(k(c), &f), Outcome::Unhandled, "{c}");
        }
        assert_eq!(ks.feed(k("Ctrl-\\"), &f), act("keys.release"));
        assert_eq!(ks.feed(k("Ctrl-Shift-Space"), &f), act("terminal.vi_toggle"));
        // The shell's own: backspace, newline, kill, clear.
        for c in ["Ctrl-h", "Ctrl-j", "Ctrl-k", "Ctrl-l"] {
            assert_eq!(ks.feed(k(c), &f), Outcome::Unhandled, "{c}");
        }
        // After release, `i` or Enter refocuses the terminal.
        let n = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("i"), &n), act("terminal.focus"));
        assert_eq!(ks.feed(k("Enter"), &n), act("terminal.focus"));
        assert_eq!(ks.feed(k("Ctrl-h"), &n), act("focus.left"));
        let b = focus(&[Context::PanelBrowser, Context::Panel, Context::Global], Mode::Passthrough);
        assert_eq!(ks.feed(k("Ctrl-\\"), &b), act("keys.release"));
        assert_eq!(ks.feed(k("Ctrl-h"), &b), act("focus.left"));
        assert_eq!(ks.feed(k("Ctrl-o"), &b), Outcome::Unhandled);
    }

    #[test]
    fn lazygit_has_every_key_but_the_ways_out() {
        let mut ks = state();
        let f = focus(&[Context::PanelLazygit, Context::Panel, Context::Global], Mode::Passthrough);
        for c in ["j", "x", "Space", "Enter", "Escape", "?", "1", "Ctrl-j", "Ctrl-k", "Ctrl-l", "Ctrl-w", "Ctrl-Left"] {
            assert_eq!(ks.feed(k(c), &f), Outcome::Unhandled, "{c}");
        }
        assert_eq!(ks.feed(k("Ctrl-h"), &f), act("focus.left"));
        assert_eq!(ks.feed(k("Alt-l"), &f), act("tab.next"));
        assert_eq!(ks.feed(k("Ctrl-\\"), &f), act("keys.release"));
    }

    #[test]
    fn tabs_and_sessions_switch_while_typing_on_chords_only() {
        let mut ks = state();
        for f in [
            focus(&[Context::Composer, Context::Global], Mode::Insert),
            focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough),
            focus(&[Context::PanelBrowser, Context::Panel, Context::Global], Mode::Passthrough),
        ] {
            assert_eq!(ks.feed(k("Alt-h"), &f), act("tab.prev"));
            assert_eq!(ks.feed(k("Alt-l"), &f), act("tab.next"));
            assert_eq!(ks.feed(k("Ctrl-Tab"), &f), act("tab.next"));
            assert_eq!(ks.feed(k("Ctrl-Shift-Tab"), &f), act("tab.prev"));
            assert_eq!(ks.feed(k("Alt-j"), &f), act("session.next"));
            assert_eq!(ks.feed(k("Alt-k"), &f), act("session.prev"));
            for plain in ["H", "L", "J", "K"] {
                assert_eq!(ks.feed(k(plain), &f), Outcome::Unhandled, "{plain}");
            }
        }
    }

    #[test]
    fn ctrl_arrows_move_the_focus_except_by_word_while_typing() {
        let mut ks = state();
        let moves = [("Ctrl-Left", "focus.left"), ("Ctrl-Right", "focus.right"), ("Ctrl-Up", "focus.up"), ("Ctrl-Down", "focus.down")];
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        let editor = focus(&[Context::PanelEditor, Context::Panel, Context::Global], Mode::Modal);
        let composer = focus(&[Context::Composer, Context::Global], Mode::Insert);
        let shell = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        for (key, action) in moves {
            assert_eq!(ks.feed(k(key), &chat), act(action));
            assert_eq!(ks.feed(k(key), &editor), act(action));
            assert_eq!(ks.feed(k(key), &shell), Outcome::Unhandled, "{key}");
        }
        assert_eq!(ks.feed(k("Ctrl-Up"), &composer), act("focus.up"));
        assert_eq!(ks.feed(k("Ctrl-Left"), &composer), Outcome::Unhandled);
        assert_eq!(ks.feed(k("Ctrl-Right"), &composer), Outcome::Unhandled);
    }

    #[test]
    fn ctrl_w_closes_a_tab_unless_typing_and_ctrl_shift_n_and_g_work_anywhere() {
        let mut ks = state();
        let new_here = Key::ctrl("N");
        assert_eq!(k("Ctrl-Shift-n"), new_here, "as GDK reports it");
        for (ctx, mode, closes) in [
            (Context::Chat, Mode::Normal, true),
            (Context::Inbox, Mode::Normal, true),
            (Context::PanelGit, Mode::Normal, true),
            (Context::PanelTerminal, Mode::Normal, true),
            (Context::PanelEditor, Mode::Modal, true),
            (Context::PanelEditor, Mode::Passthrough, false),
            (Context::PanelTerminal, Mode::Passthrough, false),
            (Context::PanelBrowser, Mode::Passthrough, false),
        ] {
            let f = focus(&[ctx, Context::Global], mode);
            let expected = if closes { act("panel.close_tab") } else { Outcome::Unhandled };
            assert_eq!(ks.feed(k("Ctrl-w"), &f), expected, "{ctx:?} {mode:?}");
            assert_eq!(ks.feed(new_here.clone(), &f), act("session.new"), "{ctx:?} {mode:?}");
            assert_eq!(ks.feed(k("Ctrl-Shift-g"), &f), act("panel.git"), "{ctx:?} {mode:?}");
        }
        for ctx in [Context::Composer, Context::AskInput, Context::PanelGitCommit] {
            let f = focus(&[ctx, Context::Global], Mode::Insert);
            assert_eq!(ks.feed(k("Ctrl-w"), &f), act("text.delete_word"), "{ctx:?}");
            assert_eq!(ks.feed(new_here.clone(), &f), act("session.new"), "{ctx:?}");
        }
    }

    #[test]
    fn a_modal_pane_keeps_its_keys_but_not_the_leader() {
        let mut ks = state();
        let f = focus(&[Context::PanelEditor, Context::Panel, Context::Global], Mode::Modal);
        for own in ["j", "J", "K", "H", "L", "x", "i", "1", "?", ":", "q", "Enter", "Escape"] {
            assert_eq!(ks.feed(k(own), &f), Outcome::Unhandled, "{own}");
        }
        assert!(matches!(ks.feed(k("Space"), &f), Outcome::Pending { .. }));
        assert_eq!(ks.feed(k("e"), &f), act("panel.files"));
        assert_eq!(ks.feed(k("Ctrl-h"), &f), act("focus.left"));
        assert_eq!(ks.feed(k("Alt-l"), &f), act("tab.next"));
        assert_eq!(ks.feed(k("Alt-j"), &f), act("session.next"));
        assert_eq!(ks.feed(k("Ctrl-\\"), &f), act("keys.release"));
        let released = focus(&[Context::PanelEditor, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("L"), &released), act("tab.next"));
        assert_eq!(ks.feed(k("i"), &released), act("editor.focus"));
    }

    #[test]
    fn one_key_leaves_every_text_field_and_none_loses_its_own_binds() {
        let mut ks = state();
        for ctxs in [
            &[Context::Composer, Context::Global][..],
            &[Context::NewComposer, Context::Composer, Context::Global],
            &[Context::AskInput, Context::Global],
            &[Context::Picker, Context::Global],
            &[Context::PanelGitCommit, Context::PanelGit, Context::Panel, Context::Global],
        ] {
            let f = focus(ctxs, Mode::Insert);
            assert_eq!(ks.feed(k("Ctrl-\\"), &f), act("keys.release"), "{ctxs:?}");
            assert!(matches!(ks.feed(k("Enter"), &f), Outcome::Action(_)), "{ctxs:?}");
            for text in ["a", "j", "1", "Space", "?", "Backspace"] {
                assert_eq!(ks.feed(k(text), &f), Outcome::Unhandled, "{ctxs:?} {text}");
            }
        }
    }

    #[test]
    fn a_terminal_bind_takes_a_focus_key_back_from_the_shell() {
        let (km, w) = Keymap::defaults().with_overrides("[panel.terminal]\n\"Ctrl-h\" = \"focus.left\"\n");
        assert!(w.is_empty());
        let mut ks = KeyState::new(Arc::new(km));
        let f = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        assert_eq!(ks.feed(k("Ctrl-h"), &f), act("focus.left"));
        assert_eq!(ks.feed(k("Ctrl-l"), &f), Outcome::Unhandled);
    }

    #[test]
    fn escape_leaves_the_terminal_only_when_the_shell_is_done_with_it() {
        let mut ks = state();
        let typing = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        let idle = focus(&[Context::PanelTerminalIdle, Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        assert_eq!(ks.feed(k("Escape"), &typing), Outcome::Unhandled);
        assert_eq!(ks.feed(k("Escape"), &idle), act("keys.release"));
        for shell in ["j", "v", "i", "g", "G", "Ctrl-d", "Ctrl-u"] {
            assert_eq!(ks.feed(k(shell), &idle), Outcome::Unhandled, "{shell}");
        }
        let left = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Normal);
        assert_eq!(ks.feed(k("j"), &left), act("list.down"));
        assert_eq!(ks.feed(k("v"), &left), act("terminal.vi_toggle"));
    }

    #[test]
    fn hints_name_only_keys_that_work() {
        let km = Keymap::defaults();
        let chat = focus(&[Context::Chat, Context::Global], Mode::Normal);
        let term = focus(&[Context::PanelTerminal, Context::Panel, Context::Global], Mode::Passthrough);
        let git = focus(&[Context::PanelGit, Context::Panel, Context::Global], Mode::Normal);
        let ask = focus(&[Context::Ask, Context::Chat, Context::Global], Mode::Normal);
        let hint = |f: &Focus, actions: &[&str]| km.hint(f, actions);
        assert_eq!(hint(&chat, &["list.down", "list.up"]).as_deref(), Some("j k"));
        assert_eq!(hint(&chat, &["focus.left", "focus.right"]).as_deref(), Some("Ctrl-h l"));
        assert_eq!(hint(&chat, &["tab.prev", "tab.next"]).as_deref(), Some("H L"));
        assert_eq!(hint(&chat, &["chat.abort"]).as_deref(), Some("Esc"));
        assert_eq!(hint(&chat, &["session.new"]).as_deref(), Some("Space n"));
        assert_eq!(hint(&term, &["tab.prev", "tab.next"]).as_deref(), Some("Alt-h l"));
        assert_eq!(hint(&term, &["focus.left"]), None);
        // Space stages there, so the leader is out of reach.
        assert_eq!(hint(&git, &["session.mode"]), None);
        assert_eq!(hint(&git, &["session.new"]).as_deref(), Some("Ctrl-N"));
        assert_eq!(hint(&git, &["git.status", "git.files", "git.branches", "git.commits", "git.stash"]).as_deref(), Some("1-5"));
        assert_eq!(hint(&git, &["git.next_hunk", "git.prev_hunk"]).as_deref(), Some("]g [g"));
        // The ask took Escape.
        assert_eq!(hint(&ask, &["chat.abort"]), None);
        assert_eq!(hint(&chat, &["chat.copy"]).as_deref(), Some("y"));
        assert_eq!(hint(&ask, &["chat.copy"]).as_deref(), Some("Ctrl-c"), "y answers yes");
        let (moved, _) = Keymap::defaults().with_overrides("[chat]\nj = \"none\"\nn = \"list.down\"\n");
        assert_eq!(moved.hint(&chat, &["list.down", "list.up"]).as_deref(), Some("n k"));
    }

    #[test]
    fn rebound_escape_action_stays_escape() {
        let (km, w) = Keymap::defaults().with_overrides("[global]\n\"Ctrl-x\" = \"focus.left\"\n");
        assert!(w.is_empty());
        let mut ks = KeyState::new(Arc::new(km));
        let f = focus(&[Context::Composer, Context::Global], Mode::Insert);
        assert_eq!(ks.feed(k("Ctrl-x"), &f), act("focus.left"));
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

[panel.git]
"Space" = "none"
c = "git.commit"
x = "git.discard"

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
        let git = focus(&[Context::PanelGit, Context::Panel, Context::Global], Mode::Normal);
        let g = focus(&[Context::Global], Mode::Normal);
        ks.feed(k("Space"), &g);
        assert_eq!(ks.feed(k("x"), &g), act("session.new"));
        ks.feed(k("Space"), &g);
        assert_eq!(ks.feed(k("n"), &g), Outcome::Unhandled);
        // Unbinding the pane's Space lets the global leader through.
        assert!(matches!(ks.feed(k("Space"), &git), Outcome::Pending { .. }));
        ks.reset();
        assert_eq!(ks.feed(k("x"), &git), act("git.discard"));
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
        has(Context::Global, "Space ?", "keys.show");
        has(Context::Hosts, "9", "hosts.pick_9");
        has(Context::Inbox, "Ctrl-u", "list.half_up");
        has(Context::Chat, "i", "composer.focus");
        has(Context::Chat, "Ctrl-d", "list.half_down");
        has(Context::Chat, "Ctrl-u", "list.half_up");
        has(Context::New, "3", "mode.bare");
        has(Context::New, "f", "new.folder");
        has(Context::Ask, "9", "ask.pick_9");
        has(Context::Ask, "Escape", "ask.later");
        has(Context::PanelGit, "P", "git.push");
        has(Context::PanelGit, "Ctrl-d", "list.half_down");
        has(Context::Global, "Ctrl-\\", "keys.release");
        has(Context::PanelBrowser, "Ctrl-o", "browser.back");
        assert_eq!(KeyState::new(Arc::new(km)).which_key_delay_ms(), 300);
    }
}
