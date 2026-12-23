//! Window-level key handling: GDK event -> picode_core Key -> KeyState ->
//! actions. A capture-phase controller returning Stop takes the key before
//! any widget (text view, terminal, webview) sees it; Unhandled lets it through.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gtk4 as gtk;
use gtk::gdk;
use gtk::glib;
use gtk::glib::Propagation;
use gtk::prelude::*;
use picode_core::keymap::{seq_label, Context, Focus, Key, Keymap, Mode, Outcome, WHICH_KEY_DELAY_MS};

use crate::app::{App, Pane, View};
use crate::ui::composer::{Composer, Escape, PillKind, SendKey};
use crate::ui::scroll::SmoothScroll;

pub fn install(app: &Rc<App>) {
    let c = gtk::EventControllerKey::new();
    c.set_propagation_phase(gtk::PropagationPhase::Capture);
    let weak = Rc::downgrade(app);
    c.connect_key_pressed(move |_, keyval, keycode, state| match weak.upgrade() {
        Some(app) => {
            app.pressed_keycode.set(keycode);
            on_key(&app, keyval, state)
        }
        None => Propagation::Proceed,
    });
    let weak = Rc::downgrade(app);
    c.connect_key_released(move |_, _, keycode, _| {
        if let Some(app) = weak.upgrade() {
            if let Some(scroll) = app.held_scroll.borrow().as_ref() {
                scroll.release(keycode);
            }
        }
    });
    // The release of a key held while the window loses focus goes elsewhere.
    let weak = Rc::downgrade(app);
    app.window.connect_is_active_notify(move |_| {
        if let Some(app) = weak.upgrade() {
            if let Some(scroll) = app.held_scroll.borrow().as_ref() {
                scroll.release_any();
            }
        }
    });
    app.window.add_controller(c);
}

pub fn key_from_gdk(keyval: gdk::Key, state: gdk::ModifierType) -> Option<Key> {
    use gdk::Key as K;
    let ctrl = state.contains(gdk::ModifierType::CONTROL_MASK);
    let alt = state.contains(gdk::ModifierType::ALT_MASK);
    let super_ = state.contains(gdk::ModifierType::SUPER_MASK);
    let mut shift = state.contains(gdk::ModifierType::SHIFT_MASK);
    let named: Option<&str> = match keyval {
        K::Shift_L | K::Shift_R | K::Control_L | K::Control_R | K::Alt_L | K::Alt_R | K::Super_L | K::Super_R
        | K::Meta_L | K::Meta_R | K::Caps_Lock | K::Num_Lock | K::ISO_Level3_Shift => return None,
        K::space => Some("Space"),
        K::Return | K::KP_Enter | K::ISO_Enter => Some("Enter"),
        K::Escape => Some("Escape"),
        K::Tab => Some("Tab"),
        K::ISO_Left_Tab => {
            shift = true;
            Some("Tab")
        }
        K::BackSpace => Some("Backspace"),
        K::Delete => Some("Delete"),
        K::Up => Some("Up"),
        K::Down => Some("Down"),
        K::Left => Some("Left"),
        K::Right => Some("Right"),
        K::Home => Some("Home"),
        K::End => Some("End"),
        K::Page_Up => Some("PageUp"),
        K::Page_Down => Some("PageDown"),
        K::Insert => Some("Insert"),
        _ => None,
    };
    if let Some(n) = named {
        return Some(Key { name: n.into(), ctrl, alt, shift, super_ });
    }
    if let Some(name) = keyval.name() {
        let n = name.as_str();
        if let Some(num) = n.strip_prefix('F').and_then(|d| d.parse::<u8>().ok()) {
            if (1..=12).contains(&num) {
                return Some(Key { name: n.into(), ctrl, alt, shift, super_ });
            }
        }
    }
    let c = keyval.to_unicode().filter(|c| !c.is_control())?;
    // Shift is implied by the character itself.
    Some(Key { name: c.to_string(), ctrl, alt, shift: false, super_ })
}

