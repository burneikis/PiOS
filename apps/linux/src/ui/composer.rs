//! Prompt composer: pills on top, a growing text view below. The only keys
//! handled here are Ctrl-V and Backspace, for images. The text itself is edited
//! with GtkSourceView's vim emulation; the rest comes from the keymap.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;
use sourceview5::prelude::*;
use sourceview5::VimIMContext;

use picode_core::client::PromptImage;

use super::attach::Attachments;
use super::complete::Completions;
use super::{hbox, label, on_click, usage, vbox};

/// What Escape means to the composer right now.
#[derive(Clone, Copy, PartialEq)]
pub enum Escape {
    Done,
    /// The key itself has to reach vim.
    ForVim,
    Leave,
}

#[derive(Clone, Copy, PartialEq)]
pub enum PillKind {
    Folder,
    Branch,
    Mode,
    Model,
}

#[derive(Clone, PartialEq)]
pub struct PillSpec {
    pub kind: PillKind,
    pub text: String,
    pub locked: bool,
    pub note: Option<PillNote>,
}

/// Part of the line that says what a new session starts with.
#[derive(Clone, PartialEq)]
pub struct Setting {
    pub kind: PillKind,
    pub text: String,
    pub tooltip: String,
    /// Changes it, once out of the prompt.
    pub key: String,
}

/// What follows a pill's text: small, the alert in a colour of its own.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PillNote {
    pub alert: String,
    pub text: String,
    pub tooltip: String,
}

#[derive(Clone, Copy, PartialEq)]
pub enum SendKey {
    Enter,
    AltEnter,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Draft {
    pub text: String,
    pub images: Vec<PromptImage>,
}

impl Draft {
    pub fn is_empty(&self) -> bool {
        self.text.is_empty() && self.images.is_empty()
    }

