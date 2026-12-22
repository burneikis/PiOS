//! A draggable divider that keeps one side at the width the user chose. GTK
//! clamps the divider when the window shrinks, so the width is put back when
//! there is room again.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::glib;
use gtk::prelude::*;

const NUDGE_PX: i32 = 40;

#[derive(Clone, Copy, PartialEq)]
pub enum Side {
    Start,
    End,
}

pub struct Split {
    pub paned: gtk::Paned,
    side: Side,
    min: i32,
    width: Cell<i32>,
    on_resize: RefCell<Option<Box<dyn Fn(i32)>>>,
}

impl Split {
    /// Keeps the child on `side` at its width; the other child takes the rest.
    pub fn new(start: &impl IsA<gtk::Widget>, end: &impl IsA<gtk::Widget>, side: Side, min: i32) -> Rc<Split> {
        let paned = gtk::Paned::new(gtk::Orientation::Horizontal);
        paned.set_start_child(Some(start));
        paned.set_end_child(Some(end));
        paned.set_resize_start_child(side == Side::End);
        paned.set_resize_end_child(side == Side::Start);
        paned.set_shrink_start_child(false);
        paned.set_wide_handle(false);
        let split = Rc::new(Split { paned, side, min, width: Cell::new(min), on_resize: RefCell::new(None) });

        let weak = Rc::downgrade(&split);
        split.paned.connect_max_position_notify(move |_| {
            let weak = weak.clone();
            glib::idle_add_local_once(move || {
                if let Some(s) = weak.upgrade() {
                    s.apply();
                }
            });
        });
        split.watch_drags();
        split
    }

    /// The divider also moves on every layout; only a move between press and release is the user's.
    fn watch_drags(self: &Rc<Self>) {
        let pointer = gtk::EventControllerLegacy::new();
        pointer.set_propagation_phase(gtk::PropagationPhase::Capture);
        let pressed_at = Cell::new(None);
        let weak = Rc::downgrade(self);
        pointer.connect_event(move |_, event| {
            let Some(split) = weak.upgrade() else { return glib::Propagation::Proceed };
            match event.event_type() {
                gtk::gdk::EventType::ButtonPress => pressed_at.set(Some(split.paned.position())),
                gtk::gdk::EventType::ButtonRelease => {
                    if pressed_at.take().is_some_and(|p| p != split.paned.position()) {
                        split.resize(split.shown_width());
                    }
                }
                _ => {}
            }
            glib::Propagation::Proceed
        });
        self.paned.add_controller(pointer);
    }

    pub fn connect_resize(&self, f: impl Fn(i32) + 'static) {
        *self.on_resize.borrow_mut() = Some(Box::new(f));
    }

    pub fn set_width(&self, width: i32) {
        self.width.set(width.max(self.min));
        self.apply();
    }

    pub fn nudge(&self, wider: bool) {
        self.resize(self.shown_width() + if wider { NUDGE_PX } else { -NUDGE_PX });
    }

    fn resize(&self, width: i32) {
        let widest = self.paned.max_position() - if self.side == Side::End { self.paned.min_position() } else { 0 };
        self.set_width(width.min(widest));
        if let Some(f) = self.on_resize.borrow().as_ref() {
            f(self.width.get());
        }
    }

    fn shown_width(&self) -> i32 {
        match self.side {
            Side::Start => self.paned.position(),
            Side::End => self.paned.max_position() - self.paned.position(),
        }
    }

    fn apply(&self) {
        // Until it has a size there is no maximum to measure from.
        if self.paned.width() == 0 {
            return;
        }
        self.paned.set_position(match self.side {
            Side::Start => self.width.get(),
            Side::End => (self.paned.max_position() - self.width.get()).max(0),
        });
    }
}
