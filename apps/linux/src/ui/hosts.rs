//! Screen 1: the host list. Offline hosts are dimmed and never block.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;

use super::scroll::SmoothScroll;
use super::{hbox, label, spacer, vbox};

pub struct HostRowData {
    pub index: usize,
    pub name: String,
    pub group: String,
    pub where_text: String,
    pub online: bool,
    pub need: usize,
    pub running: usize,
    pub seen: String,
    pub note: Option<String>,
}

pub struct HostsView {
    pub root: gtk::ScrolledWindow,
    scroll: SmoothScroll,
    body: gtk::Box,
    /// Shows the link that lets a phone in.
    pub pair: gtk::Box,
    rows: RefCell<Vec<(usize, gtk::Box)>>,
    cursor: Cell<usize>,
    on_activate: Rc<RefCell<Option<Rc<dyn Fn(usize)>>>>,
}

impl HostsView {
    pub fn new() -> HostsView {
        let root = gtk::ScrolledWindow::new();
        root.set_focusable(true);
        root.add_css_class("hosts-scroll");
        let outer = vbox(0);
        outer.set_halign(gtk::Align::Center);
        outer.set_size_request(760, -1);
        outer.add_css_class("hosts-page");
        let body = vbox(0);
        outer.append(&label("Hosts", &["page-title"]));
        outer.append(&label("Pick a machine to open its sessions. Counts update live.", &["page-sub"]));
        outer.append(&body);
        let pair = hbox(8);
        pair.set_halign(gtk::Align::Start);
        pair.add_css_class("pair-button");
        pair.append(&label("Pair a phone", &[]));
        outer.append(&pair);
        root.set_child(Some(&outer));
        HostsView {
            scroll: SmoothScroll::new(&root),
            root,
            body,
            pair,
            rows: RefCell::new(vec![]),
            cursor: Cell::new(0),
            on_activate: Rc::new(RefCell::new(None)),
        }
    }

    pub fn connect_activate(&self, f: impl Fn(usize) + 'static) {
        *self.on_activate.borrow_mut() = Some(Rc::new(f));
    }

    /// Rows come grouped in first-seen group order; numbers follow display order.
    pub fn set(&self, data: Vec<HostRowData>) {
        while let Some(c) = self.body.first_child() {
            self.body.remove(&c);
        }
        let mut groups: Vec<String> = vec![];
        for d in &data {
            if !groups.contains(&d.group) {
                groups.push(d.group.clone());
            }
        }
        let mut rows = vec![];
        let mut n = 0;
        for g in &groups {
            self.body.append(&label(&g.to_uppercase(), &["group-head"]));
            let card = vbox(0);
            card.add_css_class("host-card");
            for d in data.iter().filter(|d| &d.group == g) {
                n += 1;
                let row = self.row(n, d, rows.len());
                card.append(&row);
                rows.push((d.index, row));
            }
            self.body.append(&card);
        }
        *self.rows.borrow_mut() = rows;
        let max = self.rows.borrow().len().saturating_sub(1);
        self.cursor.set(self.cursor.get().min(max));
        self.mark();
    }

    fn row(&self, n: usize, d: &HostRowData, pos: usize) -> gtk::Box {
        let row = hbox(0);
        row.add_css_class("host-row");
        if !d.online {
            row.add_css_class("dim");
        }
        let num = label(&n.to_string(), &["host-num"]);
        num.set_width_chars(3);
        num.set_valign(gtk::Align::Center);
        let name_line = hbox(8);
        let dot = super::dot(None, false);
        dot.remove_css_class("dot-idle");
        dot.add_css_class(if d.online { "dot-online" } else { "dot-offline" });
        name_line.append(&dot);
        name_line.append(&label(&d.name, &["host-name"]));
        let left = vbox(3);
        left.append(&name_line);
        left.append(&label(&d.where_text, &["host-where"]));
        left.set_size_request(300, -1);
        row.append(&num);
        row.append(&left);
        if let Some(note) = &d.note {
            row.append(&label(note, &["host-where"]));
        } else if d.online {
            let need = label(&format!("{} need you", d.need), &["host-count"]);
            if d.need > 0 {
                need.add_css_class("strong");
            }
            need.set_width_chars(11);
            row.append(&need);
            row.append(&label(&format!("{} running", d.running), &["host-count"]));
        }
        row.append(&spacer());
        let seen = label(&d.seen, &["host-seen"]);
        seen.set_valign(gtk::Align::Center);
        row.append(&seen);
        let click = gtk::GestureClick::new();
        let cb = self.on_activate.clone();
        let idx = d.index;
        click.connect_released(move |_, _, _, _| {
            let f = cb.borrow().clone();
            if let Some(f) = f {
                f(idx);
            }
        });
        row.add_controller(click);
        super::clickable(&row);
        let _ = pos;
        row
    }

    fn mark(&self) {
        let cur = self.cursor.get();
        for (i, (_, r)) in self.rows.borrow().iter().enumerate() {
            if i == cur {
                r.add_css_class("cursor");
                self.scroll.into_view(r);
            } else {
                r.remove_css_class("cursor");
            }
        }
    }

    pub fn move_cursor(&self, d: i32) {
        let n = self.rows.borrow().len() as i32;
        if n == 0 {
            return;
        }
        self.cursor.set((self.cursor.get() as i32 + d).clamp(0, n - 1) as usize);
        self.mark();
    }

    pub fn jump(&self, bottom: bool) {
        let n = self.rows.borrow().len();
        self.cursor.set(if bottom { n.saturating_sub(1) } else { 0 });
        self.mark();
    }

    pub fn cursor_host(&self) -> Option<usize> {
        self.rows.borrow().get(self.cursor.get()).map(|r| r.0)
    }

    /// 1-based display number to host index; also moves the cursor there.
    pub fn pick_number(&self, n: usize) -> Option<usize> {
        let host = self.rows.borrow().get(n.checked_sub(1)?).map(|r| r.0)?;
        self.cursor.set(n - 1);
        self.mark();
        Some(host)
    }

    pub fn select_host(&self, host: usize) {
        if let Some(p) = self.rows.borrow().iter().position(|r| r.0 == host) {
            self.cursor.set(p);
            self.mark();
        }
    }
}
