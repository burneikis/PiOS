//! Application state: hosts and their clients, the screens, and the event pump.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::{Rc, Weak};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use gtk4 as gtk;
use gtk::glib;
use gtk::prelude::*;
use picode_core::client::{
    Block, BlockKind, Client, ClientEvent, ClientListener, ConnectionState, ContextUsage, CreateSession, HostKind, HttpResponse, HostList, ModelChoice, PromptImage,
    SlashCommand, UiRequest, UiResponse,
};
use picode_core::config::{Config, ConfigWatcher, MidRun};
use picode_core::inbox::{has_new_waiting, InboxModel};
use picode_core::keymap::{Key, KeyState, Keymap, WhichKeyEntry};
use picode_core::numbers::SessionNumbers;
use picode_core::paths::Paths;
use picode_core::theme::ThemeSet;
use picode_protocol::{InboxState, PanelLayout, SessionMode};
use serde_json::json;

use crate::panel::{Panel, PanelCtx};
use crate::commands::{self, Line, Native};
use crate::keys::Hint;
use crate::theme;
use crate::ui::git_summary::GitSummary;
use crate::ui::pair::Pair;
use crate::ui::scroll::SmoothScroll;
use crate::ui::settings::Settings;
use crate::ui::{
    self, chat::ChatView, complete::Choice, complete::Trigger, composer::Composer, composer::Draft, composer::PillKind, composer::PillNote, composer::PillSpec, composer::SendKey, confirm::Confirm, help::Help, hosts::HostRowData,
    hosts::HostsView, inbox::mode_name, inbox::DraftRow, inbox::InboxView, inbox::INBOX_MIN_WIDTH, newsession::BranchChoice, newsession::NewState, newsession::NewView,
    picker::Item, picker::Picker, split::Side, split::Split, statusbar::StatusBar, usage, usage::PlanUsage, whichkey::WhichKey,
};
use crate::drafts::{Drafts, NewDraft};
use crate::folds::Folds;
use crate::widths::Widths;

const FINDER_WIDTH: i32 = 640;
const PANEL_MIN_WIDTH: i32 = 200;

/// As much of a command as its tab is titled with; the daemon takes 200.
const TAB_TITLE_MAX: usize = 60;

pub enum Msg {
    Client(usize, ClientEvent),
    Config(Config),
    /// Matches for an `@` being typed, for the composer that asked.
    Files { pane: Pane, trigger: Trigger, files: Vec<String> },
    /// Matches for what is typed in the file finder.
    Found { query: String, files: Vec<String> },
    /// Folders to start a session in, for what is typed in the picker.
    Folders { query: String, found: Vec<Item> },
    Commands { session: String, commands: Vec<SlashCommand> },
    Models { session: String, models: Vec<ModelChoice> },
    Flash(String),
    /// The tab of a file the user picked.
    FileOpened(String),
    Context { session: String, usage: Option<ContextUsage> },
    Plan { host: usize, usage: Option<PlanUsage> },
    Recalled { session: String, prompts: Vec<(String, Vec<PromptImage>)> },
    Image { name: String, texture: Option<gtk::gdk::Texture> },
    Git { session: String, summary: Result<Option<GitSummary>, String> },
    Branches { folder: String, current: Option<String>, branches: Vec<String> },
    /// A number on an inbox row is free to give out again.
    Renumber,
}

struct Pump {
    idx: usize,
    tx: async_channel::Sender<Msg>,
}

impl ClientListener for Pump {
    fn on_event(&self, event: ClientEvent) {
        let _ = self.tx.send_blocking(Msg::Client(self.idx, event));
    }
}

pub struct HostEntry {
    pub client: Arc<Client>,
    pub name: String,
    pub group: String,
    pub kind: HostKind,
    pub conn: RefCell<ConnectionState>,
    pub platform: RefCell<Option<String>>,
    pub host_name: RefCell<Option<String>>,
    pub last_seen: Cell<Option<SystemTime>>,
    /// Who waited on the user when last looked at; None before the first inbox.
    waiting: RefCell<Option<HashMap<String, InboxState>>>,
}

