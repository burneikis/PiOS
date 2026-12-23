//! The side panel: git, terminal and browser tabs, and one per thing shown in it. See docs/picode/linux-app.md.
#![allow(dead_code)]

mod browser;
mod code_view;
mod diff;
mod editor;
mod marked_view;
mod term_font;
mod term_gl;
mod terminal;
mod ui;
mod viewer;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::{Client, ClientEvent};
use picode_core::keymap::{Context, Key, Mode};
use picode_core::theme::Theme;
use picode_protocol::{PanelLayout, PanelTab};
use terminal::{Program, TerminalTab};
use viewer::{TabEvent, Viewer};

use crate::keys::{hint, only_with_hints, Hint};
use crate::ui::scroll::SmoothScroll;

pub struct PanelCtx {
    pub client: Arc<Client>,
    pub session_id: String,
    pub cwd: String,
    /// The host is this machine: the browser loads localhost directly.
    pub local: bool,
}

const KINDS: [(&str, &str); 3] = [("git", "Git"), ("terminal", "Terminal"), ("browser", "Browser")];
const ITEM_POLL: Duration = Duration::from_secs(2);
const TAB_TITLE_CHARS: i32 = 18;

fn is_item(tab: &PanelTab) -> bool {
    viewer::KINDS.contains(&tab.kind.as_str())
}

/// What the tab bar calls a tab; None for kinds this client can't show.
fn label_of(tab: &PanelTab) -> Option<&str> {
    if is_item(tab) {
        return Some(tab.state.get("title").and_then(|t| t.as_str()).unwrap_or(&tab.kind));
    }
    KINDS.iter().find(|(k, _)| *k == tab.kind).map(|(_, l)| *l)
}

/// Tabs this panel can show, in layout order (others, from other clients, are kept but hidden).
fn visible_tabs(l: &PanelLayout) -> Vec<&PanelTab> {
    l.tabs.iter().filter(|t| label_of(t).is_some()).collect()
}

/// The active tab of a layout, falling back to the first visible one.
fn active_tab(l: &PanelLayout) -> Option<&PanelTab> {
    let tabs = visible_tabs(l);
    let named = tabs.iter().find(|t| Some(&t.id) == l.active.as_ref());
    named.or(tabs.first()).copied()
}

fn browser_url(l: &PanelLayout) -> Option<&str> {
    l.tabs.iter().find(|t| t.kind == "browser")?.state.get("url")?.as_str()
}

/// The layout after the daemon changed it, given the one on screen: its tabs,
/// and its active tab unless `keep_active` still exists.
fn merged(mine: &PanelLayout, theirs: PanelLayout, keep_active: bool) -> PanelLayout {
    let exists = |id: &String| theirs.tabs.iter().any(|t| &t.id == id);
    let active = match &mine.active {
        Some(id) if keep_active && exists(id) => Some(id.clone()),
        // Closing a tab leaves the one before it, not the first.
        Some(id) if !exists(id) => {
            let at = mine.tabs.iter().position(|t| &t.id == id).unwrap_or(0);
            mine.tabs[..at].iter().rev().map(|t| t.id.clone()).find(exists).or(theirs.active.clone())
        }
        _ => theirs.active.clone(),
    };
    PanelLayout { active, maximized: mine.maximized && !theirs.tabs.is_empty(), tabs: theirs.tabs }
}

type Confirm = Rc<dyn Fn(&str, Box<dyn FnOnce(bool)>)>;

