//! The popup after a pending prefix: next keys in a 3-column grid.

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::keymap::WhichKeyEntry;

use super::{hbox, label, spacer, vbox};

pub struct WhichKey {
    pub root: gtk::Box,
    prefix: gtk::Label,
    grid: gtk::Grid,
}

impl WhichKey {
    pub fn new() -> WhichKey {
        let root = vbox(10);
        root.add_css_class("whichkey");
        root.set_halign(gtk::Align::Center);
        root.set_valign(gtk::Align::End);
        root.set_margin_bottom(40);
        root.set_visible(false);
        let head = hbox(10);
        let prefix = label("Space", &["mode-badge", "m-light"]);
        head.append(&prefix);
        head.append(&label("waiting for the next key", &["muted"]));
        head.append(&spacer());
        head.append(&label("Esc close", &["muted"]));
        let grid = gtk::Grid::new();
        grid.set_column_spacing(36);
        grid.set_row_spacing(8);
        root.append(&head);
        root.append(&grid);
        WhichKey { root, prefix, grid }
    }

    pub fn show(&self, prefix: &str, entries: &[WhichKeyEntry]) {
        self.prefix.set_text(prefix);
        while let Some(c) = self.grid.first_child() {
            self.grid.remove(&c);
        }
        let rows = entries.len().div_ceil(3).max(1);
        for (i, e) in entries.iter().enumerate() {
            let (col, row) = ((i / rows) as i32, (i % rows) as i32);
            let cell = hbox(14);
            let k = label(&e.key_label, &["wk-key"]);
            k.set_width_chars(5);
            let group = e.action.is_empty();
            let d = label(&if group { format!("+{}", e.description) } else { e.description.clone() }, &["wk-desc"]);
            if group {
                d.add_css_class("wk-group");
            }
            cell.append(&k);
            cell.append(&d);
            cell.set_size_request(240, -1);
            self.grid.attach(&cell, col, row, 1, 1);
        }
        self.root.set_visible(true);
    }

    pub fn hide(&self) {
        self.root.set_visible(false);
    }
}
