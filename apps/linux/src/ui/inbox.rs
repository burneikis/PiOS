//! The inbox column: groups with counts, one row per session.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::inbox::InboxModel;
use picode_core::keymap::Context;
use picode_protocol::{InboxState, SessionMode, SessionRow};

use super::{age, dot, hbox, kbd, label, project_name, spacer, vbox};
use super::scroll::SmoothScroll;
use crate::keys::{hint, only_with_hints};

pub fn mode_name(m: &SessionMode) -> &'static str {
    match m {
        SessionMode::Full => "Full",
        SessionMode::Plain => "Plain",
        SessionMode::Bare => "Bare",
    }
}

pub const INBOX_MIN_WIDTH: i32 = 200;

/// What the cursor can be on.
#[derive(Clone, Debug, PartialEq)]
enum Stop {
    Session(String),
    /// A session not started yet.
    Draft(String),
    /// The heading of a folded group.
    Heading(InboxState),
}

#[derive(Clone, Debug, Hash, PartialEq)]
pub struct DraftRow {
    pub id: String,
    pub title: String,
    pub sub: String,
}

pub struct InboxView {
    pub root: gtk::Box,
    /// Whose sessions these are; leads back to the host list.
    pub host: gtk::Box,
    host_dot: gtk::Box,
    host_name: gtk::Label,
    host_note: gtk::Label,
    pub focus: gtk::ScrolledWindow,
    scroll: SmoothScroll,
    body: gtk::Box,
    rows: RefCell<Vec<(Stop, gtk::Widget)>>,
    cursor: RefCell<Option<Stop>>,
    opened: RefCell<Option<Stop>>,
    drafts: RefCell<Vec<DraftRow>>,
    on_click: Rc<RefCell<Option<Rc<dyn Fn(String)>>>>,
    on_resolve: Rc<RefCell<Option<Rc<dyn Fn(String)>>>>,
    on_fold: Rc<RefCell<Option<Rc<dyn Fn(InboxState)>>>>,
    on_draft: Rc<RefCell<Option<Rc<dyn Fn(String)>>>>,
    fingerprint: Cell<u64>,
}

impl InboxView {
    pub fn new() -> InboxView {
        let root = vbox(0);
        root.add_css_class("inbox");
        root.set_size_request(INBOX_MIN_WIDTH, -1);
        root.set_hexpand(false);
        let head = hbox(8);
        head.add_css_class("pane-head");
        let host = hbox(8);
        host.add_css_class("inbox-host");
        let host_dot = dot(None, false);
        host_dot.remove_css_class("dot-idle");
        let host_name = label("", &["pane-title"]);
        host_name.set_ellipsize(gtk::pango::EllipsizeMode::End);
        let host_note = label("", &["inbox-host-note"]);
        let host_key = kbd(&hint(Context::Inbox, &["hosts.show"]));
        only_with_hints(&host_key);
        host.append(&host_dot);
        host.append(&host_name);
        host.append(&host_note);
        host.append(&host_key);
        head.append(&host);
        let focus = gtk::ScrolledWindow::new();
        focus.set_focusable(true);
        focus.set_vexpand(true);
        focus.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        let body = vbox(0);
        focus.set_child(Some(&body));
        root.append(&head);
        root.append(&focus);
        InboxView {
            root,
            host,
            host_dot,
            host_name,
            host_note,
            scroll: SmoothScroll::new(&focus),
            focus,
            body,
            rows: RefCell::new(vec![]),
            cursor: RefCell::new(None),
            opened: RefCell::new(None),
            drafts: RefCell::default(),
            on_click: Rc::new(RefCell::new(None)),
            on_resolve: Rc::new(RefCell::new(None)),
            on_fold: Rc::new(RefCell::new(None)),
            on_draft: Rc::new(RefCell::new(None)),
            fingerprint: Cell::new(0),
        }
    }

    /// `trouble` says why its sessions can't be reached, if they can't.
    pub fn set_host(&self, name: &str, trouble: Option<&str>, tooltip: &str) {
        self.host_name.set_text(name);
        self.host_note.set_text(trouble.unwrap_or_default());
        self.host.set_tooltip_text(Some(tooltip));
        let (on, off) = if trouble.is_none() { ("dot-online", "dot-offline") } else { ("dot-offline", "dot-online") };
        self.host_dot.add_css_class(on);
        self.host_dot.remove_css_class(off);
    }