struct Inner {
    root: gtk::Box,
    tab_strip: gtk::Box,
    stack: gtk::Stack,
    terminal: TerminalTab,
    /// lazygit, in a terminal of its own.
    git: TerminalTab,
    browser: browser::BrowserTab,
    /// By tab id, made when first shown.
    viewers: RefCell<HashMap<String, Viewer>>,
    /// Tabs with unsaved changes of sessions not on screen, by session and tab.
    set_aside: RefCell<HashMap<(String, String), Viewer>>,
    confirm: RefCell<Option<Confirm>>,
    on_focus_lost: RefCell<Option<Rc<dyn Fn()>>>,
    /// A tab to go to once the layout with it in arrives.
    awaited: RefCell<Option<String>>,
    session: RefCell<Option<(Arc<Client>, String)>>,
    theme: RefCell<Option<Theme>>,
    layout: RefCell<PanelLayout>,
    has_session: Cell<bool>,
    has_vim: Cell<bool>,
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
        let tab_keys = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        tab_keys.add_css_class("tab-hint");
        for action in ["tab.prev", "tab.next"] {
            let l = gtk::Label::new(Some(&hint(Context::Panel, &[action])));
            l.add_css_class("kbd");
            tab_keys.append(&l);
        }
        only_with_hints(&tab_keys);
        let strip_scroller = gtk::ScrolledWindow::new();
        strip_scroller.set_policy(gtk::PolicyType::External, gtk::PolicyType::Never);
        strip_scroller.set_hexpand(true);
        strip_scroller.set_child(Some(&tab_strip));
        tabbar.append(&strip_scroller);
        tabbar.append(&tab_keys);

        let stack = gtk::Stack::new();
        stack.set_vexpand(true);
        stack.set_hexpand(true);
        stack.add_named(&gtk::Box::new(gtk::Orientation::Vertical, 0), Some("empty"));

        let terminal = TerminalTab::new(Program::Shell);
        let git = TerminalTab::new(Program::Lazygit);
        stack.add_named(&terminal.widget(), Some("terminal"));
        stack.add_named(&git.widget(), Some("git"));

