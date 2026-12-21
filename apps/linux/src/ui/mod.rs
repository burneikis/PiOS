//! Widgets of the shell. Each module owns one screen or overlay and exposes
//! plain methods; `app.rs` wires them together.

pub mod ask;
pub mod chat;
pub mod composer;
pub mod confirm;
pub mod help;
pub mod hosts;
pub mod inbox;
pub mod newsession;
pub mod picker;
pub mod statusbar;
pub mod whichkey;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_protocol::InboxState;

pub fn label(text: &str, classes: &[&str]) -> gtk::Label {
    let l = gtk::Label::new(Some(text));
    l.set_xalign(0.0);
    for c in classes {
        l.add_css_class(c);
    }
    l
}

pub fn hbox(spacing: i32) -> gtk::Box {
    gtk::Box::new(gtk::Orientation::Horizontal, spacing)
}

pub fn vbox(spacing: i32) -> gtk::Box {
    gtk::Box::new(gtk::Orientation::Vertical, spacing)
}

pub fn spacer() -> gtk::Box {
    let b = hbox(0);
    b.set_hexpand(true);
    b
}

/// A small keycap, as in the mockups ("Space h", "J K").
pub fn kbd(text: &str) -> gtk::Label {
    label(text, &["kbd"])
}

/// `has_focus` is never true for a GtkEntry: the focus sits on its inner GtkText.
pub fn entry_focused(entry: &gtk::Entry) -> bool {
    entry.state_flags().contains(gtk::StateFlags::FOCUS_WITHIN)
}

/// State marker. Shape differs by state so colour is never the only cue.
pub fn dot(state: Option<&InboxState>, unread: bool) -> gtk::Box {
    let d = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    d.set_size_request(9, 9);
    d.set_valign(gtk::Align::Center);
    d.add_css_class("dot");
    d.add_css_class(match state {
        Some(InboxState::NeedsYou) => "dot-needs",
        Some(InboxState::DoneUnread) => "dot-unread",
        Some(InboxState::Running) => "dot-running",
        Some(InboxState::Idle) | None => {
            if unread {
                "dot-unread"
            } else {
                "dot-idle"
            }
        }
    });
    d
}

pub fn tilde(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() && path == home => "~".into(),
        Ok(home) if !home.is_empty() && path.starts_with(&format!("{home}/")) => {
            format!("~{}", &path[home.len()..])
        }
        _ => path.to_string(),
    }
}

pub fn project_name(cwd: &str) -> String {
    std::path::Path::new(cwd)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| cwd.to_string())
}

/// Seconds or milliseconds since the epoch, whichever the daemon sent.
pub fn age(updated_at: f64) -> String {
    let secs = if updated_at > 1e11 { updated_at / 1000.0 } else { updated_at };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    ago(now - secs)
}

pub fn ago(delta: f64) -> String {
    let d = delta.max(0.0) as u64;
    match d {
        0..=59 => "now".into(),
        60..=3599 => format!("{}m", d / 60),
        3600..=86399 => format!("{}h", d / 3600),
        _ => format!("{}d", d / 86400),
    }
}

/// Keeps `child` inside the visible part of `scroller` (a vertical list).
pub fn scroll_into_view(scroller: &gtk::ScrolledWindow, child: &gtk::Widget) {
    let Some(content) = scroller.child() else { return };
    let Some(b) = child.compute_bounds(&content) else { return };
    let adj = scroller.vadjustment();
    let (top, bottom) = (b.y() as f64, (b.y() + b.height()) as f64);
    let page = adj.page_size();
    if top < adj.value() {
        adj.set_value((top - 8.0).max(0.0));
    } else if bottom > adj.value() + page {
        adj.set_value(bottom - page + 8.0);
    }
}
