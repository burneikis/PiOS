//! The side panel: tabs (git, terminal, browser). See docs/picode/linux-app.md.
#![allow(dead_code)]

mod browser;
mod diff;
mod git;
mod term_font;
mod term_gl;
mod terminal;
mod ui;

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::{Client, ClientEvent};
use picode_core::keymap::{Context, Mode};
use picode_core::theme::Theme;
use picode_protocol::{PanelLayout, PanelTab};

pub struct PanelCtx {
    pub client: Arc<Client>,
    pub session_id: String,
    pub cwd: String,
    /// The host is this machine: the browser loads localhost directly.
    pub local: bool,
}

const KINDS: [(&str, &str); 3] = [("git", "Git"), ("terminal", "Terminal"), ("browser", "Browser")];

fn label_of(kind: &str) -> Option<&'static str> {
    KINDS.iter().find(|(k, _)| *k == kind).map(|(_, l)| *l)
}

/// The layout a session gets before the user changed anything.
pub fn default_layout() -> PanelLayout {
    PanelLayout {
        tabs: KINDS.iter().map(|(k, _)| PanelTab { id: (*k).into(), kind: (*k).into(), state: Default::default() }).collect(),
        active: Some("git".into()),
        maximized: false,
    }
}

/// Tabs this panel can show, in layout order (others, from other clients, are kept but hidden).
fn visible_kinds(l: &PanelLayout) -> Vec<String> {
    l.tabs.iter().filter(|t| label_of(&t.kind).is_some()).map(|t| t.kind.clone()).collect()
}

/// The active tab of a layout, falling back to the first visible one.
fn active_kind(l: &PanelLayout) -> Option<String> {
    let kinds = visible_kinds(l);
    l.active
        .as_ref()
        .and_then(|a| l.tabs.iter().find(|t| &t.id == a || &t.kind == a))
        .map(|t| t.kind.clone())
        .filter(|k| kinds.contains(k))
        .or_else(|| kinds.first().cloned())
}

struct Inner {
    root: gtk::Box,
    tabbar: gtk::Box,
    tab_strip: gtk::Box,
    stack: gtk::Stack,
    terminal: terminal::TerminalTab,
    git: git::GitTab,
    browser: browser::BrowserTab,
    layout: RefCell<PanelLayout>,
    has_session: Cell<bool>,
    on_layout: RefCell<Option<Rc<dyn Fn(PanelLayout)>>>,
}

#[derive(Clone)]
pub struct Panel {
    inner: Rc<Inner>,
}