        root.append(&tabbar);
        root.append(&stack);
        root.set_visible(false);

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
                tab_strip,
                stack,
                terminal,
                git,
                browser,
                viewers: RefCell::default(),
                set_aside: RefCell::default(),
                confirm: RefCell::default(),
                on_focus_lost: RefCell::default(),
                awaited: RefCell::default(),
                session: RefCell::default(),
                theme: RefCell::default(),
                layout: RefCell::new(PanelLayout { tabs: vec![], active: None, maximized: false }),
                has_session: Cell::new(false),
                has_vim: Cell::new(true),
                on_layout: RefCell::new(None),
            }),
        };
        *slot.borrow_mut() = Some(panel.clone());
        // A reference cycle through the slot is fine: the panel lives as long as the app.
        let polled = panel.clone();
        gtk::glib::timeout_add_local(ITEM_POLL, move || {
            if let Some(viewer) = polled.active_viewer().filter(|v| v.widget().is_mapped()) {
                viewer.refresh();
            }
            gtk::glib::ControlFlow::Continue
        });
        panel
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    /// Without a tab there is no panel.
    pub fn is_open(&self) -> bool {
        self.active().is_some()
    }

    /// For when the last tab closes under the keyboard.
    pub fn connect_focus_lost(&self, f: impl Fn() + 'static) {
        *self.inner.on_focus_lost.borrow_mut() = Some(Rc::new(f));
    }

    /// `had_focus` is asked before any tab goes, as the focus goes with it.
    fn show_if_open(&self, had_focus: bool) {
        let open = self.is_open();
        self.inner.root.set_visible(open);
        let f = self.inner.on_focus_lost.borrow().clone();
        if let Some(f) = f.filter(|_| had_focus && !open) {
            f();
        }
    }

    /// No layout means it isn't known yet: the panel stays open or closed as
    /// it is, so going between two sessions that both have one doesn't flicker.
    pub fn set_session(&self, ctx: Option<PanelCtx>, layout: Option<PanelLayout>) {
        let i = &self.inner;
        let shown = i.session.borrow().as_ref().map(|(_, id)| id.clone()).unwrap_or_default();
        for (tab, viewer) in i.viewers.borrow_mut().drain() {
            i.stack.remove(&viewer.widget());
            if viewer.is_modified() {
                i.set_aside.borrow_mut().insert((shown.clone(), tab), viewer);
            }
        }
        *i.session.borrow_mut() = ctx.as_ref().map(|c| (c.client.clone(), c.session_id.clone()));
        match ctx {
            None => {
                i.has_session.set(false);
                *i.layout.borrow_mut() = PanelLayout { tabs: vec![], active: None, maximized: false };
                i.terminal.set_session(None);
                i.git.set_session(None);
                i.browser.set_session(true, None);
                i.root.set_visible(false);
            }
            Some(ctx) => {
                let known = layout.is_some();
                let layout = layout.unwrap_or(PanelLayout { tabs: vec![], active: None, maximized: false });
                let url = browser_url(&layout).map(str::to_string);
                i.has_session.set(true);
                *i.layout.borrow_mut() = layout;
                i.terminal.set_session(Some((ctx.client.clone(), ctx.session_id.clone(), ctx.cwd.clone())));
                i.git.set_session(Some((ctx.client.clone(), ctx.session_id.clone(), ctx.cwd.clone())));
                i.browser.set_session(ctx.local, url);
                let active = active_tab(&i.layout.borrow()).map(|t| t.id.clone());
                i.layout.borrow_mut().active = active.clone();
                self.rebuild_tabs();
                if known {
                    self.show_if_open(self.has_focus());
                }
                match active {
                    Some(id) => self.show(&id),
                    None => i.stack.set_visible_child_name("empty"),
                }
            }
        }
    }

    /// The daemon's layout changed under an open session: something was shown
    /// or closed. The tab in use stays, so nothing is pulled from under the keys.
    pub fn update_layout(&self, theirs: PanelLayout) {
        let i = &self.inner;
        if !i.has_session.get() {
            return;
        }
        let url = browser_url(&theirs).filter(|u| Some(*u) != browser_url(&i.layout.borrow())).map(str::to_string);
        let focused = self.has_focus();
        let their_active = theirs.active.clone();
        let layout = merged(&i.layout.borrow(), theirs, focused);
        i.viewers.borrow_mut().retain(|id, viewer| {
            let kept = layout.tabs.iter().any(|t| &t.id == id);
            if !kept {
                i.stack.remove(&viewer.widget());
            }
            kept
        });
        let lost_focus = focused && layout.active != i.layout.borrow().active;
        let differs = layout.active != their_active;
        *i.layout.borrow_mut() = layout;
        if let Some(url) = url {
            i.browser.navigate(&url);
        }
        match self.active().map(|t| t.id) {
            Some(id) => self.show(&id),
            None => self.show_if_open(focused),
        }
        if differs {
            self.emit();
        }
        if lost_focus && self.is_open() {
            self.rest_focus();
        }
        let awaited = i.awaited.borrow_mut().take();
        if let Some(id) = awaited {
            self.go_to_tab(&id);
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
            ClientEvent::TerminalOutput { terminal_id, data, reset } => {
                for terminal in [&self.inner.terminal, &self.inner.git] {
                    terminal.on_output(terminal_id, data, *reset);
                }
            }
            ClientEvent::TerminalExit { terminal_id, code } => {
                for (kind, terminal) in [("terminal", &self.inner.terminal), ("git", &self.inner.git)] {
                    let tab = self.inner.layout.borrow().tabs.iter().find(|t| t.kind == kind).map(|t| t.id.clone());
                    if let (true, Some(tab)) = (terminal.on_exit(terminal_id, *code), tab) {
                        self.close_tab(&tab);
                    }
                }
            }
            _ => {}
        }
    }

    pub fn set_theme(&self, theme: &Theme) {
        self.inner.terminal.set_theme(theme);
        self.inner.git.set_theme(theme);
        for viewer in self.inner.viewers.borrow().values() {
            viewer.set_theme(theme);
        }
        *self.inner.theme.borrow_mut() = Some(theme.clone());
    }

    pub fn set_vim(&self, on: bool) {
        let i = &self.inner;
        if i.has_vim.replace(on) == on {
            return;
        }
        for viewer in i.viewers.borrow().values().chain(i.set_aside.borrow().values()) {
            viewer.set_vim(on);
        }
    }

    // ---- tabs ----

    fn active(&self) -> Option<PanelTab> {
        if !self.inner.has_session.get() {
            return None;
        }
        active_tab(&self.inner.layout.borrow()).cloned()
    }

    fn active_kind(&self) -> Option<String> {
        self.active().map(|t| t.kind)
    }

    /// The active tab, when it is a terminal: a shell or lazygit.
    fn active_terminal(&self) -> Option<TerminalTab> {
        match self.active_kind()?.as_str() {
            "terminal" => Some(self.inner.terminal.clone()),
            "git" => Some(self.inner.git.clone()),
            _ => None,
        }
    }

    fn active_viewer(&self) -> Option<Viewer> {
        let tab = self.active().filter(is_item)?;
        self.inner.viewers.borrow().get(&tab.id).cloned()
    }

    /// What the tab bar calls the active tab.
    pub fn active_label(&self) -> Option<String> {
        self.active().and_then(|t| label_of(&t).map(str::to_string))
    }

    fn rebuild_tabs(&self) {
        let i = &self.inner;
        while let Some(c) = i.tab_strip.first_child() {
            i.tab_strip.remove(&c);
        }
        let active = self.active().map(|t| t.id);
        for tab in visible_tabs(&i.layout.borrow()) {
            let is_active = active.as_ref() == Some(&tab.id);
            i.tab_strip.append(&self.tab_button(tab, is_active));
        }
    }

    fn tab_button(&self, tab: &PanelTab, is_active: bool) -> gtk::Box {
        let button = gtk::Box::new(gtk::Orientation::Horizontal, 6);
        button.add_css_class("ptab");
        let unsaved = self.inner.viewers.borrow().get(&tab.id).is_some_and(Viewer::is_modified);
        let name = label_of(tab).unwrap_or_default();
        let title = gtk::Label::new(Some(&if unsaved { format!("\u{25cf} {name}") } else { name.to_string() }));
        if title.text().chars().count() > TAB_TITLE_CHARS as usize {
            title.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
            title.set_width_chars(TAB_TITLE_CHARS);
            title.set_max_width_chars(TAB_TITLE_CHARS);
        }
        button.append(&title);
        let id = tab.id.clone();
        on_press(&title, self, {
            let id = id.clone();
            move |panel| panel.open_tab(&id)
        });
        if is_active {
            button.add_css_class("active");
            let close = gtk::Label::new(Some("\u{d7}"));
            close.add_css_class("ptab-close");
            close.set_tooltip_text(Some(&format!("Close ({})", hint(Context::Panel, &["panel.close_tab"]))));
            let tab = tab.clone();
            on_press(&close, self, move |panel| panel.ask_to_close(&tab));
            button.append(&close);
            scroll_into_view(&button);
        }
        button
    }

    /// Makes `id` the visible tab without moving focus.
    fn show(&self, id: &str) {
        let i = &self.inner;
        let Some(tab) = i.layout.borrow().tabs.iter().find(|t| t.id == id).cloned() else { return };
        let changed = i.layout.borrow().active.as_deref() != Some(id);
        i.layout.borrow_mut().active = Some(id.to_string());
        if is_item(&tab) {
            self.show_viewer(id);
        } else {
            i.stack.set_visible_child_name(&tab.kind);
        }
        self.rebuild_tabs();
        self.show_if_open(self.has_focus());
        match tab.kind.as_str() {
            "git" => i.git.shown(),
            "terminal" => i.terminal.shown(),
            "browser" => i.browser.shown(),
            _ => {}
        }
        if changed {
            self.emit();
        }
    }

    fn show_viewer(&self, id: &str) {
        let i = &self.inner;
        let Some((client, session)) = i.session.borrow().clone() else { return };
        let mut viewers = i.viewers.borrow_mut();
        let viewer = viewers.entry(id.to_string()).or_insert_with(|| {
            let set_aside = i.set_aside.borrow_mut().remove(&(session.clone(), id.to_string()));
            let viewer = set_aside.unwrap_or_else(|| self.new_viewer(client, &session, id));
            i.stack.add_child(&viewer.widget());
            viewer
        });
        i.stack.set_visible_child(&viewer.widget());
        viewer.refresh();
    }

    fn new_viewer(&self, client: Arc<Client>, session: &str, id: &str) -> Viewer {
        let (panel, tab) = (self.clone(), id.to_string());
        Viewer::new(client, session, id, self.inner.theme.borrow().as_ref(), self.inner.has_vim.get(), move |event| match event {
            TabEvent::Close => panel.close_tab(&tab),
            TabEvent::Released => panel.rest_focus(),
            TabEvent::Relabel => panel.rebuild_tabs(),
            TabEvent::Opened(tab) => panel.go_to_tab(&tab),
        })
    }

    /// The files, open here or in another session, with changes nobody saved.
    pub fn unsaved_files(&self) -> usize {
        let (shown, set_aside) = (self.inner.viewers.borrow(), self.inner.set_aside.borrow());
        shown.values().chain(set_aside.values()).filter(|v| v.is_modified()).count()
    }

    /// A key no bind took; true when an editor did.
    pub fn editor_key(&self, key: &Key) -> bool {
        self.active_viewer().is_some_and(|v| v.key(key))
    }

    /// The editor's own mode, while it has the keyboard.
    pub fn editor_mode(&self) -> Option<&'static str> {
        self.active_viewer()?.mode_label()
    }

    /// Goes to a tab the user just asked the daemon for.
    pub fn go_to_tab(&self, id: &str) {
        let is_here = self.inner.layout.borrow().tabs.iter().any(|t| t.id == id);
        if is_here {
            self.open_tab(id);
        } else {
            *self.inner.awaited.borrow_mut() = Some(id.to_string());
        }
    }

    /// Shows a tab and gives it the keyboard.
    fn open_tab(&self, id: &str) {
        self.show(id);
        self.grab_focus();
    }

    /// Closes a tab the user no longer wants, unless they still have to save it.
    fn ask_to_close(&self, tab: &PanelTab) {
        let unsaved = self.inner.viewers.borrow().get(&tab.id).is_some_and(Viewer::is_modified);
        let confirm = self.inner.confirm.borrow().clone();
        match confirm.filter(|_| unsaved) {
            None => self.close_tab(&tab.id),
            Some(confirm) => {
                let (panel, id) = (self.clone(), tab.id.clone());
                let question = format!("Close {} without saving it?", label_of(tab).unwrap_or("this"));
                confirm(&question, Box::new(move |yes| if yes { panel.close_tab(&id) }));
            }
        }
    }

    /// Items are the daemon's, which answers with a layout that lacks it.
    fn close_tab(&self, id: &str) {
        let mut rest = self.layout();
        if rest.tabs.iter().any(|t| t.id == id && !is_item(t)) {
            rest.tabs.retain(|t| t.id != id);
            rest.active = rest.tabs.first().map(|t| t.id.clone());
            self.update_layout(rest);
            match id {
                "terminal" => self.inner.terminal.close(),
                "git" => self.inner.git.close(),
                _ => {}
            }
            return self.emit();
        }
        if let Some((client, session)) = self.inner.session.borrow().as_ref() {
            client.close_panel_tab(session, id, |_| {});
        }
    }

    /// The git, terminal or browser tab, added if this session has none.
    pub fn show_tab(&self, kind: &str) {
        if !self.inner.has_session.get() {
            return;
        }
        let existing = self.inner.layout.borrow().tabs.iter().find(|t| t.kind == kind).map(|t| t.id.clone());
        let id = existing.unwrap_or_else(|| {
            self.inner.layout.borrow_mut().tabs.push(PanelTab { id: kind.into(), kind: kind.into(), state: Default::default() });
            kind.to_string()
        });
        self.open_tab(&id);
    }

    /// Shows a tab without giving it the keyboard, so the next key still switches.
    fn browse_tab(&self, id: &str) {
        if self.has_focus() {
            self.rest_focus();
        }
        self.show(id);
    }

    fn has_focus(&self) -> bool {
        let root = self.inner.root.upcast_ref::<gtk::Widget>();
        root.root().and_then(|w| w.focus()).is_some_and(|w| &w == root || w.is_ancestor(root))
    }

    /// Focus on the panel itself, in Normal mode whichever tab is showing.
    pub fn rest_focus(&self) {
        let i = &self.inner;
        i.terminal.set_released(true);
        i.git.set_released(true);
        i.browser.set_released(true);
        if let Some(viewer) = self.active_viewer() {
            viewer.release();
        }
        i.root.grab_focus();
    }

    fn visible_ids(&self) -> Vec<String> {
        visible_tabs(&self.inner.layout.borrow()).into_iter().map(|t| t.id.clone()).collect()
    }

    fn cycle(&self, delta: i32) {
        let ids = self.visible_ids();
        let Some(cur) = self.active().and_then(|a| ids.iter().position(|id| *id == a.id)) else { return };
        let next = (cur as i32 + delta).rem_euclid(ids.len() as i32) as usize;
        self.browse_tab(&ids[next]);
    }

    pub fn contexts(&self) -> Vec<Context> {
        match self.active_kind().as_deref() {
            Some("git" | "terminal") => vec![Context::PanelTerminal, Context::Panel],
            // The address bar is a text box like any other.
            Some("browser") if self.inner.browser.address_focused() => vec![Context::Text, Context::PanelBrowser, Context::Panel],
            Some("browser") => vec![Context::PanelBrowser, Context::Panel],
            Some(_) => vec![Context::PanelView, Context::Panel],
            None => vec![Context::Panel],
        }
    }

    /// Typing while the terminal, lazygit, the page or the file editor has the keyboard.
    pub fn mode(&self) -> Mode {
        let i = &self.inner;
        let typing = match self.active_kind().as_deref() {
            Some("terminal") => !i.terminal.released(),
            Some("git") => !i.git.released(),
            Some("browser") => i.browser.address_focused() || (!i.browser.released() && i.browser.page_focused()),
            _ => self.active_viewer().is_some_and(|v| v.is_typing()),
        };
        if typing { Mode::Typing } else { Mode::Normal }
    }

    /// `i` on the panel side: the keyboard to the tab.
    pub fn start_typing(&self) {
        let i = &self.inner;
        match self.active_kind().as_deref() {
            Some("terminal") => i.terminal.start_typing(),
            Some("git") => i.git.start_typing(),
            Some("browser") => {
                i.browser.handle_action("browser.focus");
            }
            _ => self.grab_focus(),
        }
    }

    /// Escape in the file editor: whether it leaves (vim resting in Normal, or no
    /// vim) rather than going to the editor. None when no editor is typing.
    pub fn editor_escape_leaves(&self) -> Option<bool> {
        self.active_viewer().and_then(|v| v.escape_leaves())
    }

    /// What the line keys scroll in the active tab, if they scroll there.
    pub fn line_scroll(&self) -> Option<SmoothScroll> {
        if let Some(viewer) = self.active_viewer() {
            return Some(viewer.scroll());
        }
        self.active_terminal().map(|t| t.scroll())
    }

    pub fn handle_action(&self, action: &str) -> bool {
        let i = &self.inner;
        if let Some(n) = action.strip_prefix("panel.tab_").and_then(|n| n.parse::<usize>().ok()) {
            if let Some(id) = self.visible_ids().get(n.wrapping_sub(1)) {
                self.browse_tab(id);
            }
            return true;
        }
        if let Some(viewer) = self.active_viewer() {
            if viewer.handle_action(action) {
                return true;
            }
        }
        match action {
            "tab.next" => self.cycle(1),
            "tab.prev" => self.cycle(-1),
            "panel.maximize" => self.toggle_maximized(),
            "panel.close_tab" => {
                if let Some(tab) = self.active() {
                    self.ask_to_close(&tab);
                }
            }
            "keys.release" => self.rest_focus(),
            "terminal.vi_toggle" => {
                let terminal = self.active_terminal().unwrap_or_else(|| {
                    self.show_tab("terminal");
                    i.terminal.clone()
                });
                terminal.set_released(false);
                terminal.toggle_vi();
                terminal.grab_focus();
            }
            a if a.starts_with("list.") && self.active_terminal().is_some() => {
                let Some(scroll) = self.line_scroll() else { return false };
                match a {
                    "list.half_down" => scroll.half_page(true),
                    "list.half_up" => scroll.half_page(false),
                    "list.top" => scroll.top(),
                    "list.bottom" => scroll.bottom(),
                    _ => return false,
                }
            }
            a if a.starts_with("browser.") => {
                if !i.browser.handle_action(a) {
                    return false;
                }
            }
            _ => return false,
        }
        true
    }

    // ---- maximize, focus, status ----

    pub fn toggle_maximized(&self) {
        if !self.is_open() {
            return;
        }
        {
            let mut l = self.inner.layout.borrow_mut();
            l.maximized = !l.maximized;
        }
        self.emit();
    }

    pub fn is_maximized(&self) -> bool {
        self.is_open() && self.inner.layout.borrow().maximized
    }

    pub fn grab_focus(&self) {
        let i = &self.inner;
        match self.active_kind().as_deref() {
            Some("terminal") => i.terminal.grab_focus(),
            Some("git") => i.git.grab_focus(),
            Some("browser") => i.browser.grab_focus(),
            _ => {
                if !self.active_viewer().is_some_and(|v| v.grab_focus()) {
                    i.root.grab_focus();
                }
            }
        }
    }

    pub fn status_text(&self) -> Option<String> {
        self.active_terminal()?.status_text()
    }

    pub fn hints(&self) -> &'static [Hint] {
        use Hint::{Bind, Vim};
        const SIDE: Hint = Bind(&["side.toggle"], "chat");
        const TYPE: Hint = Bind(&["type"], "type here");
        const TAB: Hint = Bind(&["tab.prev", "tab.next"], "tab");
        const SESSION: Hint = Bind(&["session.next", "session.prev"], "session");
        const LEAVE: Hint = Vim("Esc Esc", "stop typing");
        const SCROLL: Hint = Bind(&["list.down", "list.up"], "scroll");
        const COPY: Hint = Bind(&["view.copy"], "copy");
        const CLOSE: Hint = Bind(&["panel.close_tab"], "close");
        const KEYS: Hint = Bind(&["keys.cycle"], "all keys");
        let typing = self.mode() == Mode::Typing;
        match (self.active_kind().as_deref(), typing) {
            (Some("browser"), true) if self.inner.browser.address_focused() => &[Bind(&["keys.release"], "stop typing"), TAB, SESSION],
            (Some("terminal" | "browser"), true) => &[LEAVE, TAB, SESSION, Bind(&["terminal.vi_toggle"], "vi mode")],
            // lazygit shows its own.
            (Some("git"), true) => &[LEAVE, TAB, SESSION],
            (Some("git"), false) => &[TYPE, SIDE, CLOSE, TAB, SESSION, KEYS],
            (Some("terminal"), false) => &[TYPE, SCROLL, Bind(&["terminal.vi_toggle"], "select"), SIDE, CLOSE, TAB, KEYS],
            (Some("browser"), false) => &[TYPE, SIDE, Bind(&["browser.address"], "address"), CLOSE, TAB, KEYS],
            (_, true) if !self.inner.has_vim.get() => &[Vim("Ctrl-s", "save"), Vim("Ctrl-f", "find"), Vim("Esc", "stop typing"), TAB],
            (_, true) => &[Vim("i", "insert"), Vim(":w", "save"), Vim(":q", "close"), Vim("Esc", "stop typing"), TAB],
            (Some("diff"), _) => &[SIDE, SCROLL, Bind(&["view.next_hunk", "view.prev_hunk"], "changes"), COPY, CLOSE, TAB],
            _ => &[TYPE, SIDE, SCROLL, COPY, CLOSE, TAB, SESSION],
        }
    }

    pub fn set_confirm(&self, f: impl Fn(&str, Box<dyn FnOnce(bool)>) + 'static) {
        *self.inner.confirm.borrow_mut() = Some(Rc::new(f));
    }
}

