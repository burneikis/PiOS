//! "All keys": every bind per context, straight from the loaded keymap.

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::keymap::{action_description, seq_label, Context, Keymap};

use super::{hbox, label, spacer, vbox};
use crate::keys::hint;

pub struct Help {
    pub root: gtk::Box,
    body: gtk::Box,
}

impl Help {
    pub fn new() -> Help {
        let root = vbox(10);
        root.add_css_class("help");
        root.set_halign(gtk::Align::Center);
        root.set_valign(gtk::Align::Center);
        root.set_visible(false);
        let head = hbox(10);
        head.append(&label("All keys", &["help-title"]));
        head.append(&spacer());
        head.append(&label(&format!("{} close", hint(Context::Help, &["help.close"])), &["muted"]));
        let body = hbox(32);
        let sc = gtk::ScrolledWindow::new();
        sc.set_child(Some(&body));
        sc.set_min_content_width(1000);
        sc.set_min_content_height(520);
        sc.set_max_content_height(640);
        root.append(&head);
        root.append(&sc);
        Help { root, body }
    }

    pub fn fill(&self, keymap: &Keymap) {
        while let Some(c) = self.body.first_child() {
            self.body.remove(&c);
        }
        let mut cols: Vec<gtk::Box> = (0..3).map(|_| vbox(14)).collect();
        for (i, ctx) in Context::ALL.iter().enumerate() {
            let binds = keymap.binds_for(*ctx);
            // Git here is lazygit, with keys of its own.
            let is_elsewhere = matches!(ctx, Context::PanelGit | Context::PanelGitDiff | Context::PanelGitCommit);
            if binds.is_empty() || is_elsewhere {
                continue;
            }
            let sec = vbox(3);
            sec.append(&label(ctx.name(), &["help-ctx"]));
            for (seq, action) in binds {
                let r = hbox(12);
                let k = label(&seq_label(&seq), &["wk-key"]);
                k.set_width_chars(16);
                r.append(&k);
                r.append(&label(action_description(&action).unwrap_or(&action), &["wk-desc"]));
                sec.append(&r);
            }
            cols[i % 3].append(&sec);
        }
        for c in cols {
            c.set_valign(gtk::Align::Start);
            self.body.append(&c);
        }
    }

    pub fn toggle(&self) {
        self.root.set_visible(!self.root.is_visible());
    }

    pub fn show(&self) {
        self.root.set_visible(true);
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn hide(&self) {
        self.root.set_visible(false);
    }
}
