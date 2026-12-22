//! Fuzzy picker popup (folders, branches, modes) above the new-session composer.

use std::cell::RefCell;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;

use super::scroll::SmoothScroll;
use super::{hbox, label, spacer, vbox};

#[derive(Clone, Debug)]
pub struct Item {
    pub label: String,
    pub detail: String,
    pub value: String,
}

struct State {
    items: Vec<Item>,
    shown: Vec<usize>,
    cursor: usize,
    on_pick: Option<Box<dyn Fn(Item)>>,
    /// Matches are found elsewhere and arrive through `set_items`.
    on_query: Option<Rc<dyn Fn(String)>>,
    /// Items are folders: accepting one looks inside instead of picking it.
    descends: bool,
}

pub struct Picker {
    pub root: gtk::Box,
    pub entry: gtk::Entry,
    title: gtk::Label,
    list: gtk::Box,
    scroll: SmoothScroll,
    st: Rc<RefCell<State>>,
}

/// Subsequence score; None when `q` isn't a subsequence of `s`.
pub fn fuzzy(q: &str, s: &str) -> Option<i32> {
    if q.is_empty() {
        return Some(0);
    }
    let s: Vec<char> = s.to_lowercase().chars().collect();
    let mut score = 0;
    let mut at = 0;
    let mut last: Option<usize> = None;
    for qc in q.to_lowercase().chars() {
        let p = s[at..].iter().position(|c| *c == qc)? + at;
        score += 10;
        if last.is_some_and(|l| l + 1 == p) {
            score += 8;
        }
        if p == 0 || matches!(s[p - 1], '/' | '-' | '_' | ' ' | '.') {
            score += 6;
        }
        score -= (p as i32 - last.map_or(0, |l| l as i32 + 1)).min(10);
        last = Some(p);
        at = p + 1;
    }
    Some(score - s.len() as i32 / 8)
}

/// Folders for what is typed: recent ones named like it, then what the daemon
/// found, then recent ones that match only loosely. A typed path wants just
/// what is there, so there the recent ones stay behind. Before the daemon has
/// answered, loose matches stay out: a quick Enter would pick one by mistake.
pub fn rank_folders(query: &str, recent: &[Item], found: Option<Vec<Item>>) -> Vec<Item> {
    if query.is_empty() {
        return recent.to_vec();
    }
    let q = query.to_lowercase();
    let is_named = |i: &&Item| {
        let name = i.value.rsplit('/').next().unwrap_or_default().to_lowercase();
        !q.contains('/') && name.contains(&q)
    };
    let (named, others): (Vec<&Item>, Vec<&Item>) = recent.iter().partition(is_named);
    let is_answered = found.is_some();
    let mut loose: Vec<_> = others.into_iter().filter(|_| is_answered).filter_map(|i| Some((fuzzy(query, &i.label)?, i))).collect();
    loose.sort_by_key(|(score, _)| -score);
    let mut seen = std::collections::HashSet::new();
    let all = named.into_iter().cloned().chain(found.unwrap_or_default()).chain(loose.into_iter().map(|(_, i)| i.clone()));
    all.filter(|i| seen.insert(i.value.clone())).collect()
}

impl Picker {
    pub fn new() -> Picker {
        let root = vbox(0);
        root.add_css_class("picker");
        root.set_halign(gtk::Align::Start);
        root.set_valign(gtk::Align::End);
        root.set_visible(false);
        root.set_size_request(400, -1);
        let head = hbox(10);
        head.add_css_class("picker-head");
        let title = label("", &["muted"]);
        let entry = gtk::Entry::new();
        entry.set_hexpand(true);
        entry.add_css_class("picker-entry");
        head.append(&title);
        head.append(&entry);
        let list = vbox(0);
        let scroller = gtk::ScrolledWindow::new();
        scroller.set_child(Some(&list));
        scroller.set_max_content_height(240);
        scroller.set_propagate_natural_height(true);
        scroller.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        root.append(&head);
        root.append(&scroller);
        let st = Rc::new(RefCell::new(State { items: vec![], shown: vec![], cursor: 0, on_pick: None, on_query: None, descends: false }));
        let p = Picker { root, entry, title, list, scroll: SmoothScroll::new(&scroller), st };
        p.wire();
        p
    }