fn on_press(label: &gtk::Label, panel: &Panel, act: impl Fn(&Panel) + 'static) {
    let click = gtk::GestureClick::new();
    let panel = panel.clone();
    click.connect_pressed(move |_, _, _, _| act(&panel));
    label.add_controller(click);
    crate::ui::clickable(label);
}

/// Once it has a place in the tab bar, which a new widget gets with the next frame.
fn scroll_into_view(button: &gtk::Box) {
    let first = Cell::new(true);
    button.add_tick_callback(move |button, _| {
        if first.replace(false) {
            return gtk::glib::ControlFlow::Continue;
        }
        let Some(strip) = button.parent() else { return gtk::glib::ControlFlow::Break };
        let scroller = strip.ancestor(gtk::ScrolledWindow::static_type()).and_downcast::<gtk::ScrolledWindow>();
        if let (Some(scroller), Some(at)) = (scroller, button.compute_bounds(&strip)) {
            scroller.hadjustment().clamp_page(at.x() as f64, (at.x() + at.width()) as f64);
        }
        gtk::glib::ControlFlow::Break
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(kind: &str) -> PanelTab {
        PanelTab { id: kind.into(), kind: kind.into(), state: Default::default() }
    }

    fn item(id: &str) -> PanelTab {
        PanelTab { id: id.into(), kind: "file".into(), state: [("title".to_string(), "a.rs".into())].into_iter().collect() }
    }

    fn layout(tabs: Vec<PanelTab>, active: &str) -> PanelLayout {
        PanelLayout { tabs, active: Some(active.into()), maximized: false }
    }

    fn shown(l: &PanelLayout) -> Vec<&str> {
        visible_tabs(l).into_iter().filter_map(label_of).collect()
    }

    #[test]
    fn unknown_tabs_stay_hidden_and_active_falls_back() {
        let l = layout(vec![tab("hologram"), tab("terminal")], "hologram");
        assert_eq!(shown(&l), ["Terminal"]);
        assert_eq!(active_tab(&l).unwrap().id, "terminal");
    }

    #[test]
    fn several_tabs_of_one_kind_are_told_apart_by_id() {
        let l = layout(vec![tab("git"), item("p1"), item("p2")], "p2");
        assert_eq!(shown(&l), ["Git", "a.rs", "a.rs"]);
        assert_eq!(active_tab(&l).unwrap().id, "p2");
    }

    #[test]
    fn a_shown_tab_comes_forward_unless_the_panel_is_in_use() {
        let mine = layout(vec![tab("git")], "git");
        let theirs = || layout(vec![tab("git"), item("p1")], "p1");
        assert_eq!(merged(&mine, theirs(), false).active.as_deref(), Some("p1"));
        let kept = merged(&mine, theirs(), true);
        assert_eq!((kept.active.as_deref(), kept.tabs.len()), (Some("git"), 2));
    }

    #[test]
    fn closing_the_active_tab_leaves_the_one_before_it() {
        let mine = layout(vec![tab("git"), item("p1"), item("p2")], "p2");
        let theirs = layout(vec![tab("git"), item("p1")], "git");
        assert_eq!(merged(&mine, theirs, true).active.as_deref(), Some("p1"));
    }

    #[test]
    fn closing_the_last_tab_leaves_no_panel_to_maximize() {
        let mine = PanelLayout { maximized: true, ..layout(vec![tab("git")], "git") };
        let none = PanelLayout { tabs: vec![], active: None, maximized: true };
        assert_eq!(merged(&mine, none, true), PanelLayout { tabs: vec![], active: None, maximized: false });
    }

    #[test]
    fn layout_round_trips_through_json() {
        let mut l = layout(vec![tab("git"), tab("browser")], "git");
        l.tabs[1].state.insert("url".into(), "http://localhost:5173".into());
        let s = serde_json::to_string(&l).unwrap();
        let back: PanelLayout = serde_json::from_str(&s).unwrap();
        assert_eq!(back, l);
    }
}