    pub fn connect_click(&self, f: impl Fn(String) + 'static) {
        *self.on_click.borrow_mut() = Some(Rc::new(f));
    }

    pub fn connect_resolve(&self, f: impl Fn(String) + 'static) {
        *self.on_resolve.borrow_mut() = Some(Rc::new(f));
    }

    pub fn connect_fold(&self, f: impl Fn(InboxState) + 'static) {
        *self.on_fold.borrow_mut() = Some(Rc::new(f));
    }

    pub fn connect_draft(&self, f: impl Fn(String) + 'static) {
        *self.on_draft.borrow_mut() = Some(Rc::new(f));
    }

    /// Shown with the next `set_model`.
    pub fn set_drafts(&self, drafts: Vec<DraftRow>) {
        *self.drafts.borrow_mut() = drafts;
    }

    pub fn set_opened_draft(&self, id: &str) {
        let stop = Some(Stop::Draft(id.to_string()));
        *self.opened.borrow_mut() = stop.clone();
        *self.cursor.borrow_mut() = stop;
        self.mark();
    }

    pub fn set_opened(&self, id: Option<&str>) {
        *self.opened.borrow_mut() = id.map(|id| Stop::Session(id.to_string()));
        self.mark();
    }

    pub fn clear(&self) {
        while let Some(c) = self.body.first_child() {
            self.body.remove(&c);
        }
        self.rows.borrow_mut().clear();
        *self.cursor.borrow_mut() = None;
        self.fingerprint.set(0);
    }

