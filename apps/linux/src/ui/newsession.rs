//! A session that hasn't started: an empty page and a prompt, with one quiet
//! line for what it will start with.

use std::cell::RefCell;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::keymap::Context;
use picode_protocol::SessionMode;
use serde::{Deserialize, Serialize};

use super::composer::{Composer, PillKind, Setting};
use super::picker::Picker;
use super::{project_name, tilde, vbox};
use crate::keys::hint;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum BranchChoice {
    Current,
    Existing(String),
    NewFrom,
}

pub struct NewState {
    /// Tells its draft from others.
    pub id: String,
    pub folder: String,
    pub branch: BranchChoice,
    /// None until the daemon said, and where there is no git.
    pub current_branch: Option<String>,
    pub branches: Vec<String>,
    pub mode: SessionMode,
}

impl NewState {
    pub fn in_folder(folder: String) -> NewState {
        let id = uuid::Uuid::new_v4().to_string();
        NewState { id, folder, branch: BranchChoice::Current, current_branch: None, branches: vec![], mode: SessionMode::Full }
    }

    fn branch_text(&self) -> Option<String> {
        match &self.branch {
            BranchChoice::Current => self.current_branch.clone(),
            BranchChoice::Existing(b) => Some(format!("{b} in a worktree")),
            BranchChoice::NewFrom => Some(format!("new branch from {}", self.current_branch.as_deref().unwrap_or("HEAD"))),
        }
    }
}

pub struct NewView {
    pub root: gtk::Overlay,
    /// Has the keyboard while the prompt hasn't.
    pub focus: gtk::Box,
    pub composer: Composer,
    pub picker: Picker,
    pub st: RefCell<NewState>,
}

pub const MODES: [(SessionMode, &str, &str); 3] = [
    (SessionMode::Full, "Full", "your pi setup and picode's own tools"),
    (SessionMode::Plain, "Plain", "just what the pi TUI does"),
    (SessionMode::Bare, "Bare", "no tools or context, not saved"),
];

pub fn mode_index(m: &SessionMode) -> usize {
    MODES.iter().position(|x| &x.0 == m).unwrap_or(0)
}

impl NewView {
    pub fn new() -> NewView {
        let focus = vbox(0);
        focus.set_focusable(true);
        let blank = vbox(0);
        blank.set_vexpand(true);
        focus.append(&blank);
        let composer = Composer::new();
        focus.append(&composer.root);

        let root = gtk::Overlay::new();
        root.set_child(Some(&focus));
        let picker = Picker::new();
        picker.root.set_margin_bottom(130);
        picker.root.set_margin_start(20);
        root.add_overlay(&picker.root);
        NewView { root, focus, composer, picker, st: RefCell::new(NewState::in_folder(String::new())) }
    }

    /// Redraws the settings line from the state.
    pub fn refresh(&self) {
        let s = self.st.borrow();
        let (_, mode, about) = MODES[mode_index(&s.mode)];
        let key = |action| hint(Context::New, &[action]);
        let mut line = vec![Setting { kind: PillKind::Folder, text: project_name(&s.folder), tooltip: tilde(&s.folder), key: key("new.folder") }];
        if let Some(text) = s.branch_text() {
            line.push(Setting { kind: PillKind::Branch, text, tooltip: "Branch".into(), key: key("new.branch") });
        }
        line.push(Setting { kind: PillKind::Mode, text: mode.into(), tooltip: format!("{mode}: {about}"), key: key("new.mode") });
        self.composer.set_settings(&line);
    }
}
