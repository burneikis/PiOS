//! Git tab: lazygit-style boxes on the left, the diff on the right. All data
//! comes from the daemon's /git routes through `Client::http`.
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::sync::Arc;

use gtk::glib;
use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::{Client, HttpResponse};
use picode_core::theme::Theme;
use serde::Deserialize;

use super::ui::{enc, hint_row, rgba};
use crate::ui::entry_focused;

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

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GBranch {
    pub name: String,
    pub remote: bool,
    pub current: bool,
    pub sha: String,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(default)]
pub struct GCommit {
    pub sha: String,
    pub subject: String,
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

// ---- diff parsing (pure) ----

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    Meta,
    Hunk,
    Add,
    Del,
    Ctx,
}

pub fn classify(line: &str, in_hunk: bool) -> LineKind {
    if line.starts_with("@@") {
        LineKind::Hunk
    } else if !in_hunk {
        LineKind::Meta
    } else if line.starts_with('+') {
        LineKind::Add
    } else if line.starts_with('-') {
        LineKind::Del
    } else {
        LineKind::Ctx
    }
}

/// Kind of every line; "diff --git" starts a new file's header section.
pub fn parse_diff(text: &str) -> Vec<(LineKind, &str)> {
    let mut in_hunk = false;
    let mut out = Vec::new();
    for l in text.lines() {
        if l.starts_with("diff ") {
            in_hunk = false;
        }
        let k = classify(l, in_hunk);
        if k == LineKind::Hunk {
            in_hunk = true;
        }
        out.push((k, l));
    }
    out
}

pub fn hunk_lines(lines: &[(LineKind, &str)]) -> Vec<usize> {
    lines.iter().enumerate().filter(|(_, (k, _))| *k == LineKind::Hunk).map(|(i, _)| i).collect()
}

/// First hunk header below `line`.
pub fn next_hunk(hunks: &[usize], line: usize) -> Option<usize> {
    hunks.iter().copied().find(|h| *h > line)
}

/// Last hunk header above `line`.
pub fn prev_hunk(hunks: &[usize], line: usize) -> Option<usize> {
    hunks.iter().copied().rev().find(|h| *h < line)
}