    pub fn set_model(&self, model: &InboxModel) {
        let groups = model.groups();
        let drafts = self.drafts.borrow().clone();
        // Rebuild only when something drawn changed; age text is refreshed on rebuild.
        let fp = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            drafts.hash(&mut h);
            for g in &groups {
                (g.label, g.count, g.is_folded).hash(&mut h);
                for r in &g.rows {
                    agents_label(r, model).hash(&mut h);
                    model.has_terminal(&r.id).hash(&mut h);
                    model.is_nested(r).hash(&mut h);
                    (&r.id, &r.title, r.unread, &r.branch, &r.last_line.to_string(), &r.cwd).hash(&mut h);
                    (format!("{:?}{:?}{:?}", r.state, r.mode, r.needs_reason), age(r.updated_at)).hash(&mut h);
                }
            }
            h.finish()
        };
        if fp == self.fingerprint.get() && fp != 0 {
            return;
        }
        self.fingerprint.set(fp);
        while let Some(c) = self.body.first_child() {
            self.body.remove(&c);
        }
        let mut rows = vec![];
        if !drafts.is_empty() {
            self.body.append(&group_head("Drafts", Some(drafts.len()), false));
        }
        for d in &drafts {
            let w = draft_row(d);
            let (f, id) = (self.on_draft.clone(), d.id.clone());
            super::on_click(&w, move || {
                let f = f.borrow().clone();
                if let Some(f) = f {
                    f(id.clone());
                }
            });
            self.body.append(&w);
            rows.push((Stop::Draft(d.id.clone()), w.upcast::<gtk::Widget>()));
        }
        for g in &groups {
            let head = group_head(g.label, Some(g.count), g.is_folded);
            let (f, group) = (self.on_fold.clone(), g.state);
            super::on_click(&head, move || {
                let f = f.borrow().clone();
                if let Some(f) = f {
                    f(group);
                }
            });
            self.body.append(&head);
            if g.is_folded {
                rows.push((Stop::Heading(g.state), head.upcast::<gtk::Widget>()));
            }
            for r in &g.rows {
                let w = self.row(r, model);
                self.body.append(&w);
                rows.push((Stop::Session(r.id.clone()), w.upcast::<gtk::Widget>()));
            }
        }
        if groups.is_empty() && drafts.is_empty() {
            self.body.append(&label("No sessions yet. Space n starts one.", &["muted", "empty-note"]));
        }
        *self.rows.borrow_mut() = rows;
        let cur_ok = self
            .cursor
            .borrow()
            .as_ref()
            .is_some_and(|c| self.rows.borrow().iter().any(|r| &r.0 == c));
        if !cur_ok {
            let first = self.rows.borrow().first().map(|r| r.0.clone());
            *self.cursor.borrow_mut() = self.opened.borrow().clone().filter(|o| self.rows.borrow().iter().any(|r| &r.0 == o)).or(first);
        }
        self.mark();
    }

    fn row(&self, r: &SessionRow, model: &InboxModel) -> gtk::Box {
        let row = hbox(10);
        row.add_css_class("inbox-row");
        if model.is_nested(r) {
            row.add_css_class("nested");
        }
        let d = dot(Some(&r.state), r.unread);
        d.set_valign(gtk::Align::Start);
        d.set_margin_top(5);
        let text = vbox(2);
        text.set_hexpand(true);
        let top = hbox(6);
        let title = label(&r.title, &["row-title"]);
        title.set_ellipsize(gtk::pango::EllipsizeMode::End);
        title.set_hexpand(true);
        title.set_max_width_chars(24);
        if r.unread || r.state == InboxState::NeedsYou {
            title.add_css_class("strong");
        }
        top.append(&title);
        top.append(&label(&age(r.updated_at), &["row-age"]));
        if r.state == InboxState::DoneUnread {
            top.append(&self.resolve_button(&r.id));
        }
        let sub = hbox(6);
        let mut where_ = project_name(&r.cwd);
        if let Some(b) = &r.branch {
            where_.push_str(&format!(" \u{b7} {b}"));
        }
        let w = label(&where_, &["row-sub"]);
        w.set_ellipsize(gtk::pango::EllipsizeMode::End);
        w.set_max_width_chars(14);
        sub.append(&w);
        if r.mode != SessionMode::Full {
            sub.append(&label(mode_name(&r.mode), &["badge"]));
        }
        if let Some(agents) = agents_label(r, model) {
            sub.append(&label(&agents, &["badge"]));
        }
        if model.has_terminal(&r.id) {
            let live = label(">_", &["badge"]);
            live.set_tooltip_text(Some("Its terminal is running"));
            sub.append(&live);
        }
        if let Some(source) = &r.source {
            sub.append(&label(source, &["badge"]));
        }
        let last = label(&r.last_line.to_string(), &["row-sub"]);
        last.set_ellipsize(gtk::pango::EllipsizeMode::End);
        last.set_hexpand(true);
        last.set_max_width_chars(16);
        sub.append(&last);
        text.append(&top);
        text.append(&sub);
        row.append(&d);
        row.append(&text);
        let click = gtk::GestureClick::new();
        let cb = self.on_click.clone();
        let id = r.id.clone();
        click.connect_released(move |_, _, _, _| {
            let f = cb.borrow().clone();
            if let Some(f) = f {
                f(id.clone());
            }
        });
        row.add_controller(click);
        super::clickable(&row);
        row
    }

    fn resolve_button(&self, id: &str) -> gtk::Button {
        let button = gtk::Button::with_label("\u{2713}");
        button.add_css_class("row-resolve");
        button.set_focusable(false);
        button.set_tooltip_text(Some("Resolve"));
        super::clickable(&button);
        let (f, id) = (self.on_resolve.clone(), id.to_string());
        button.connect_clicked(move |_| {
            let f = f.borrow().clone();
            if let Some(f) = f {
                f(id.clone());
            }
        });
        button
    }

    /// Moves on from a row about to go elsewhere, so the next can be dealt with.
    pub fn leave(&self, id: &str) {
        if self.cursor_id().as_deref() != Some(id) {
            return;
        }
        let next = {
            let rows = self.rows.borrow();
            let at = rows.iter().position(|r| is_session(&r.0, id)).unwrap_or(0);
            let mut near = rows[at..].iter().skip(1).chain(rows[..at].iter().rev());
            near.find(|r| matches!(r.0, Stop::Session(_))).map(|r| r.0.clone())
        };
        if next.is_some() {
            *self.cursor.borrow_mut() = next;
            self.mark();
        }
    }

    fn mark(&self) {
        let cur = self.cursor.borrow().clone();
        let open = self.opened.borrow().clone();
        for (id, w) in self.rows.borrow().iter() {
            if Some(id) == cur.as_ref() {
                w.add_css_class("cursor");
                self.scroll.into_view(w);
            } else {
                w.remove_css_class("cursor");
            }
            if Some(id) == open.as_ref() {
                w.add_css_class("open");
            } else {
                w.remove_css_class("open");
            }
        }
    }

    pub fn cursor_id(&self) -> Option<String> {
        match &*self.cursor.borrow() {
            Some(Stop::Session(id)) => Some(id.clone()),
            _ => None,
        }
    }

    pub fn cursor_draft(&self) -> Option<String> {
        match &*self.cursor.borrow() {
            Some(Stop::Draft(id)) => Some(id.clone()),
            _ => None,
        }
    }

    pub fn is_on_heading(&self) -> bool {
        matches!(*self.cursor.borrow(), Some(Stop::Heading(_)))
    }

    pub fn cursor_group(&self, model: &InboxModel) -> Option<InboxState> {
        match self.cursor.borrow().as_ref()? {
            Stop::Session(id) => model.group_of(id),
            Stop::Draft(_) => None,
            Stop::Heading(group) => Some(*group),
        }
    }

    /// On its heading when folded, else on its first session.
    pub fn set_cursor_in_group(&self, group: InboxState, model: &InboxModel) {
        let first = model.groups().iter().find(|g| g.state == group).and_then(|g| g.rows.first().map(|r| r.id.clone()));
        *self.cursor.borrow_mut() = Some(first.map_or(Stop::Heading(group), Stop::Session));
        self.mark();
    }

    pub fn set_cursor(&self, id: &str) {
        if self.rows.borrow().iter().any(|r| is_session(&r.0, id)) {
            *self.cursor.borrow_mut() = Some(Stop::Session(id.to_string()));
            self.mark();
        }
    }

    fn pos(&self) -> Option<usize> {
        let cur = self.cursor.borrow();
        self.rows.borrow().iter().position(|r| Some(&r.0) == cur.as_ref())
    }

    pub fn move_by(&self, d: i32) {
        let n = self.rows.borrow().len() as i32;
        if n == 0 {
            return;
        }
        let p = self.pos().map_or(0, |p| p as i32);
        let np = (p + d).clamp(0, n - 1) as usize;
        let id = self.rows.borrow()[np].0.clone();
        *self.cursor.borrow_mut() = Some(id);
        self.mark();
    }

    pub fn jump(&self, bottom: bool) {
        let n = self.rows.borrow().len();
        if n == 0 {
            return;
        }
        let id = self.rows.borrow()[if bottom { n - 1 } else { 0 }].0.clone();
        *self.cursor.borrow_mut() = Some(id);
        self.mark();
        // The first row's group heading is above it.
        if !bottom {
            self.scroll.top();
        }
    }

    pub fn half_page(&self, down: bool) {
        let per = (self.focus.vadjustment().page_size() / 56.0 / 2.0).max(1.0) as i32;
        self.move_by(if down { per } else { -per });
    }
}

