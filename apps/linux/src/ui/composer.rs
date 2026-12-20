//! Prompt composer: pills on top, a growing text view, a hint line.
//! Enter sends, Shift-Enter inserts a newline; these two and Tab-to-pills are
//! the only keys handled here, everything else comes from the keymap.

use std::cell::RefCell;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;

use super::{hbox, label, spacer, vbox};

pub struct PillSpec {
    pub text: String,
    pub locked: bool,
}

type SendCb = Rc<RefCell<Option<Rc<dyn Fn(String)>>>>;
type TabCb = Rc<RefCell<Option<Rc<dyn Fn()>>>>;

pub struct Composer {
    pub root: gtk::Box,
    pub view: gtk::TextView,
    pills: gtk::Box,
    hint: gtk::Label,
    on_send: SendCb,
    on_tab: TabCb,
}

impl Composer {
    pub fn new(hint: &str) -> Composer {
        let root = vbox(8);
        root.add_css_class("composer");
        let pills = hbox(8);
        let view = gtk::TextView::new();
        view.set_wrap_mode(gtk::WrapMode::WordChar);
        view.add_css_class("composer-text");
        view.set_top_margin(4);
        view.set_bottom_margin(4);
        let sc = gtk::ScrolledWindow::new();
        sc.set_child(Some(&view));
        sc.set_min_content_height(44);
        sc.set_max_content_height(220);
        sc.set_propagate_natural_height(true);
        sc.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        let foot = hbox(0);
        let hint = label(hint, &["muted", "composer-hint"]);
        foot.append(&spacer());
        foot.append(&hint);
        root.append(&pills);
        root.append(&sc);
        root.append(&foot);

        let on_send: SendCb = Rc::new(RefCell::new(None));
        let on_tab: TabCb = Rc::new(RefCell::new(None));
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        let (s, t, v) = (on_send.clone(), on_tab.clone(), view.clone());
        keys.connect_key_pressed(move |_, key, _, state| {
            let shift = state.contains(gtk::gdk::ModifierType::SHIFT_MASK);
            match key {
                gtk::gdk::Key::Return | gtk::gdk::Key::KP_Enter if !shift => {
                    let b = v.buffer();
                    let text = b.text(&b.start_iter(), &b.end_iter(), false).to_string();
                    if !text.trim().is_empty() {
                        let f = s.borrow().clone();
                        if let Some(f) = f {
                            f(text);
                        }
                    }
                    gtk::glib::Propagation::Stop
                }
                gtk::gdk::Key::Tab if v.buffer().cursor_position() == 0 => {
                    let f = t.borrow().clone();
                    match f {
                        Some(f) => {
                            f();
                            gtk::glib::Propagation::Stop
                        }
                        None => gtk::glib::Propagation::Proceed,
                    }
                }
                _ => gtk::glib::Propagation::Proceed,
            }
        });
        view.add_controller(keys);
        Composer { root, view, pills, hint, on_send, on_tab }
    }

    pub fn connect_send(&self, f: impl Fn(String) + 'static) {
        *self.on_send.borrow_mut() = Some(Rc::new(f));
    }

    pub fn connect_tab_start(&self, f: impl Fn() + 'static) {
        *self.on_tab.borrow_mut() = Some(Rc::new(f));
    }

    pub fn set_hint(&self, t: &str) {
        self.hint.set_text(t);
    }

    pub fn clear(&self) {
        self.view.buffer().set_text("");
    }

    pub fn text(&self) -> String {
        let b = self.view.buffer();
        b.text(&b.start_iter(), &b.end_iter(), false).to_string()
    }

    pub fn set_pills(&self, specs: &[PillSpec]) {
        while let Some(c) = self.pills.first_child() {
            self.pills.remove(&c);
        }
        for s in specs {
            let p = hbox(5);
            p.add_css_class("pill");
            if s.locked {
                p.add_css_class("locked");
                let i = gtk::Image::from_icon_name("system-lock-screen-symbolic");
                i.set_pixel_size(11);
                i.add_css_class("lock");
                p.append(&i);
            }
            p.set_halign(gtk::Align::Start);
            let l = label(&s.text, &[]);
            l.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
            l.set_max_width_chars(26);
            p.append(&l);
            self.pills.append(&p);
        }
    }

    /// Highlights one pill (the new-session pill row has its own focus).
    pub fn focus_pill(&self, idx: Option<usize>) {
        let mut i = 0;
        let mut w = self.pills.first_child();
        while let Some(p) = w {
            if Some(i) == idx {
                p.add_css_class("focused");
            } else {
                p.remove_css_class("focused");
            }
            i += 1;
            w = p.next_sibling();
        }
    }

    pub fn grab(&self) {
        self.view.grab_focus();
    }
}