    pub fn followed_by(mut self, later: Draft) -> Draft {
        if !self.text.is_empty() && !later.text.is_empty() {
            self.text.push_str("\n\n");
        }
        self.text.push_str(&later.text);
        self.images.extend(later.images);
        self
    }
}

type SendCb = Rc<RefCell<Option<Rc<dyn Fn(Draft, SendKey)>>>>;
type PillCb = Rc<RefCell<Option<Rc<dyn Fn(PillKind)>>>>;

pub struct Composer {
    pub root: gtk::Box,
    pub view: sourceview5::View,
    vim: VimIMContext,
    vim_keys: gtk::EventControllerKey,
    /// Vim is detached and must not be asked anything: its texts are null then.
    typing: Rc<Cell<bool>>,
    /// Whether Escape starts vim or just leaves.
    has_vim: Cell<bool>,
    on_vim_status: Rc<RefCell<Box<dyn Fn()>>>,
    pills: gtk::Box,
    pub context: gtk::Box,
    shown_pills: RefCell<Vec<PillSpec>>,
    shown_settings: RefCell<Vec<Setting>>,
    /// Locked pills only tell, so they show while one writes.
    is_active: Cell<bool>,
    on_pill: PillCb,
    on_send: SendCb,
    attachments: Attachments,
    pub completions: Completions,
}

fn inserting(typing: &Cell<bool>, vim: &VimIMContext) -> bool {
    typing.get() || vim.command_bar_text().contains("INSERT")
}

fn vim_command_open(vim: &VimIMContext) -> bool {
    vim.command_bar_text().starts_with([':', '/', '?'])
}

/// While the text view glides to a new line it misses that the box has grown
/// for it, and leaves the first line scrolled off above empty space.
fn settle_after_growth(scroller: &gtk::ScrolledWindow) {
    scroller.add_tick_callback(|sc, _| {
        let a = sc.vadjustment();
        let height = sc.height() as f64;
        if height > a.page_size() && a.upper() >= height {
            let value = a.value().min(a.upper() - height);
            a.configure(value, a.lower(), a.upper(), a.step_increment(), a.page_increment(), height);
        }
        gtk::glib::ControlFlow::Continue
    });
}

impl Composer {
    pub fn new() -> Composer {
        let root = vbox(8);
        root.add_css_class("composer");
        let pills = hbox(5);
        let buffer = sourceview5::Buffer::new(None);
        buffer.set_style_scheme(None);
        buffer.set_highlight_matching_brackets(false);
        let view = sourceview5::View::with_buffer(&buffer);
        view.set_wrap_mode(gtk::WrapMode::WordChar);
        view.add_css_class("composer-text");
        view.set_top_margin(4);
        view.set_bottom_margin(4);
        let sc = gtk::ScrolledWindow::new();
        sc.set_child(Some(&view));
        sc.set_min_content_height(64);
        sc.set_max_content_height(400);
        sc.set_propagate_natural_height(true);
        sc.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        settle_after_growth(&sc);
        let attachments = Attachments::new();
        attachments.accept_drops(&root, &view);
        let completions = Completions::new(&view.buffer());
        root.append(&completions.root);
        let top = hbox(5);
        pills.set_hexpand(true);
        let context = usage::context_meter();
        top.append(&pills);
        top.append(&context);
        root.append(&top);
        root.append(&attachments.row);
        root.append(&sc);

        let on_send: SendCb = Rc::new(RefCell::new(None));
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        let vim = VimIMContext::new();
        let typing = Rc::new(Cell::new(true));
        let (v, vi, ty) = (view.clone(), vim.clone(), typing.clone());
        for changed in ["text", "cursor-position"] {
            let (c, ty, vi) = (completions.clone(), typing.clone(), vim.clone());
            view.buffer().connect_notify_local(Some(changed), move |_, _| {
                if inserting(&ty, &vi) {
                    c.update();
                } else {
                    c.close();
                }
            });
        }
        let images = attachments.clone();
        keys.connect_key_pressed(move |_, key, _, state| {
            use gtk::gdk::Key;
            let ctrl = state.contains(gtk::gdk::ModifierType::CONTROL_MASK);
            match key {
                Key::v | Key::V if ctrl => {
                    if !images.paste(v.upcast_ref()) {
                        // Vim's own Normal and Visual modes keep it for selecting a block.
                        if !inserting(&ty, &vi) {
                            return gtk::glib::Propagation::Proceed;
                        }
                        v.emit_paste_clipboard();
                    }
                    gtk::glib::Propagation::Stop
                }
                Key::BackSpace if v.buffer().char_count() == 0 && images.remove_last() => gtk::glib::Propagation::Stop,
                _ => gtk::glib::Propagation::Proceed,
            }
        });
        // Above the view, so these keys are taken before vim sees them.
        sc.add_controller(keys);
        let vim_keys = gtk::EventControllerKey::new();
        vim_keys.set_im_context(Some(&vim));
        view.add_controller(vim_keys.clone());
        let composer = Composer { root, view, vim, vim_keys, typing, has_vim: Cell::new(true), on_vim_status: Rc::new(RefCell::new(Box::new(|| {}))), pills, context, shown_pills: RefCell::default(), shown_settings: RefCell::default(), is_active: Cell::new(false), on_pill: Rc::default(), on_send, attachments, completions };
        composer.start_typing();
        composer
    }

    pub fn connect_send(&self, f: impl Fn(Draft, SendKey) + 'static) {
        *self.on_send.borrow_mut() = Some(Rc::new(f));
    }

    /// Sends what is typed, or takes the choice in an open completion list.
    /// False when the key is vim's.
    pub fn send(&self, key: SendKey) -> bool {
        // A command that needs nothing more goes at once.
        if self.completions.is_open() && !self.completions.accept() {
            return true;
        }
        // Enter also ends a vim search or `:` command.
        if !self.typing.get() && vim_command_open(&self.vim) {
            return false;
        }
        let draft = self.draft();
        let on_send = self.on_send.borrow().clone();
        if let Some(on_send) = on_send.filter(|_| !draft.text.trim().is_empty() || !draft.images.is_empty()) {
            on_send(draft, key);
        }
        true
    }

    /// False outside Insert, where the key is vim's.
    pub fn new_line(&self) -> bool {
        let typing = inserting(&self.typing, &self.vim);
        if typing {
            self.view.emit_insert_at_cursor("\n");
        }
        typing
    }