impl Panel {
    pub fn new() -> Panel {
        if let Some(display) = gtk::gdk::Display::default() {
            let css = gtk::CssProvider::new();
            css.load_from_string(include_str!("panel.css"));
            gtk::style_context_add_provider_for_display(&display, &css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
        }
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.add_css_class("panel-root");
        root.set_focusable(true);

        let tabbar = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        tabbar.add_css_class("tab-bar");
        let tab_strip = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        tab_strip.set_hexpand(true);
        let hint = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        hint.add_css_class("tab-hint");
        for k in ["H", "L"] {
            let l = gtk::Label::new(Some(k));
            l.add_css_class("kbd");
            hint.append(&l);
        }
        tabbar.append(&tab_strip);
        tabbar.append(&hint);
        tabbar.set_visible(false);

        let stack = gtk::Stack::new();
        stack.set_vexpand(true);
        stack.set_hexpand(true);
        let empty = gtk::Label::new(Some("Open a session"));
        empty.add_css_class("muted");
        stack.add_named(&empty, Some("empty"));

        let terminal = terminal::TerminalTab::new();
        let git = git::GitTab::new();
        stack.add_named(&terminal.widget(), Some("terminal"));
        stack.add_named(&git.widget(), Some("git"));

        root.append(&tabbar);
        root.append(&stack);

        // The browser reports URL changes; the panel stores them in the tab's state.
        let slot: Rc<RefCell<Option<Panel>>> = Rc::new(RefCell::new(None));
        let s2 = slot.clone();
        let browser = browser::BrowserTab::new(Rc::new(move |url| {
            if let Some(p) = s2.borrow().as_ref() {
                p.set_browser_url(&url);
            }
        }));
        stack.add_named(&browser.widget(), Some("browser"));

        let panel = Panel {
            inner: Rc::new(Inner {
                root,
                tabbar,
                tab_strip,
                stack,
                terminal,
                git,
                browser,
                layout: RefCell::new(PanelLayout { tabs: vec![], active: None, maximized: false }),
                has_session: Cell::new(false),
                on_layout: RefCell::new(None),
            }),
        };
        *slot.borrow_mut() = Some(panel.clone());
        // A reference cycle through the slot is fine: the panel lives as long as the app.
        panel
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    pub fn set_session(&self, ctx: Option<PanelCtx>, layout: PanelLayout) {
        let i = &self.inner;
        match ctx {
            None => {
                i.has_session.set(false);
                *i.layout.borrow_mut() = PanelLayout { tabs: vec![], active: None, maximized: false };
                i.terminal.set_session(None);
                i.git.set_session(None);
                i.browser.set_session(true, None);
                i.tabbar.set_visible(false);
                i.stack.set_visible_child_name("empty");
            }
            Some(ctx) => {
                let layout = if visible_kinds(&layout).is_empty() {
                    PanelLayout { maximized: layout.maximized, ..default_layout() }
                } else {
                    layout
                };
                let url = layout
                    .tabs
                    .iter()
                    .find(|t| t.kind == "browser")
                    .and_then(|t| t.state.get("url"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                i.has_session.set(true);
                *i.layout.borrow_mut() = layout;
                i.terminal.set_session(Some((ctx.client.clone(), ctx.session_id.clone(), ctx.cwd.clone())));
                i.git.set_session(Some((ctx.client.clone(), ctx.session_id.clone())));
                i.browser.set_session(ctx.local, url);
                i.tabbar.set_visible(true);
                let active = active_kind(&i.layout.borrow());
                i.layout.borrow_mut().active = active.clone();
                self.rebuild_tabs();
                if let Some(k) = active {
                    self.show(&k);
                }
            }
        }
    }

    pub fn connect_layout_changed(&self, f: impl Fn(PanelLayout) + 'static) {
        *self.inner.on_layout.borrow_mut() = Some(Rc::new(f));
    }

    fn emit(&self) {
        let f = self.inner.on_layout.borrow().clone();
        if let Some(f) = f {
            f(self.layout());
        }
    }

    pub fn layout(&self) -> PanelLayout {
        self.inner.layout.borrow().clone()
    }

    fn set_browser_url(&self, url: &str) {
        {
            let mut l = self.inner.layout.borrow_mut();
            let Some(t) = l.tabs.iter_mut().find(|t| t.kind == "browser") else { return };
            if t.state.get("url").and_then(|v| v.as_str()) == Some(url) {
                return;
            }
            t.state.insert("url".into(), url.into());
        }
        self.emit();
    }

    pub fn on_client_event(&self, event: &ClientEvent) {
        match event {
            ClientEvent::TerminalOutput { terminal_id, data, reset } => self.inner.terminal.on_output(terminal_id, data, *reset),
            ClientEvent::TerminalExit { terminal_id, code } => self.inner.terminal.on_exit(terminal_id, *code),
            _ => {}
        }
    }

    pub fn set_theme(&self, theme: &Theme) {
        self.inner.terminal.set_theme(theme);
        self.inner.git.set_theme(theme);
    }

    // ---- tabs ----

    fn active(&self) -> Option<String> {
        if !self.inner.has_session.get() {
            return None;
        }
        active_kind(&self.inner.layout.borrow())
    }

    fn rebuild_tabs(&self) {
        let i = &self.inner;
        while let Some(c) = i.tab_strip.first_child() {
            i.tab_strip.remove(&c);
        }
        let active = self.active();
        for kind in visible_kinds(&i.layout.borrow()) {
            let l = gtk::Label::new(label_of(&kind));
            l.add_css_class("ptab");
            if active.as_deref() == Some(kind.as_str()) {
                l.add_css_class("active");
            }
            let click = gtk::GestureClick::new();
            let (p, k) = (self.clone(), kind.clone());
            click.connect_pressed(move |_, _, _, _| p.show_tab(&k));
            l.add_controller(click);
            crate::ui::clickable(&l);
            i.tab_strip.append(&l);
        }
    }

    /// Makes `kind` the visible tab without moving focus.
    fn show(&self, kind: &str) {
        let i = &self.inner;
        let changed = i.layout.borrow().active.as_deref() != Some(kind);
        i.layout.borrow_mut().active = Some(kind.to_string());
        i.stack.set_visible_child_name(kind);
        self.rebuild_tabs();
        match kind {
            "git" => i.git.refresh(),
            "terminal" => i.terminal.maybe_open(),
            "browser" => i.browser.shown(),
            _ => {}
        }
        if changed {
            self.emit();
        }
    }

    fn add_tab(&self, kind: &str) {
        let mut l = self.inner.layout.borrow_mut();
        if !l.tabs.iter().any(|t| t.kind == kind) {
            l.tabs.push(PanelTab { id: kind.into(), kind: kind.into(), state: Default::default() });
        }
    }

    pub fn show_tab(&self, kind: &str) {
        if !self.inner.has_session.get() || label_of(kind).is_none() {
            return;
        }
        self.add_tab(kind);
        self.show(kind);
        self.grab_focus();
    }

    /// Shows a tab without giving it the keyboard, so the next key still switches.
    fn browse_tab(&self, kind: &str) {
        if self.has_focus() {
            self.rest_focus();
        }
        self.show(kind);
    }

    fn has_focus(&self) -> bool {
        self.inner.root.state_flags().contains(gtk::StateFlags::FOCUS_WITHIN)
    }

    /// Focus on the panel itself, in Normal mode whichever tab is showing.
    pub fn rest_focus(&self) {
        let i = &self.inner;
        i.terminal.set_released(true);
        i.browser.set_released(true);
        i.root.grab_focus();
    }

    fn cycle(&self, delta: i32) {
        let kinds = visible_kinds(&self.inner.layout.borrow());
        let Some(cur) = self.active().and_then(|a| kinds.iter().position(|k| *k == a)) else { return };
        let n = kinds.len() as i32;
        let next = (cur as i32 + delta).rem_euclid(n) as usize;
        self.browse_tab(&kinds[next]);
    }

    pub fn contexts(&self) -> Vec<Context> {
        match self.active().as_deref() {
            Some("git") => vec![Context::PanelGit, Context::Panel],
            Some("terminal") => vec![Context::PanelTerminal, Context::Panel],
            Some("browser") => vec![Context::PanelBrowser, Context::Panel],
            _ => vec![Context::Panel],
        }
    }

    pub fn mode(&self) -> Mode {
        let i = &self.inner;
        match self.active().as_deref() {
            Some("terminal") if !i.terminal.released() => Mode::Passthrough,
            Some("git") if i.git.in_entry() => Mode::Insert,
            Some("browser") => {
                if i.browser.address_focused() {
                    Mode::Insert
                } else if !i.browser.released() && i.browser.page_focused() {
                    Mode::Passthrough
                } else {
                    Mode::Normal
                }
            }
            _ => Mode::Normal,
        }
    }

    pub fn handle_action(&self, action: &str) -> bool {
        let i = &self.inner;
        if let Some(n) = action.strip_prefix("panel.tab_").and_then(|n| n.parse::<usize>().ok()) {
            let kinds = visible_kinds(&i.layout.borrow());
            if let Some(k) = kinds.get(n.wrapping_sub(1)) {
                self.browse_tab(k);
            }
            return true;
        }
        match action {
            "tab.next" => self.cycle(1),
            "tab.prev" => self.cycle(-1),
            "panel.maximize" => self.toggle_maximized(),
            "keys.release" => self.rest_focus(),
            "terminal.vi_toggle" => {
                if self.active().as_deref() != Some("terminal") {
                    self.show_tab("terminal");
                }
                i.terminal.set_released(false);
                i.terminal.toggle_vi();
                i.terminal.grab_focus();
            }
            "terminal.focus" => {
                self.show_tab("terminal");
                i.terminal.grab_focus();
            }
            a if a.starts_with("browser.") => {
                if !i.browser.handle_action(a) {
                    return false;
                }
                if a == "browser.focus" {
                    self.show_tab("browser");
                }
            }
            a if a.starts_with("git.") || a.starts_with("list.") || a == "mode.normal" => {
                if a.starts_with("git.") && self.active().as_deref() != Some("git") {
                    self.show_tab("git");
                } else if self.active().as_deref() != Some("git") {
                    return false;
                }
                return i.git.handle_action(a);
            }
            _ => return false,
        }
        true
    }

    // ---- maximize, focus, status ----

    pub fn toggle_maximized(&self) {
        {
            let mut l = self.inner.layout.borrow_mut();
            l.maximized = !l.maximized;
        }
        self.emit();
    }

    pub fn is_maximized(&self) -> bool {
        self.inner.layout.borrow().maximized
    }

    pub fn grab_focus(&self) {
        let i = &self.inner;
        match self.active().as_deref() {
            Some("terminal") => i.terminal.grab_focus(),
            Some("git") => i.git.grab_focus(),
            Some("browser") => i.browser.grab_focus(),
            _ => {
                i.root.grab_focus();
            }
        }
    }

    pub fn status_text(&self) -> Option<String> {
        match self.active().as_deref() {
            Some("terminal") => self.inner.terminal.status_text(),
            _ => None,
        }
    }

    /// Only keys that work right now: a terminal, page or text field gets the rest.
    pub fn hints(&self) -> &'static [(&'static str, &'static str)] {
        match (self.active().as_deref(), self.mode()) {
            (Some("terminal"), Mode::Passthrough) => {
                &[("Ctrl-h", "chat"), ("Alt-h l", "tab"), ("Alt-j k", "session"), ("Ctrl-\\", "stop typing"), ("Ctrl-Shift-Space", "vi mode")]
            }
            (Some("browser"), Mode::Passthrough | Mode::Insert) => {
                &[("Ctrl-h", "chat"), ("Alt-h l", "tab"), ("Alt-j k", "session"), ("Ctrl-\\", "stop typing")]
            }
            (Some("git"), Mode::Insert) => &[("Enter", "commit"), ("Esc", "cancel"), ("Ctrl-h", "chat")],
            (Some("git"), _) => &[("Ctrl-h", "chat"), ("1-5", "section"), ("H L", "tab"), ("J K", "session"), ("?", "keys")],
            (Some("terminal" | "browser"), _) => {
                &[("Ctrl-h", "chat"), ("i", "type here"), ("H L", "tab"), ("J K", "session"), ("Space", "keys")]
            }
            _ => &[("Ctrl-h", "chat"), ("H L", "tab"), ("J K", "session"), ("Space", "keys")],
        }
    }

    pub fn set_confirm(&self, f: impl Fn(&str, Box<dyn FnOnce(bool)>) + 'static) {
        self.inner.git.set_confirm(Rc::new(f));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(kind: &str) -> PanelTab {
        PanelTab { id: kind.into(), kind: kind.into(), state: Default::default() }
    }

    #[test]
    fn default_layout_has_the_three_tabs() {
        let l = default_layout();
        assert_eq!(visible_kinds(&l), ["git", "terminal", "browser"]);
        assert_eq!(active_kind(&l).as_deref(), Some("git"));
    }

    #[test]
    fn unknown_tabs_stay_hidden_and_active_falls_back() {
        let l = PanelLayout { tabs: vec![tab("editor"), tab("terminal")], active: Some("editor".into()), maximized: true };
        assert_eq!(visible_kinds(&l), ["terminal"]);
        assert_eq!(active_kind(&l).as_deref(), Some("terminal"));
    }

    #[test]
    fn layout_round_trips_through_json() {
        let mut l = default_layout();
        l.tabs[2].state.insert("url".into(), "http://localhost:5173".into());
        let s = serde_json::to_string(&l).unwrap();
        let back: PanelLayout = serde_json::from_str(&s).unwrap();
        assert_eq!(back, l);
    }
}