    fn wire(&self) {
        let (st, list, scroller) = (self.st.clone(), self.list.clone(), self.scroll.clone());
        self.entry.connect_changed(move |e| {
            let on_query = st.borrow().on_query.clone();
            if let Some(on_query) = on_query {
                return on_query(e.text().to_string());
            }
            refilter(&st, &list, &scroller, &e.text());
        });
        let click = gtk::GestureClick::new();
        let (st, list, root) = (self.st.clone(), self.list.clone(), self.root.clone());
        click.connect_released(move |_, _, x, y| {
            let Some(mut row) = list.pick(x, y, gtk::PickFlags::DEFAULT) else { return };
            while row.parent().is_some_and(|p| &p != list.upcast_ref::<gtk::Widget>()) {
                row = row.parent().expect("checked above");
            }
            let index = std::iter::successors(row.prev_sibling(), |r| r.prev_sibling()).count();
            if index < st.borrow().shown.len() {
                st.borrow_mut().cursor = index;
                pick(&st);
                root.set_visible(false);
            }
        });
        self.list.add_controller(click);
    }

    /// Folders, matched by `on_query` as in `connect_query`, for this time only.
    pub fn open_folders(&self, items: Vec<Item>, on_query: impl Fn(String) + 'static, on_pick: impl Fn(Item) + 'static) {
        self.open("Folder", items, on_pick);
        self.connect_query(on_query);
        self.st.borrow_mut().descends = true;
    }

    /// Items to filter here, whatever this picker was last open for.
    pub fn open_list(&self, title: &str, items: Vec<Item>, on_pick: impl Fn(Item) + 'static) {
        {
            let mut s = self.st.borrow_mut();
            s.on_query = None;
            s.descends = false;
        }
        self.open(title, items, on_pick);
    }

    pub fn open(&self, title: &str, items: Vec<Item>, on_pick: impl Fn(Item) + 'static) {
        self.title.set_text(title);
        {
            let mut s = self.st.borrow_mut();
            s.items = items;
            s.on_pick = Some(Box::new(on_pick));
        }
        self.entry.set_text("");
        refilter(&self.st, &self.list, &self.scroll, "");
        self.root.set_visible(true);
        self.entry.grab_focus();
    }

    /// Leaves the matching to `on_query`, which answers with `set_items`.
    pub fn connect_query(&self, on_query: impl Fn(String) + 'static) {
        self.st.borrow_mut().on_query = Some(Rc::new(on_query));
    }

    pub fn set_items(&self, items: Vec<Item>) {
        self.st.borrow_mut().items = items;
        refilter(&self.st, &self.list, &self.scroll, "");
    }

    pub fn close(&self) {
        self.root.set_visible(false);
        self.st.borrow_mut().on_pick = None;
    }

    pub fn handle_action(&self, action: &str) -> bool {
        match action {
            "picker.next" => step(&self.st, &self.list, &self.scroll, 1),
            "picker.prev" => step(&self.st, &self.list, &self.scroll, -1),
            "picker.accept" if self.st.borrow().descends => {
                let into = {
                    let s = self.st.borrow();
                    s.shown.get(s.cursor).map(|i| format!("{}/", s.items[*i].label.trim_end_matches('/')))
                };
                if let Some(into) = into {
                    self.entry.set_text(&into);
                    self.entry.set_position(-1);
                }
            }
            "picker.pick" | "picker.accept" if self.st.borrow().shown.is_empty() => {}
            "picker.pick" | "picker.accept" => {
                pick(&self.st);
                self.root.set_visible(false);
            }
            _ => return false,
        }
        true
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }
}

