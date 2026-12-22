//! Git tab: lazygit-style boxes on the left, the diff on the right. All data
//! comes from the daemon's /git routes through `Client::http`.
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::sync::Arc;

use gtk::glib;
use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::{Client, HttpResponse};
use picode_core::theme::Theme;
use serde::Deserialize;

use super::diff::{self, LineKind, Token};
use super::ui::{enc, hint_row, rgba};
use crate::ui::entry_focused;
use crate::ui::scroll::SmoothScroll;

// ---- wire shapes (packages/protocol/src/http.ts) ----

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GFile {
    pub path: String,
    pub index: String,
    pub work: String,
    pub untracked: bool,
    pub unmerged: bool,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GUpstream {
    pub name: String,
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct GStatus {
    pub branch: Option<String>,
    pub upstream: Option<GUpstream>,
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub conflicted: u32,
    pub files: Vec<GFile>,
    pub operation: Option<String>,
    pub stashes: u32,
    pub default_remote: Option<String>,
}

#[derive(Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct GBranch {
    pub name: String,
    pub current: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Its upstream was deleted.
    pub gone: bool,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GBranches {
    pub local: Vec<GBranch>,
    /// Named `origin/main`.
    pub remote: Vec<GBranch>,
    pub remotes: Vec<String>,
}

#[derive(Debug, PartialEq)]
enum BranchRow<'a> {
    Local(&'a GBranch),
    Remote { name: &'a str, branches: usize },
    RemoteBranch { name: &'a str, short: &'a str },
}

impl GBranches {
    fn rows(&self, remotes: bool) -> Vec<BranchRow<'_>> {
        if !remotes {
            return self.local.iter().map(BranchRow::Local).collect();
        }
        let mut rows = Vec::new();
        for remote in &self.remotes {
            let of_remote = |b: &'_ GBranch| b.name.strip_prefix(remote.as_str()).is_some_and(|r| r.starts_with('/'));
            let branches: Vec<&GBranch> = self.remote.iter().filter(|b| of_remote(b)).collect();
            rows.push(BranchRow::Remote { name: remote, branches: branches.len() });
            rows.extend(branches.iter().map(|b| BranchRow::RemoteBranch { name: &b.name, short: &b.name[remote.len() + 1..] }));
        }
        rows
    }
}

impl GBranches {
    /// The branch to check out for a row, and what to create it from. A remote
    /// branch means the local one that tracks it, never a detached HEAD.
    fn checkout(&self, remotes: bool, row: usize) -> Option<(String, Option<String>)> {
        match self.rows(remotes).get(row)? {
            BranchRow::Local(b) if b.current => None,
            BranchRow::Local(b) => Some((b.name.clone(), None)),
            BranchRow::Remote { .. } => None,
            BranchRow::RemoteBranch { name, short } => match self.local.iter().find(|b| b.name == *short) {
                Some(b) if b.current => None,
                Some(b) => Some((b.name.clone(), None)),
                None => Some((short.to_string(), Some(name.to_string()))),
            },
        }
    }
}

/// Where a branch stands against its upstream, as lazygit marks it, and the mark's class.
fn sync_mark(b: &GBranch) -> Option<(String, &'static str)> {
    b.upstream.as_ref()?;
    let count = |arrow: char, n: u32| if n > 0 { format!("{arrow}{n}") } else { String::new() };
    Some(match (b.gone, b.ahead, b.behind) {
        (true, ..) => ("gone".into(), "git-unpushed"),
        (_, 0, 0) => ("\u{2713}".into(), "git-merged"),
        (_, ahead, behind) => (format!("{}{}", count('\u{2191}', ahead), count('\u{2193}', behind)), "git-pushed"),
    })
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GCommit {
    pub sha: String,
    pub subject: String,
    /// `unpushed`, `pushed` or `merged`; empty from an older daemon.
    pub reach: String,
}

impl GCommit {
    fn sha_class(&self) -> &'static str {
        match self.reach.as_str() {
            "unpushed" => "git-unpushed",
            "pushed" => "git-pushed",
            "merged" => "git-merged",
            _ => "git-sha",
        }
    }
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GStash {
    #[serde(rename = "ref")]
    pub name: String,
    pub message: String,
}

#[derive(Deserialize, Default, Debug)]
#[serde(default)]
struct DiffResp {
    diff: Option<String>,
    base: Option<String>,
}

/// Letter shown for one side of a porcelain code.
fn code_char(c: &str) -> char {
    match c.chars().next() {
        Some('.') | None => ' ',
        Some(c) => c,
    }
}

pub fn status_lines(s: &Option<GStatus>) -> (String, String) {
    let Some(s) = s else { return ("not a git repository".into(), String::new()) };
    let branch = s.branch.clone().unwrap_or_else(|| "(detached)".into());
    let clean = s.files.is_empty();
    let l1 = match &s.upstream {
        Some(u) => format!("{} {} \u{2192} {}", if clean { "\u{2713}" } else { "\u{25CF}" }, branch, u.name),
        None => format!("{} {}", if clean { "\u{2713}" } else { "\u{25CF}" }, branch),
    };
    let l2 = if let Some(op) = &s.operation {
        format!("{op} in progress")
    } else {
        match &s.upstream {
            Some(u) if u.ahead > 0 && u.behind > 0 => format!("\u{2191}{} \u{2193}{} diverged", u.ahead, u.behind),
            Some(u) if u.ahead == 1 => "\u{2191}1 one commit to push".into(),
            Some(u) if u.ahead > 1 => format!("\u{2191}{} commits to push", u.ahead),
            Some(u) if u.behind > 0 => format!("\u{2193}{} to pull", u.behind),
            Some(_) => "in sync".into(),
            None => "no upstream".into(),
        }
    };
    (l1, l2)
}

fn diff_path(base: &str, f: &GFile) -> String {
    let staged_only = f.index != "." && !f.index.is_empty() && (f.work == "." || f.work.is_empty()) && !f.untracked;
    format!("{base}&path={}{}", enc(&f.path), if staged_only { "&staged=1" } else { "" })
}

fn push_target(s: &GStatus) -> String {
    let upstream = s.upstream.as_ref().map(|u| u.name.clone());
    upstream.or(s.default_remote.clone()).unwrap_or_else(|| "the remote".into())
}

/// An action slow enough to wait for: what to say while it runs, and after.
#[derive(Clone, Debug, PartialEq)]
struct Task {
    doing: String,
    /// None when the lists already show that it worked.
    done: Option<String>,
}

impl Task {
    fn of(action: &serde_json::Value, status: Option<&GStatus>) -> Option<Task> {
        let branch = status.and_then(|s| s.branch.clone()).unwrap_or_else(|| "HEAD".into());
        let remote = status.map_or_else(|| "the remote".into(), push_target);
        let (doing, done) = match action["type"].as_str()? {
            "push" => (format!("Pushing {branch} to {remote}"), Some(format!("Pushed {branch} to {remote}"))),
            "pull" => (format!("Pulling {branch} from {remote}"), Some(format!("Pulled {branch} from {remote}"))),
            "commit" => ("Committing".into(), None),
            "checkout" => (format!("Checking out {}", action["branch"].as_str().unwrap_or("")), None),
            _ => return None,
        };
        Some(Task { doing, done })
    }
}

/// A session's latest task. Kept while another session is shown, so coming
/// back finds it still running, or how it ended.
enum Progress {
    Running(Task),
    Ended { text: String, failed: bool },
}

// ---- widget ----

const SECTIONS: [&str; 5] = ["Status", "Files", "Branches", "Commits", "Stash"];

struct RenderedDiff {
    lines: Vec<diff::Line>,
    base: Option<String>,
}

enum Msg {
    Status(u64, Result<Option<GStatus>, String>),
    Branches(u64, Result<GBranches, String>),
    Log(u64, Result<Vec<GCommit>, String>),
    Stashes(u64, Result<Vec<GStash>, String>),
    Diff(u64, String, Result<RenderedDiff, String>),
    Action { session: String, task: Option<Task>, result: Result<(), String> },
}

struct Section {
    frame: gtk::Box,
    title: gtk::Label,
    list: gtk::ListBox,
    scroll: SmoothScroll,
}

#[derive(Default)]
struct Data {
    status: Option<GStatus>,
    has_status: bool,
    branches: GBranches,
    commits: Vec<GCommit>,
    stashes: Vec<GStash>,
}

/// Later tags win, so code colours come after line colours, and changed words last.
struct DiffTags {
    add: gtk::TextTag,
    del: gtk::TextTag,
    file: gtk::TextTag,
    hunk: gtk::TextTag,
    meta: gtk::TextTag,
    tokens: Vec<(Token, &'static str, gtk::TextTag)>,
    /// The usual comment colour is too faint on a changed line's background.
    changed_comment: gtk::TextTag,
    added_words: gtk::TextTag,
    removed_words: gtk::TextTag,
}

impl DiffTags {
    fn new(table: &gtk::TextTagTable) -> DiffTags {
        let tag = || {
            let t = gtk::TextTag::new(None);
            table.add(&t);
            t
        };
        let tags = DiffTags {
            add: tag(),
            del: tag(),
            file: tag(),
            hunk: tag(),
            meta: tag(),
            tokens: [
                (Token::Keyword, "kw"),
                (Token::Type, "type"),
                (Token::Number, "num"),
                (Token::Comment, "comment"),
                (Token::String, "ok"),
                (Token::Function, "accent"),
            ]
            .map(|(token, colour)| (token, colour, tag()))
            .into(),
            changed_comment: tag(),
            added_words: tag(),
            removed_words: tag(),
        };
        tags.file.set_weight(700);
        tags
    }

    fn set_theme(&self, theme: &Theme) {
        let colour = |name: &str| theme.color(name).map(rgba);
        let stronger = |line: &str, towards: &str| Some(mix(colour(line)?, colour(towards)?, CHANGED_WORD_STRENGTH));
        self.add.set_paragraph_background_rgba(colour("add-bg").as_ref());
        self.del.set_paragraph_background_rgba(colour("del-bg").as_ref());
        self.added_words.set_background_rgba(stronger("add-bg", "ok").as_ref());
        self.removed_words.set_background_rgba(stronger("del-bg", "danger").as_ref());
        self.file.set_foreground_rgba(colour("text").as_ref());
        self.hunk.set_foreground_rgba(colour("accent").as_ref());
        self.meta.set_foreground_rgba(colour("muted").as_ref());
        self.changed_comment.set_foreground_rgba(colour("muted").as_ref());
        for (_, name, tag) in &self.tokens {
            tag.set_foreground_rgba(colour(name).as_ref());
        }
    }

    fn token(&self, token: Token, on: LineKind) -> &gtk::TextTag {
        if token == Token::Comment && on != LineKind::Ctx {
            return &self.changed_comment;
        }
        &self.tokens.iter().find(|(t, ..)| *t == token).expect("a tag for every token").2
    }

    fn line(&self, kind: LineKind) -> Option<&gtk::TextTag> {
        match kind {
            LineKind::Add => Some(&self.add),
            LineKind::Del => Some(&self.del),
            LineKind::File => Some(&self.file),
            LineKind::Hunk => Some(&self.hunk),
            LineKind::Meta => Some(&self.meta),
            LineKind::Ctx => None,
        }
    }
}

const CHANGED_WORD_STRENGTH: f32 = 0.3;

fn mix(a: gtk::gdk::RGBA, b: gtk::gdk::RGBA, t: f32) -> gtk::gdk::RGBA {
    let m = |x: f32, y: f32| x + (y - x) * t;
    gtk::gdk::RGBA::new(m(a.red(), b.red()), m(a.green(), b.green()), m(a.blue(), b.blue()), 1.0)
}

struct Inner {
    root: gtk::Box,
    sections: Vec<Section>,
    diff_frame: gtk::Box,
    diff_title: gtk::Label,
    diff_badge: gtk::Label,
    view: gtk::TextView,
    scroller: gtk::ScrolledWindow,
    diff_scroll: SmoothScroll,
    commit_entry: gtk::Entry,
    bottom: gtk::Stack,
    notice: gtk::Label,
    progress: gtk::Box,
    progress_text: gtk::Label,
    tasks: RefCell<HashMap<String, Progress>>,
    tags: DiffTags,
    focus: Cell<usize>,
    populating: Cell<bool>,
    data: RefCell<Data>,
    session: RefCell<Option<(Arc<Client>, String)>>,
    gen: Cell<u64>,
    diff_req: Cell<u64>,
    merge_base: Cell<bool>,
    diff_focus: Cell<bool>,
    /// The Branches box shows remotes instead of local branches.
    remotes_shown: Cell<bool>,
    hunks: RefCell<Vec<usize>>,
    notice_gen: Cell<u64>,
    confirm: RefCell<Option<Rc<dyn Fn(&str, Box<dyn FnOnce(bool)>)>>>,
    tx: async_channel::Sender<Msg>,
}

#[derive(Clone)]
pub struct GitTab {
    inner: Rc<Inner>,
}

impl GitTab {
    pub fn new() -> Self {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.add_css_class("git-tab");
        root.set_focusable(true);

        let body = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        body.add_css_class("git-body");
        body.set_vexpand(true);

        let left = gtk::Box::new(gtk::Orientation::Vertical, 8);
        left.set_width_request(230);
        left.set_hexpand(false);
        let mut sections = Vec::new();
        for (i, name) in SECTIONS.iter().enumerate() {
            let frame = gtk::Box::new(gtk::Orientation::Vertical, 0);
            frame.add_css_class("git-box");
            let title = gtk::Label::new(Some(&format!("{} {}", i + 1, name)));
            title.add_css_class("git-box-title");
            title.set_xalign(0.0);
            let list = gtk::ListBox::new();
            list.add_css_class("git-list");
            list.set_selection_mode(if i == 0 { gtk::SelectionMode::None } else { gtk::SelectionMode::Single });
            list.set_focusable(false);
            // Nothing to pick in the status box, so its rows don't light up.
            list.set_can_target(i != 0);
            list.set_activate_on_single_click(false);
            let sw = gtk::ScrolledWindow::new();
            sw.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
            sw.set_child(Some(&list));
            sw.set_focusable(false);
            sw.set_propagate_natural_height(true);
            sw.set_min_content_height(if i == 0 { 0 } else { 40 });
            sw.set_vexpand(matches!(i, 1 | 2 | 3));
            sw.set_max_content_height(if i == 0 { 80 } else if i == 4 { 110 } else { 1000 });
            frame.append(&title);
            frame.append(&sw);
            frame.set_vexpand(matches!(i, 1 | 2 | 3));
            left.append(&frame);
            sections.push(Section { frame, title, list, scroll: SmoothScroll::new(&sw) });
        }

        let diff_frame = gtk::Box::new(gtk::Orientation::Vertical, 0);
        diff_frame.add_css_class("git-box");
        diff_frame.add_css_class("git-diff");
        diff_frame.set_hexpand(true);
        let head = gtk::Box::new(gtk::Orientation::Horizontal, 6);
        let diff_title = gtk::Label::new(None);
        diff_title.add_css_class("git-diff-title");
        diff_title.set_xalign(0.0);
        diff_title.set_hexpand(true);
        diff_title.set_ellipsize(gtk::pango::EllipsizeMode::Start);
        let diff_badge = gtk::Label::new(None);
        diff_badge.add_css_class("badge");
        diff_badge.set_visible(false);
        head.append(&diff_title);
        head.append(&diff_badge);
        let table = gtk::TextTagTable::new();
        let tags = DiffTags::new(&table);
        let buffer = gtk::TextBuffer::new(Some(&table));
        let view = gtk::TextView::with_buffer(&buffer);
        view.set_editable(false);
        view.set_cursor_visible(false);
        view.set_focusable(false);
        view.set_monospace(true);
        view.set_wrap_mode(gtk::WrapMode::None);
        view.set_left_margin(8);
        view.set_right_margin(8);
        view.set_top_margin(4);
        view.set_bottom_margin(4);
        view.add_css_class("git-diff-view");
        let scroller = gtk::ScrolledWindow::new();
        scroller.set_child(Some(&view));
        scroller.set_vexpand(true);
        scroller.set_focusable(false);
        diff_frame.append(&head);
        diff_frame.append(&scroller);

        body.append(&left);
        body.append(&diff_frame);

        let commit_entry = gtk::Entry::new();
        commit_entry.set_placeholder_text(Some("Commit message   Enter commit   Esc cancel"));
        commit_entry.add_css_class("commit-entry");
        let hints = hint_row(&[
            ("Space", "stage"),
            ("a", "stage all"),
            ("c", "commit"),
            ("P", "push"),
            ("]g [g", "hunks"),
            ("gm", "vs merge base"),
        ]);
        let bottom = gtk::Stack::new();
        bottom.add_css_class("git-bottom");
        bottom.add_named(&hints, Some("hints"));
        bottom.add_named(&commit_entry, Some("commit"));
        let notice = gtk::Label::new(None);
        notice.add_css_class("git-notice");
        notice.set_xalign(0.0);
        notice.set_wrap(true);
        notice.set_visible(false);

        root.append(&body);
        let progress = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        progress.add_css_class("git-progress");
        progress.set_visible(false);
        let spinner = gtk::Spinner::new();
        spinner.start();
        let progress_text = gtk::Label::new(None);
        progress_text.set_ellipsize(gtk::pango::EllipsizeMode::End);
        progress.append(&spinner);
        progress.append(&progress_text);
        root.append(&progress);
        root.append(&notice);
        root.append(&bottom);

        let (tx, rx) = async_channel::unbounded::<Msg>();
        let inner = Rc::new(Inner {
            root,
            sections,
            diff_frame,
            diff_title,
            diff_badge,
            view,
            diff_scroll: SmoothScroll::new(&scroller),
            scroller,
            commit_entry,
            bottom,
            notice,
            progress,
            progress_text,
            tasks: RefCell::default(),
            tags,
            focus: Cell::new(1),
            populating: Cell::new(false),
            data: RefCell::new(Data::default()),
            session: RefCell::new(None),
            gen: Cell::new(0),
            diff_req: Cell::new(0),
            merge_base: Cell::new(false),
            diff_focus: Cell::new(false),
            remotes_shown: Cell::new(false),
            hunks: RefCell::new(Vec::new()),
            notice_gen: Cell::new(0),
            confirm: RefCell::new(None),
            tx,
        });
        let tab = GitTab { inner };
        tab.wire();
        tab.wire();
        tab.draw_branches_title();
        tab.set_focus(1);

        let weak: Weak<Inner> = Rc::downgrade(&tab.inner);
        glib::spawn_future_local(async move {
            while let Ok(m) = rx.recv().await {
                let Some(inner) = weak.upgrade() else { break };
                GitTab { inner }.on_msg(m);
            }
        });
        tab
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    fn wire(&self) {
        let i = &self.inner;
        for (n, s) in i.sections.iter().enumerate() {
            let t = self.clone();
            s.list.connect_row_selected(move |_, row| {
                if t.inner.populating.get() || row.is_none() {
                    return;
                }
                if t.inner.focus.get() != n {
                    t.set_focus(n);
                } else {
                    t.preview();
                }
            });
        }
        {
            let click = gtk::GestureClick::new();
            click.set_propagation_phase(gtk::PropagationPhase::Capture);
            let t = self.clone();
            click.connect_pressed(move |_, _, _, _| {
                if !entry_focused(&t.inner.commit_entry) {
                    t.inner.root.grab_focus();
                }
            });
            i.root.add_controller(click);
        }
        {
            let kc = gtk::EventControllerKey::new();
            let t = self.clone();
            kc.connect_key_pressed(move |_, key, _, _| {
                if t.inner.diff_focus.get() && matches!(key, gtk::gdk::Key::Escape | gtk::gdk::Key::h | gtk::gdk::Key::Left) {
                    t.set_diff_focus(false);
                    return glib::Propagation::Stop;
                }
                glib::Propagation::Proceed
            });
            i.root.add_controller(kc);
        }
        {
            let t = self.clone();
            i.commit_entry.connect_activate(move |e| {
                let msg = e.text().trim().to_string();
                if msg.is_empty() {
                    return;
                }
                t.close_commit_entry();
                t.action(serde_json::json!({"type": "commit", "message": msg}));
            });
            let kc = gtk::EventControllerKey::new();
            let t = self.clone();
            kc.connect_key_pressed(move |_, key, _, _| {
                if key == gtk::gdk::Key::Escape {
                    t.close_commit_entry();
                    return glib::Propagation::Stop;
                }
                glib::Propagation::Proceed
            });
            i.commit_entry.add_controller(kc);
        }
    }

    // ---- session / requests ----

    pub fn set_session(&self, s: Option<(Arc<Client>, String)>) {
        let i = &self.inner;
        i.gen.set(i.gen.get() + 1);
        *i.data.borrow_mut() = Data::default();
        i.merge_base.set(false);
        i.diff_focus.set(false);
        let has = s.is_some();
        let before = self.session_id();
        *i.session.borrow_mut() = s;
        self.close_commit_entry();
        // Opening a session sets it twice; a notice from the first time stays.
        if self.session_id() != before {
            i.notice.set_visible(false);
        }
        self.show_progress();
        self.rebuild_all();
        self.show_diff("", &[]);
        if has {
            self.refresh();
        }
    }

    fn url(&self, path: &str) -> Option<(Arc<Client>, String)> {
        let s = self.inner.session.borrow();
        let (c, id) = s.as_ref()?;
        let sep = if path.contains('?') { '&' } else { '?' };
        Some((c.clone(), format!("{path}{sep}session={}", enc(id))))
    }

    fn get<T: Send + 'static>(
        &self,
        path: &str,
        parse: fn(&[u8]) -> Result<T, String>,
        wrap: impl FnOnce(u64, Result<T, String>) -> Msg + Send + 'static,
    ) {
        let Some((client, url)) = self.url(path) else { return };
        let (tx, gen) = (self.inner.tx.clone(), self.inner.gen.get());
        client.http(
            "GET",
            &url,
            None,
            Box::new(move |r| {
                let _ = tx.send_blocking(wrap(gen, http_json(r).and_then(|b| parse(&b))));
            }),
        );
    }

    /// Status, branches, log and stashes; the tab shows again when they land.
    pub fn refresh(&self) {
        self.get("/git/status", |b| {
            #[derive(Deserialize)]
            struct R {
                status: Option<GStatus>,
            }
            serde_json::from_slice::<R>(b).map(|r| r.status).map_err(|e| e.to_string())
        }, Msg::Status);
        self.get("/git/branches", |b| {
            #[derive(Deserialize)]
            struct R {
                branches: Option<GBranches>,
            }
            let r: R = serde_json::from_slice(b).map_err(|e| e.to_string())?;
            Ok(r.branches.unwrap_or_default())
        }, Msg::Branches);
        self.get("/git/log?limit=60", |b| {
            #[derive(Deserialize)]
            struct R {
                commits: Vec<GCommit>,
            }
            serde_json::from_slice::<R>(b).map(|r| r.commits).map_err(|e| e.to_string())
        }, Msg::Log);
        self.get("/git/stashes", |b| {
            #[derive(Deserialize)]
            struct R {
                stashes: Vec<GStash>,
            }
            serde_json::from_slice::<R>(b).map(|r| r.stashes).map_err(|e| e.to_string())
        }, Msg::Stashes);
    }

    fn action(&self, body: serde_json::Value) {
        let Some((client, url)) = self.url("/git/action") else { return };
        let Some(session) = self.session_id() else { return };
        let task = Task::of(&body, self.inner.data.borrow().status.as_ref());
        if let Some(task) = &task {
            let running = match self.inner.tasks.borrow().get(&session) {
                Some(Progress::Running(t)) => Some(t.doing.clone()),
                _ => None,
            };
            if let Some(doing) = running {
                return self.notify(&format!("Still busy: {doing}"), true);
            }
            self.inner.notice.set_visible(false);
            self.inner.tasks.borrow_mut().insert(session.clone(), Progress::Running(task.clone()));
            self.show_progress();
        }
        let tx = self.inner.tx.clone();
        client.http(
            "POST",
            &url,
            Some(body.to_string()),
            Box::new(move |r| {
                let _ = tx.send_blocking(Msg::Action { session, task, result: http_json(r).map(|_| ()) });
            }),
        );
    }

    fn session_id(&self) -> Option<String> {
        self.inner.session.borrow().as_ref().map(|(_, id)| id.clone())
    }

    /// The shown session's task: running, or a result nobody has seen yet.
    fn show_progress(&self) {
        let Some(session) = self.session_id() else { return self.inner.progress.set_visible(false) };
        let mut tasks = self.inner.tasks.borrow_mut();
        let running = match tasks.get(&session) {
            Some(Progress::Running(t)) => Some(format!("{}\u{2026}", t.doing)),
            _ => None,
        };
        self.inner.progress.set_visible(running.is_some());
        if let Some(text) = running {
            self.inner.progress_text.set_text(&text);
        } else if let Some(Progress::Ended { text, failed }) = tasks.remove(&session) {
            drop(tasks);
            self.notify(&text, failed);
        }
    }

    fn action_ended(&self, session: String, task: Option<Task>, result: Result<(), String>) {
        let shown = self.session_id().as_deref() == Some(&session);
        if let Some(task) = task {
            let ended = match result {
                Ok(()) => task.done.map(|text| Progress::Ended { text, failed: false }),
                Err(e) => Some(Progress::Ended { text: e, failed: true }),
            };
            let mut tasks = self.inner.tasks.borrow_mut();
            tasks.remove(&session);
            if let Some(ended) = ended {
                tasks.insert(session, ended);
            }
            drop(tasks);
            self.show_progress();
        } else if let (true, Err(e)) = (shown, result) {
            self.notify(&e, true);
        }
        if shown {
            self.refresh();
        }
    }

    fn on_msg(&self, m: Msg) {
        let i = &self.inner;
        let gen = match &m {
            Msg::Status(g, _) | Msg::Branches(g, _) | Msg::Log(g, _) | Msg::Stashes(g, _) => *g,
            Msg::Diff(..) | Msg::Action { .. } => i.gen.get(),
        };
        if gen != i.gen.get() {
            return;
        }
        match m {
            Msg::Status(_, r) => match r {
                Ok(s) => {
                    {
                        let mut d = i.data.borrow_mut();
                        d.status = s;
                        d.has_status = true;
                    }
                    self.rebuild(0);
                    self.rebuild(1);
                    self.preview_if(&[0, 1]);
                }
                Err(e) => self.notify(&e, true),
            },
            Msg::Branches(_, r) => {
                if let Ok(b) = r {
                    i.data.borrow_mut().branches = b;
                    self.rebuild(2);
                    self.preview_if(&[2]);
                }
            }
            Msg::Log(_, r) => {
                if let Ok(c) = r {
                    i.data.borrow_mut().commits = c;
                    self.rebuild(3);
                    self.preview_if(&[3]);
                }
            }
            Msg::Stashes(_, r) => {
                if let Ok(s) = r {
                    i.data.borrow_mut().stashes = s;
                    self.rebuild(4);
                    self.preview_if(&[4]);
                }
            }
            Msg::Action { session, task, result } => self.action_ended(session, task, result),
            Msg::Diff(req, title, r) => {
                if req != i.diff_req.get() {
                    return;
                }
                match r {
                    Ok(d) => {
                        self.show_diff(&title, &d.lines);
                        let badge = d.base.map(|b| format!("vs {b}"));
                        i.diff_badge.set_visible(badge.is_some());
                        i.diff_badge.set_text(&badge.unwrap_or_default());
                    }
                    Err(e) => self.show_diff(&title, &[diff::Line::new(LineKind::Meta, e)]),
                }
            }
        }
    }

    fn preview_if(&self, sections: &[usize]) {
        if sections.contains(&self.inner.focus.get()) {
            self.preview();
        }
    }

    // ---- lists ----

    fn rebuild_all(&self) {
        for n in 0..5 {
            self.rebuild(n);
        }
    }

    fn rebuild(&self, n: usize) {
        let i = &self.inner;
        let list = &i.sections[n].list;
        let keep = list.selected_row().map(|r| r.index()).unwrap_or(0);
        i.populating.set(true);
        list.remove_all();
        let d = i.data.borrow();
        let mut count = 0;
        let add = |w: &gtk::Widget| {
            let row = gtk::ListBoxRow::new();
            row.set_child(Some(w));
            row.set_focusable(false);
            row.set_activatable(false);
            list.append(&row);
        };
        match n {
            0 => {
                let (a, b) = if d.has_status { status_lines(&d.status) } else { ("loading".into(), String::new()) };
                for (s, c) in [(a, "git-status-1"), (b, "git-status-2")] {
                    if !s.is_empty() {
                        add(row_label(&s, c).upcast_ref());
                    }
                }
            }
            1 => {
                if let Some(s) = &d.status {
                    for f in &s.files {
                        let r = gtk::Box::new(gtk::Orientation::Horizontal, 2);
                        let mk = |c: char, class: &str| {
                            let l = gtk::Label::new(Some(&c.to_string()));
                            l.set_width_chars(1);
                            l.add_css_class("mono");
                            l.add_css_class(class);
                            l
                        };
                        if f.untracked {
                            let l = mk('?', "git-untracked");
                            l.set_label("??");
                            l.set_width_chars(2);
                            r.append(&l);
                        } else {
                            r.append(&mk(code_char(&f.index), "git-staged"));
                            r.append(&mk(code_char(&f.work), "git-unstaged"));
                        }
                        let p = row_label(&f.path, "git-path");
                        p.set_ellipsize(gtk::pango::EllipsizeMode::Start);
                        r.append(&p);
                        add(r.upcast_ref());
                        count += 1;
                    }
                }
                if count == 0 && d.has_status {
                    add(row_label(if d.status.is_some() { "working tree clean" } else { "no repository" }, "muted").upcast_ref());
                    count = 0;
                }
            }
            2 => {
                for b in d.branches.rows(i.remotes_shown.get()) {
                    let r = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    match b {
                        BranchRow::Local(b) => {
                            r.append(&row_label(&format!("{} {}", if b.current { "*" } else { " " }, b.name), "git-branch"));
                            if let Some((mark, class)) = sync_mark(b) {
                                let mark = row_label(&mark, class);
                                mark.set_ellipsize(gtk::pango::EllipsizeMode::None);
                                r.append(&mark);
                            }
                        }
                        BranchRow::Remote { name, branches } => {
                            r.append(&row_label(name, "git-remote"));
                            r.append(&row_label(&format!("{branches}"), "muted"));
                        }
                        BranchRow::RemoteBranch { short, .. } => r.append(&row_label(&format!("  {short}"), "git-branch")),
                    }
                    add(r.upcast_ref());
                    count += 1;
                }
                if count == 0 && i.remotes_shown.get() {
                    add(row_label("no remotes", "muted").upcast_ref());
                }
            }
            3 => {
                for c in &d.commits {
                    let r = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    r.append(&row_label(&c.sha.chars().take(7).collect::<String>(), c.sha_class()));
                    r.append(&row_label(&c.subject, "git-subject"));
                    add(r.upcast_ref());
                    count += 1;
                }
            }
            _ => {
                for s in &d.stashes {
                    add(row_label(&format!("{}: {}", s.name, s.message), "git-subject").upcast_ref());
                    count += 1;
                }
                if d.stashes.is_empty() && d.has_status {
                    add(row_label("no stashes", "muted").upcast_ref());
                }
            }
        }
        drop(d);
        if n > 0 && count > 0 {
            if let Some(row) = list.row_at_index(keep.min(count - 1)) {
                list.select_row(Some(&row));
            }
        }
        i.populating.set(false);
    }

    fn items_len(&self, n: usize) -> usize {
        let d = self.inner.data.borrow();
        match n {
            1 => d.status.as_ref().map(|s| s.files.len()).unwrap_or(0),
            2 => d.branches.rows(self.inner.remotes_shown.get()).len(),
            3 => d.commits.len(),
            4 => d.stashes.len(),
            _ => 0,
        }
    }

    fn selected(&self, n: usize) -> Option<usize> {
        let len = self.items_len(n);
        self.inner.sections[n].list.selected_row().map(|r| r.index() as usize).filter(|i| *i < len)
    }

    pub fn set_focus(&self, n: usize) {
        let i = &self.inner;
        i.focus.set(n);
        i.diff_focus.set(false);
        for (k, s) in i.sections.iter().enumerate() {
            if k == n {
                s.frame.add_css_class("focused");
            } else {
                s.frame.remove_css_class("focused");
            }
        }
        i.diff_frame.remove_css_class("focused");
        self.preview();
    }

    /// `3` again, as lazygit's box number goes on to the box's next tab.
    fn toggle_remotes(&self) {
        let i = &self.inner;
        i.remotes_shown.set(!i.remotes_shown.get());
        self.draw_branches_title();
        i.sections[2].list.unselect_all();
        self.rebuild(2);
        self.preview_if(&[2]);
    }

    fn draw_branches_title(&self) {
        let tab = |name: &str, on: bool| if on { name.to_string() } else { format!("<span alpha=\"50%\">{name}</span>") };
        let remotes = self.inner.remotes_shown.get();
        let title = format!("3 {} \u{b7} {}", tab("Branches", !remotes), tab("Remotes", remotes));
        self.inner.sections[2].title.set_markup(&title);
    }

    fn set_diff_focus(&self, on: bool) {
        let i = &self.inner;
        i.diff_focus.set(on);
        for (k, s) in i.sections.iter().enumerate() {
            if k == i.focus.get() && !on {
                s.frame.add_css_class("focused");
            } else {
                s.frame.remove_css_class("focused");
            }
        }
        if on {
            i.diff_frame.add_css_class("focused");
        } else {
            i.diff_frame.remove_css_class("focused");
        }
    }

    fn move_selection(&self, delta: i32, absolute: Option<i32>) {
        let n = self.inner.focus.get();
        let len = self.items_len(n) as i32;
        if len == 0 {
            return;
        }
        let cur = self.selected(n).unwrap_or(0) as i32;
        let target = absolute.unwrap_or(cur + delta);
        let target = target.clamp(0, len - 1);
        if let Some(row) = self.inner.sections[n].list.row_at_index(target) {
            self.inner.sections[n].list.select_row(Some(&row));
            self.inner.sections[n].scroll.into_view(&row);
        }
    }

    // ---- diff ----

    fn preview(&self) {
        let i = &self.inner;
        // Before anything else, so a slow answer can't replace an empty preview.
        let req = i.diff_req.get() + 1;
        i.diff_req.set(req);
        let n = i.focus.get();
        let mb = i.merge_base.get();
        let base = if mb { "/git/diff?mergeBase=1".to_string() } else { "/git/diff?context=3".to_string() };
        let d = i.data.borrow();
        let (url, title) = match n {
            1 => match self.selected(1).and_then(|k| d.status.as_ref().map(|s| s.files[k].clone())) {
                Some(f) if mb => (format!("{base}&path={}", enc(&f.path)), f.path),
                Some(f) => (diff_path(&base, &f), f.path),
                None if mb => (base, "branch changes".to_string()),
                None => {
                    drop(d);
                    self.show_diff("", &[]);
                    return;
                }
            },
            2 => match self.selected(2).and_then(|k| match d.branches.rows(i.remotes_shown.get()).swap_remove(k) {
                BranchRow::Local(b) => Some(b.name.clone()),
                BranchRow::RemoteBranch { name, .. } => Some(name.to_string()),
                BranchRow::Remote { .. } => None,
            }) {
                Some(name) if !mb => (format!("{base}&commit={}", enc(&name)), name),
                _ if mb => (base, "branch changes".to_string()),
                _ => (String::new(), String::new()),
            },
            3 => match self.selected(3).map(|k| d.commits[k].clone()) {
                Some(c) if !mb => (format!("{base}&commit={}", enc(&c.sha)), format!("{}  {}", c.sha.chars().take(7).collect::<String>(), c.subject)),
                _ if mb => (base, "branch changes".to_string()),
                _ => (String::new(), String::new()),
            },
            4 => match self.selected(4).map(|k| d.stashes[k].clone()) {
                Some(s) => (format!("{base}&stash={}", enc(&s.name)), s.name),
                None => (String::new(), String::new()),
            },
            _ => (if mb { base } else { "/git/diff".to_string() }, if mb { "branch changes".to_string() } else { "working tree".to_string() }),
        };
        drop(d);
        if url.is_empty() {
            self.show_diff("", &[]);
            return;
        }
        let Some((client, full)) = self.url(&url) else { return };
        let tx = i.tx.clone();
        client.http(
            "GET",
            &full,
            None,
            Box::new(move |r| {
                let res = http_json(r).and_then(|b| serde_json::from_slice::<DiffResp>(&b).map_err(|e| e.to_string()));
                // Colouring a long diff takes a moment, and this is the client's own thread.
                std::thread::spawn(move || {
                    let rendered = res.map(|d| RenderedDiff { lines: diff::render(&d.diff.unwrap_or_default(), &title), base: d.base });
                    let _ = tx.send_blocking(Msg::Diff(req, title, rendered));
                });
            }),
        );
    }

    fn show_diff(&self, title: &str, lines: &[diff::Line]) {
        let i = &self.inner;
        i.diff_title.set_text(title);
        i.diff_badge.set_visible(i.merge_base.get());
        if i.merge_base.get() {
            i.diff_badge.set_text("vs merge base");
        }
        *i.hunks.borrow_mut() = diff::hunk_lines(lines);
        let buf = i.view.buffer();
        if lines.is_empty() && !title.is_empty() {
            buf.set_text("no changes");
            buf.apply_tag(&i.tags.meta, &buf.start_iter(), &buf.end_iter());
        } else {
            buf.set_text(&lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n"));
        }
        for (n, line) in lines.iter().enumerate() {
            let tag = |tag: &gtk::TextTag, range: &std::ops::Range<usize>| {
                let at = |byte: usize| buf.iter_at_line_index(n as i32, byte as i32);
                if let (Some(from), Some(to)) = (at(range.start), at(range.end)) {
                    buf.apply_tag(tag, &from, &to);
                }
            };
            if let Some(t) = i.tags.line(line.kind) {
                tag(t, &(0..line.text.len()));
            }
            for (range, token) in &line.tokens {
                tag(i.tags.token(*token, line.kind), range);
            }
            let words = if line.kind == LineKind::Add { &i.tags.added_words } else { &i.tags.removed_words };
            for range in &line.changed {
                tag(words, range);
            }
        }
        i.diff_scroll.cancel();
        i.scroller.vadjustment().set_value(0.0);
    }

    fn top_line(&self) -> usize {
        let v = &self.inner.view;
        let y = self.inner.diff_scroll.destination() as i32;
        v.line_at_y(y).0.line().max(0) as usize
    }

    fn scroll_to_line(&self, line: usize) {
        let i = &self.inner;
        if let Some(iter) = i.view.buffer().iter_at_line(line as i32) {
            let (y, _) = i.view.line_yrange(&iter);
            i.diff_scroll.to(y as f64);
        }
    }

    fn jump_hunk(&self, forward: bool) {
        let cur = self.top_line();
        let h = self.inner.hunks.borrow();
        let t = if forward { diff::next_hunk(&h, cur) } else { diff::prev_hunk(&h, cur) };
        drop(h);
        if let Some(t) = t {
            self.scroll_to_line(t);
        }
    }

    fn scroll_diff(&self, rows: f64) {
        let line_h = {
            let it = self.inner.view.buffer().start_iter();
            self.inner.view.line_yrange(&it).1.max(12) as f64
        };
        self.inner.diff_scroll.by(rows * line_h);
    }

    pub fn set_theme(&self, theme: &Theme) {
        self.inner.tags.set_theme(theme);
    }

    // ---- notices, confirm, commit entry ----

    fn notify(&self, msg: &str, err: bool) {
        let i = &self.inner;
        i.notice.set_text(msg);
        i.notice.set_visible(true);
        if err {
            i.notice.add_css_class("error");
        } else {
            i.notice.remove_css_class("error");
        }
        let g = i.notice_gen.get() + 1;
        i.notice_gen.set(g);
        let w = Rc::downgrade(&self.inner);
        glib::timeout_add_local_once(std::time::Duration::from_secs(6), move || {
            if let Some(inner) = w.upgrade() {
                if inner.notice_gen.get() == g {
                    inner.notice.set_visible(false);
                }
            }
        });
    }

    pub fn set_confirm(&self, f: Rc<dyn Fn(&str, Box<dyn FnOnce(bool)>)>) {
        *self.inner.confirm.borrow_mut() = Some(f);
    }

    fn confirm(&self, prompt: &str, then: impl FnOnce() + 'static) {
        let f = self.inner.confirm.borrow().clone();
        match f {
            Some(f) => f(prompt, Box::new(move |ok| if ok { then() })),
            None => then(),
        }
    }

    fn open_commit_entry(&self) {
        let i = &self.inner;
        i.bottom.set_visible_child_name("commit");
        i.commit_entry.set_text("");
        i.commit_entry.grab_focus();
    }

    fn close_commit_entry(&self) {
        let i = &self.inner;
        let had = entry_focused(&i.commit_entry);
        i.bottom.set_visible_child_name("hints");
        if had {
            i.root.grab_focus();
        }
    }

    pub fn commit_open(&self) -> bool {
        self.inner.bottom.visible_child_name().as_deref() == Some("commit")
    }

    pub fn grab_focus(&self) {
        if self.commit_open() {
            self.inner.commit_entry.grab_focus();
        } else {
            self.inner.root.grab_focus();
        }
    }

    pub fn has_focus(&self) -> bool {
        self.inner.root.has_focus() || entry_focused(&self.inner.commit_entry)
    }

    pub fn in_entry(&self) -> bool {
        entry_focused(&self.inner.commit_entry)
    }

    // ---- actions ----

    pub fn handle_action(&self, a: &str) -> bool {
        let i = &self.inner;
        let dfocus = i.diff_focus.get();
        match a {
            "git.status" => self.set_focus(0),
            "git.files" => self.set_focus(1),
            "git.branches" if i.focus.get() == 2 && !dfocus => self.toggle_remotes(),
            "git.branches" => self.set_focus(2),
            "git.commits" => self.set_focus(3),
            "git.stash" => self.set_focus(4),
            "list.down" if dfocus => self.scroll_diff(3.0),
            "list.up" if dfocus => self.scroll_diff(-3.0),
            "list.half_down" if dfocus => i.diff_scroll.half_page(true),
            "list.half_up" if dfocus => i.diff_scroll.half_page(false),
            "list.top" if dfocus => i.diff_scroll.top(),
            "list.bottom" if dfocus => i.diff_scroll.bottom(),
            "list.down" => self.move_selection(1, None),
            "list.up" => self.move_selection(-1, None),
            "list.half_down" => self.move_selection(8, None),
            "list.half_up" => self.move_selection(-8, None),
            "list.top" => self.move_selection(0, Some(0)),
            "list.bottom" => self.move_selection(0, Some(i32::MAX / 2)),
            "git.open" => self.open(),
            "git.stage" => self.stage_selected(),
            "git.stage_all" => {
                let all = i.data.borrow().status.as_ref().map(|s| s.unstaged + s.untracked == 0 && s.staged > 0).unwrap_or(false);
                self.action(serde_json::json!({"type": if all { "unstage_all" } else { "stage_all" }}));
            }
            "git.commit" => self.open_commit_entry(),
            "git.pull" => self.action(serde_json::json!({"type": "pull"})),
            "git.push" => self.push(),
            "git.discard" => self.discard(),
            "git.next_hunk" => self.jump_hunk(true),
            "git.prev_hunk" => self.jump_hunk(false),
            "git.merge_base" => {
                i.merge_base.set(!i.merge_base.get());
                self.preview();
            }
            "mode.normal" if self.commit_open() => self.close_commit_entry(),
            _ => return false,
        }
        true
    }

    fn open(&self) {
        let i = &self.inner;
        if i.diff_focus.get() {
            self.set_diff_focus(false);
            return;
        }
        self.preview();
        self.set_diff_focus(true);
    }

    fn stage_selected(&self) {
        let i = &self.inner;
        match i.focus.get() {
            1 => {
                let Some(f) = self.selected(1).and_then(|k| i.data.borrow().status.as_ref().map(|s| s.files[k].clone())) else { return };
                let unstaged = f.untracked || (!f.work.is_empty() && f.work != ".") || f.unmerged;
                let t = if unstaged { "stage" } else { "unstage" };
                self.action(serde_json::json!({"type": t, "paths": [f.path]}));
            }
            2 => {
                let Some(k) = self.selected(2) else { return };
                let Some((branch, from)) = i.data.borrow().branches.checkout(i.remotes_shown.get(), k) else { return };
                let mut body = serde_json::json!({"type": "checkout", "branch": branch});
                if let Some(from) = from {
                    body["create"] = true.into();
                    body["from"] = from.into();
                }
                let t = self.clone();
                self.confirm(&format!("Check out {branch}?"), move || t.action(body));
            }
            4 => {
                let Some(s) = self.selected(4).map(|k| i.data.borrow().stashes[k].clone()) else { return };
                self.action(serde_json::json!({"type": "stash_apply", "ref": s.name}));
            }
            _ => {}
        }
    }

    fn push(&self) {
        let st = self.inner.data.borrow().status.clone();
        let Some(s) = st else { return };
        let target = push_target(&s);
        let branch = s.branch.clone().unwrap_or_default();
        let mut body = serde_json::json!({"type": "push"});
        if s.upstream.is_none() {
            body["setUpstream"] = true.into();
            if let Some(r) = &s.default_remote {
                body["remote"] = r.clone().into();
            }
        }
        let t = self.clone();
        self.confirm(&format!("Push {branch} to {target}?"), move || t.action(body));
    }

    fn discard(&self) {
        let i = &self.inner;
        if i.focus.get() != 1 {
            return;
        }
        let Some(f) = self.selected(1).and_then(|k| i.data.borrow().status.as_ref().map(|s| s.files[k].clone())) else { return };
        let t = self.clone();
        let path = f.path.clone();
        self.confirm(&format!("Discard changes to {path}?"), move || t.action(serde_json::json!({"type": "discard", "paths": [path]})));
    }
}

fn row_label(text: &str, class: &str) -> gtk::Label {
    let l = gtk::Label::new(Some(text));
    l.set_xalign(0.0);
    l.set_ellipsize(gtk::pango::EllipsizeMode::End);
    l.add_css_class("mono");
    l.add_css_class(class);
    l
}

/// Body of a successful reply, or the daemon's message for a failed one.
fn http_json(r: Result<HttpResponse, String>) -> Result<Vec<u8>, String> {
    let r = r?;
    if (200..300).contains(&r.status) {
        return Ok(r.body);
    }
    #[derive(Deserialize)]
    struct E {
        message: Option<String>,
        error: Option<String>,
    }
    let msg = serde_json::from_slice::<E>(&r.body).ok().and_then(|e| e.message.or(e.error));
    Err(msg.unwrap_or_else(|| format!("request failed ({})", r.status)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_branches_sit_under_their_remote() {
        let branch = |name: &str| GBranch { name: name.into(), ..Default::default() };
        let b = GBranches {
            local: vec![branch("main")],
            remote: vec![branch("origin/main"), branch("fork/main"), branch("origin/feat/x"), branch("origin-old/main")],
            remotes: vec!["fork".into(), "origin".into(), "empty".into()],
        };
        assert_eq!(b.rows(false), [BranchRow::Local(&branch("main"))]);
        let shown: Vec<String> = b
            .rows(true)
            .iter()
            .map(|r| match r {
                BranchRow::Remote { name, branches } => format!("{name} {branches}"),
                BranchRow::RemoteBranch { short, .. } => format!("- {short}"),
                BranchRow::Local(_) => unreachable!(),
            })
            .collect();
        assert_eq!(b.checkout(true, 4), Some(("feat/x".into(), Some("origin/feat/x".into()))));
        assert_eq!(b.checkout(true, 1), Some(("main".into(), None)), "the local one that exists");
        assert_eq!(b.checkout(true, 0), None);
        assert_eq!(shown, ["fork 1", "- main", "origin 2", "- main", "- feat/x", "empty 0"]);
    }

    #[test]
    fn branches_are_marked_against_their_upstream() {
        let b = |ahead, behind, gone| GBranch { upstream: Some("origin/x".into()), ahead, behind, gone, ..Default::default() };
        assert_eq!(sync_mark(&GBranch::default()), None);
        assert_eq!(sync_mark(&b(0, 0, false)).unwrap().0, "\u{2713}");
        assert_eq!(sync_mark(&b(2, 1, false)).unwrap().0, "\u{2191}2\u{2193}1");
        assert_eq!(sync_mark(&b(0, 0, true)).unwrap().0, "gone");
    }

    #[test]
    fn only_slow_actions_are_waited_for() {
        let status = GStatus { branch: Some("main".into()), default_remote: Some("origin".into()), ..Default::default() };
        let task = |action: &str| Task::of(&serde_json::json!({ "type": action, "branch": "x" }), Some(&status));
        assert_eq!(task("push").unwrap().doing, "Pushing main to origin");
        assert_eq!(task("push").unwrap().done.unwrap(), "Pushed main to origin");
        assert_eq!(task("checkout").unwrap(), Task { doing: "Checking out x".into(), done: None });
        assert_eq!(task("stage"), None);
    }

    #[test]
    fn status_summary() {
        let s = GStatus {
            branch: Some("feat/x".into()),
            upstream: Some(GUpstream { name: "origin/feat/x".into(), ahead: 1, behind: 0 }),
            ..Default::default()
        };
        let (a, b) = status_lines(&Some(s));
        assert!(a.contains("feat/x") && a.contains("origin/feat/x"));
        assert_eq!(b, "\u{2191}1 one commit to push");
        assert_eq!(status_lines(&None).0, "not a git repository");
    }

    #[test]
    fn status_json_shape() {
        let j = r#"{"status":{"root":"/r","prefix":"","branch":"main","head":"abc","upstream":null,"staged":1,"unstaged":0,"untracked":0,"conflicted":0,"files":[{"path":"a.rs","index":"M","work":"."}],"truncated":false,"operation":null,"stashes":0,"remotes":[],"defaultRemote":"origin"}}"#;
        #[derive(Deserialize)]
        struct R {
            status: Option<GStatus>,
        }
        let r: R = serde_json::from_str(j).unwrap();
        let s = r.status.unwrap();
        assert_eq!(s.files[0].path, "a.rs");
        assert_eq!(s.default_remote.as_deref(), Some("origin"));
        assert_eq!(diff_path("/git/diff?x=1", &s.files[0]), "/git/diff?x=1&path=a.rs&staged=1");
    }

    #[test]
    fn http_errors_use_the_daemon_message() {
        let r = HttpResponse { status: 422, content_type: None, body: br#"{"error":"git_failed","message":"nothing to commit"}"#.to_vec() };
        assert_eq!(http_json(Ok(r)).unwrap_err(), "nothing to commit");
    }
}
