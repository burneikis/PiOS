//! Prompt composer: pills on top, a growing text view below. The keys
//! handled here are Enter and Alt-Enter (send), Shift-Enter (newline), Tab to
//! the pills, Ctrl-V, and moving in the completion list. The text itself is edited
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

/// In the order the new-session row has them.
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
}

#[derive(Clone, Copy, PartialEq)]
pub enum SendKey {
    Enter,
    AltEnter,
}

#[derive(Default)]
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
type TabCb = Rc<RefCell<Option<Rc<dyn Fn()>>>>;

pub struct Composer {
    pub root: gtk::Box,
    pub view: sourceview5::View,
    vim: VimIMContext,
    vim_keys: gtk::EventControllerKey,
    /// Vim is detached and must not be asked anything: its texts are null then.
    typing: Rc<Cell<bool>>,
    on_vim_status: Rc<RefCell<Box<dyn Fn()>>>,
    pills: gtk::Box,
    pub context: gtk::Box,
    shown_pills: RefCell<Vec<PillSpec>>,
    on_pill: PillCb,
    on_send: SendCb,
    on_tab: TabCb,
    attachments: Attachments,
    pub completions: Completions,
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
        let on_tab: TabCb = Rc::new(RefCell::new(None));
        let keys = gtk::EventControllerKey::new();
        keys.set_propagation_phase(gtk::PropagationPhase::Capture);
        let vim = VimIMContext::new();
        let typing = Rc::new(Cell::new(true));
        let (s, t, v, vi, ty) = (on_send.clone(), on_tab.clone(), view.clone(), vim.clone(), typing.clone());
        // Vim's own Normal and Visual modes keep Ctrl-V for selecting a block.
        let inserting = move |ty: &Cell<bool>, vi: &VimIMContext| ty.get() || vi.command_bar_text().contains("INSERT");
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
        let (list, images) = (completions.clone(), attachments.clone());
        keys.connect_key_pressed(move |_, key, _, state| {
            use gtk::gdk::Key;
            let shift = state.contains(gtk::gdk::ModifierType::SHIFT_MASK);
            let ctrl = state.contains(gtk::gdk::ModifierType::CONTROL_MASK);
            if list.is_open() {
                let enter = matches!(key, Key::Return | Key::KP_Enter) && !shift;
                match key {
                    Key::Down => list.step(true),
                    Key::Up => list.step(false),
                    Key::n if ctrl => list.step(true),
                    Key::p if ctrl => list.step(false),
                    Key::Tab => {
                        list.accept();
                    }
                    // A command that needs nothing more goes at once.
                    _ if enter && list.accept() => {}
                    _ if enter => return gtk::glib::Propagation::Stop,
                    _ => return gtk::glib::Propagation::Proceed,
                }
                if !enter {
                    return gtk::glib::Propagation::Stop;
                }
            }
            match key {
                Key::v | Key::V if ctrl => {
                    if !images.paste(v.upcast_ref()) {
                        if !inserting(&ty, &vi) {
                            return gtk::glib::Propagation::Proceed;
                        }
                        v.emit_paste_clipboard();
                    }
                    gtk::glib::Propagation::Stop
                }
                Key::BackSpace if v.buffer().char_count() == 0 && images.remove_last() => gtk::glib::Propagation::Stop,
                // Enter also ends a vim search or `:` command.
                gtk::gdk::Key::Return | gtk::gdk::Key::KP_Enter if !shift && (ty.get() || !vim_command_open(&vi)) => {
                    let b = v.buffer();
                    let text = b.text(&b.start_iter(), &b.end_iter(), false).to_string();
                    if !text.trim().is_empty() || !images.is_empty() {
                        let f = s.borrow().clone();
                        if let Some(f) = f {
                            let alt = state.contains(gtk::gdk::ModifierType::ALT_MASK);
                            f(Draft { text, images: images.images() }, if alt { SendKey::AltEnter } else { SendKey::Enter });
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
        // Above the view, so these keys are taken before vim sees them.
        sc.add_controller(keys);
        let vim_keys = gtk::EventControllerKey::new();
        vim_keys.set_im_context(Some(&vim));
        view.add_controller(vim_keys.clone());
        let composer = Composer { root, view, vim, vim_keys, typing, on_vim_status: Rc::new(RefCell::new(Box::new(|| {}))), pills, context, shown_pills: RefCell::default(), on_pill: Rc::default(), on_send, on_tab, attachments, completions };
        composer.start_typing();
        composer
    }

    pub fn connect_send(&self, f: impl Fn(Draft, SendKey) + 'static) {
        *self.on_send.borrow_mut() = Some(Rc::new(f));
    }

    pub fn connect_tab_start(&self, f: impl Fn() + 'static) {
        *self.on_tab.borrow_mut() = Some(Rc::new(f));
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
        let before = Draft { text: self.text(), images: self.attachments.images() };
        self.clear();
        self.prepend(draft);
        let buffer = self.view.buffer();
        buffer.set_enable_undo(false);
        buffer.set_enable_undo(true);
        before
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
        self.typing.set(true);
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

    pub fn escape(&self) -> Escape {
        if self.completions.is_open() {
            self.completions.close();
            Escape::Done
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
