//! The side panel: tabs (terminal, git, browser). See docs/picode/linux-app.md.
//! Stub with the agreed API; the real implementation replaces the bodies.
#![allow(dead_code)]

use std::sync::Arc;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::client::{Client, ClientEvent};
use picode_core::keymap::{Context, Mode};
use picode_core::theme::Theme;
use picode_protocol::PanelLayout;

pub struct PanelCtx {
    pub client: Arc<Client>,
    pub session_id: String,
    pub cwd: String,
    /// The host is this machine: the browser loads localhost directly.
    pub local: bool,
}

#[derive(Clone)]
pub struct Panel {
    root: gtk::Box,
}

impl Panel {
    pub fn new() -> Panel {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.append(&gtk::Label::new(Some("Open a session")));
        Panel { root }
    }
    pub fn widget(&self) -> gtk::Widget {
        self.root.clone().upcast()
    }
    pub fn set_session(&self, _ctx: Option<PanelCtx>, _layout: PanelLayout) {}
    pub fn connect_layout_changed(&self, _f: impl Fn(PanelLayout) + 'static) {}
    pub fn layout(&self) -> PanelLayout {
        PanelLayout { tabs: vec![], active: None, maximized: false }
    }
    pub fn on_client_event(&self, _event: &ClientEvent) {}
    pub fn set_theme(&self, _theme: &Theme) {}
    pub fn contexts(&self) -> Vec<Context> {
        vec![Context::Panel]
    }
    pub fn mode(&self) -> Mode {
        Mode::Normal
    }
    pub fn handle_action(&self, _action: &str) -> bool {
        false
    }
    pub fn show_tab(&self, _kind: &str) {}
    pub fn toggle_maximized(&self) {}
    pub fn is_maximized(&self) -> bool {
        false
    }
    pub fn grab_focus(&self) {}
    pub fn status_text(&self) -> Option<String> {
        None
    }
    pub fn set_confirm(&self, _f: impl Fn(&str, Box<dyn FnOnce(bool)>) + 'static) {}
}
