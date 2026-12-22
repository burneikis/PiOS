//! Browser tab: address bar and a WebKitGTK webview. Loads only localhost of
//! this machine, so it stays disabled for remote hosts.
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk::prelude::*;
use gtk4 as gtk;

use crate::ui::entry_focused;

pub const DEFAULT_URL: &str = "http://localhost:5173";

/// What the user typed into the address bar as a loadable URL.
pub fn normalize_url(s: &str) -> String {
    let s = s.trim();
    if s.is_empty() {
        DEFAULT_URL.to_string()
    } else if s.contains("://") || s.starts_with("about:") || s.starts_with("file:") {
        s.to_string()
    } else {
        format!("http://{s}")
    }
}

struct Inner {
    root: gtk::Box,
    entry: gtk::Entry,
    back: gtk::Button,
    forward: gtk::Button,
    stack: gtk::Stack,
    url: RefCell<String>,
    local: Cell<bool>,
    on_url: Rc<dyn Fn(String)>,
    /// Keys given back to picode: the page stops seeing key presses.
    released: Cell<bool>,
    #[cfg(feature = "browser")]
    web: RefCell<Option<webkit6::WebView>>,
}

#[derive(Clone)]
pub struct BrowserTab {
    inner: Rc<Inner>,
}

fn icon_button(icon: &str, tip: &str) -> gtk::Button {
    let b = gtk::Button::from_icon_name(icon);
    b.add_css_class("flat");
    b.add_css_class("nav-btn");
    b.set_tooltip_text(Some(tip));
    b.set_focusable(false);
    crate::ui::clickable(&b);
    b
}

impl BrowserTab {
    pub fn new(on_url: Rc<dyn Fn(String)>) -> Self {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 0);
        root.add_css_class("browser-tab");
        let bar = gtk::Box::new(gtk::Orientation::Horizontal, 2);
        bar.add_css_class("addr-bar");
        let back = icon_button("go-previous-symbolic", "Back");
        let forward = icon_button("go-next-symbolic", "Forward");
        let reload = icon_button("view-refresh-symbolic", "Reload");
        let tools = icon_button("applications-engineering-symbolic", "Developer tools");
        let entry = gtk::Entry::new();
        entry.add_css_class("addr-entry");
        entry.set_hexpand(true);
        entry.set_text(DEFAULT_URL);
        bar.append(&back);
        bar.append(&forward);
        bar.append(&reload);
        bar.append(&entry);
        bar.append(&tools);

        let stack = gtk::Stack::new();
        stack.set_vexpand(true);
        let msg = gtk::Label::new(None);
        msg.add_css_class("muted");
        msg.set_wrap(true);
        msg.set_margin_top(24);
        msg.set_margin_start(16);
        msg.set_margin_end(16);
        msg.set_valign(gtk::Align::Start);
        msg.set_xalign(0.0);
        stack.add_named(&msg, Some("msg"));
        root.append(&bar);
        root.append(&stack);