    pub fn clear(&self) {
        // Not `set_text`: it resets undo, which GTK refuses while vim is inserting.
        let b = self.view.buffer();
        b.delete(&mut b.start_iter(), &mut b.end_iter());
        self.attachments.clear();
    }

    /// Puts a draft before what is already typed, ready to edit.
    pub fn prepend(&self, draft: Draft) {
        let b = self.view.buffer();
        let gap = if b.char_count() > 0 && !draft.text.is_empty() { "\n\n" } else { "" };
        b.insert(&mut b.start_iter(), &format!("{}{gap}", draft.text));
        b.place_cursor(&b.iter_at_offset(draft.text.chars().count() as i32));
        self.completions.close();
        for image in draft.images {
            self.attachments.restore(image);
        }
    }

    /// Shows another draft and gives back the one that was here. Undo starts
    /// over, so it can't bring back text that belongs elsewhere.
    pub fn swap(&self, draft: Draft) -> Draft {
        // Vim inserting is inside an undo step; losing that under it crashes GTK.
        self.start_typing();
        let before = self.draft();
        self.clear();
        self.prepend(draft);
        let buffer = self.view.buffer();
        buffer.set_enable_undo(false);
        buffer.set_enable_undo(true);
        before
    }

    pub fn draft(&self) -> Draft {
        Draft { text: self.text(), images: self.attachments.images() }
    }

    /// Typed, pasted or sent: what is in it is no longer the same.
    pub fn connect_changed(&self, f: impl Fn() + 'static) {
        let f = Rc::new(f);
        let on_text = f.clone();
        self.view.buffer().connect_changed(move |_| on_text());
        self.attachments.connect_changed(move || f());
    }

    fn text(&self) -> String {
        let b = self.view.buffer();
        b.text(&b.start_iter(), &b.end_iter(), false).to_string()
    }

    pub fn connect_pill(&self, f: impl Fn(PillKind) + 'static) {
        *self.on_pill.borrow_mut() = Some(Rc::new(f));
    }

    /// Starts a command in an empty composer; false when there is text in the way.
    pub fn start_command(&self, command: &str) -> bool {
        let empty = self.view.buffer().char_count() == 0;
        self.grab();
        if empty {
            self.view.buffer().insert_at_cursor(command);
        }
        empty
    }

    pub fn set_pills(&self, specs: &[PillSpec]) {
        // Rebuilding under the pointer would drop its hover and half a click.
        if *self.shown_pills.borrow() == specs {
            return;
        }
        *self.shown_pills.borrow_mut() = specs.to_vec();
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
            if let Some(note) = &s.note {
                for (text, class) in [(&note.alert, "pill-alert"), (&note.text, "pill-note")] {
                    if !text.is_empty() {
                        p.append(&label(text, &[class]));
                    }
                }
                p.set_tooltip_text(Some(&note.tooltip));
            }
            if !s.locked {
                let (cb, kind) = (self.on_pill.clone(), s.kind);
                on_click(&p, move || {
                    let f = cb.borrow().clone();
                    if let Some(f) = f {
                        f(kind);
                    }
                });
            }
            self.pills.append(&p);
        }
        self.show_locked_pills();
    }

    /// The quiet kind of pills: `picode · main · Full`.
    pub fn set_settings(&self, settings: &[Setting]) {
        if *self.shown_settings.borrow() == settings {
            return;
        }
        *self.shown_settings.borrow_mut() = settings.to_vec();
        while let Some(c) = self.pills.first_child() {
            self.pills.remove(&c);
        }
        for (n, s) in settings.iter().enumerate() {
            if n > 0 {
                self.pills.append(&label("\u{b7}", &["muted"]));
            }
            let part = hbox(5);
            part.add_css_class("setting");
            part.set_tooltip_text(Some(&s.tooltip));
            let key = super::kbd(&s.key);
            key.set_visible(false);
            part.append(&key);
            let text = label(&s.text, &[]);
            text.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
            part.append(&text);
            let (cb, kind) = (self.on_pill.clone(), s.kind);
            on_click(&part, move || {
                let f = cb.borrow().clone();
                if let Some(f) = f {
                    f(kind);
                }
            });
            self.pills.append(&part);
        }
        self.show_setting_keys(self.is_active.get());
    }

