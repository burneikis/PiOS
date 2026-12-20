//! One CSS provider: the theme's named colours plus the app stylesheet, so a
//! theme switch is a single reload.

use std::cell::RefCell;

use gtk4 as gtk;
use picode_core::theme::Theme;

const STYLE: &str = include_str!("style.css");

thread_local! {
    static PROVIDER: gtk::CssProvider = gtk::CssProvider::new();
    static CURRENT: RefCell<Option<Theme>> = const { RefCell::new(None) };
}

pub fn init() {
    PROVIDER.with(|p| {
        if let Some(display) = gtk::gdk::Display::default() {
            gtk::style_context_add_provider_for_display(
                &display,
                p,
                gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
            );
        }
    });
}

pub fn apply(theme: &Theme) {
    let css = format!("{}\n{}", theme.gtk_css(), STYLE);
    PROVIDER.with(|p| p.load_from_string(&css));
    CURRENT.with(|c| *c.borrow_mut() = Some(theme.clone()));
}

/// The theme in effect; panels use it for colours that CSS can't reach.
pub fn current_theme() -> Theme {
    CURRENT.with(|c| {
        c.borrow().clone().unwrap_or_else(|| {
            picode_core::theme::ThemeSet::builtin().resolve("minimal")
        })
    })
}

/// `#rrggbb` of a named interface colour, for Pango markup.
pub fn hex(token: &str) -> String {
    current_theme()
        .colors
        .get(token)
        .map(|c| c.hex())
        .unwrap_or_else(|| "#888888".into())
}