/// "+52 -9" style counts of a diff.
pub fn diff_counts(lines: &[(LineKind, &str)]) -> (usize, usize) {
    let a = lines.iter().filter(|(k, _)| *k == LineKind::Add).count();
    let d = lines.iter().filter(|(k, _)| *k == LineKind::Del).count();
    (a, d)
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

// ---- widget ----

const SECTIONS: [&str; 5] = ["Status", "Files", "Branches", "Commits", "Stash"];

enum Msg {
    Status(u64, Result<Option<GStatus>, String>),
    Branches(u64, Result<Vec<GBranch>, String>),
    Log(u64, Result<Vec<GCommit>, String>),
    Stashes(u64, Result<Vec<GStash>, String>),
    Diff(u64, String, Result<DiffResp, String>),
    Action(u64, Result<Option<GStatus>, String>),
}

struct Section {
    frame: gtk::Box,
    list: gtk::ListBox,
}

#[derive(Default)]
struct Data {
    status: Option<GStatus>,
    has_status: bool,
    branches: Vec<GBranch>,
    commits: Vec<GCommit>,
    stashes: Vec<GStash>,
}

struct DiffColors {
    add: gtk::gdk::RGBA,
    del: gtk::gdk::RGBA,
    hunk: gtk::gdk::RGBA,
    meta: gtk::gdk::RGBA,
    text: gtk::gdk::RGBA,
}

struct Inner {
    root: gtk::Box,
    sections: Vec<Section>,
    diff_frame: gtk::Box,
    diff_title: gtk::Label,
    diff_badge: gtk::Label,
    view: gtk::TextView,
    scroller: gtk::ScrolledWindow,
    commit_entry: gtk::Entry,
    bottom: gtk::Stack,
    notice: gtk::Label,
    tags: [gtk::TextTag; 5],
    focus: Cell<usize>,
    populating: Cell<bool>,
    data: RefCell<Data>,
    session: RefCell<Option<(Arc<Client>, String)>>,
    gen: Cell<u64>,
    diff_req: Cell<u64>,
    merge_base: Cell<bool>,
    diff_focus: Cell<bool>,
    hunks: RefCell<Vec<usize>>,
    notice_gen: Cell<u64>,
    confirm: RefCell<Option<Rc<dyn Fn(&str, Box<dyn FnOnce(bool)>)>>>,
    tx: async_channel::Sender<Msg>,
    colors: RefCell<DiffColors>,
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
            sections.push(Section { frame, list });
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
        let tags = ["add", "del", "hunk", "meta", "ctx"].map(|n| {
            let t = gtk::TextTag::new(Some(n));
            table.add(&t);
            t
        });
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
        root.append(&notice);
        root.append(&bottom);

        let (tx, rx) = async_channel::unbounded::<Msg>();
        let dark = |h: &str| rgba(picode_core::theme::Rgb::from_hex(h).unwrap());
        let inner = Rc::new(Inner {
            root,
            sections,
            diff_frame,
            diff_title,
            diff_badge,
            view,
            scroller,
            commit_entry,
            bottom,
            notice,
            tags,
            focus: Cell::new(1),
            populating: Cell::new(false),
            data: RefCell::new(Data::default()),
            session: RefCell::new(None),
            gen: Cell::new(0),
            diff_req: Cell::new(0),
            merge_base: Cell::new(false),
            diff_focus: Cell::new(false),
            hunks: RefCell::new(Vec::new()),
            notice_gen: Cell::new(0),
            confirm: RefCell::new(None),
            tx,
            colors: RefCell::new(DiffColors {
                add: dark("#16301f"),
                del: dark("#3a1a1c"),
                hunk: dark("#8fa3b8"),
                meta: dark("#6b6b6b"),
                text: dark("#d4d4d4"),
            }),
        });
        let tab = GitTab { inner };
        tab.apply_tag_colors();
        tab.wire();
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
        *i.session.borrow_mut() = s;
        self.close_commit_entry();
        self.rebuild_all();
        self.show_diff("", "");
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
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Bs {
                local: Vec<GBranch>,
                remote: Vec<GBranch>,
            }
            #[derive(Deserialize)]
            struct R {
                branches: Option<Bs>,
            }
            let r: R = serde_json::from_slice(b).map_err(|e| e.to_string())?;
            let b = r.branches.unwrap_or_default();
            Ok(b.local.into_iter().chain(b.remote).collect())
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
        let (tx, gen) = (self.inner.tx.clone(), self.inner.gen.get());
        client.http(
            "POST",
            &url,
            Some(body.to_string()),
            Box::new(move |r| {
                let res = http_json(r).and_then(|b| {
                    #[derive(Deserialize)]
                    struct R {
                        status: Option<GStatus>,
                    }
                    serde_json::from_slice::<R>(&b).map(|r| r.status).map_err(|e| e.to_string())
                });
                let _ = tx.send_blocking(Msg::Action(gen, res));
            }),
        );
    }

    fn on_msg(&self, m: Msg) {
        let i = &self.inner;
        let gen = match &m {
            Msg::Status(g, _) | Msg::Branches(g, _) | Msg::Log(g, _) | Msg::Stashes(g, _) | Msg::Action(g, _) => *g,
            Msg::Diff(..) => i.gen.get(),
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
            Msg::Action(_, r) => {
                match r {
                    Ok(_) => {}
                    Err(e) => self.notify(&e, true),
                }
                self.refresh();
            }
            Msg::Diff(req, title, r) => {
                if req != i.diff_req.get() {
                    return;
                }
                match r {
                    Ok(d) => {
                        let text = d.diff.unwrap_or_default();
                        self.show_diff(&title, &text);
                        let badge = d.base.map(|b| format!("vs {b}"));
                        i.diff_badge.set_visible(badge.is_some());
                        i.diff_badge.set_text(&badge.unwrap_or_default());
                    }
                    Err(e) => self.show_diff(&title, &format!("{e}\n")),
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
                for b in &d.branches {
                    let l = row_label(&format!("{} {}", if b.current { "*" } else { " " }, b.name), if b.remote { "muted" } else { "git-branch" });
                    add(l.upcast_ref());
                    count += 1;
                }
            }
            3 => {
                for c in &d.commits {
                    let r = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    r.append(&row_label(&c.sha.chars().take(7).collect::<String>(), "git-sha"));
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
            2 => d.branches.len(),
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
            // Keep the row visible in its scroller.
            row.grab_focus();
            self.inner.root.grab_focus();
        }
    }

    // ---- diff ----

    fn preview(&self) {
        let i = &self.inner;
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
                    self.show_diff("", "");
                    return;
                }
            },
            2 => match self.selected(2).map(|k| d.branches[k].clone()) {
                Some(b) if !mb => (format!("{base}&commit={}", enc(&b.name)), b.name),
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
            self.show_diff("", "");
            return;
        }
        let req = i.diff_req.get() + 1;
        i.diff_req.set(req);
        let Some((client, full)) = self.url(&url) else { return };
        let tx = i.tx.clone();
        client.http(
            "GET",
            &full,
            None,
            Box::new(move |r| {
                let res = http_json(r).and_then(|b| serde_json::from_slice::<DiffResp>(&b).map_err(|e| e.to_string()));
                let _ = tx.send_blocking(Msg::Diff(req, title, res));
            }),
        );
    }

    fn show_diff(&self, title: &str, text: &str) {
        let i = &self.inner;
        i.diff_title.set_text(title);
        i.diff_badge.set_visible(i.merge_base.get());
        if i.merge_base.get() {
            i.diff_badge.set_text("vs merge base");
        }
        let buf = i.view.buffer();
        buf.set_text("");
        let lines = parse_diff(text);
        *i.hunks.borrow_mut() = hunk_lines(&lines);
        let mut iter = buf.end_iter();
        if lines.is_empty() && !title.is_empty() {
            buf.insert_with_tags_by_name(&mut iter, "no changes", &["meta"]);
        }
        let n = lines.len();
        for (k, (kind, l)) in lines.iter().enumerate() {
            let tag = match kind {
                LineKind::Add => "add",
                LineKind::Del => "del",
                LineKind::Hunk => "hunk",
                LineKind::Meta => "meta",
                LineKind::Ctx => "ctx",
            };
            buf.insert_with_tags_by_name(&mut iter, l, &[tag]);
            if k + 1 < n {
                buf.insert(&mut iter, "\n");
            }
        }
        i.scroller.vadjustment().set_value(0.0);
    }

    fn top_line(&self) -> usize {
        let v = &self.inner.view;
        let y = self.inner.scroller.vadjustment().value() as i32;
        v.line_at_y(y).0.line().max(0) as usize
    }

    fn scroll_to_line(&self, line: usize) {
        let i = &self.inner;
        if let Some(iter) = i.view.buffer().iter_at_line(line as i32) {
            let (y, _) = i.view.line_yrange(&iter);
            i.scroller.vadjustment().set_value(y as f64);
        }
    }

    fn jump_hunk(&self, forward: bool) {
        let cur = self.top_line();
        let h = self.inner.hunks.borrow();
        let t = if forward { next_hunk(&h, cur) } else { prev_hunk(&h, cur) };
        drop(h);
        if let Some(t) = t {
            self.scroll_to_line(t);
        }
    }

    fn scroll_diff(&self, rows: f64) {
        let adj = self.inner.scroller.vadjustment();
        let line_h = {
            let it = self.inner.view.buffer().start_iter();
            self.inner.view.line_yrange(&it).1.max(12) as f64
        };
        let v = (adj.value() + rows * line_h).clamp(adj.lower(), (adj.upper() - adj.page_size()).max(0.0));
        adj.set_value(v);
    }

    fn scroll_diff_page(&self, dir: f64) {
        let adj = self.inner.scroller.vadjustment();
        let v = (adj.value() + dir * adj.page_size() / 2.0).clamp(adj.lower(), (adj.upper() - adj.page_size()).max(0.0));
        adj.set_value(v);
    }

    fn apply_tag_colors(&self) {
        let i = &self.inner;
        let c = i.colors.borrow();
        let set = |t: &gtk::TextTag, fg: Option<&gtk::gdk::RGBA>, bg: Option<&gtk::gdk::RGBA>| {
            t.set_foreground_rgba(fg);
            t.set_paragraph_background_rgba(bg);
        };
        set(&i.tags[0], Some(&c.text), Some(&c.add));
        set(&i.tags[1], Some(&c.text), Some(&c.del));
        set(&i.tags[2], Some(&c.hunk), None);
        set(&i.tags[3], Some(&c.meta), None);
        set(&i.tags[4], Some(&c.text), None);
    }

    pub fn set_theme(&self, theme: &Theme) {
        let g = |k: &str, d: gtk::gdk::RGBA| theme.color(k).map(rgba).unwrap_or(d);
        {
            let mut c = self.inner.colors.borrow_mut();
            c.add = g("add-bg", c.add);
            c.del = g("del-bg", c.del);
            c.hunk = g("num", c.hunk);
            c.meta = g("comment", c.meta);
            c.text = g("text", c.text);
        }
        self.apply_tag_colors();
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
            "git.branches" => self.set_focus(2),
            "git.commits" => self.set_focus(3),
            "git.stash" => self.set_focus(4),
            "list.down" if dfocus => self.scroll_diff(3.0),
            "list.up" if dfocus => self.scroll_diff(-3.0),
            "list.half_down" if dfocus => self.scroll_diff_page(1.0),
            "list.half_up" if dfocus => self.scroll_diff_page(-1.0),
            "list.top" if dfocus => i.scroller.vadjustment().set_value(0.0),
            "list.bottom" if dfocus => {
                let adj = i.scroller.vadjustment();
                adj.set_value(adj.upper());
            }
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
                let Some(b) = self.selected(2).map(|k| i.data.borrow().branches[k].clone()) else { return };
                if b.current {
                    return;
                }
                let name = b.name.clone();
                self.confirm(&format!("Check out {name}?"), {
                    let t = self.clone();
                    move || t.action(serde_json::json!({"type": "checkout", "branch": name}))
                });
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
        let target = s.upstream.as_ref().map(|u| u.name.clone()).or(s.default_remote.clone()).unwrap_or_else(|| "the remote".into());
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

    const DIFF: &str = "diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -1,3 +1,4 @@ fn x\n ctx\n-old\n+new\n+more\n@@ -10,2 +11,2 @@\n a\n-b\n+c\n";

    #[test]
    fn classifies_lines() {
        let l = parse_diff(DIFF);
        let kinds: Vec<_> = l.iter().map(|(k, _)| *k).collect();
        use LineKind::*;
        assert_eq!(kinds, vec![Meta, Meta, Meta, Meta, Hunk, Ctx, Del, Add, Add, Hunk, Ctx, Del, Add]);
        assert_eq!(diff_counts(&l), (3, 2));
    }

    #[test]
    fn file_header_dashes_are_not_changes() {
        // "--- a/f" before the first hunk is a header, not a deletion.
        let l = parse_diff("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-x\n+y\n");
        assert_eq!(diff_counts(&l), (1, 1));
    }

    #[test]
    fn hunk_navigation() {
        let l = parse_diff(DIFF);
        let h = hunk_lines(&l);
        assert_eq!(h, vec![4, 9]);
        assert_eq!(next_hunk(&h, 0), Some(4));
        assert_eq!(next_hunk(&h, 4), Some(9));
        assert_eq!(next_hunk(&h, 9), None);
        assert_eq!(prev_hunk(&h, 9), Some(4));
        assert_eq!(prev_hunk(&h, 4), None);
        assert_eq!(prev_hunk(&h, 12), Some(9));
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
