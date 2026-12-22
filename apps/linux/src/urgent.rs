//! Marks the window as wanting attention, without taking the focus.

use gtk4 as gtk;
use gtk::prelude::*;

/// Does nothing to a window in use.
pub fn mark(window: &gtk::ApplicationWindow) {
    if window.is_active() {
        return;
    }
    // Asking X11 to activate would take the focus in some window managers.
    if !set_x11_hint(window, true) {
        // Wayland has no hint: a compositor marks a window that asks for the
        // focus from the background. wlroots ignores one that never had any
        // input, so a window nobody has touched yet stays unmarked.
        window.present();
    }
}

/// On X11 the hint stays until its window takes it back.
pub fn clear(window: &gtk::ApplicationWindow) {
    set_x11_hint(window, false);
}

/// False when the window isn't an X11 one.
#[allow(deprecated)] // GDK's X11 backend as a whole; nothing replaces it there.
fn set_x11_hint(window: &gtk::ApplicationWindow, urgent: bool) -> bool {
    let surface = window.surface().and_downcast::<gdk4_x11::X11Surface>();
    surface.inspect(|s| s.set_urgency_hint(urgent)).is_some()
}