    /// The keys work only while they aren't text.
    pub fn show_setting_keys(&self, on: bool) {
        self.is_active.set(on);
        let mut next = self.pills.first_child();
        while let Some(part) = next {
            if let Some(key) = part.first_child().filter(|k| k.has_css_class("kbd")) {
                key.set_visible(on);
            }
            next = part.next_sibling();
        }
    }

    pub fn set_active(&self, is_active: bool) {
        if self.is_active.replace(is_active) != is_active {
            self.show_locked_pills();
        }
    }

    fn show_locked_pills(&self) {
        let mut next = self.pills.first_child();
        for spec in self.shown_pills.borrow().iter() {
            let Some(pill) = next else { return };
            pill.set_visible(!spec.locked || self.is_active.get());
            next = pill.next_sibling();
        }
    }

    /// Focuses the text ready to type.
    pub fn grab(&self) -> bool {
        if self.vim_is_idle() {
            self.start_typing();
        }
        self.view.grab_focus()
    }

    /// GtkSourceView has no call to start in Insert, so until the first Escape
    /// vim is off and the text view takes the keys itself.
    fn start_typing(&self) {
        if !self.typing.replace(true) {
            // Out of Visual first: it looks for its marks in a view already gone.
            self.vim.reset();
        }
        self.vim_keys.set_propagation_phase(gtk::PropagationPhase::None);
        self.vim.set_client_widget(None::<&gtk::Widget>);
        self.view.set_overwrite(false);
    }

    fn start_vim(&self) {
        let buffer = self.view.buffer();
        let mut cursor = buffer.iter_at_mark(&buffer.get_insert());
        if !cursor.starts_line() {
            cursor.backward_char();
            buffer.place_cursor(&cursor);
        }
        self.vim.set_client_widget(Some(&self.view));
        self.typing.set(false);
        self.vim_keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        (self.on_vim_status.borrow())();
    }

    pub fn set_vim(&self, on: bool) {
        self.has_vim.set(on);
        if !on && !self.typing.get() {
            self.start_typing();
            (self.on_vim_status.borrow())();
        }
    }

    pub fn escape(&self) -> Escape {
        if !self.has_vim.get() {
            Escape::Leave
        } else if self.typing.get() {
            self.start_vim();
            Escape::Done
        } else if self.vim_is_idle() {
            Escape::Leave
        } else {
            Escape::ForVim
        }
    }

    /// In vim's Normal mode with nothing half typed.
    fn vim_is_idle(&self) -> bool {
        !self.typing.get() && self.vim.command_bar_text().is_empty() && self.vim.command_text().is_empty()
    }

    /// `-- INSERT --`, `-- VISUAL --`, an open `:` or `/` command, or empty.
    pub fn vim_status(&self) -> String {
        if self.typing.get() {
            return "-- INSERT --".into();
        }
        self.vim.command_bar_text().to_string()
    }

    pub fn connect_vim_status(&self, f: impl Fn() + 'static) {
        *self.on_vim_status.borrow_mut() = Box::new(f);
        let (f, typing) = (self.on_vim_status.clone(), self.typing.clone());
        self.vim.connect_command_bar_text_notify(move |_| {
            if !typing.get() {
                (f.borrow())();
            }
        });
    }
}

#[cfg(test)]
mod draft_tests {
    use super::Draft;

    #[test]
    fn joined_drafts_have_a_blank_line_between_their_texts_only() {
        let joined = |a: &str, b: &str| {
            let draft = |text: &str| Draft { text: text.into(), images: Vec::new() };
            draft(a).followed_by(draft(b)).text
        };
        assert_eq!(joined("a", "b"), "a\n\nb");
        assert_eq!(joined("a", ""), "a");
        assert_eq!(joined("", "b"), "b");
    }
}