thread_local! {
    static KEYMAP: RefCell<Arc<Keymap>> = RefCell::new(Arc::new(Keymap::defaults()));
    static HINTS_SHOWN: Cell<bool> = const { Cell::new(false) };
    static HINT_WIDGETS: RefCell<Vec<glib::WeakRef<gtk::Widget>>> = const { RefCell::new(Vec::new()) };
}

pub fn hints_shown() -> bool {
    HINTS_SHOWN.get()
}

/// Shows a widget only while key hints are on. Its visibility is then ours.
pub fn only_with_hints(w: &impl IsA<gtk::Widget>) {
    w.set_visible(hints_shown());
    HINT_WIDGETS.with_borrow_mut(|all| {
        all.retain(|w| w.upgrade().is_some());
        all.push(w.upcast_ref::<gtk::Widget>().downgrade());
    });
}

fn set_hints(on: bool) {
    HINTS_SHOWN.set(on);
    let all: Vec<_> = HINT_WIDGETS.with_borrow(|all| all.iter().filter_map(|w| w.upgrade()).collect());
    all.iter().for_each(|w| w.set_visible(on));
}

/// Call before building widgets: they put its keys in their labels.
pub fn use_keymap(keymap: Arc<Keymap>) {
    KEYMAP.with(|k| *k.borrow_mut() = keymap);
}

/// The keys that run `actions` in one context (and globally), or nothing.
pub fn hint(context: Context, actions: &[&str]) -> String {
    let focus = Focus { contexts: vec![context, Context::Global], mode: Mode::Normal };
    KEYMAP.with(|k| k.borrow().hint(&focus, actions)).unwrap_or_default()
}

#[derive(Clone, Copy)]
pub enum Hint {
    /// What these actions do, with whatever keys they have.
    Bind(&'static [&'static str], &'static str),
    /// A key that is vim's or a program's, so not in the keymap.
    Vim(&'static str, &'static str),
}

/// Hints for the keys that work with this focus; the others are left out.
pub fn hints(focus: &Focus, wanted: &[Hint]) -> Vec<(String, &'static str)> {
    let keymap = KEYMAP.with(|k| k.borrow().clone());
    let one = |h: &Hint| match *h {
        Hint::Bind(actions, text) => keymap.hint(focus, actions).map(|keys| (keys, text)),
        Hint::Vim(keys, text) => Some((keys.to_string(), text)),
    };
    wanted.iter().filter_map(one).collect()
}

/// Two sides (chat, panel), two states (moving, typing).
pub fn focus_for(app: &App, pane: Pane) -> Focus {
    let mut contexts = vec![];
    let mut mode = Mode::Typing;
    if app.composer_in(pane).is_some_and(|c| c.completions.is_open()) {
        contexts.push(Context::Picker);
    }
    match pane {
        Pane::Hosts => {
            contexts.push(Context::Hosts);
            mode = Mode::Normal;
        }
        Pane::Chat => {
            if app.ask_active() {
                contexts.push(Context::Ask);
            }
            contexts.push(Context::Chat);
            mode = Mode::Normal;
        }
        Pane::New => {
            contexts.push(Context::New);
            mode = Mode::Normal;
        }
        Pane::Composer | Pane::AskInput => contexts.push(Context::Text),
        Pane::NewComposer => contexts.extend([Context::NewText, Context::Text]),
        Pane::Picker => contexts.extend([Context::Picker, Context::Text]),
        Pane::Panel => {
            contexts.extend(app.panel.contexts());
            mode = app.panel.mode();
        }
    }
    contexts.push(Context::Global);
    Focus { contexts, mode }
}

/// How soon a second Escape leaves a terminal program or a page.
const DOUBLE_ESCAPE: Duration = Duration::from_millis(300);

/// Escape in the panel while typing: true when it should leave rather than go in.
/// picode's own editor knows its vim is resting; a shell, lazygit or a page
/// doesn't say, so there it takes a second Escape soon after the first.
fn escape_leaves_panel(app: &App) -> bool {
    if let Some(leaves) = app.panel.editor_escape_leaves() {
        return leaves;
    }
    let now = Instant::now();
    let second = app.last_escape.get().is_some_and(|t| now.duration_since(t) < DOUBLE_ESCAPE);
    app.last_escape.set(if second { None } else { Some(now) });
    second
}