impl HostEntry {
    /// Why its sessions can't be reached; None while they can.
    fn trouble(&self) -> Option<&'static str> {
        match &*self.conn.borrow() {
            ConnectionState::Connected => None,
            ConnectionState::Connecting => Some("connecting"),
            ConnectionState::Offline { .. } => Some("offline"),
            ConnectionState::Unsupported { .. } => Some("unsupported"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum View {
    Hosts,
    Session,
    New,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Pane {
    Hosts,
    Chat,
    Composer,
    AskInput,
    /// A session not started yet, out of its prompt.
    New,
    NewComposer,
    Picker,
    Panel,
}

pub struct State {
    pub view: View,
    pub host: Option<usize>,
    pub session: Option<String>,
    pub pending_create: Option<String>,
    pub dismissed: HashSet<String>,
    pub layout_ready: bool,
    pub opened_at: Option<Instant>,
    pub trace_blocks: Option<Instant>,
    pub flash: Option<(String, Instant)>,
    pub layout_applying: bool,
}

pub struct App {
    pub window: gtk::ApplicationWindow,
    pub paths: Paths,
    pub keymap: Arc<Keymap>,
    pub keystate: RefCell<KeyState>,
    pub pending_keys: RefCell<Option<(Vec<Key>, Vec<WhichKeyEntry>)>>,
    pub which_gen: Cell<u64>,
    pub pressed_keycode: Cell<u32>,
    /// What a line key set moving, to stop when it is let go.
    pub held_scroll: RefCell<Option<SmoothScroll>>,
    /// When Escape last went to a terminal program or page: a second one soon after leaves it.
    pub last_escape: Cell<Option<Instant>>,
    /// The numbers on inbox rows.
    pub numbers: RefCell<SessionNumbers>,
    numbers_wake: Cell<bool>,
    /// What was typed but not sent in the sessions that aren't open.
    drafts: RefCell<Drafts>,
    drafts_changed: Cell<bool>,
    /// The session whose draft the composer shows.
    draft_session: RefCell<Option<String>>,
    /// Quitting was confirmed.
    leaving: Cell<bool>,
    pub themes: RefCell<ThemeSet>,
    pub hosts: Vec<HostEntry>,
    pub tx: async_channel::Sender<Msg>,
    pub st: RefCell<State>,
    pub model: RefCell<InboxModel>,

    main_stack: gtk::Stack,
    right_stack: gtk::Stack,
    pub hosts_view: HostsView,
    pub pair: Pair,
    pub inbox: InboxView,
    pub chat: ChatView,
    pub newv: NewView,
    pub panel: Panel,
    panel_split: Rc<Split>,
    inbox_split: Rc<Split>,
    widths: RefCell<Widths>,
    folds: RefCell<Folds>,
    config: RefCell<Config>,
    /// Images of prompts sent mid-run, by session and text, in case they are taken back.
    queued_images: RefCell<Vec<(String, String, Vec<PromptImage>)>>,
    pi_commands: RefCell<Option<Listed<SlashCommand>>>,
    pi_models: RefCell<Option<Listed<ModelChoice>>>,
    chat_col: gtk::Box,
    /// What the context shown was asked for, so it is asked once per change.
    context_asked: RefCell<Option<ContextKey>>,
    recent_folders: RefCell<Vec<Item>>,
    /// By session, so coming back to one shows what was last known.
    git: RefCell<HashMap<String, GitSummary>>,
    git_asked: RefCell<Option<(String, Instant)>>,
    pub status: StatusBar,
    pub whichkey: WhichKey,
    pub confirm: Confirm,
    pub help: Help,
    pub settings: Settings,
    pub files: Picker,
    watcher: RefCell<Option<ConfigWatcher>>,
}

/// Milliseconds on a clock that only goes forward, for the inbox numbers.
fn clock_ms() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn trace(msg: &str) {
    if std::env::var_os("PICODE_TRACE").is_some() {
        eprintln!("[picode] {msg}");
    }
}

impl App {
    pub fn start(application: &gtk::Application, paths: Paths) {
        theme::init();
        let config = Config::load(&paths);
        let themes = ThemeSet::load(&paths);
        let th = themes.resolve(&config.theme);
        theme::apply(&th);

        let (keymap, warnings) = Keymap::load(&paths);
        let keymap = Arc::new(keymap);
        crate::keys::use_keymap(keymap.clone());
        let (tx, rx) = async_channel::unbounded::<Msg>();

        let list = HostList::load(&paths);
        let mut hosts = vec![];
        for (idx, cfg) in list.hosts.iter().enumerate() {
            let client = Arc::new(Client::connect(cfg.clone(), &paths, Arc::new(Pump { idx, tx: tx.clone() })));
            hosts.push(HostEntry {
                client,
                name: cfg.name.clone(),
                group: cfg.group.clone(),
                kind: cfg.kind.clone(),
                conn: RefCell::new(ConnectionState::Connecting),
                platform: RefCell::new(None),
                host_name: RefCell::new(None),
                last_seen: Cell::new(None),
                waiting: RefCell::new(None),
            });
        }

        // Widgets.
        let window = gtk::ApplicationWindow::builder()
            .application(application)
            .title("picode")
            .default_width(1440)
            .default_height(900)
            .build();
        let panel = Panel::new();
        panel.set_theme(&th);
        let chat = ChatView::new();
        let chat_col = ui::vbox(0);
        chat_col.set_hexpand(true);
        chat_col.append(&chat.root);
        // The chat keeps its minimum: shrunk below it, GTK clips it from the left.
        chat_col.set_size_request(380, -1);
        let panel_split = Split::new(&chat_col, &panel.widget(), Side::End, PANEL_MIN_WIDTH);
        let newv = NewView::new();
        let right_stack = gtk::Stack::new();
        right_stack.set_hexpand(true);
        right_stack.add_named(&panel_split.paned, Some("chat"));
        right_stack.add_named(&newv.root, Some("new"));
        // As wide as the page on show needs, not the widest one.
        right_stack.set_hhomogeneous(false);
        let inbox = InboxView::new();
        let inbox_split = Split::new(&inbox.root, &right_stack, Side::Start, INBOX_MIN_WIDTH);
        let hosts_view = HostsView::new();
        let main_stack = gtk::Stack::new();
        main_stack.set_vexpand(true);
        main_stack.set_hhomogeneous(false);
        main_stack.add_named(&hosts_view.root, Some("hosts"));
        main_stack.add_named(&inbox_split.paned, Some("session"));

        let status = StatusBar::new();
        let whichkey = WhichKey::new();
        let confirm = Confirm::new();
        let help = Help::new();
        help.fill(&keymap);
        let settings = Settings::new(&paths.config().to_string_lossy());

        let pair = Pair::new();

        let body = ui::vbox(0);
        body.append(&main_stack);
        body.append(&status.root);
        let overlay = gtk::Overlay::new();
        overlay.set_child(Some(&body));
        overlay.add_overlay(&whichkey.root);
        overlay.add_overlay(&confirm.root);
        overlay.add_overlay(&help.root);
        overlay.add_overlay(&settings.root);
        overlay.add_overlay(&pair.root);
        let files = Picker::new();
        files.root.set_halign(gtk::Align::Center);
        files.root.set_valign(gtk::Align::Start);
        files.root.add_css_class("finder");
        files.root.set_size_request(FINDER_WIDTH, -1);
        overlay.add_overlay(&files.root);
        window.set_child(Some(&overlay));

        for pane in [inbox.root.upcast_ref::<gtk::Widget>(), chat_col.upcast_ref(), newv.root.upcast_ref(), &panel.widget()] {
            pane.add_css_class("pane");
        }

        let app = Rc::new(App {
            window,
            paths: paths.clone(),
            keystate: RefCell::new(KeyState::new(keymap.clone())),
            keymap,
            pending_keys: RefCell::new(None),
            which_gen: Cell::new(0),
            pressed_keycode: Cell::new(0),
            held_scroll: RefCell::default(),
            last_escape: Cell::new(None),
            numbers: RefCell::default(),
            numbers_wake: Cell::new(false),
            drafts: RefCell::new(Drafts::load(&paths)),
            drafts_changed: Cell::new(false),
            draft_session: RefCell::default(),
            leaving: Cell::new(false),
            themes: RefCell::new(themes),
            hosts,
            tx: tx.clone(),
            st: RefCell::new(State {
                view: View::Hosts,
                host: None,
                session: None,
                pending_create: None,
                dismissed: HashSet::new(),
                layout_ready: false,
                opened_at: None,
                trace_blocks: None,
                flash: None,
                layout_applying: false,
            }),
            model: RefCell::new(InboxModel::new()),
            main_stack,
            right_stack,
            hosts_view,
            pair,
            inbox,
            chat,
            newv,
            panel,
            panel_split,
            inbox_split,
            widths: RefCell::new(Widths::load(&paths)),
            folds: RefCell::new(Folds::load(&paths)),
            config: RefCell::new(config),
            queued_images: RefCell::default(),
            pi_commands: RefCell::default(),
            pi_models: RefCell::default(),
            chat_col,
            context_asked: RefCell::default(),
            recent_folders: RefCell::default(),
            git: RefCell::default(),
            git_asked: RefCell::default(),
            status,
            whichkey,
            confirm,
            help,
            settings,
            files,
            watcher: RefCell::new(None),
        });
        app.wire();
        app.wire_widths();
        app.apply_vim_mode();
        crate::keys::install(&app);

        // Event pump: one batch per wake-up, so a burst of stream events costs one resync.
        {
            let app = app.clone();
            glib::spawn_future_local(async move {
                while let Ok(first) = rx.recv().await {
                    let mut batch = vec![first];
                    while let Ok(m) = rx.try_recv() {
                        batch.push(m);
                    }
                    app.on_batch(batch);
                }
            });
        }
        {
            let tx = tx.clone();
            let paths = paths.clone();
            *app.watcher.borrow_mut() = Some(ConfigWatcher::spawn(paths, move |c| {
                let _ = tx.send_blocking(Msg::Config(c));
            }));
        }
        for w in warnings {
            log::warn!("keymap: {w}");
            app.flash(&format!("keymap: {w}"));
        }
        for w in list.warnings {
            log::warn!("hosts: {w}");
        }

        app.show_hosts();
        app.window.present();
        {
            let weak = Rc::downgrade(&app);
            glib::timeout_add_local(Duration::from_secs(1), move || {
                let Some(app) = weak.upgrade() else { return glib::ControlFlow::Break };
                if app.st.borrow().flash.is_some() {
                    app.update_status();
                }
                if app.drafts_changed.replace(false) {
                    app.save_drafts();
                    if app.view() == View::New {
                        app.refresh_inbox();
                    }
                }
                glib::ControlFlow::Continue
            });
        }
        {
            let weak = Rc::downgrade(&app);
            glib::timeout_add_local(PLAN_REFRESH, move || {
                let Some(app) = weak.upgrade() else { return glib::ControlFlow::Break };
                app.refresh_plan();
                glib::ControlFlow::Continue
            });
        }
        {
            let weak = Rc::downgrade(&app);
            glib::timeout_add_local(GIT_REFRESH, move || {
                let Some(app) = weak.upgrade() else { return glib::ControlFlow::Break };
                // Nobody looks and nothing works: not worth running git for.
                if app.window.is_active() || app.session_running() {
                    app.refresh_git();
                }
                glib::ControlFlow::Continue
            });
        }
        // Age text and "seen" times move on their own.
        {
            let weak = Rc::downgrade(&app);
            glib::timeout_add_local(Duration::from_secs(30), move || {
                let Some(app) = weak.upgrade() else { return glib::ControlFlow::Break };
                app.refresh_hosts();
                app.refresh_inbox();
                glib::ControlFlow::Continue
            });
        }
    }

    fn weak(self: &Rc<Self>) -> Weak<App> {
        Rc::downgrade(self)
    }

    fn wire(self: &Rc<Self>) {
        let w = self.weak();
        self.hosts_view.connect_activate({
            let w = w.clone();
            move |i| {
                if let Some(a) = w.upgrade() {
                    a.open_host(i);
                }
            }
        });
        self.inbox.connect_resolve({
            let w = w.clone();
            move |id| {
                if let Some(c) = w.upgrade().and_then(|a| a.cur_client()) {
                    c.resolve(&id);
                }
            }
        });
        self.inbox.connect_fold({
            let w = w.clone();
            move |group| {
                if let Some(a) = w.upgrade() {
                    a.toggle_group(group);
                }
            }
        });
        self.inbox.connect_click({
            let w = w.clone();
            move |id| {
                if let Some(a) = w.upgrade() {
                    a.inbox.set_cursor(&id);
                    a.open_session(&id);
                }
            }
        });
        self.inbox.connect_draft({
            let w = w.clone();
            move |id| {
                if let Some(a) = w.upgrade() {
                    a.open_draft(&id);
                }
            }
        });
        for (composer, pane) in [(&self.chat.composer, Pane::Composer), (&self.newv.composer, Pane::NewComposer)] {
            composer.connect_changed({
                let w = w.clone();
                move || {
                    if let Some(a) = w.upgrade() {
                        a.drafts_changed.set(true);
                    }
                }
            });
            composer.completions.connect_search({
                let w = w.clone();
                move |trigger| {
                    if let Some(a) = w.upgrade() {
                        a.complete(pane, trigger);
                    }
                }
            });
            let w = w.clone();
            composer.connect_vim_status(move || {
                if let Some(a) = w.upgrade() {
                    a.update_status();
                }
            });
        }
        self.chat.composer.connect_send({
            let w = w.clone();
            move |draft, key| {
                if let Some(a) = w.upgrade() {
                    a.send_prompt(draft, key);
                }
            }
        });
        self.chat.transcript.images.connect_fetch({
            let w = w.clone();
            move |name| {
                if let Some(a) = w.upgrade() {
                    a.fetch_image(name);
                }
            }
        });
        self.chat.ask.connect_answer({
            let w = w.clone();
            move |req, resp| {
                if let Some(a) = w.upgrade() {
                    a.answer_ask(req, resp);
                }
            }
        });
        self.newv.composer.connect_send({
            let w = w.clone();
            move |draft, _| {
                if let Some(a) = w.upgrade() {
                    a.start_session(draft);
                }
            }
        });
        self.files.connect_query({
            let w = w.clone();
            move |query| {
                if let Some(a) = w.upgrade() {
                    a.search_files(query);
                }
            }
        });
        self.window.connect_close_request({
            let w = w.clone();
            move |window| {
                let Some(a) = w.upgrade() else { return glib::Propagation::Proceed };
                a.save_drafts();
                let unsaved = a.panel.unsaved_files();
                if unsaved == 0 || a.leaving.get() {
                    return glib::Propagation::Proceed;
                }
                let files = if unsaved == 1 { "a file".to_string() } else { format!("{unsaved} files") };
                let (window, w) = (window.clone(), w.clone());
                a.confirm.ask(&format!("Quit with unsaved changes in {files}?"), Box::new(move |yes| {
                    if let Some(a) = w.upgrade().filter(|_| yes) {
                        a.leaving.set(true);
                        window.close();
                    }
                }));
                glib::Propagation::Stop
            }
        });
        // Panel: confirm dialogs, layout persistence.
        self.panel.set_confirm({
            let w = w.clone();
            move |msg, cb| {
                if let Some(a) = w.upgrade() {
                    a.confirm.ask(msg, cb);
                } else {
                    cb(false);
                }
            }
        });
        self.panel.connect_focus_lost({
            let w = w.clone();
            move || {
                if let Some(a) = w.upgrade() {
                    // The chat may have been hidden behind a maximized panel.
                    a.apply_maximized();
                    a.focus_pane(Pane::Chat);
                }
            }
        });
        self.panel.connect_layout_changed({
            let w = w.clone();
            move |layout| {
                if let Some(a) = w.upgrade() {
                    a.layout_changed(layout);
                }
            }
        });
        self.wire_clicks();
        // Pane focus by click.
        for (root, target) in [
            (self.inbox.root.clone().upcast::<gtk::Widget>(), self.inbox.focus.clone().upcast::<gtk::Widget>()),
            (self.chat.focus.clone().upcast(), self.chat.focus.clone().upcast()),
        ] {
            let g = gtk::GestureClick::new();
            g.set_propagation_phase(gtk::PropagationPhase::Capture);
            let w = w.clone();
            g.connect_pressed(move |_, _, _, _| {
                target.grab_focus();
                if let Some(a) = w.upgrade() {
                    a.update_status();
                }
            });
            root.add_controller(g);
        }
        self.window.connect_focus_widget_notify({
            let w = w.clone();
            move |_| {
                if let Some(a) = w.upgrade() {
                    a.update_status();
                }
            }
        });
        self.window.connect_is_active_notify({
            let w = w.clone();
            move |_| {
                if let Some(a) = w.upgrade() {
                    a.report_activity();
                    if a.window.is_active() {
                        crate::urgent::clear(&a.window);
                        a.refresh_git();
                    }
                }
            }
        });
    }

    // ----- small accessors -----

    pub fn cur_client(&self) -> Option<Arc<Client>> {
        let h = self.st.borrow().host?;
        Some(self.hosts[h].client.clone())
    }

    pub fn cur_session(&self) -> Option<String> {
        self.st.borrow().session.clone()
    }

    pub fn view(&self) -> View {
        self.st.borrow().view
    }

    pub fn flash(&self, msg: &str) {
        self.st.borrow_mut().flash = Some((msg.to_string(), Instant::now()));
        self.update_status();
    }

    pub fn open_tool_in_panel(&self) {
        let (Some(client), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        let Some(item) = self.chat.transcript.last_in_view_as(tool_as_panel_item) else {
            return self.flash("No tool call to open in view");
        };
        let tx = self.tx.clone();
        client.show_in_panel(&session, item, move |shown| {
            if let Err(e) = shown {
                let _ = tx.send_blocking(Msg::Flash(e));
            }
        });
    }

    // ----- file finder -----

    pub fn open_file_finder(self: &Rc<Self>) {
        let (Some(client), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        let tx = self.tx.clone();
        self.files.open("File", Vec::new(), move |file| {
            let tx = tx.clone();
            client.show_in_panel(&session, json!({ "kind": "file", "path": file.value }), move |shown| {
                let _ = tx.send_blocking(shown.map_or_else(Msg::Flash, Msg::FileOpened));
            });
        });
        self.search_files(String::new());
    }

    fn search_files(&self, query: String) {
        let (Some(client), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        let route = format!("/files?session={}&limit=100&q={}", urlencode(&session), urlencode(&query));
        let tx = self.tx.clone();
        client.http("GET", &route, None, Box::new(move |reply| {
            let _ = tx.send_blocking(Msg::Found { query, files: files_in(reply) });
        }));
    }

    fn show_found(&self, query: &str, files: Vec<String>) {
        // An answer to what was typed a moment ago.
        if !self.files.is_open() || self.files.entry.text() != query {
            return;
        }
        let items = files.into_iter().filter(|f| !f.ends_with('/'));
        self.files.set_items(items.map(|f| Item { label: f.clone(), detail: String::new(), value: f }).collect());
    }

    pub fn close_file_finder(&self) {
        self.files.close();
        self.focus_pane(Pane::Panel);
    }

    // ----- hosts -----

    pub fn refresh_hosts(&self) {
        let mut rows = vec![];
        for (i, h) in self.hosts.iter().enumerate() {
            let conn = h.conn.borrow().clone();
            let (online, note) = match &conn {
                ConnectionState::Connected => (true, None),
                ConnectionState::Unsupported { reason } => (false, Some(reason.clone())),
                _ => (false, None),
            };
            let counts = if online { h.client.inbox().counts() } else { Default::default() };
            let platform = h.platform.borrow().clone().map(|p| pretty_platform(&p));
            let transport = match &h.kind {
                HostKind::Local { .. } => "unix socket",
                HostKind::Direct { .. } => "direct",
                HostKind::Relay { .. } => "relay",
            };
            let mut parts: Vec<String> = vec![];
            if matches!(h.kind, HostKind::Local { .. }) {
                parts.push("This machine".into());
            }
            if let Some(p) = platform {
                parts.push(p);
            }
            parts.push(transport.into());
            if !online && note.is_none() {
                parts.push("offline".into());
            }
            let seen = match (&conn, h.last_seen.get()) {
                (ConnectionState::Connected, _) => "now".to_string(),
                (_, Some(t)) => format!(
                    "seen {} ago",
                    ui::ago(SystemTime::now().duration_since(t).map(|d| d.as_secs_f64()).unwrap_or(0.0))
                ),
                (ConnectionState::Connecting, None) => "connecting".into(),
                _ => String::new(),
            };
            rows.push(HostRowData {
                index: i,
                name: h.name.clone(),
                group: h.group.clone(),
                where_text: parts.join(" \u{b7} "),
                online,
                need: counts.needs_you,
                running: counts.running,
                seen,
                note,
            });
        }
        self.hosts_view.set(rows);
        self.update_host();
        self.update_status();
    }

    pub fn show_hosts(self: &Rc<Self>) {
        self.leave_session_view();
        self.st.borrow_mut().view = View::Hosts;
        self.main_stack.set_visible_child_name("hosts");
        self.refresh_hosts();
        if let Some(h) = self.st.borrow().host {
            self.hosts_view.select_host(h);
        }
        self.hosts_view.root.grab_focus();
        self.report_activity();
        self.update_host();
        self.update_status();
    }

    pub fn open_host(self: &Rc<Self>, idx: usize) {
        let Some(h) = self.hosts.get(idx) else { return };
        if let ConnectionState::Unsupported { reason } = &*h.conn.borrow() {
            self.flash(&reason.clone());
            return;
        }
        if self.st.borrow().host != Some(idx) {
            self.leave_session_view();
            // The plan already shows the first machine's.
            let same_plan = self.plan_host() == idx;
            self.st.borrow_mut().host = Some(idx);
            if !same_plan {
                usage::show_plan(&self.status.plan, None);
                self.refresh_plan();
            }
            self.inbox.clear();
            *self.model.borrow_mut() = InboxModel::new();
        }
        {
            let mut s = self.st.borrow_mut();
            s.view = View::Session;
        }
        self.main_stack.set_visible_child_name("session");
        self.refresh_inbox();
        if self.st.borrow().session.is_none() {
            self.chat.show_session(false);
        }
        self.right_stack.set_visible_child_name("chat");
        self.inbox.focus.grab_focus();
        self.report_activity();
        self.update_host();
        self.update_status();
    }

    fn leave_session_view(&self) {
        self.put_new_draft_away();
        let (host, session) = {
            let mut s = self.st.borrow_mut();
            (s.host, s.session.take())
        };
        if let (Some(h), Some(id)) = (host, session) {
            self.hosts[h].client.close_session(&id);
            self.show_draft_of(None);
            self.panel.set_session(None, None);
            self.chat.transcript.reset();
            self.chat.ask.set_request(None);
            self.chat.show_session(false);
            self.inbox.set_opened(None);
        }
        if let Some(h) = host {
            self.hosts[h].client.set_activity(false, vec![]);
        }
    }

    pub fn report_activity(&self) {
        let Some(c) = self.cur_client() else { return };
        let ids: Vec<String> = if self.view() == View::Session { self.cur_session().into_iter().collect() } else { vec![] };
        c.set_activity(self.window.is_active(), ids);
    }

    // ----- inbox -----

    pub fn refresh_inbox(&self) {
        let Some(c) = self.cur_client() else { return };
        let mut m = c.inbox();
        m.set_folded(&self.folds.borrow().groups);
        self.renumber(&m);
        self.inbox.set_drafts(self.draft_rows());
        self.inbox.set_model(&m, &self.numbers.borrow());
        *self.model.borrow_mut() = m;
        self.update_header();
        self.update_host();
        self.update_status();
    }

    /// Numbers for the rows on display; one that cools down comes back with a refresh.
    fn renumber(&self, m: &InboxModel) {
        let shown: Vec<&str> = m.rows().iter().map(|r| r.id.as_str()).collect();
        let now = clock_ms();
        self.numbers.borrow_mut().update(&shown, now);
        let wait = self.numbers.borrow().next_ready_in(now);
        if let (Some(ms), false) = (wait, self.numbers_wake.get()) {
            self.numbers_wake.set(true);
            let tx = self.tx.clone();
            glib::timeout_add_local_once(Duration::from_millis(ms + 20), move || {
                let _ = tx.send_blocking(Msg::Renumber);
            });
        }
    }

    pub fn toggle_group(&self, group: InboxState) {
        self.folds.borrow_mut().toggle(group);
        self.folds.borrow().save(&self.paths);
        self.refresh_inbox();
    }

    /// The session with this number on its inbox row.
    pub fn pick_session(self: &Rc<Self>, n: u8, pane: Pane) {
        let id = self.numbers.borrow().session(n).map(str::to_string);
        match id {
            Some(id) => self.go_to_session(&id, pane),
            None => self.flash(&format!("No session has number {n}")),
        }
    }

    pub fn step_session(self: &Rc<Self>, forward: bool, pane: Pane) {
        let cur = self.cur_session();
        let next = {
            let m = self.model.borrow();
            match &cur {
                Some(id) => if forward { m.next(id) } else { m.prev(id) }.map(|r| r.id.clone()),
                None => m.rows().first().map(|r| r.id.clone()),
            }
        };
        if let Some(id) = next {
            self.go_to_session(&id, pane);
        }
    }

    /// Opens a session from the keyboard, keeping the side the keys were on.
    fn go_to_session(self: &Rc<Self>, id: &str, pane: Pane) {
        self.inbox.set_cursor(id);
        self.open_session(id);
        match pane {
            Pane::Panel => self.panel.rest_focus(),
            // What is typed stays behind, with its session.
            _ => self.focus_pane(Pane::Chat),
        }
    }

    pub fn needs_you_jump(self: &Rc<Self>, forward: bool, pane: Pane) {
        let cur = self.cur_session();
        let id = {
            let m = self.model.borrow();
            if forward { m.next_needs_you(cur.as_deref()) } else { m.prev_needs_you(cur.as_deref()) }
                .map(|r| r.id.clone())
        };
        if let Some(id) = id {
            self.go_to_session(&id, pane);
        }
    }

    // ----- sessions -----

    pub fn open_session(self: &Rc<Self>, id: &str) {
        let Some(client) = self.cur_client() else { return };
        let t0 = Instant::now();
        let (prev, was_new) = {
            let s = self.st.borrow();
            (s.session.clone(), s.view == View::New)
        };
        if prev.as_deref() == Some(id) && !was_new {
            self.focus_pane(Pane::Chat);
            return;
        }
        if let Some(p) = prev {
            client.close_session(&p);
        }
        self.put_new_draft_away();
        {
            let mut s = self.st.borrow_mut();
            s.session = Some(id.to_string());
            s.view = View::Session;
            s.layout_ready = false;
            s.opened_at = Some(t0);
            s.trace_blocks = Some(t0);
            s.pending_create = None;
        }
        self.show_draft_of(Some(id));
        client.open_session(id);
        client.set_activity(self.window.is_active(), vec![id.to_string()]);
        self.right_stack.set_visible_child_name("chat");
        self.chat.transcript.reset();
        self.chat.show_session(true);
        self.chat.transcript.sync(&client.blocks(id));
        self.chat.transcript.jump_to_bottom();
        self.inbox.set_opened(Some(id));
        self.refresh_inbox();
        self.refresh_composer_pills();
        self.refresh_ask();
        let cwd = self.session_cwd(id);
        let local = matches!(self.hosts[self.st.borrow().host.unwrap_or(0)].kind, HostKind::Local { .. });
        self.panel.set_session(
            Some(PanelCtx { client: client.clone(), session_id: id.to_string(), cwd, local }),
            None,
        );
        self.refresh_context();
        self.refresh_git();
        self.measure_open(id, t0);
        self.apply_maximized();
        self.update_status();
    }

    fn measure_open(&self, id: &str, t0: Instant) {
        if std::env::var_os("PICODE_TRACE").is_none() {
            return;
        }
        trace(&format!("open {id}: {} blocks synced in {:.1} ms", self.chat.transcript.len(), t0.elapsed().as_secs_f64() * 1000.0));
        let Some(surface) = self.window.surface() else { return };
        let fc = surface.frame_clock();
        let n = Rc::new(Cell::new(0));
        let hid: Rc<RefCell<Option<glib::SignalHandlerId>>> = Rc::default();
        let (fc2, hid2) = (fc.clone(), hid.clone());
        let id = id.to_string();
        let h = fc.connect_after_paint(move |_| {
            n.set(n.get() + 1);
            trace(&format!("open {id}: paint {} at {:.1} ms", n.get(), t0.elapsed().as_secs_f64() * 1000.0));
            if n.get() >= 4 {
                if let Some(h) = hid2.borrow_mut().take() {
                    fc2.disconnect(h);
                }
            }
        });
        *hid.borrow_mut() = Some(h);
    }

    fn session_cwd(&self, id: &str) -> String {
        if let Some(r) = self.model.borrow().get(id) {
            return r.cwd.clone();
        }
        self.cur_client()
            .and_then(|c| c.session_info(id))
            .map(|i| i.cwd)
            .unwrap_or_default()
    }

    fn show_draft_of(&self, session: Option<&str>) {
        let before = self.draft_session.replace(session.map(str::to_string));
        if before.as_deref() == session {
            return;
        }
        let drafts = &mut self.drafts.borrow_mut().sessions;
        let next = session.and_then(|id| drafts.remove(id)).unwrap_or_default();
        let left = self.chat.composer.swap(next);
        if let Some(id) = before.filter(|_| !left.is_empty()) {
            drafts.insert(id, left);
        }
    }

    pub fn close_session(self: &Rc<Self>) {
        let (host, session) = {
            let mut s = self.st.borrow_mut();
            (s.host, s.session.take())
        };
        if let (Some(h), Some(id)) = (host, session) {
            self.hosts[h].client.close_session(&id);
            self.hosts[h].client.set_activity(self.window.is_active(), vec![]);
        }
        self.show_draft_of(None);
        self.panel.set_session(None, None);
        self.chat.transcript.reset();
        self.chat.ask.set_request(None);
        self.chat.show_session(false);
        self.inbox.set_opened(None);
        self.focus_pane(Pane::Chat);
        self.update_status();
    }

    pub fn update_header(&self) {
        let Some(id) = self.cur_session() else { return };
        let m = self.model.borrow();
        match m.get(&id) {
            Some(r) => {
                let mut sub = ui::project_name(&r.cwd);
                if let Some(b) = &r.branch {
                    sub.push_str(&format!(" \u{b7} {b}"));
                }
                sub.push_str(&format!(" \u{b7} {} \u{b7} updated {} ago", mode_name(&r.mode), ui::age(r.updated_at)));
                self.chat.set_header(&r.title, &sub);
            }
            None => self.chat.set_header("Starting\u{2026}", ""),
        }
    }

    pub fn refresh_composer_pills(&self) {
        let Some(id) = self.cur_session() else { return };
        let m = self.model.borrow();
        let model = self.cur_client().and_then(|c| c.session_info(&id)).and_then(|i| i.model);
        let (cwd, branch, mode) = match m.get(&id) {
            Some(r) => (r.cwd.clone(), r.branch.clone(), Some(mode_name(&r.mode))),
            None => (String::new(), None, None),
        };
        // The locked ones last: they come and go, and the others stay put.
        let mut pills = vec![];
        // git's own answer is the fresher one, once it is there.
        let git = self.git.borrow().get(&id).cloned();
        if let Some(b) = git.as_ref().and_then(|g| g.place().map(String::from)).or(branch) {
            pills.push(PillSpec { kind: PillKind::Branch, text: b, locked: false, note: git.map(|g| g.note()) });
        }
        pills.push(PillSpec { kind: PillKind::Model, text: model.unwrap_or_else(|| "default model".into()), locked: false, note: None });
        let path = PillNote { tooltip: ui::tilde(&cwd), ..Default::default() };
        pills.push(PillSpec { kind: PillKind::Folder, text: ui::project_name(&cwd), locked: true, note: Some(path) });
        if let Some(mo) = mode {
            pills.push(PillSpec { kind: PillKind::Mode, text: mo.into(), locked: true, note: None });
        }
        self.chat.composer.set_pills(&pills);
    }

    /// Asks again what git has pending in the open session's folder.
    pub fn refresh_git(&self) {
        let (Some(c), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        let waiting = |(asked, at): &(String, Instant)| *asked == session && at.elapsed() < GIT_PATIENCE;
        if self.git_asked.borrow().as_ref().is_some_and(waiting) {
            return;
        }
        *self.git_asked.borrow_mut() = Some((session.clone(), Instant::now()));
        let tx = self.tx.clone();
        let path = format!("/git/status?session={}", urlencode(&session));
        c.http("GET", &path, None, Box::new(move |r| {
            let _ = tx.send_blocking(Msg::Git { session, summary: GitSummary::parse(r) });
        }));
    }

    fn git_answered(&self, session: String, summary: Result<Option<GitSummary>, String>) {
        self.git_asked.borrow_mut().take_if(|(asked, _)| *asked == session);
        match summary {
            Ok(Some(git)) => self.git.borrow_mut().insert(session, git),
            Ok(None) => self.git.borrow_mut().remove(&session),
            // Says nothing about the folder, so what was known stays.
            Err(_) => None,
        };
        self.refresh_composer_pills();
    }

    pub fn sync_blocks(&self) {
        let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) else { return };
        self.chat.transcript.sync(&c.blocks(&id));
        if self.chat.transcript.len() > 0 {
            let t0 = self.st.borrow_mut().trace_blocks.take();
            if let Some(t0) = t0 {
                self.measure_open(&id, t0);
            }
        }
    }

    pub fn send_prompt(self: &Rc<Self>, draft: Draft, key: SendKey) {
        if self.run_command_line(&draft.text) {
            return self.chat.composer.clear();
        }
        let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) else { return };
        let enter = self.config.borrow().enter_while_running;
        if self.session_running() && !draft.images.is_empty() {
            let waiting = c.waiting_prompts(&id);
            let mut kept = self.queued_images.borrow_mut();
            kept.retain(|(s, text, _)| *s != id || waiting.iter().any(|w| w.text == *text));
            kept.push((id.clone(), draft.text.clone(), draft.images.clone()));
        }
        c.prompt(&id, &draft.text, draft.images, if key == SendKey::Enter { enter } else { enter.other() });
        self.chat.composer.clear();
        self.chat.transcript.jump_to_bottom();
    }

    /// Every waiting prompt goes back to the composer as one, as in pi's TUI.
    pub fn edit_waiting(&self) {
        let (Some(c), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        if c.waiting_prompts(&session).is_empty() {
            return self.flash("No prompts are waiting");
        }
        let tx = self.tx.clone();
        c.recall_prompts(&session.clone(), move |r| {
            let _ = tx.send_blocking(match r {
                Ok(prompts) => Msg::Recalled { session, prompts },
                Err(e) => Msg::Flash(format!("Could not take the prompts back: {e}")),
            });
        });
    }

    fn put_back(&self, session: &str, prompts: Vec<(String, Vec<PromptImage>)>) {
        let mut draft = Draft { text: String::new(), images: Vec::new() };
        let mut texts = Vec::new();
        let mut kept = self.queued_images.borrow_mut();
        for (text, images) in prompts {
            let had_images = !images.is_empty();
            draft.images.extend(images);
            // pi gives back text alone, so the images are the ones sent with it.
            if let Some(at) = kept.iter().position(|(s, t, _)| s == session && *t == text) {
                let sent = kept.remove(at).2;
                if !had_images {
                    draft.images.extend(sent);
                }
            }
            if !text.is_empty() {
                texts.push(text);
            }
        }
        kept.retain(|(s, ..)| s != session);
        drop(kept);
        draft.text = texts.join("\n\n");
        if self.cur_session().as_deref() != Some(session) {
            let drafts = &mut self.drafts.borrow_mut().sessions;
            let typed = drafts.remove(session).unwrap_or_default();
            drafts.insert(session.to_string(), draft.followed_by(typed));
            self.drafts_changed.set(true);
            return;
        }
        self.chat.composer.prepend(draft);
        self.focus_pane(Pane::Composer);
    }

    pub fn session_running(&self) -> bool {
        let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) else { return false };
        c.session_info(&id).is_some_and(|i| i.running)
            || self.model.borrow().get(&id).is_some_and(|r| r.state == picode_protocol::InboxState::Running)
    }

    pub fn abort_run(self: &Rc<Self>) {
        if !self.session_running() {
            return;
        }
        let w = self.weak();
        self.confirm.ask(
            "Abort the running turn?",
            Box::new(move |yes| {
                if let (true, Some(a)) = (yes, w.upgrade()) {
                    if let (Some(c), Some(id)) = (a.cur_client(), a.cur_session()) {
                        c.abort(&id);
                    }
                }
            }),
        );
    }

    pub fn resolve_target(&self) -> Option<String> {
        self.cur_session()
    }

    // ----- ask -----

    /// The agent itself is busy: not waiting on an answer, and not a stale
    /// state from before the connection dropped.
    fn agent_working(&self) -> bool {
        let connected = self
            .st
            .borrow()
            .host
            .and_then(|i| self.hosts.get(i))
            .is_some_and(|h| *h.conn.borrow() == ConnectionState::Connected);
        let waiting = match (self.cur_client(), self.cur_session()) {
            (Some(c), Some(id)) => !c.pending_ui(&id).is_empty(),
            _ => false,
        };
        connected && !waiting && self.session_running()
    }

    pub fn refresh_ask(&self) {
        let req = match (self.cur_client(), self.cur_session()) {
            (Some(c), Some(id)) => {
                let st = self.st.borrow();
                c.pending_ui(&id).into_iter().find(|r| !st.dismissed.contains(&r.request_id))
            }
            _ => None,
        };
        self.chat.ask.set_request(req);
    }

    pub fn ask_active(&self) -> bool {
        self.view() == View::Session && self.cur_session().is_some() && self.chat.ask.request().is_some()
    }

    fn answer_ask(self: &Rc<Self>, req: UiRequest, resp: UiResponse) {
        if let Some(c) = self.cur_client() {
            c.respond_ui(&req.session_id, &req.request_id, resp);
        }
        self.st.borrow_mut().dismissed.insert(req.request_id);
        self.refresh_ask();
        if self.pane() == Pane::AskInput {
            self.focus_pane(Pane::Chat);
        }
        self.update_status();
    }

    pub fn ask_later(&self) {
        if let Some(r) = self.chat.ask.request() {
            self.st.borrow_mut().dismissed.insert(r.request_id);
            self.refresh_ask();
        }
    }

    // ----- new session -----

    /// In the folder of the session one comes from: the one in use, or the one
    /// the inbox cursor is on.
    pub fn open_new(self: &Rc<Self>) {
        let folder = if self.view() == View::New {
            Some(self.newv.st.borrow().folder.clone())
        } else {
            self.resolve_target().and_then(|id| self.model.borrow().get(&id).map(|r| r.cwd.clone()))
        };
        if self.view() == View::Hosts {
            match self.hosts_view.cursor_host() {
                Some(h) => self.open_host(h),
                None => return,
            }
            if self.view() == View::Hosts {
                return;
            }
        }
        if self.st.borrow().host.is_none() {
            return;
        }
        let folder = folder.unwrap_or_else(|| self.default_folder());
        self.put_new_draft_away();
        self.show_new(NewState::in_folder(folder), Draft::default());
    }

    fn show_new(&self, state: NewState, draft: Draft) {
        let (id, folder) = (state.id.clone(), state.folder.clone());
        *self.newv.st.borrow_mut() = state;
        self.newv.composer.swap(draft);
        self.newv.refresh();
        self.st.borrow_mut().view = View::New;
        self.right_stack.set_visible_child_name("new");
        self.refresh_inbox();
        self.inbox.set_opened_draft(&id);
        self.fetch_branches(&folder);
        self.focus_pane(Pane::NewComposer);
        self.update_status();
    }

    /// The new session being written, while one is.
    fn new_draft(&self) -> Option<NewDraft> {
        let host = self.st.borrow().host.filter(|_| self.view() == View::New)?;
        let s = self.newv.st.borrow();
        Some(NewDraft {
            id: s.id.clone(),
            host: self.hosts[host].name.clone(),
            folder: s.folder.clone(),
            branch: s.branch.clone(),
            mode: s.mode.clone(),
            draft: self.newv.composer.draft(),
        })
    }

    /// Keeps the new session being written for later, if anything was. Call
    /// before the view changes.
    fn put_new_draft_away(&self) {
        let Some(draft) = self.new_draft() else { return };
        self.newv.picker.close();
        self.newv.composer.clear();
        if !draft.draft.is_empty() {
            self.drafts.borrow_mut().new.insert(0, draft);
        }
        self.drafts_changed.set(true);
    }

    pub fn open_draft(&self, id: &str) {
        if self.view() == View::New && self.newv.st.borrow().id == id {
            return self.focus_pane(Pane::NewComposer);
        }
        self.put_new_draft_away();
        let found = {
            let new = &mut self.drafts.borrow_mut().new;
            new.iter().position(|d| d.id == id).map(|at| new.remove(at))
        };
        let Some(d) = found else { return };
        let state = NewState { id: d.id, branch: d.branch, mode: d.mode, ..NewState::in_folder(d.folder) };
        self.show_new(state, d.draft);
    }

    pub fn ask_to_discard_draft(self: &Rc<Self>, id: &str) {
        let is_blank = self.new_draft().is_some_and(|d| d.id == id && d.draft.is_empty());
        let (w, id) = (self.weak(), id.to_string());
        let discard = move || {
            let Some(a) = w.upgrade() else { return };
            if a.view() == View::New && a.newv.st.borrow().id == id {
                a.newv.composer.clear();
                a.leave_new();
            } else {
                a.drafts.borrow_mut().new.retain(|d| d.id != id);
                a.drafts_changed.set(true);
                a.refresh_inbox();
            }
        };
        if is_blank {
            return discard();
        }
        self.confirm.ask("Discard this draft?", Box::new(move |yes| if yes { discard() }));
    }

    fn draft_rows(&self) -> Vec<DraftRow> {
        let open = self.new_draft();
        let host = self.st.borrow().host.map(|h| self.hosts[h].name.clone());
        let drafts = self.drafts.borrow();
        let here = drafts.new.iter().filter(|d| Some(&d.host) == host.as_ref());
        let row = |d: &NewDraft| {
            let first = d.draft.text.lines().map(str::trim).find(|l| !l.is_empty());
            DraftRow { id: d.id.clone(), title: first.unwrap_or("New session").to_string(), sub: ui::project_name(&d.folder) }
        };
        open.iter().chain(here).map(row).collect()
    }

    /// Everything typed and not sent, on disk.
    fn save_drafts(&self) {
        let mut all = self.drafts.borrow().clone();
        let typed = self.chat.composer.draft();
        if let Some(id) = self.draft_session.borrow().clone().filter(|_| !typed.is_empty()) {
            all.sessions.insert(id, typed);
        }
        if let Some(d) = self.new_draft().filter(|d| !d.draft.is_empty()) {
            all.new.insert(0, d);
        }
        all.save(&self.paths);
    }

    fn default_folder(&self) -> String {
        let m = self.model.borrow();
        if let Some(r) = m.sessions().into_iter().max_by(|a, b| a.updated_at.total_cmp(&b.updated_at)) {
            return r.cwd.clone();
        }
        std::env::var("HOME").unwrap_or_else(|_| "/".into())
    }

    fn composer(&self, pane: Pane) -> &Composer {
        if pane == Pane::NewComposer { &self.newv.composer } else { &self.chat.composer }
    }

    fn search_again(&self) {
        for pane in [Pane::Composer, Pane::NewComposer] {
            self.composer(pane).completions.search();
        }
    }

    fn complete(&self, pane: Pane, trigger: Trigger) {
        let choices = match &trigger {
            Trigger::File(query) => return self.find_files(pane, query.clone(), trigger),
            Trigger::Command(query) => {
                self.refresh_pi_commands(pane);
                let listed = self.pi_commands.borrow();
                let session = self.cur_session().filter(|_| pane == Pane::Composer);
                // A new session has no pi to ask yet, but global commands are the same everywhere.
                let known: Vec<SlashCommand> = listed
                    .iter()
                    .flat_map(|l| l.items.iter().map(|c| (l.session.as_str(), c)))
                    .filter(|(from, c)| session.as_deref() == Some(*from) || !c.project_only)
                    .map(|(_, c)| c.clone())
                    .collect();
                commands::command_choices(query, &known)
            }
            Trigger::Argument { command, typed } if command == "model" && pane == Pane::Composer => {
                self.refresh_pi_models();
                let listed = self.pi_models.borrow();
                let models = listed.as_ref().filter(|l| Some(&l.session) == self.cur_session().as_ref());
                commands::model_choices(typed, models.map_or(&[], |l| &l.items))
            }
            Trigger::Argument { command, typed } if command == "thinking" && pane == Pane::Composer => {
                let info = self.cur_client().zip(self.cur_session()).and_then(|(c, id)| c.session_info(&id));
                commands::level_choices(typed, &info.map(|i| i.thinking_levels).unwrap_or_default())
            }
            Trigger::Argument { .. } => Vec::new(),
        };
        self.composer(pane).completions.set_choices(&trigger, choices);
    }

    /// Extensions and prompts come and go, so an old list is asked for again.
    fn refresh_pi_commands(&self, pane: Pane) {
        let (Some(c), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        if pane != Pane::Composer || self.pi_commands.borrow().as_ref().is_some_and(|l| l.is_fresh(&session)) {
            return;
        }
        // Counts as asked, so typing on doesn't ask once per key.
        let known = self.pi_commands.borrow_mut().take().filter(|l| l.session == session);
        *self.pi_commands.borrow_mut() = Some(Listed::now(session.clone(), known.map(|l| l.items).unwrap_or_default()));
        let tx = self.tx.clone();
        c.slash_commands(&session.clone(), move |r| {
            let _ = tx.send_blocking(match r {
                Ok(commands) => Msg::Commands { session, commands },
                Err(e) => Msg::Flash(format!("Slash commands: {e}")),
            });
        });
    }

    fn refresh_pi_models(&self) {
        let (Some(c), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        if self.pi_models.borrow().as_ref().is_some_and(|l| l.is_fresh(&session)) {
            return;
        }
        let known = self.pi_models.borrow_mut().take().filter(|l| l.session == session);
        *self.pi_models.borrow_mut() = Some(Listed::now(session.clone(), known.map(|l| l.items).unwrap_or_default()));
        let tx = self.tx.clone();
        c.models(&session.clone(), move |r| {
            let _ = tx.send_blocking(match r {
                Ok(models) => Msg::Models { session, models },
                Err(e) => Msg::Flash(format!("Models: {e}")),
            });
        });
    }

    /// True when the text was a command for picode, not a prompt for pi.
    fn run_command_line(self: &Rc<Self>, text: &str) -> bool {
        match commands::parse(text) {
            Line::Prompt => return false,
            Line::TuiOnly(name) => self.flash(&format!("/{name} only works in pi's own TUI")),
            Line::Native(command, argument) => self.run_native(command, argument),
        }
        true
    }

    fn run_native(self: &Rc<Self>, command: Native, argument: &str) {
        match command {
            Native::New => return self.open_new(),
            Native::Resume => return self.focus_pane(Pane::Chat),
            Native::Hotkeys => return self.help.toggle(),
            Native::Settings => return self.show_settings(),
            Native::Quit => return self.window.close(),
            _ => {}
        }
        let session = self.cur_session().filter(|_| self.view() == View::Session);
        let (Some(c), Some(id)) = (self.cur_client(), session) else {
            return self.flash("That needs an open session");
        };
        let missing = match command {
            Native::Name => "a name",
            Native::Model => "a model",
            Native::Thinking => "a level",
            _ => "",
        };
        if argument.is_empty() && !missing.is_empty() {
            return self.flash(&format!("Add {missing} after the command"));
        }
        let (kind, mut fields, done) = match command {
            Native::Copy => return self.copy_last_answer(),
            Native::Compact if argument.is_empty() => ("compact", json!({}), "Compacting"),
            Native::Compact => ("compact", json!({ "customInstructions": argument }), "Compacting"),
            Native::Export if argument.is_empty() => ("export_session", json!({}), "Exported"),
            Native::Export => ("export_session", json!({ "outputPath": argument }), "Exported"),
            Native::Reload => ("reload_session", json!({}), "Reloaded"),
            Native::Name => ("set_session_name", json!({ "name": argument }), "Renamed"),
            Native::Thinking => ("set_thinking_level", json!({ "level": argument }), "Thinking level set"),
            Native::Model => {
                let Some((provider, model)) = argument.split_once('/') else {
                    return self.flash("Name the model as provider/model");
                };
                ("set_model", json!({ "provider": provider, "modelId": model }), "Model set")
            }
            Native::New | Native::Resume | Native::Hotkeys | Native::Settings | Native::Quit => return,
        };
        fields["sessionId"] = json!(id);
        if command == Native::Reload {
            *self.pi_commands.borrow_mut() = None;
        }
        let tx = self.tx.clone();
        c.request(kind, fields, move |r| {
            let _ = tx.send_blocking(Msg::Flash(match r {
                Ok(v) => match v["path"].as_str() {
                    Some(path) => format!("{done} to {path}"),
                    None => done.into(),
                },
                Err(e) => e,
            }));
        });
    }

    /// What the keyboard does, for the pointer.
    fn wire_clicks(self: &Rc<Self>) {
        let on_click = |w: &gtk::Box, f: Rc<dyn Fn(&Rc<App>)>| {
            let app = self.weak();
            ui::on_click(w, move || {
                if let Some(a) = app.upgrade() {
                    f(&a);
                }
            });
        };
        on_click(&self.inbox.host, Rc::new(|a| a.show_hosts()));
        let app = self.weak();
        self.settings.connect_click(move || {
            if let Some(a) = app.upgrade() {
                a.change_setting(true);
            }
        });
        on_click(&self.hosts_view.pair, Rc::new(|a| a.pair_device()));
        on_click(&self.pair.close, Rc::new(|a| a.pair.hide()));
        on_click(&self.pair.copy, Rc::new(|a| {
            if let Some(link) = a.pair.link() {
                a.window.clipboard().set_text(&link);
                a.flash("Copied");
            }
        }));
        on_click(&self.confirm.yes, Rc::new(|a| a.confirm.answer(true)));
        on_click(&self.confirm.no, Rc::new(|a| a.confirm.answer(false)));
        let app = self.weak();
        ui::on_click(&self.chat.composer.context, move || {
            if let Some(a) = app.upgrade().filter(|a| !a.chat.composer.start_command("/compact ")) {
                a.flash("Send or clear the prompt first, then compact");
            }
        });
        on_click(&self.chat.waiting, Rc::new(|a| a.edit_waiting()));
        let app = self.weak();
        self.newv.composer.connect_pill(move |kind| {
            if let Some(a) = app.upgrade() {
                a.open_new_picker(kind);
            }
        });
        let app = self.weak();
        self.chat.composer.connect_pill(move |kind| {
            let Some(a) = app.upgrade() else { return };
            match kind {
                PillKind::Branch => {
                    a.panel.show_tab("git");
                    a.focus_pane(Pane::Panel);
                }
                PillKind::Model if !a.chat.composer.start_command("/model ") => {
                    a.flash("Send or clear the prompt first, then pick a model");
                }
                _ => {}
            }
        });
    }

    pub fn copy_selection(&self) {
        let text = self.chat.transcript.selection.text();
        if text.is_empty() {
            return self.flash("Select some text first");
        }
        self.window.clipboard().set_text(&text);
        self.flash("Copied");
    }

    /// The machine whose Claude login the status bar shows.
    fn plan_host(&self) -> usize {
        self.st.borrow().host.unwrap_or(0)
    }

    /// Cheap to repeat: the daemon keeps the answer for five minutes.
    fn refresh_plan(&self) {
        let host = self.plan_host();
        let Some(h) = self.hosts.get(host) else { return };
        if *h.conn.borrow() != ConnectionState::Connected {
            return;
        }
        let tx = self.tx.clone();
        h.client.http(
            "GET",
            "/usage",
            None,
            Box::new(move |res| {
                let Ok(r) = res else { return };
                let body = serde_json::from_slice::<serde_json::Value>(&r.body).unwrap_or_default();
                let usage = serde_json::from_value(body["usage"].clone()).ok().flatten();
                let _ = tx.send_blocking(Msg::Plan { host, usage });
            }),
        );
    }

    fn refresh_context(&self) {
        let (Some(c), Some(session)) = (self.cur_client(), self.cur_session()) else { return };
        let info = c.session_info(&session).unwrap_or_default();
        let tokens = c.context_tokens(&session);
        let key = ContextKey { session: session.clone(), awake: info.awake, running: info.running, model: info.model, tokens };
        if self.context_asked.borrow().as_ref() == Some(&key) {
            return;
        }
        let same_session = self.context_asked.borrow().as_ref().is_some_and(|k| k.session == session);
        *self.context_asked.borrow_mut() = Some(key);
        if !info.awake || !same_session {
            let known = ContextUsage { tokens, ..Default::default() };
            usage::show_context(&self.chat.composer.context, Some(&known));
        }
        // Asking would start pi, for every session merely looked at.
        if !info.awake {
            return;
        }
        let tx = self.tx.clone();
        c.context_usage(&session.clone(), move |r| {
            let _ = tx.send_blocking(Msg::Context { session, usage: r.ok() });
        });
    }

    fn fetch_image(&self, name: String) {
        let Some(c) = self.cur_client() else { return };
        let tx = self.tx.clone();
        c.http(
            "GET",
            &format!("/image?name={}", urlencode(&name)),
            None,
            Box::new(move |res| {
                // Decoded here, off the main thread.
                let bytes = res.ok().filter(|r| r.status == 200).map(|r| glib::Bytes::from_owned(r.body));
                let texture = bytes.and_then(|b| gtk::gdk::Texture::from_bytes(&b).ok());
                let _ = tx.send_blocking(Msg::Image { name, texture });
            }),
        );
    }

    fn copy_last_answer(&self) {
        let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) else { return };
        match last_answer(&c.blocks(&id)) {
            Some(text) => {
                self.window.clipboard().set_text(&text);
                self.flash("Copied the last answer");
            }
            None => self.flash("There is no answer to copy yet"),
        }
    }

    fn find_files(&self, pane: Pane, query: String, trigger: Trigger) {
        let Some(c) = self.cur_client() else { return };
        let project = match (pane, self.cur_session()) {
            (Pane::NewComposer, _) => format!("cwd={}", urlencode(&self.newv.st.borrow().folder)),
            (_, Some(id)) => format!("session={}", urlencode(&id)),
            _ => return,
        };
        let tx = self.tx.clone();
        c.http(
            "GET",
            &format!("/files?{project}&limit=100&q={}", urlencode(&query)),
            None,
            Box::new(move |res| {
                let _ = tx.send_blocking(Msg::Files { pane, trigger, files: files_in(res) });
            }),
        );
    }

    pub fn fetch_branches(&self, folder: &str) {
        let Some(c) = self.cur_client() else { return };
        let tx = self.tx.clone();
        let f = folder.to_string();
        let path = format!("/git/branches?cwd={}", urlencode(folder));
        c.http(
            "GET",
            &path,
            None,
            Box::new(move |res| {
                let (mut current, mut branches) = (None, vec![]);
                if let Ok(r) = res {
                    if r.status == 200 {
                        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&r.body) {
                            let b = &v["branches"];
                            current = b["current"].as_str().map(String::from);
                            if let Some(l) = b["local"].as_array() {
                                branches = l.iter().filter_map(|x| x["name"].as_str().map(String::from)).collect();
                            }
                        }
                    }
                }
                let _ = tx.send_blocking(Msg::Branches { folder: f, current, branches });
            }),
        );
    }

    pub fn new_set_mode(&self, m: SessionMode) {
        self.newv.st.borrow_mut().mode = m;
        self.drafts_changed.set(true);
        self.newv.refresh();
        self.update_status();
    }


    fn folder_candidates(&self) -> Vec<Item> {
        let mut seen = HashSet::new();
        let mut items = vec![];
        let mut add = |path: String, detail: String, items: &mut Vec<Item>| {
            if seen.insert(path.clone()) {
                items.push(Item { label: ui::tilde(&path), detail, value: path });
            }
        };
        {
            let m = self.model.borrow();
            let mut rows = m.sessions();
            rows.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
            for r in rows {
                add(r.cwd.clone(), r.branch.clone().unwrap_or_default(), &mut items);
            }
        }
        let local = self.st.borrow().host.is_some_and(|h| matches!(self.hosts[h].kind, HostKind::Local { .. }));
        if let (true, Ok(home)) = (local, std::env::var("HOME")) {
            if let Ok(rd) = std::fs::read_dir(format!("{home}/Code")) {
                let mut dirs: Vec<String> = rd
                    .flatten()
                    .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'))
                    .map(|e| e.path().to_string_lossy().into_owned())
                    .collect();
                dirs.sort();
                for d in dirs {
                    add(d, String::new(), &mut items);
                }
            }
        }
        items
    }

    pub fn open_folder_picker(self: &Rc<Self>) {
        let recent = self.folder_candidates();
        let (w, searching) = (self.weak(), self.weak());
        *self.recent_folders.borrow_mut() = recent.clone();
        self.newv.picker.open_folders(
            recent,
            move |query| {
                if let Some(a) = searching.upgrade() {
                    a.show_folders(&query, None);
                    a.search_folders(query);
                }
            },
            move |it| {
                if let Some(a) = w.upgrade() {
                    {
                        let mut s = a.newv.st.borrow_mut();
                        s.folder = it.value.clone();
                        s.branch = BranchChoice::Current;
                        s.current_branch = None;
                        s.branches.clear();
                    }
                    a.refresh_inbox();
                    a.fetch_branches(&it.value);
                    a.after_pick();
                }
            },
        );
        self.update_status();
    }

    fn search_folders(&self, query: String) {
        let Some(c) = self.cur_client().filter(|_| !query.is_empty()) else { return };
        let tx = self.tx.clone();
        let route = format!("/dirs/search?q={}", urlencode(&query));
        c.http("GET", &route, None, Box::new(move |reply| {
            let found = folders_in(reply).unwrap_or_else(|e| {
                let _ = tx.send_blocking(Msg::Flash(format!("Could not search folders: {e}")));
                Vec::new()
            });
            let _ = tx.send_blocking(Msg::Folders { query, found });
        }));
    }

    fn show_folders(&self, query: &str, found: Option<Vec<Item>>) {
        // Else it answers what was typed a moment ago.
        if self.newv.picker.is_open() && self.newv.picker.entry.text() == query {
            let ranked = ui::picker::rank_folders(query, &self.recent_folders.borrow(), found);
            self.newv.picker.set_items(ranked);
        }
    }

    pub fn open_new_picker(self: &Rc<Self>, kind: PillKind) {
        let w = self.weak();
        match kind {
            PillKind::Folder => return self.open_folder_picker(),
            PillKind::Branch => {
                let (cur, list) = {
                    let s = self.newv.st.borrow();
                    (s.current_branch.clone(), s.branches.clone())
                };
                if cur.is_none() && list.is_empty() {
                    return self.flash("No git branches in this folder");
                }
                let mut items = vec![Item {
                    label: format!("new branch from {}", cur.as_deref().unwrap_or("HEAD")),
                    detail: "worktree".into(),
                    value: "\u{0}new".into(),
                }];
                for b in list {
                    let is_cur = Some(&b) == cur.as_ref();
                    items.push(Item { label: b.clone(), detail: if is_cur { "current".into() } else { "worktree".into() }, value: b });
                }
                self.newv.picker.open_list("Branch", items, move |it| {
                    if let Some(a) = w.upgrade() {
                        {
                            let mut s = a.newv.st.borrow_mut();
                            s.branch = if it.value == "\u{0}new" {
                                BranchChoice::NewFrom
                            } else if Some(&it.value) == s.current_branch.as_ref() {
                                BranchChoice::Current
                            } else {
                                BranchChoice::Existing(it.value)
                            };
                        }
                        a.after_pick();
                    }
                });
            }
            PillKind::Mode => {
                let items = ui::newsession::MODES
                    .iter()
                    .map(|(_, n, about)| Item { label: (*n).into(), detail: (*about).into(), value: (*n).into() })
                    .collect();
                self.newv.picker.open_list("Mode", items, move |it| {
                    if let Some(a) = w.upgrade() {
                        if let Some((m, ..)) = ui::newsession::MODES.iter().find(|m| m.1 == it.value) {
                            a.new_set_mode(m.clone());
                        }
                        a.after_pick();
                    }
                });
            }
            PillKind::Model => {}
        }
        self.update_status();
    }

    fn after_pick(&self) {
        self.newv.refresh();
        self.close_picker();
    }

    pub fn close_picker(&self) {
        self.newv.picker.close();
        self.drafts_changed.set(true);
        self.focus_pane(Pane::NewComposer);
        self.update_status();
    }

    fn start_session(self: &Rc<Self>, draft: Draft) {
        if self.run_command_line(&draft.text) {
            return self.newv.composer.clear();
        }
        let Some(c) = self.cur_client() else { return };
        let (cwd, branch, worktree, mode) = {
            let s = self.newv.st.borrow();
            let (branch, worktree) = match &s.branch {
                BranchChoice::Current => (None, false),
                BranchChoice::Existing(b) => (Some(b.clone()), true),
                BranchChoice::NewFrom => (Some(new_branch_name(&draft.text)), true),
            };
            (s.folder.clone(), branch, worktree, s.mode.clone())
        };
        let id = c.create_session(CreateSession {
            cwd,
            branch,
            worktree,
            mode,
            prompt: draft.text,
            images: draft.images,
            title: None,
        });
        trace(&format!("create_session -> {id}"));
        self.newv.composer.clear();
        {
            let mut s = self.st.borrow_mut();
            s.pending_create = Some(id.clone());
        }
        self.flash("Starting session\u{2026}");
        // The daemon may already list it.
        self.try_open_pending();
    }

    fn try_open_pending(self: &Rc<Self>) {
        let Some(id) = self.st.borrow().pending_create.clone() else { return };
        let listed = self.model.borrow().get(&id).is_some();
        if listed {
            self.open_session(&id);
            self.focus_pane(Pane::Chat);
        }
    }

    pub fn leave_new(self: &Rc<Self>) {
        self.put_new_draft_away();
        self.st.borrow_mut().view = View::Session;
        self.inbox.set_opened(self.cur_session().as_deref());
        self.right_stack.set_visible_child_name("chat");
        self.refresh_inbox();
        self.focus_pane(Pane::Chat);
    }

    // ----- layout -----

    fn layout_changed(&self, layout: PanelLayout) {
        self.apply_maximized();
        let s = self.st.borrow();
        if s.layout_applying {
            return;
        }
        let (Some(h), Some(id)) = (s.host, s.session.clone()) else { return };
        // Until the stored layout arrived (or a second passed) the panel only
        // has nothing in it; saving that would wipe the real one.
        let waited = s.opened_at.is_some_and(|t| t.elapsed() > Duration::from_millis(1500));
        if s.layout_ready || waited {
            self.hosts[h].client.set_panel_layout(&id, layout);
        }
    }

    fn panel_covers_chat(&self) -> bool {
        self.panel.is_maximized() && self.view() == View::Session && self.cur_session().is_some()
    }

    pub fn apply_maximized(&self) {
        let max = self.panel_covers_chat();
        self.chat_col.set_visible(!max);
        self.inbox.root.set_visible(!max);
        if max && self.pane() != Pane::Panel {
            self.panel.grab_focus();
        }
    }

    // ----- events -----

    fn on_batch(self: &Rc<Self>, batch: Vec<Msg>) {
        let cur = self.st.borrow().host;
        let (mut resync, mut hosts_dirty, mut inbox_dirty, mut ask_dirty, mut pills_dirty) = (false, false, false, false, false);
        for m in batch {
            match m {
                Msg::Client(i, ev) => {
                    if Some(i) == cur {
                        self.panel.on_client_event(&ev);
                    }
                    let host = &self.hosts[i];
                    match ev {
                        ClientEvent::Connection(s) => {
                            if s == ConnectionState::Connected {
                                host.last_seen.set(Some(SystemTime::now()));
                            }
                            *host.conn.borrow_mut() = s;
                            hosts_dirty = true;
                            if i == self.plan_host() {
                                self.refresh_plan();
                            }
                            if Some(i) == cur {
                                inbox_dirty = true;
                            }
                        }
                        ClientEvent::Welcome { host_name, platform, .. } => {
                            *host.platform.borrow_mut() = Some(platform);
                            *host.host_name.borrow_mut() = Some(host_name);
                            host.last_seen.set(Some(SystemTime::now()));
                            hosts_dirty = true;
                        }
                        ClientEvent::Inbox => {
                            let now = host.client.inbox().waiting();
                            let before = host.waiting.replace(Some(now.clone()));
                            if before.is_some_and(|before| has_new_waiting(&before, &now)) {
                                crate::urgent::mark(&self.window);
                            }
                            hosts_dirty = true;
                            if Some(i) == cur {
                                inbox_dirty = true;
                                ask_dirty = true;
                            }
                        }
                        ClientEvent::Session { session_id, .. } => {
                            if Some(i) == cur && self.cur_session().as_deref() == Some(session_id.as_str()) {
                                resync = true;
                            }
                        }
                        ClientEvent::SessionInfo(info) => {
                            if Some(i) == cur && self.cur_session().as_deref() == Some(info.id.as_str()) {
                                pills_dirty = true;
                            }
                        }
                        ClientEvent::UiRequest(_) | ClientEvent::UiClosed { .. } => {
                            if Some(i) == cur {
                                ask_dirty = true;
                            }
                        }
                        ClientEvent::PanelLayout { session_id, layout } => {
                            if Some(i) == cur && self.cur_session().as_deref() == Some(session_id.as_str()) {
                                self.apply_layout(layout);
                            }
                        }
                        ClientEvent::SessionCreated { session_id, .. } => {
                            if Some(i) == cur && self.st.borrow().pending_create.as_deref() == Some(session_id.as_str()) {
                                self.refresh_inbox();
                                self.open_session(&session_id);
                                self.focus_pane(Pane::Chat);
                            }
                        }
                        ClientEvent::Error { message, .. } => {
                            if Some(i) == cur {
                                self.flash(&message);
                            }
                        }
                        _ => {}
                    }
                }
                Msg::Config(c) => self.apply_config(&c),
                Msg::Files { pane, trigger, files } => {
                    let choices = files.iter().map(|f| Choice::file(f)).collect();
                    self.composer(pane).completions.set_choices(&trigger, choices);
                }
                Msg::Folders { query, found } => self.show_folders(&query, Some(found)),
                Msg::Found { query, files } => self.show_found(&query, files),
                Msg::FileOpened(tab) => self.panel.go_to_tab(&tab),
                Msg::Commands { session, commands } => {
                    *self.pi_commands.borrow_mut() = Some(Listed::now(session, commands));
                    self.search_again();
                }
                Msg::Models { session, models } => {
                    *self.pi_models.borrow_mut() = Some(Listed::now(session, models));
                    self.search_again();
                }
                Msg::Flash(m) => self.flash(&m),
                Msg::Renumber => {
                    self.numbers_wake.set(false);
                    self.refresh_inbox();
                }
                Msg::Context { session, usage } => {
                    if self.cur_session().as_deref() == Some(&session) {
                        match usage {
                            Some(u) => usage::show_context(&self.chat.composer.context, Some(&u)),
                            // Asked again with the next change.
                            None => *self.context_asked.borrow_mut() = None,
                        }
                    }
                }
                Msg::Plan { host, usage } => {
                    if host == self.plan_host() {
                        usage::show_plan(&self.status.plan, usage.as_ref());
                    }
                }
                Msg::Git { session, summary } => self.git_answered(session, summary),
                Msg::Recalled { session, prompts } => self.put_back(&session, prompts),
                Msg::Image { name, texture } => self.chat.transcript.image_loaded(&name, texture),
                Msg::Branches { folder, current, branches } => {
                    let same = self.newv.st.borrow().folder == folder;
                    if same {
                        {
                            let mut s = self.newv.st.borrow_mut();
                            s.current_branch = current;
                            s.branches = branches;
                        }
                        self.newv.refresh();
                    }
                }
            }
        }
        if resync {
            self.sync_blocks();
        }
        if hosts_dirty {
            self.refresh_hosts();
        }
        if inbox_dirty {
            self.refresh_inbox();
            self.try_open_pending();
            pills_dirty = true;
        }
        if pills_dirty {
            self.refresh_composer_pills();
        }
        if pills_dirty || resync {
            self.refresh_context();
        }
        if ask_dirty {
            self.refresh_ask();
        }
        self.update_status();
    }

    fn apply_layout(&self, layout: PanelLayout) {
        let mut first = false;
        {
            let mut s = self.st.borrow_mut();
            if !s.layout_ready {
                s.layout_ready = true;
                s.layout_applying = true;
                first = true;
            }
        }
        if !first {
            self.panel.update_layout(layout);
            return self.apply_maximized();
        }
        if let (Some(c), Some(id)) = (self.cur_client(), self.cur_session()) {
            let cwd = self.session_cwd(&id);
            let local = matches!(self.hosts[self.st.borrow().host.unwrap_or(0)].kind, HostKind::Local { .. });
            self.panel.set_session(Some(PanelCtx { client: c, session_id: id, cwd, local }), Some(layout));
        }
        self.st.borrow_mut().layout_applying = false;
        self.apply_maximized();
    }

    fn apply_config(&self, c: &Config) {
        let set = ThemeSet::load(&self.paths);
        let th = set.resolve(&c.theme);
        trace(&format!("theme -> {}", th.id));
        theme::apply(&th);
        self.panel.set_theme(&th);
        *self.themes.borrow_mut() = set;
        let before = self.config.replace(c.clone());
        self.apply_vim_mode();
        if (before.inbox_width, before.panel_width) != (c.inbox_width, c.panel_width) {
            self.reset_widths();
        }
        self.settings.refresh(c, &self.themes.borrow());
    }

    fn apply_vim_mode(&self) {
        let c = self.config.borrow();
        self.chat.composer.set_vim(c.vim_mode);
        self.newv.composer.set_vim(c.vim_mode);
        self.panel.set_vim(c.editor_vim());
    }

    /// Asks the daemon for a pairing link and shows it as a QR code.
    pub fn pair_device(self: &Rc<Self>) {
        let turn = self.pair.wait();
        let (tx, rx) = async_channel::bounded(1);
        let paths = self.paths.clone();
        std::thread::spawn(move || {
            let _ = tx.send_blocking(ui::pair::ask_daemon(&paths));
        });
        let app = self.weak();
        glib::spawn_future_local(async move {
            let Ok(answer) = rx.recv().await else { return };
            if let Some(a) = app.upgrade() {
                a.pair.show(turn, answer);
            }
        });
    }

    pub fn show_settings(&self) {
        self.settings.show(&self.config.borrow(), &self.themes.borrow());
    }

    /// Applied from the file it is written to, as if edited there.
    pub fn change_setting(&self, forward: bool) {
        let stored = self.settings.selected().step(&self.config.borrow(), &self.themes.borrow(), forward, &self.paths);
        match stored {
            Ok(()) => self.apply_config(&Config::load(&self.paths)),
            Err(e) => self.flash(&e),
        }
        self.update_status();
    }

    // ----- focus, status -----

    pub fn pane(&self) -> Pane {
        let focus = gtk::prelude::GtkWindowExt::focus(&self.window);
        let inside = |root: &gtk::Widget| focus.as_ref().is_some_and(|w| w == root || w.is_ancestor(root));
        match self.view() {
            View::Hosts => Pane::Hosts,
            View::New => {
                if self.newv.picker.is_open() {
                    Pane::Picker
                } else if inside(self.newv.composer.view.upcast_ref()) {
                    Pane::NewComposer
                } else {
                    Pane::New
                }
            }
            View::Session => {
                if inside(&self.panel.widget()) {
                    Pane::Panel
                } else if inside(self.chat.composer.view.upcast_ref()) {
                    Pane::Composer
                } else if self.chat.ask.text_widget().is_some_and(|t| inside(&t)) {
                    Pane::AskInput
                } else {
                    // The inbox is never focused: what it does, the chat side does.
                    Pane::Chat
                }
            }
        }
    }

    pub fn focus_pane(&self, p: Pane) {
        // Focus on a hidden pane would swallow keys with nothing to show for it.
        let p = if self.panel_covers_chat() { Pane::Panel } else { p };
        match p {
            Pane::Hosts => self.hosts_view.root.grab_focus(),
            Pane::Chat => self.chat.focus.grab_focus(),
            Pane::Composer => self.chat.composer.grab(),
            Pane::AskInput => match self.chat.ask.text_widget() {
                Some(w) => w.grab_focus(),
                None => false,
            },
            Pane::New => self.newv.focus.grab_focus(),
            Pane::NewComposer => self.newv.composer.grab(),
            Pane::Picker => self.newv.picker.entry.grab_focus(),
            Pane::Panel => {
                self.panel.grab_focus();
                true
            }
        };
        self.update_status();
    }

    fn update_host(&self) {
        let Some(h) = self.st.borrow().host.and_then(|i| self.hosts.get(i)) else { return };
        let how = match h.kind {
            HostKind::Local { .. } => "local socket",
            HostKind::Direct { .. } => "direct",
            HostKind::Relay { .. } => "relay",
        };
        let trouble = h.trouble();
        self.inbox.set_host(&h.name, trouble, &format!("{} \u{b7} {}\nClick for the host list", h.group, trouble.unwrap_or(how)));
    }

    fn wire_widths(self: &Rc<Self>) {
        let keep = |set: fn(&mut Widths, i32)| {
            let weak = Rc::downgrade(self);
            move |width| {
                let Some(app) = weak.upgrade() else { return };
                set(&mut app.widths.borrow_mut(), width);
                app.widths.borrow().save(&app.paths);
            }
        };
        self.inbox_split.connect_resize(keep(|w, width| w.inbox = Some(width)));
        self.panel_split.connect_resize(keep(|w, width| w.panel = Some(width)));
        self.apply_widths();
    }

    fn apply_widths(&self) {
        let (inbox, panel) = {
            let c = self.config.borrow();
            (c.inbox_width, c.panel_width)
        };
        let kept = self.widths.borrow();
        self.inbox_split.set_width(kept.inbox.unwrap_or(inbox as i32));
        self.panel_split.set_width(kept.panel.unwrap_or(panel as i32));
    }

    pub fn reset_widths(&self) {
        *self.widths.borrow_mut() = Widths::default();
        self.widths.borrow().save(&self.paths);
        self.apply_widths();
    }

    pub fn resize_pane(&self, pane: Pane, wider: bool) {
        if self.panel_covers_chat() {
            return;
        }
        match pane {
            Pane::Hosts => {}
            Pane::Chat | Pane::Composer | Pane::AskInput if !self.panel.is_open() => {}
            Pane::New | Pane::NewComposer | Pane::Picker => self.inbox_split.nudge(!wider),
            Pane::Chat | Pane::Composer | Pane::AskInput => self.panel_split.nudge(!wider),
            Pane::Panel => self.panel_split.nudge(wider),
        }
    }

    fn mark_focused_pane(&self, pane: Pane) {
        let panel = self.panel.widget();
        self.chat.composer.set_active(pane == Pane::Composer);
        self.newv.composer.show_setting_keys(pane == Pane::New);
        // One at a time: the pane, or within it the box being typed in.
        let frames: [(&gtk::Widget, bool); 6] = [
            (self.chat_col.upcast_ref(), pane == Pane::Chat),
            (self.newv.root.upcast_ref(), matches!(pane, Pane::New | Pane::Picker)),
            (&panel, pane == Pane::Panel),
            (self.chat.composer.root.upcast_ref(), pane == Pane::Composer),
            (self.newv.composer.root.upcast_ref(), pane == Pane::NewComposer),
            (self.chat.ask.root.upcast_ref(), pane == Pane::AskInput),
        ];
        for (frame, focused) in frames {
            if focused {
                frame.add_css_class("pane-focused");
            } else {
                frame.remove_css_class("pane-focused");
            }
        }
    }

    pub fn update_status(&self) {
        let pane = self.pane();
        self.mark_focused_pane(pane);
        self.chat.transcript.set_working(self.agent_working());
        self.chat.set_waiting(match (self.cur_client(), self.cur_session()) {
            (Some(c), Some(id)) => c.waiting_prompts(&id),
            _ => Vec::new(),
        });
        let pending = !self.keystate.borrow().pending().is_empty();
        let vim = match pane {
            Pane::Composer => Some(self.chat.composer.vim_status()),
            Pane::NewComposer => Some(self.newv.composer.vim_status()),
            _ => None,
        };
        let vim_normal = vim.as_deref() == Some("");
        let status_text = if pane == Pane::Panel {
            self.panel.status_text()
        } else {
            vim.filter(|v| !v.is_empty() && !v.contains("INSERT"))
        };
        let typing = crate::keys::focus_for(self, pane).mode == picode_core::keymap::Mode::Typing;
        let editor_mode = self.panel.editor_mode().filter(|_| pane == Pane::Panel);
        let mode = if pending {
            "SPACE"
        } else if let Some(mode) = editor_mode {
            mode
        } else if status_text.as_deref().is_some_and(|t| t.contains("VISUAL") || t.contains("VI")) {
            "VI"
        } else if vim_normal {
            "NORMAL"
        } else if typing {
            "INSERT"
        } else if self.ask_active() && pane == Pane::Chat {
            "ASK"
        } else {
            "NORMAL"
        };
        let pane_label = match pane {
            Pane::Hosts => "hosts".to_string(),
            Pane::Chat => "chat".into(),
            Pane::Composer => "chat \u{b7} prompt".into(),
            Pane::AskInput => "chat \u{b7} answer".into(),
            Pane::New => "new session".into(),
            Pane::NewComposer => "new session \u{b7} prompt".into(),
            Pane::Picker => "new session \u{b7} picker".into(),
            Pane::Panel => match self.panel.active_label() {
                Some(tab) => format!("panel \u{b7} {}", tab.to_lowercase()),
                None => "panel".into(),
            },
        };
        use Hint::{Bind, Vim};
        const PICKS: &[&str] = &["ask.pick_1", "ask.pick_2", "ask.pick_3", "ask.pick_4", "ask.pick_5", "ask.pick_6", "ask.pick_7", "ask.pick_8", "ask.pick_9"];
        const HOSTS: &[&str] = &["hosts.pick_1", "hosts.pick_2", "hosts.pick_3", "hosts.pick_4", "hosts.pick_5", "hosts.pick_6", "hosts.pick_7", "hosts.pick_8", "hosts.pick_9"];
        const MOVE: Hint = Bind(&["list.down", "list.up"], "move");
        const SESSION: Hint = Bind(&["session.next", "session.prev"], "session");
        const KEYS: Hint = Bind(&["keys.cycle"], "all keys");
        const NEWLINE: Hint = Bind(&["composer.newline"], "newline");
        const NORMAL: Hint = Bind(&["keys.release"], "normal");
        const LEAVE: Hint = Bind(&["keys.release"], "stop typing");
        const SEND: &[&str] = &["composer.send"];
        const SEND_OTHER: &[&str] = &["composer.send_other"];
        const PICKER: &[Hint] = &[Bind(&["picker.next", "picker.prev"], "move"), Bind(&["picker.pick"], "pick"), Bind(&["picker.close"], "close")];
        let is_completing = self.composer_in(pane).is_some_and(|c| c.completions.is_open());
        let vim_on = self.config.borrow().vim_mode;
        let wanted: &[Hint] = match pane {
            _ if is_completing => PICKER,
            Pane::Chat if mode == "ASK" => {
                &[Bind(PICKS, "pick"), Bind(&["ask.yes", "ask.no"], "confirm"), Bind(&["type"], "type"), Bind(&["ask.later"], "later")]
            }
            Pane::Hosts => &[MOVE, Bind(&["hosts.open"], "open"), Bind(HOSTS, "pick"), Bind(&["hosts.pair"], "pair a phone")],
            Pane::Chat => &[
                Bind(&["type"], "write"),
                SESSION,
                Bind(&["session.pick_1"], "and 2-9: session"),
                Bind(&["list.down", "list.up"], "scroll"),
                Bind(&["chat.expand"], "expand"),
                Bind(&["side.toggle"], "panel"),
                Bind(&["inbox.next_needs_you", "inbox.prev_needs_you"], "needs you"),
                Bind(&["session.resolve"], "resolve"),
                Bind(&["chat.abort"], "abort run"),
                KEYS,
            ],
            Pane::Composer if vim_normal => &[Vim("i", "insert"), Bind(SEND, "send"), Bind(&["keys.release"], "chat")],
            Pane::NewComposer if vim_normal => &[Vim("i", "insert"), Bind(SEND, "start"), Bind(&["keys.release"], "settings")],
            Pane::NewComposer if !vim_on => &[Bind(SEND, "start"), NEWLINE, Bind(&["new.folder"], "folder"), Bind(&["keys.release"], "settings")],
            Pane::NewComposer => &[Bind(SEND, "start"), NEWLINE, Bind(&["new.folder"], "folder"), NORMAL],
            Pane::Composer => match (self.session_running(), self.config.borrow().enter_while_running) {
                (false, _) if !vim_on => &[Bind(SEND, "send"), NEWLINE, LEAVE],
                (false, _) => &[Bind(SEND, "send"), NEWLINE, NORMAL],
                (true, MidRun::Steer) if !vim_on => &[Bind(SEND, "steer"), Bind(SEND_OTHER, "follow-up"), NEWLINE, LEAVE],
                (true, MidRun::FollowUp) if !vim_on => &[Bind(SEND, "follow-up"), Bind(SEND_OTHER, "steer"), NEWLINE, LEAVE],
                (true, MidRun::Steer) => &[Bind(SEND, "steer"), Bind(SEND_OTHER, "follow-up"), NEWLINE, NORMAL],
                (true, MidRun::FollowUp) => &[Bind(SEND, "follow-up"), Bind(SEND_OTHER, "steer"), NEWLINE, NORMAL],
            },
            Pane::AskInput => &[Bind(SEND, "send"), NEWLINE, Bind(&["keys.release"], "back")],
            Pane::New => &[
                Bind(&["new.folder"], "folder"),
                Bind(&["new.branch"], "branch"),
                Bind(&["new.mode"], "mode"),
                Bind(&["type"], "write"),
                Bind(&["view.back"], "leave"),
            ],
            Pane::Picker => PICKER,
            Pane::Panel => self.panel.hints(),
        };
        let wanted = if crate::keys::hints_shown() { wanted } else { &[] };
        let hints = crate::keys::hints(&crate::keys::focus_for(self, pane), wanted);
        let right = match self.st.borrow().host.and_then(|i| self.hosts.get(i)) {
            Some(h) if self.view() != View::Hosts => {
                let c = self.model.borrow().counts();
                match h.trouble() {
                    Some(trouble) => format!("{} {trouble}", h.name),
                    None => format!("{} running \u{b7} {} need you", c.running, c.needs_you),
                }
            }
            _ => format!("{} hosts", self.hosts.len()),
        };
        let flash = {
            let mut s = self.st.borrow_mut();
            if s.flash.as_ref().is_some_and(|(_, t)| t.elapsed() > Duration::from_secs(5)) {
                s.flash = None;
            }
            s.flash.as_ref().map(|(m, _)| m.clone())
        };
        let extra = flash.or(status_text);
        self.status.set(mode, &pane_label, if extra.is_some() { &[] } else { &hints }, extra.as_deref(), &right);
    }
}

/// What pi listed for a session, and when.
struct Listed<T> {
    session: String,
    items: Vec<T>,
    at: Instant,
}

impl<T> Listed<T> {
    fn now(session: String, items: Vec<T>) -> Listed<T> {
        Listed { session, items, at: Instant::now() }
    }

    fn is_fresh(&self, session: &str) -> bool {
        self.session == session && self.at.elapsed() < Duration::from_secs(15)
    }
}

/// The prose and code after the last tool call or prompt, as markdown.
fn last_answer(blocks: &[Block]) -> Option<String> {
    let is_answer = |b: &&Block| matches!(b.kind, BlockKind::Assistant | BlockKind::Code { .. });
    let end = blocks.iter().rposition(|b| is_answer(&b))? + 1;
    let start = blocks[..end].iter().rposition(|b| !is_answer(&b)).map_or(0, |i| i + 1);
    let part = |b: &Block| match &b.kind {
        BlockKind::Code { lang } => format!("```{}\n{}\n```", lang.as_deref().unwrap_or(""), b.text),
        _ => b.text.clone(),
    };
    Some(blocks[start..end].iter().map(part).collect::<Vec<_>>().join("\n\n"))
}

const PLAN_REFRESH: Duration = Duration::from_secs(60);
const GIT_REFRESH: Duration = Duration::from_secs(3);
/// After this long without an answer, git is asked again.
const GIT_PATIENCE: Duration = Duration::from_secs(15);

#[derive(Clone, PartialEq)]
struct ContextKey {
    session: String,
    awake: bool,
    running: bool,
    model: Option<String>,
    tokens: Option<u64>,
}

/// The paths in an answer of `/files`; none when it failed.
fn files_in(reply: Result<HttpResponse, String>) -> Vec<String> {
    let body = reply.ok().and_then(|r| serde_json::from_slice::<serde_json::Value>(&r.body).ok());
    body.and_then(|v| serde_json::from_value(v["files"].clone()).ok()).unwrap_or_default()
}

fn folders_in(reply: Result<HttpResponse, String>) -> Result<Vec<Item>, String> {
    #[derive(serde::Deserialize)]
    struct Dir {
        path: String,
        label: String,
    }
    #[derive(serde::Deserialize)]
    struct Body {
        dirs: Vec<Dir>,
    }
    let reply = reply?;
    if reply.status == 404 {
        return Err("this daemon is older than the app; restart it".into());
    }
    let body: Body = serde_json::from_slice(&reply.body).map_err(|e| e.to_string())?;
    Ok(body.dirs.into_iter().map(|d| Item { label: d.label, detail: String::new(), value: d.path }).collect())
}

/// The file a tool call was about, or else its output.
fn tool_as_panel_item(block: &Block) -> Option<serde_json::Value> {
    let BlockKind::Tool { name, summary, detail, .. } = &block.kind else { return None };
    if matches!(name.as_str(), "read" | "edit" | "write") {
        return Some(json!({ "path": summary.strip_prefix(name.as_str())?.trim() }));
    }
    let output = detail.as_ref().filter(|d| !d.trim().is_empty())?;
    let title: String = summary.chars().take(TAB_TITLE_MAX).collect();
    Some(json!({ "kind": "output", "content": output, "title": title }))
}

fn pretty_platform(p: &str) -> String {
    match p {
        "linux" => "Linux".into(),
        "darwin" => "macOS".into(),
        "win32" => "Windows".into(),
        other => other.to_string(),
    }
}

fn urlencode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

fn new_branch_name(prompt: &str) -> String {
    let slug: String = prompt
        .split_whitespace()
        .take(4)
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let slug = slug.trim_matches('-');
    let tag = uuid::Uuid::new_v4().simple().to_string();
    format!("picode/{}-{}", if slug.is_empty() { "session" } else { slug }, &tag[..4])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_names_are_slugs() {
        let n = new_branch_name("Fix the flaky test!");
        assert!(n.starts_with("picode/fix-the-flaky-test"));
    }

    #[test]
    fn the_last_answer_keeps_its_code_and_stops_at_a_tool() {
        let block = |kind, text: &str| Block { id: text.into(), kind, text: text.into(), live: false };
        let tool = BlockKind::Notice { error: false };
        let blocks = [
            block(BlockKind::Assistant, "before"),
            block(tool.clone(), "tool"),
            block(BlockKind::Assistant, "Here:"),
            block(BlockKind::Code { lang: Some("sh".into()) }, "ls"),
            block(tool, "interrupted"),
        ];
        assert_eq!(last_answer(&blocks).unwrap(), "Here:\n\n```sh\nls\n```");
        assert_eq!(last_answer(&blocks[1..2]), None);
    }

    #[test]
    fn urlencodes_paths() {
        assert_eq!(urlencode("/home/a b"), "/home/a%20b");
    }
}
