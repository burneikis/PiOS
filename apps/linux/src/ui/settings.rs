//! The settings screen: one row per setting, changed in place and live. The
//! rows and what they can be are picode-core's; keys are routed by `keys.rs`.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::config::Config;
use picode_core::keymap::Context;
use picode_core::settings::Setting;
use picode_core::theme::ThemeSet;

use super::{hbox, label, on_click, spacer, tilde, vbox};
use crate::keys::hint;

struct Row {
    root: gtk::Box,
    value: gtk::Label,
}

type OnStep = Rc<RefCell<Option<Rc<dyn Fn()>>>>;

pub struct Settings {
    pub root: gtk::Box,
    rows: Vec<Row>,
    cursor: Rc<Cell<usize>>,
    on_click: OnStep,
}

impl Settings {
    pub fn new(config_file: &str) -> Settings {
        let root = vbox(10);
        root.add_css_class("help");
        root.set_halign(gtk::Align::Center);
        root.set_valign(gtk::Align::Center);
        root.set_size_request(560, -1);
        root.set_visible(false);
        let key = |actions: &[&str]| hint(Context::Settings, actions);
        let head = hbox(10);
        head.append(&label("Settings", &["help-title"]));
        head.append(&spacer());
        let keys = format!("{} change   {} close", key(&["settings.prev", "settings.next"]), key(&["settings.close"]));
        head.append(&label(&keys, &["muted"]));
        root.append(&head);

        let cursor = Rc::new(Cell::new(0));
        let clicked = OnStep::default();
        let list = vbox(2);
        let rows = Setting::ALL.iter().enumerate().map(|(n, setting)| {
            let row = hbox(16);
            row.add_css_class("settings-row");
            let words = vbox(2);
            words.append(&label(setting.title(), &[]));
            words.append(&label(setting.about(), &["muted"]));
            let value = label("", &["settings-value"]);
            row.append(&words);
            row.append(&spacer());
            row.append(&value);
            let (cursor, clicked) = (cursor.clone(), clicked.clone());
            on_click(&row, move || {
                cursor.set(n);
                let f = clicked.borrow().clone();
                if let Some(f) = f {
                    f();
                }
            });
            list.append(&row);
            Row { root: row, value }
        });
        let rows = rows.collect();
        root.append(&list);
        root.append(&label(&format!("Kept in {}", tilde(config_file)), &["muted"]));
        Settings { root, rows, cursor, on_click: clicked }
    }

    /// A click on a row, which the cursor is on by then.
    pub fn connect_click(&self, f: impl Fn() + 'static) {
        *self.on_click.borrow_mut() = Some(Rc::new(f));
    }

    pub fn show(&self, config: &Config, themes: &ThemeSet) {
        self.cursor.set(0);
        self.refresh(config, themes);
        self.root.set_visible(true);
    }

    pub fn refresh(&self, config: &Config, themes: &ThemeSet) {
        for (row, setting) in self.rows.iter().zip(Setting::ALL) {
            row.value.set_text(&setting.current(config, themes));
        }
        self.mark();
    }

    pub fn move_by(&self, step: isize) {
        let to = self.cursor.get().saturating_add_signed(step).min(self.rows.len() - 1);
        self.cursor.set(to);
        self.mark();
    }

    fn mark(&self) {
        for (n, row) in self.rows.iter().enumerate() {
            if n == self.cursor.get() {
                row.root.add_css_class("cursor");
            } else {
                row.root.remove_css_class("cursor");
            }
        }
    }

    pub fn selected(&self) -> Setting {
        Setting::ALL[self.cursor.get()]
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn hide(&self) {
        self.root.set_visible(false);
    }
}