        let inner = Rc::new(Inner {
            root,
            entry,
            back,
            forward,
            stack,
            url: RefCell::new(DEFAULT_URL.to_string()),
            local: Cell::new(true),
            on_url,
            released: Cell::new(false),
            #[cfg(feature = "browser")]
            web: RefCell::new(None),
        });
        let t = BrowserTab { inner };
        for (b, a) in [(&reload, "browser.reload"), (&tools, "browser.devtools")] {
            let t2 = t.clone();
            b.connect_clicked(move |_| {
                t2.handle_action(a);
            });
        }
        for (b, a) in [(&t.inner.back, "browser.back"), (&t.inner.forward, "browser.forward")] {
            let t2 = t.clone();
            b.connect_clicked(move |_| {
                t2.handle_action(a);
            });
        }
        {
            let t2 = t.clone();
            t.inner.entry.connect_activate(move |e| {
                let url = normalize_url(&e.text());
                *t2.inner.url.borrow_mut() = url.clone();
                t2.load(&url);
                t2.focus_page();
            });
        }
        t.refresh_availability();
        t
    }

    pub fn widget(&self) -> gtk::Widget {
        self.inner.root.clone().upcast()
    }

    pub fn url(&self) -> String {
        self.inner.url.borrow().clone()
    }

    pub fn set_session(&self, local: bool, url: Option<String>) {
        let i = &self.inner;
        i.local.set(local);
        let url = url.filter(|u| !u.is_empty()).unwrap_or_else(|| DEFAULT_URL.to_string());
        *i.url.borrow_mut() = url.clone();
        i.entry.set_text(&url);
        #[cfg(feature = "browser")]
        {
            // A new session starts a fresh page; the old one may be another project.
            if let Some(w) = i.web.borrow_mut().take() {
                i.stack.remove(&w);
            }
        }
        self.refresh_availability();
    }

    fn refresh_availability(&self) {
        let i = &self.inner;
        let off = !i.local.get() || cfg!(not(feature = "browser"));
        for w in [i.back.upcast_ref::<gtk::Widget>(), i.forward.upcast_ref(), i.entry.upcast_ref()] {
            w.set_sensitive(!off);
        }
        if !i.local.get() {
            self.set_message("Remote browsing comes later: the browser loads localhost on this machine only.");
        } else if cfg!(not(feature = "browser")) {
            self.set_message("The browser is not built into this picode (built without the `browser` feature).");
        }
    }

    fn set_message(&self, text: &str) {
        let i = &self.inner;
        if let Some(l) = i.stack.child_by_name("msg").and_downcast::<gtk::Label>() {
            l.set_text(text);
        }
        i.stack.set_visible_child_name("msg");
    }

    /// Creates the webview on first use and loads the remembered URL.
    pub fn shown(&self) {
        #[cfg(feature = "browser")]
        {
            let i = &self.inner;
            if !i.local.get() || i.web.borrow().is_some() {
                return;
            }
            use webkit6::prelude::*;
            let w = webkit6::WebView::new();
            w.add_css_class("webview");
            if let Some(s) = WebViewExt::settings(&w) {
                s.set_enable_developer_extras(true);
            }
            let t = self.clone();
            w.connect_uri_notify(move |w| {
                if let Some(u) = WebViewExt::uri(w) {
                    let u = u.to_string();
                    if *t.inner.url.borrow() != u {
                        *t.inner.url.borrow_mut() = u.clone();
                        (t.inner.on_url)(u.clone());
                    }
                    if !entry_focused(&t.inner.entry) {
                        t.inner.entry.set_text(&u);
                    }
                }
                t.update_nav();
            });
            let t = self.clone();
            w.connect_load_changed(move |_, _| t.update_nav());
            // While keys belong to picode the page must not see them.
            let kc = gtk::EventControllerKey::new();
            kc.set_propagation_phase(gtk::PropagationPhase::Capture);
            let t = self.clone();
            kc.connect_key_pressed(move |_, _, _, _| {
                if t.inner.released.get() {
                    gtk::glib::Propagation::Stop
                } else {
                    gtk::glib::Propagation::Proceed
                }
            });
            w.add_controller(kc);
            // Clicking into the page takes the keyboard back.
            let fc = gtk::EventControllerFocus::new();
            let t = self.clone();
            fc.connect_enter(move |_| t.inner.released.set(false));
            w.add_controller(fc);
            w.set_vexpand(true);
            i.stack.add_named(&w, Some("web"));
            i.stack.set_visible_child_name("web");
            *i.web.borrow_mut() = Some(w);
            let url = i.url.borrow().clone();
            self.load(&url);
        }
    }

    #[cfg(feature = "browser")]
    fn update_nav(&self) {
        use webkit6::prelude::WebViewExt;
        if let Some(w) = self.inner.web.borrow().as_ref() {
            self.inner.back.set_sensitive(w.can_go_back());
            self.inner.forward.set_sensitive(w.can_go_forward());
        }
    }
    #[cfg(not(feature = "browser"))]
    fn update_nav(&self) {}

    /// Someone other than the user picked the page.
    pub fn navigate(&self, url: &str) {
        let i = &self.inner;
        *i.url.borrow_mut() = url.to_string();
        i.entry.set_text(url);
        #[cfg(feature = "browser")]
        if i.web.borrow().is_some() {
            self.load(url);
        }
    }

    fn load(&self, _url: &str) {
        #[cfg(feature = "browser")]
        {
            use webkit6::prelude::WebViewExt;
            if let Some(w) = self.inner.web.borrow().as_ref() {
                w.load_uri(_url);
            } else {
                self.shown();
            }
        }
    }

    pub fn released(&self) -> bool {
        self.inner.released.get()
    }

    pub fn set_released(&self, v: bool) {
        self.inner.released.set(v);
    }

    /// Moves focus into the page (out of anything else in the panel).
    pub fn focus_page(&self) {
        self.inner.released.set(false);
        #[cfg(feature = "browser")]
        if let Some(w) = self.inner.web.borrow().as_ref() {
            w.grab_focus();
            return;
        }
        self.inner.root.grab_focus();
    }

    pub fn grab_focus(&self) {
        self.shown();
        self.focus_page();
    }

    pub fn address_focused(&self) -> bool {
        entry_focused(&self.inner.entry)
    }

    pub fn page_focused(&self) -> bool {
        #[cfg(feature = "browser")]
        if let Some(w) = self.inner.web.borrow().as_ref() {
            return w.has_focus() || w.focus_child().is_some();
        }
        false
    }

    pub fn has_focus(&self) -> bool {
        self.address_focused() || self.page_focused()
    }

    pub fn handle_action(&self, a: &str) -> bool {
        match a {
            "browser.focus" => self.focus_page(),
            "browser.address" => {
                self.inner.released.set(false);
                self.inner.entry.grab_focus();
                self.inner.entry.select_region(0, -1);
            }
            #[cfg(feature = "browser")]
            "browser.reload" | "browser.back" | "browser.forward" | "browser.devtools" => {
                use webkit6::prelude::WebViewExt;
                if let Some(w) = self.inner.web.borrow().as_ref() {
                    match a {
                        "browser.reload" => w.reload(),
                        "browser.back" => w.go_back(),
                        "browser.forward" => w.go_forward(),
                        _ => {
                            if let Some(insp) = w.inspector() {
                                insp.show();
                            }
                        }
                    }
                }
            }
            #[cfg(not(feature = "browser"))]
            "browser.reload" | "browser.back" | "browser.forward" | "browser.devtools" => {}
            _ => return false,
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_get_a_scheme() {
        assert_eq!(normalize_url("localhost:3000/x"), "http://localhost:3000/x");
        assert_eq!(normalize_url(" https://a.b "), "https://a.b");
        assert_eq!(normalize_url(""), DEFAULT_URL);
    }
}