fn is_session(stop: &Stop, id: &str) -> bool {
    matches!(stop, Stop::Session(s) if s == id)
}

/// "2 agents", for a session that started some.
fn agents_label(r: &SessionRow, model: &InboxModel) -> Option<String> {
    let agents = model.agents(&r.id);
    if agents.is_empty() {
        return None;
    }
    let arrow = if model.is_expanded(&r.id) { "\u{25be}" } else { "\u{25b8}" };
    let noun = if agents.len() == 1 { "agent" } else { "agents" };
    Some(format!("{arrow} {} {noun}", agents.len()))
}

fn group_head(name: &str, count: Option<usize>, is_folded: bool) -> gtk::Box {
    let h = hbox(0);
    h.add_css_class("group-head-row");
    h.append(&label(&name.to_uppercase(), &["group-head"]));
    h.append(&spacer());
    if let Some(c) = count {
        let arrow = if is_folded { "\u{25b8} " } else { "" };
        h.append(&label(&format!("{arrow}{c}"), &["group-count"]));
    }
    h
}

fn draft_row(draft: &DraftRow) -> gtk::Box {
    let row = hbox(10);
    row.add_css_class("inbox-row");
    let d = dot(None, false);
    d.set_valign(gtk::Align::Start);
    d.set_margin_top(5);
    let text = vbox(2);
    for (line, class, chars) in [(&draft.title, "row-title", 24), (&draft.sub, "row-sub", 30)] {
        let l = label(line, &[class]);
        l.set_ellipsize(gtk::pango::EllipsizeMode::End);
        l.set_max_width_chars(chars);
        text.append(&l);
    }
    row.append(&d);
    row.append(&text);
    row
}