fn pick(st: &Rc<RefCell<State>>) {
    let (item, cb) = {
        let mut s = st.borrow_mut();
        let item = s.shown.get(s.cursor).map(|i| s.items[*i].clone());
        (item, s.on_pick.take())
    };
    if let (Some(item), Some(cb)) = (item, cb) {
        cb(item);
    }
}

fn step(st: &Rc<RefCell<State>>, list: &gtk::Box, scroll: &SmoothScroll, d: i32) {
    {
        let mut s = st.borrow_mut();
        if s.shown.is_empty() {
            return;
        }
        let n = s.shown.len() as i32;
        s.cursor = (s.cursor as i32 + d).rem_euclid(n) as usize;
    }
    mark(st, list, scroll);
}

fn mark(st: &Rc<RefCell<State>>, list: &gtk::Box, scroll: &SmoothScroll) {
    let cur = st.borrow().cursor;
    let mut i = 0;
    let mut w = list.first_child();
    while let Some(row) = w {
        if i == cur {
            row.add_css_class("cursor");
            scroll.into_view(&row);
        } else {
            row.remove_css_class("cursor");
        }
        i += 1;
        w = row.next_sibling();
    }
}

fn refilter(st: &Rc<RefCell<State>>, list: &gtk::Box, scroll: &SmoothScroll, q: &str) {
    while let Some(c) = list.first_child() {
        list.remove(&c);
    }
    let mut scored: Vec<(i32, usize)> = {
        let s = st.borrow();
        s.items
            .iter()
            .enumerate()
            .filter_map(|(i, it)| fuzzy(q, &it.label).map(|sc| (sc, i)))
            .collect()
    };
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    {
        let mut s = st.borrow_mut();
        s.shown = scored.into_iter().map(|(_, i)| i).collect();
        s.cursor = 0;
        for i in &s.shown {
            let it = &s.items[*i];
            let row = hbox(10);
            row.add_css_class("picker-row");
            super::clickable(&row);
            let l = label(&it.label, &["picker-label"]);
            l.set_hexpand(true);
            l.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
            row.append(&l);
            row.append(&spacer());
            row.append(&label(&it.detail, &["muted"]));
            list.append(&row);
        }
        if s.shown.is_empty() {
            list.append(&label("no matches", &["muted", "picker-row"]));
        }
    }
    mark(st, list, scroll);
}

#[cfg(test)]
mod tests {
    use super::{fuzzy, rank_folders, Item};

    fn folder(label: &str) -> Item {
        Item { label: label.into(), detail: String::new(), value: label.replace('~', "/home/me") }
    }

    fn ranked(query: &str, recent: &[&str], found: &[&str]) -> Vec<String> {
        let recent: Vec<_> = recent.iter().map(|l| folder(l)).collect();
        let found = found.iter().map(|l| folder(l)).collect();
        rank_folders(query, &recent, Some(found)).into_iter().map(|i| i.label).collect()
    }

    #[test]
    fn recent_folders_lead_by_name_and_follow_otherwise() {
        let recent = ["~/Code/website", "~/Code/site-tools", "~/Code/api"];
        assert_eq!(ranked("", &recent, &[]), recent);
        let found = ["~/Documents/site", "~/Code/website"];
        assert_eq!(ranked("site", &recent, &found), ["~/Code/website", "~/Code/site-tools", "~/Documents/site"]);
        assert!(rank_folders("cap", &recent.map(folder), None).is_empty(), "not answered yet");
        assert_eq!(ranked("cap", &recent, &["~/Pictures/cap"]), ["~/Pictures/cap", "~/Code/api"]);
        assert_eq!(ranked("~/Code/", &recent[..1], &["~/Code", "~/Code/api"]), ["~/Code", "~/Code/api", "~/Code/website"]);
    }

    #[test]
    fn subsequence_and_order() {
        assert!(fuzzy("pic", "~/src/picode").is_some());
        assert!(fuzzy("xyz", "~/src/picode").is_none());
        assert!(fuzzy("pic", "~/src/picode") > fuzzy("pic", "~/src/pios-xi-c"));
    }
}