fn on_key(app: &Rc<App>, keyval: gdk::Key, state: gdk::ModifierType) -> Propagation {
    let Some(key) = key_from_gdk(keyval, state) else {
        return if app.confirm.is_open() || app.help.is_open() || app.settings.is_open() || app.pair.is_open() { Propagation::Stop } else { Propagation::Proceed };
    };
    let feed = |focus: &Focus| app.keystate.borrow_mut().feed(key.clone(), focus);
    let normal = |ctx: Context| Focus { contexts: vec![ctx], mode: Mode::Normal };
    // These own the keyboard while they show.
    if app.confirm.is_open() {
        match feed(&normal(Context::Confirm)) {
            Outcome::Action(a) if a == "confirm.yes" => app.confirm.answer(true),
            Outcome::Action(a) if a == "confirm.no" => app.confirm.answer(false),
            _ => {}
        }
        return Propagation::Stop;
    }
    if app.help.is_open() {
        match feed(&normal(Context::Help)) {
            Outcome::Action(a) if a == "help.close" => app.help.hide(),
            Outcome::Action(a) if a == "keys.cycle" => {
                app.help.hide();
                set_hints(false);
                app.update_status();
            }
            _ => {}
        }
        return Propagation::Stop;
    }
    if app.pair.is_open() {
        if matches!(feed(&normal(Context::Settings)), Outcome::Action(a) if a == "settings.close") {
            app.pair.hide();
        }
        return Propagation::Stop;
    }
    if app.settings.is_open() {
        match feed(&normal(Context::Settings)) {
            Outcome::Action(a) if a == "settings.close" => app.settings.hide(),
            Outcome::Action(a) if a == "list.down" => app.settings.move_by(1),
            Outcome::Action(a) if a == "list.up" => app.settings.move_by(-1),
            Outcome::Action(a) if a == "settings.next" => app.change_setting(true),
            Outcome::Action(a) if a == "settings.prev" => app.change_setting(false),
            _ => {}
        }
        return Propagation::Stop;
    }
    if app.files.is_open() {
        // What isn't for the list is for its own entry.
        return match feed(&Focus { contexts: vec![Context::Picker, Context::Text, Context::Global], mode: Mode::Typing }) {
            Outcome::Action(a) if a == "picker.close" || a == "keys.release" => {
                app.close_file_finder();
                Propagation::Stop
            }
            Outcome::Action(a) if app.files.handle_action(&a) => Propagation::Stop,
            Outcome::Action(a) if app.run_action(&a, app.pane()) => Propagation::Stop,
            _ => Propagation::Proceed,
        };
    }
    let pane = app.pane();
    let focus = focus_for(app, pane);
    let is_escape = key == Key::plain("Escape") && app.keystate.borrow().pending().is_empty();
    if is_escape && pane == Pane::Panel && focus.mode == Mode::Typing && !focus.contexts.contains(&Context::Text) {
        if escape_leaves_panel(app) {
            cancel_which_key(app);
            app.panel.rest_focus();
            app.update_status();
            return Propagation::Stop;
        }
        return if app.panel.editor_key(&key) { Propagation::Stop } else { Propagation::Proceed };
    }
    let outcome = feed(&focus);
    let result = match outcome {
        Outcome::Action(a) => {
            cancel_which_key(app);
            if app.run_action(&a, pane) {
                Propagation::Stop
            } else {
                Propagation::Proceed
            }
        }
        Outcome::Pending { prefix, next } => {
            let label = seq_label(&prefix);
            *app.pending_keys.borrow_mut() = Some((prefix, next));
            schedule_which_key(app, label);
            Propagation::Stop
        }
        Outcome::Unhandled => {
            cancel_which_key(app);
            if pane == Pane::Panel && app.panel.editor_key(&key) { Propagation::Stop } else { Propagation::Proceed }
        }
        Outcome::Cancelled => {
            cancel_which_key(app);
            Propagation::Stop
        }
    };
    // Status reads focus and key state after the key has been applied.
    let weak = Rc::downgrade(app);
    glib::idle_add_local_once(move || {
        if let Some(a) = weak.upgrade() {
            a.update_status();
        }
    });
    result
}

