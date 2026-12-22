//! The ask card in the chat: options, confirm, free text.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::client::{UiRequest, UiResponse};
use picode_core::keymap::Context;

use super::{dot, hbox, label, vbox};
use crate::keys::{hint, only_with_hints};

type AnswerCb = Rc<RefCell<Option<Rc<dyn Fn(UiRequest, UiResponse)>>>>;

pub struct AskCard {
    pub root: gtk::Box,
    req: RefCell<Option<UiRequest>>,
    picked: RefCell<BTreeSet<usize>>,
    text: RefCell<Option<gtk::Widget>>,
    on_answer: AnswerCb,
}

impl AskCard {
    pub fn new() -> Rc<AskCard> {
        let root = vbox(10);
        root.add_css_class("ask-card");
        root.set_visible(false);
        Rc::new(AskCard {
            root,
            req: RefCell::new(None),
            picked: RefCell::new(BTreeSet::new()),
            text: RefCell::new(None),
            on_answer: Rc::new(RefCell::new(None)),
        })
    }

    pub fn connect_answer(&self, f: impl Fn(UiRequest, UiResponse) + 'static) {
        *self.on_answer.borrow_mut() = Some(Rc::new(f));
    }

    pub fn request(&self) -> Option<UiRequest> {
        self.req.borrow().clone()
    }

    pub fn is_multi(&self) -> bool {
        self.req.borrow().as_ref().is_some_and(|r| r.multi && !r.options.is_empty())
    }

    pub fn picked_count(&self) -> usize {
        self.picked.borrow().len()
    }

    /// The text field the user types into, if the card has one.
    pub fn text_widget(&self) -> Option<gtk::Widget> {
        self.text.borrow().clone()
    }

    pub fn set_request(self: &Rc<Self>, req: Option<UiRequest>) {
        if *self.req.borrow() == req && req.is_some() {
            return;
        }
        *self.req.borrow_mut() = req;
        self.picked.borrow_mut().clear();
        self.rebuild();
    }

    fn rebuild(self: &Rc<Self>) {
        while let Some(c) = self.root.first_child() {
            self.root.remove(&c);
        }
        *self.text.borrow_mut() = None;
        let Some(req) = self.req.borrow().clone() else {
            self.root.set_visible(false);
            return;
        };
        let head = hbox(8);
        let d = dot(Some(&picode_protocol::InboxState::NeedsYou), false);
        head.append(&d);
        head.append(&label("pi is asking", &["ask-head"]));
        self.root.append(&head);
        let title = label(&req.title, &["ask-title"]);
        title.set_wrap(true);
        self.root.append(&title);
        if let Some(m) = req.message.as_ref().filter(|m| !m.is_empty()) {
            let l = label(m, &["muted"]);
            l.set_wrap(true);
            self.root.append(&l);
        }

        let later = (Context::Ask, vec!["ask.later".to_string()], "answer later");
        let type_it = |text| (Context::Ask, vec!["ask.type".to_string()], text);
        let hints;
        match req.method.as_str() {
            "confirm" => {
                self.root.append(&self.option_row(&hint(Context::Ask, &["ask.yes"]), "Yes", false, {
                    let me = self.clone();
                    move || {
                        me.yes();
                    }
                }));
                self.root.append(&self.option_row(&hint(Context::Ask, &["ask.no"]), "No", false, {
                    let me = self.clone();
                    move || {
                        me.no();
                    }
                }));
                hints = vec![(Context::Ask, vec!["ask.yes".into()], "yes"), (Context::Ask, vec!["ask.no".into()], "no"), later];
            }
            "input" | "editor" => {
                self.root.append(&self.text_field(&req, req.method == "editor"));
                let send = if req.method == "editor" { "ask.send" } else { "ask.send_line" };
                hints = vec![type_it("type"), (Context::AskInput, vec![send.into()], "send"), later];
            }
            _ => {
                for (i, o) in req.options.iter().enumerate() {
                    let marked = req.multi && self.picked.borrow().contains(&i);
                    let me = self.clone();
                    self.root.append(&self.option_row(&(i + 1).to_string(), o, marked, move || {
                        me.pick(i + 1);
                    }));
                }
                let picks = (1..=req.options.len().min(9)).map(|i| format!("ask.pick_{i}")).collect();
                hints = if req.multi {
                    vec![(Context::Ask, picks, "toggle"), (Context::AskMulti, vec!["ask.submit".into()], "send"), type_it("type an answer"), later]
                } else {
                    vec![(Context::Ask, picks, "pick"), type_it("type an answer"), later]
                };
                // Free answer field, revealed on demand.
                let f = self.text_field(&req, false);
                f.set_visible(false);
                self.root.append(&f);
            }
        }
        let hints: Vec<String> = hints
            .iter()
            .map(|(context, actions, text)| {
                let actions: Vec<&str> = actions.iter().map(String::as_str).collect();
                format!("{} {text}", hint(*context, &actions))
            })
            .collect();
        let hints = label(&hints.join(" \u{b7} "), &["muted", "ask-hint"]);
        only_with_hints(&hints);
        self.root.append(&hints);
        self.root.set_visible(true);
    }

