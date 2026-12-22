//! Screen 3: the new-session prompt. Mode cards, composer, pills, picker.

use std::cell::RefCell;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_protocol::SessionMode;

use super::composer::{Composer, PillKind, PillSpec};
use super::picker::Picker;
use super::{label, tilde, vbox, hbox};

#[derive(Clone, Debug, PartialEq)]
pub enum BranchChoice {
    Current,
    Existing(String),
    NewFrom,
}

pub struct NewState {
    pub folder: String,
    pub branch: BranchChoice,
    pub current_branch: Option<String>,
    pub branches: Vec<String>,
    pub mode: SessionMode,
    pub pill: Option<usize>,
}

pub struct NewView {
    pub root: gtk::Overlay,
    pub focus: gtk::Box,
    title: gtk::Label,
    pub cards: Vec<gtk::Box>,
    pub composer: Composer,
    pub picker: Picker,
    pub st: RefCell<NewState>,
}

pub const MODES: [(SessionMode, &str, &str, &str); 3] = [
    (SessionMode::Full, "Full", "Your pi setup: extensions, skills, AGENTS.md and picode's harness tools.", "-e picode-harness"),
    (SessionMode::Plain, "Plain", "Exactly what the pi TUI does: your setup, without picode's harness.", "pi --mode rpc"),
    (SessionMode::Bare, "Bare", "A quick question. No tools, skills, extensions or context, not saved.", "--no-tools --no-skills --no-extensions --no-context-files --no-session"),
];

pub fn mode_index(m: &SessionMode) -> usize {
    MODES.iter().position(|x| &x.0 == m).unwrap_or(0)
}

impl NewView {
    pub fn new() -> NewView {
        let focus = vbox(0);
        focus.set_focusable(true);
        focus.add_css_class("new-view");
        let title = label("New session", &["page-title"]);
        focus.append(&title);
        focus.append(&label(
            "Pick how much of your pi setup comes along. Mode and folder lock once the first prompt goes.",
            &["page-sub"],
        ));
        let row = hbox(14);
        row.set_homogeneous(true);
        let mut cards = vec![];
        for (i, (_, name, desc, flags)) in MODES.iter().enumerate() {
            let c = vbox(6);
            c.add_css_class("mode-card");
            let h = hbox(8);
            h.append(&label(&(i + 1).to_string(), &["muted"]));
            h.append(&label(name, &["card-title"]));
            c.append(&h);
            let d = label(desc, &["muted"]);
            d.set_wrap(true);
            d.set_xalign(0.0);
            c.append(&d);
            let f = label(flags, &["mono", "card-flags"]);
            f.set_wrap(true);
            f.set_xalign(0.0);
            c.append(&f);
            row.append(&c);
            cards.push(c);
        }
        focus.append(&row);
        let fill = vbox(0);
        fill.set_vexpand(true);
        focus.append(&fill);
        let composer = Composer::new();
        focus.append(&composer.root);

        let root = gtk::Overlay::new();
        root.set_child(Some(&focus));
        let picker = Picker::new();
        picker.root.set_margin_bottom(150);
        picker.root.set_margin_start(36);
        root.add_overlay(&picker.root);
        let st = RefCell::new(NewState {
            folder: String::new(),
            branch: BranchChoice::Current,
            current_branch: None,
            branches: vec![],
            mode: SessionMode::Full,
            pill: None,
        });
        NewView { root, focus, title, cards, composer, picker, st }
    }

    pub fn set_host(&self, name: &str) {
        self.title.set_text(&format!("New session on {name}"));
    }

    pub fn branch_text(&self) -> String {
        let s = self.st.borrow();
        match &s.branch {
            BranchChoice::Current => s.current_branch.clone().unwrap_or_else(|| "no git branch".into()),
            BranchChoice::Existing(b) => b.clone(),
            BranchChoice::NewFrom => format!("new branch from {}", s.current_branch.as_deref().unwrap_or("HEAD")),
        }
    }

    /// Redraws cards and pills from the state.
    pub fn refresh(&self) {
        let s = self.st.borrow();
        let sel = mode_index(&s.mode);
        for (i, c) in self.cards.iter().enumerate() {
            if i == sel {
                c.add_css_class("selected");
            } else {
                c.remove_css_class("selected");
            }
        }
        let specs = [
            PillSpec { kind: PillKind::Folder, text: tilde(&s.folder), locked: false, note: None },
            PillSpec { kind: PillKind::Branch, text: String::new(), locked: false, note: None },
            PillSpec { kind: PillKind::Mode, text: MODES[sel].1.into(), locked: false, note: None },
            PillSpec { kind: PillKind::Model, text: "Model: default".into(), locked: false, note: None },
        ];
        let pill = s.pill;
        drop(s);
        let mut specs = specs;
        specs[1].text = self.branch_text();
        self.composer.set_pills(&specs);
        self.composer.focus_pill(pill);
    }
}