fn cancel_which_key(app: &App) {
    app.which_gen.set(app.which_gen.get() + 1);
    *app.pending_keys.borrow_mut() = None;
    app.whichkey.hide();
}

fn schedule_which_key(app: &Rc<App>, label: String) {
    let gen = app.which_gen.get() + 1;
    app.which_gen.set(gen);
    app.whichkey.hide();
    let weak = Rc::downgrade(app);
    glib::timeout_add_local_once(Duration::from_millis(WHICH_KEY_DELAY_MS as u64), move || {
        let Some(app) = weak.upgrade() else { return };
        if app.which_gen.get() != gen {
            return;
        }
        let next = app.pending_keys.borrow().as_ref().map(|(_, n)| n.clone());
        if let Some(next) = next {
            app.whichkey.show(&label, &next);
        }
    });
}

impl App {
    pub fn composer_in(&self, pane: Pane) -> Option<&Composer> {
        match pane {
            Pane::Composer => Some(&self.chat.composer),
            Pane::NewComposer => Some(&self.newv.composer),
            _ => None,
        }
    }

    /// Out of a text field, to the side it belongs to.
    fn stop_typing(&self, pane: Pane) -> bool {
        match pane {
            Pane::Picker => self.close_picker(),
            Pane::NewComposer => self.focus_pane(Pane::New),
            Pane::AskInput | Pane::Composer => self.focus_pane(Pane::Chat),
            Pane::Panel => self.panel.rest_focus(),
            _ => return false,
        }
        true
    }

    fn picker_action(&self, action: &str, pane: Pane) -> bool {
        let Some(composer) = self.composer_in(pane) else {
            if action == "picker.close" {
                self.close_picker();
                return true;
            }
            return self.newv.picker.handle_action(action);
        };
        match action {
            "picker.next" => composer.completions.step(true),
            "picker.prev" => composer.completions.step(false),
            "picker.accept" => {
                composer.completions.accept();
            }
            "picker.pick" => return composer.send(SendKey::Enter),
            _ => composer.completions.close(),
        }
        true
    }

    fn delete_word(&self) -> bool {
        let focus = gtk::prelude::GtkWindowExt::focus(&self.window);
        // Both text widgets have the signal, but no interface in common.
        let field = focus.filter(|w| w.is::<gtk::TextView>() || w.is::<gtk::Text>());
        if let Some(field) = &field {
            field.emit_by_name::<()>("delete-from-cursor", &[&gtk::DeleteType::WordEnds, &-1i32]);
        }
        field.is_some()
    }

    /// `i`: typing on the side one is on.
    fn start_typing(&self, pane: Pane) {
        match pane {
            Pane::Chat if self.ask_active() && self.chat.ask.type_answer().is_some() => self.focus_pane(Pane::AskInput),
            Pane::Chat if self.cur_session().is_some() => self.focus_pane(Pane::Composer),
            Pane::New => self.focus_pane(Pane::NewComposer),
            Pane::Panel => self.panel.start_typing(),
            _ => {}
        }
    }

    /// Tab: chat side to panel side and back. The panel side starts out moving.
    fn toggle_side(&self, pane: Pane) {
        if pane == Pane::Panel {
            if self.panel.is_maximized() {
                self.panel.toggle_maximized();
                self.apply_maximized();
            }
            self.focus_pane(if self.view() == View::New { Pane::New } else { Pane::Chat });
        } else if self.view() == View::Session && self.cur_session().is_some() && self.panel.is_open() {
            self.panel.rest_focus();
            self.update_status();
        }
    }

    /// A panel tab asked for by key, from anywhere: the open session's, or the
    /// most recent one's when none is open.
    fn show_panel_tab(self: &Rc<Self>, tab: &str) {
        if !self.ensure_session() {
            return;
        }
        self.panel.show_tab(tab);
        self.focus_pane(Pane::Panel);
        self.apply_maximized();
    }