    fn option_row(&self, key: &str, text: &str, marked: bool, on: impl Fn() + 'static) -> gtk::Box {
        let r = hbox(10);
        r.add_css_class("ask-option");
        if marked {
            r.add_css_class("picked");
        }
        r.append(&label(key, &["ask-key"]));
        let t = label(text, &[]);
        t.set_wrap(true);
        t.set_hexpand(true);
        r.append(&t);
        if marked {
            r.append(&label("\u{2713}", &["muted"]));
        }
        super::on_click(&r, on);
        r
    }

    fn text_field(self: &Rc<Self>, req: &UiRequest, multiline: bool) -> gtk::Widget {
        let pre = req.prefill.clone().unwrap_or_default();
        if multiline {
            let v = gtk::TextView::new();
            v.buffer().set_text(&pre);
            v.set_wrap_mode(gtk::WrapMode::WordChar);
            v.add_css_class("ask-text");
            let sc = gtk::ScrolledWindow::new();
            sc.set_child(Some(&v));
            sc.set_min_content_height(96);
            sc.add_css_class("ask-text-wrap");
            *self.text.borrow_mut() = Some(v.upcast());
            sc.upcast()
        } else {
            let e = gtk::Entry::new();
            e.set_text(&pre);
            e.add_css_class("ask-entry");
            e.set_placeholder_text(Some(req.placeholder.as_deref().unwrap_or("Type an answer")));
            *self.text.borrow_mut() = Some(e.clone().upcast());
            e.upcast()
        }
    }

    fn answer(&self, resp: UiResponse) {
        let Some(req) = self.req.borrow().clone() else { return };
        let f = self.on_answer.borrow().clone();
        if let Some(f) = f {
            f(req, resp);
        }
    }

    pub fn pick(self: &Rc<Self>, n: usize) -> bool {
        let Some(req) = self.req.borrow().clone() else { return false };
        if n == 0 || n > req.options.len() || matches!(req.method.as_str(), "confirm" | "input" | "editor") {
            return false;
        }
        if req.multi {
            {
                let mut p = self.picked.borrow_mut();
                if !p.remove(&(n - 1)) {
                    p.insert(n - 1);
                }
            }
            self.rebuild();
        } else {
            self.answer(UiResponse::Value(req.options[n - 1].clone()));
        }
        true
    }

    pub fn yes(&self) -> bool {
        if self.req.borrow().as_ref().is_some_and(|r| r.method == "confirm") {
            self.answer(UiResponse::Confirmed(true));
            return true;
        }
        false
    }

    pub fn no(&self) -> bool {
        if self.req.borrow().as_ref().is_some_and(|r| r.method == "confirm") {
            self.answer(UiResponse::Confirmed(false));
            return true;
        }
        false
    }

    /// Sends the toggled options, joined with ", ".
    pub fn submit(&self) -> bool {
        let Some(req) = self.req.borrow().clone() else { return false };
        if !self.is_multi() || self.picked.borrow().is_empty() {
            return false;
        }
        let v: Vec<&str> = self.picked.borrow().iter().map(|i| req.options[*i].as_str()).collect();
        self.answer(UiResponse::Value(v.join(", ")));
        true
    }

    /// Sends the typed answer. False for a field with several lines unless
    /// `several_lines`: there the key types one.
    pub fn send_text(&self, several_lines: bool) -> bool {
        let field = self.text.borrow().clone();
        let text = match (field.and_downcast_ref::<gtk::Entry>(), field.and_downcast_ref::<gtk::TextView>()) {
            (Some(entry), _) if entry.text().is_empty() => return true,
            (Some(entry), _) => entry.text().to_string(),
            (_, Some(view)) if several_lines => {
                let b = view.buffer();
                b.text(&b.start_iter(), &b.end_iter(), false).to_string()
            }
            _ => return false,
        };
        self.answer(UiResponse::Value(text));
        true
    }

    /// Shows and focuses the text field. Returns the widget to focus.
    pub fn type_answer(&self) -> Option<gtk::Widget> {
        let w = self.text.borrow().clone()?;
        let root: &gtk::Widget = self.root.upcast_ref();
        let mut p = Some(w.clone());
        while let Some(x) = p {
            if &x == root {
                break;
            }
            x.set_visible(true);
            p = x.parent();
        }
        Some(w)
    }
}
