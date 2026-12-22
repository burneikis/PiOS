//! Bottom bar: mode badge, focused pane, key hints; at the right what the
//! sessions are up to and how much of the plan is used.

use gtk4 as gtk;
use gtk::prelude::*;

use super::{hbox, label};

pub struct StatusBar {
    pub root: gtk::Box,
    badge: gtk::Label,
    pane: gtk::Label,
    hints: gtk::Box,
    extra: gtk::Label,
    right: gtk::Label,
    pub plan: gtk::Box,
}

impl StatusBar {
    pub fn new() -> StatusBar {
        let root = hbox(14);
        root.add_css_class("statusbar");
        let badge = label("NORMAL", &["mode-badge"]);
        let pane = label("", &["status-pane"]);
        let hints = hbox(14);
        let extra = label("", &["status-extra"]);
        let right = label("", &["status-right"]);
        root.append(&badge);
        root.append(&pane);
        let middle = hbox(14);
        middle.append(&hints);
        middle.append(&extra);
        // Cut off when there is no room, rather than keeping the window wide.
        let clip = gtk::ScrolledWindow::new();
        clip.set_policy(gtk::PolicyType::External, gtk::PolicyType::Never);
        clip.set_hexpand(true);
        clip.set_child(Some(&middle));
        let plan = hbox(14);
        plan.set_visible(false);
        root.append(&clip);
        root.append(&right);
        root.append(&plan);
        StatusBar { root, badge, pane, hints, extra, right, plan }
    }

    pub fn set(&self, mode: &str, pane: &str, hints: &[(String, &str)], extra: Option<&str>, right: &str) {
        self.badge.set_text(mode);
        for c in ["m-insert", "m-ask", "m-space", "m-vi"] {
            self.badge.remove_css_class(c);
        }
        match mode {
            "INSERT" => self.badge.add_css_class("m-insert"),
            "ASK" => self.badge.add_css_class("m-ask"),
            "SPACE" => self.badge.add_css_class("m-space"),
            m if m.starts_with("VI") => self.badge.add_css_class("m-vi"),
            _ => {}
        }
        self.pane.set_text(pane);
        while let Some(c) = self.hints.first_child() {
            self.hints.remove(&c);
        }
        for (k, v) in hints {
            let h = hbox(5);
            h.append(&label(k, &["hint-key"]));
            h.append(&label(v, &["hint-text"]));
            self.hints.append(&h);
        }
        self.extra.set_text(extra.unwrap_or(""));
        self.right.set_text(right);
    }
}
