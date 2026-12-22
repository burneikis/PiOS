//! A small modal question. Keys are routed here by `keys.rs` while it shows.

use std::cell::RefCell;

use gtk4 as gtk;
use gtk::prelude::*;

use super::{hbox, label, vbox};

pub struct Confirm {
    pub root: gtk::Box,
    pub yes: gtk::Box,
    pub no: gtk::Box,
    text: gtk::Label,
    cb: RefCell<Option<Box<dyn FnOnce(bool)>>>,
}

impl Confirm {
    pub fn new() -> Confirm {
        let root = vbox(12);
        root.add_css_class("confirm");
        root.set_halign(gtk::Align::Center);
        root.set_valign(gtk::Align::Center);
        root.set_visible(false);
        let text = label("", &["confirm-text"]);
        text.set_wrap(true);
        text.set_max_width_chars(48);
        let hints = hbox(8);
        let yes = hbox(6);
        yes.append(&label("y", &["kbd"]));
        yes.append(&label("confirm", &["muted"]));
        let no = hbox(6);
        no.append(&label("n", &["kbd"]));
        no.append(&label("cancel", &["muted"]));
        hints.append(&yes);
        hints.append(&no);
        root.append(&text);
        root.append(&hints);
        for choice in [&yes, &no] {
            choice.add_css_class("confirm-choice");
        }
        Confirm { root, yes, no, text, cb: RefCell::new(None) }
    }

    pub fn ask(&self, msg: &str, cb: Box<dyn FnOnce(bool)>) {
        self.text.set_text(msg);
        *self.cb.borrow_mut() = Some(cb);
        self.root.set_visible(true);
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn answer(&self, yes: bool) {
        self.root.set_visible(false);
        if let Some(cb) = self.cb.borrow_mut().take() {
            cb(yes);
        }
    }
}