    /// An open session for a key that needs one; says so when there is none.
    fn ensure_session(self: &Rc<Self>) -> bool {
        if self.view() == View::Session && self.cur_session().is_some() {
            return true;
        }
        if self.view() == View::Hosts {
            let Some(h) = self.hosts_view.cursor_host() else { return false };
            self.open_host(h);
        }
        if self.view() == View::New {
            self.leave_new();
        }
        if self.cur_session().is_none() {
            let first = self.model.borrow().rows().first().map(|r| r.id.clone());
            match first {
                Some(id) => self.open_session(&id),
                None => {
                    self.flash("No session yet: Space n starts one");
                    return false;
                }
            }
        }
        self.cur_session().is_some()
    }

    pub fn run_action(self: &Rc<Self>, action: &str, pane: Pane) -> bool {
        if action == "text.delete_word" {
            return self.delete_word();
        }
        if pane == Pane::Panel {
            if let ("list.down" | "list.up", Some(scroll)) = (action, self.panel.line_scroll()) {
                self.hold_scroll(&scroll, action == "list.down");
                return true;
            }
            if self.panel.handle_action(action) {
                return true;
            }
        }
        let view = self.view();
        match action {
            "side.toggle" => {
                self.toggle_side(pane);
                true
            }
            "type" => {
                self.start_typing(pane);
                true
            }
            "session.next" | "session.prev" => {
                if view != View::Hosts {
                    self.step_session(action == "session.next", pane);
                }
                true
            }
            a if a.starts_with("session.pick_") => {
                if let Ok(n) = a["session.pick_".len()..].parse::<u8>() {
                    if view != View::Hosts {
                        self.pick_session(n, pane);
                    }
                }
                true
            }
            "session.new" => {
                self.open_new();
                true
            }
            "hosts.show" => {
                self.show_hosts();
                true
            }
            "panel.git" | "panel.terminal" | "panel.browser" => {
                self.show_panel_tab(&action["panel.".len()..]);
                true
            }
            "panel.files" => {
                if self.ensure_session() {
                    self.open_file_finder();
                }
                true
            }
            "panel.maximize" => {
                if self.ensure_session() && self.panel.is_open() {
                    self.panel.toggle_maximized();
                    self.apply_maximized();
                    // The focused pane may just have been hidden.
                    let max = self.panel.is_maximized();
                    if max {
                        self.panel.rest_focus();
                    } else {
                        self.focus_pane(Pane::Chat);
                    }
                }
                true
            }
            "pane.wider" | "pane.narrower" => {
                self.resize_pane(pane, action == "pane.wider");
                true
            }
            "pane.reset" => {
                self.reset_widths();
                true
            }
            "tab.next" | "tab.prev" | "panel.close_tab" | "terminal.vi_toggle" => {
                if action == "terminal.vi_toggle" && !self.ensure_session() {
                    return true;
                }
                self.panel.handle_action(action)
            }
            "view.back" => {
                self.close_view();
                true
            }
            "keys.cycle" => {
                if hints_shown() {
                    self.help.show();
                } else {
                    set_hints(true);
                    self.update_status();
                }
                true
            }
            "settings.show" => {
                self.show_settings();
                true
            }
            "list.down" | "list.up" | "list.top" | "list.bottom" | "list.half_down" | "list.half_up" => {
                self.list_action(action, pane);
                true
            }
            "hosts.pair" => {
                self.pair_device();
                true
            }
            "hosts.open" => {
                if let Some(h) = self.hosts_view.cursor_host() {
                    self.open_host(h);
                }
                true
            }
            a if a.starts_with("hosts.pick_") => {
                if let Ok(n) = a["hosts.pick_".len()..].parse::<usize>() {
                    if let Some(h) = self.hosts_view.pick_number(n) {
                        self.open_host(h);
                    }
                }
                true
            }
            "inbox.next_needs_you" | "inbox.prev_needs_you" => {
                self.needs_you_jump(action == "inbox.next_needs_you", pane);
                true
            }
            "inbox.toggle_group" => {
                let group = self.cur_session().and_then(|id| self.model.borrow().group_of(&id));
                if let Some(group) = group {
                    self.toggle_group(group);
                }
                true
            }
            "inbox.toggle_agents" => {
                if let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) {
                    if c.toggle_agents(&id) {
                        self.refresh_inbox();
                    }
                }
                true
            }
            "session.archive" if view == View::New => {
                let id = self.newv.st.borrow().id.clone();
                self.ask_to_discard_draft(&id);
                true
            }
            "session.resolve" | "session.archive" | "session.mark_unread" => {
                if let (Some(c), Some(id)) = (self.cur_client(), self.resolve_target()) {
                    match action {
                        "session.resolve" => c.resolve(&id),
                        "session.archive" => {
                            c.archive(&id);
                            self.close_session();
                        }
                        _ => c.mark_unread(&id),
                    }
                }
                true
            }
            "queue.edit" => {
                if !matches!(pane, Pane::Chat | Pane::Composer) {
                    return false;
                }
                self.edit_waiting();
                true
            }
            "chat.expand" => self.chat.transcript.toggle_visible(),
            "chat.open_in_panel" => {
                self.open_tool_in_panel();
                true
            }
            "chat.copy" => {
                self.copy_selection();
                true
            }
            "chat.abort" if !self.chat.transcript.selection.is_empty() => {
                self.chat.transcript.selection.clear();
                true
            }
            "chat.abort" => {
                self.abort_run();
                true
            }
            "keys.release" => {
                // Escape is the prompt's own until its vim mode is Normal.
                match self.composer_in(pane).map_or(Escape::Leave, |c| c.escape()) {
                    Escape::Done => true,
                    Escape::ForVim => false,
                    Escape::Leave => self.stop_typing(pane),
                }
            }
            "composer.send" if pane == Pane::AskInput => self.chat.ask.send_text(true),
            "composer.send" => self.composer_in(pane).is_some_and(|c| c.send(SendKey::Enter)),
            "composer.send_other" => self.composer_in(pane).is_some_and(|c| c.send(SendKey::AltEnter)),
            "composer.newline" => self.composer_in(pane).is_some_and(|c| c.new_line()),
            a if a.starts_with("picker.") => self.picker_action(a, pane),
            "new.folder" | "new.branch" | "new.mode" => {
                if view == View::New {
                    self.open_new_picker(match action {
                        "new.folder" => PillKind::Folder,
                        "new.branch" => PillKind::Branch,
                        _ => PillKind::Mode,
                    });
                }
                true
            }
            "ask.submit" if self.chat.ask.is_multi() => {
                self.chat.ask.submit();
                true
            }
            "ask.submit" => self.chat.transcript.toggle_visible(),
            "ask.yes" => self.chat.ask.yes(),
            "ask.no" => self.chat.ask.no(),
            "ask.later" => {
                self.ask_later();
                true
            }
            a if a.starts_with("ask.pick_") => {
                let n = a["ask.pick_".len()..].parse::<usize>().unwrap_or(0);
                self.chat.ask.pick(n)
            }
            _ => false,
        }
    }

    fn close_view(self: &Rc<Self>) {
        match self.view() {
            View::New => self.leave_new(),
            View::Session => {
                if self.cur_session().is_some() {
                    self.close_session();
                } else {
                    self.show_hosts();
                }
            }
            View::Hosts => {}
        }
    }

    fn hold_scroll(&self, scroll: &SmoothScroll, down: bool) {
        let before = self.held_scroll.replace(Some(scroll.clone()));
        if let Some(other) = before.filter(|b| !b.is(scroll)) {
            other.release_any();
        }
        scroll.hold(down, self.pressed_keycode.get());
    }

    fn list_action(&self, action: &str, pane: Pane) {
        let step = match action {
            "list.down" => 1,
            "list.up" => -1,
            _ => 0,
        };
        match pane {
            Pane::Hosts => match action {
                "list.top" => self.hosts_view.jump(false),
                "list.bottom" => self.hosts_view.jump(true),
                _ => self.hosts_view.move_cursor(if step != 0 { step } else if action == "list.half_down" { 5 } else { -5 }),
            },
            Pane::Chat => {
                let t = &self.chat.transcript.scroll;
                match action {
                    "list.down" => self.hold_scroll(t, true),
                    "list.up" => self.hold_scroll(t, false),
                    "list.top" => t.top(),
                    "list.bottom" => t.bottom(),
                    "list.half_down" => t.half_page(true),
                    _ => t.half_page(false),
                }
            }
            _ => {}
        }
    }
}
