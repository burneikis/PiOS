//! A text view that paints single characters over its text: the editor's
//! cursor and jump labels. Painted along with the text rather than laid over
//! it as widgets, which GTK leaves behind when the view scrolls sideways.
use std::cell::RefCell;

use gtk::prelude::*;
use gtk::subclass::prelude::*;
use gtk::{gdk, glib, graphene, gsk};
use gtk4 as gtk;
use sourceview5::subclass::prelude::*;

const INSERT_BAR_WIDTH: f32 = 2.0;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// Filled, with its character on top.
    Block,
    /// Before its character.
    Bar,
}

#[derive(Clone)]
pub struct Mark {
    pub pos: usize,
    /// Shown instead of the character that is there.
    pub text: Option<char>,
    pub shape: Shape,
    pub fill: gdk::RGBA,
    pub ink: gdk::RGBA,
    /// Drawn as an outline while the view hasn't the keyboard.
    pub needs_focus: bool,
}

mod imp {
    use super::*;

    #[derive(Default)]
    pub struct MarkedView {
        pub marks: RefCell<Vec<Mark>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for MarkedView {
        const NAME: &'static str = "PicodeMarkedView";
        type Type = super::MarkedView;
        type ParentType = sourceview5::View;
    }

    impl ObjectImpl for MarkedView {}
    impl WidgetImpl for MarkedView {}
    impl ViewImpl for MarkedView {}

    impl TextViewImpl for MarkedView {
        fn snapshot_layer(&self, layer: gtk::TextViewLayer, snapshot: gtk::Snapshot) {
            self.parent_snapshot_layer(layer, snapshot.clone());
            if layer == gtk::TextViewLayer::AboveText {
                for mark in self.marks.borrow().iter() {
                    self.paint(mark, &snapshot);
                }
            }
        }
    }

    impl MarkedView {
        fn paint(&self, mark: &Mark, snapshot: &gtk::Snapshot) {
            let view = self.obj();
            let at = view.buffer().iter_at_offset(mark.pos as i32);
            let place = view.iter_location(&at);
            let under = if at.ends_line() { ' ' } else { at.char() };
            let text = view.create_pango_layout(Some(&mark.text.unwrap_or(under).to_string()));
            let (x, y) = (place.x() as f32, place.y() as f32);
            let width = match mark.shape {
                Shape::Bar => INSERT_BAR_WIDTH,
                // The end of a line has no width of its own, and a tab has too much.
                Shape::Block if under == '\t' || at.ends_line() => view.create_pango_layout(Some(" ")).pixel_size().0 as f32,
                Shape::Block => place.width() as f32,
            };
            let area = graphene::Rect::new(x, y, width, place.height() as f32);
            if mark.needs_focus && !view.has_focus() {
                let outline = gsk::RoundedRect::from_rect(area, 0.0);
                return snapshot.append_border(&outline, &[1.0; 4], &[mark.fill; 4]);
            }
            snapshot.append_color(&mark.fill, &area);
            if mark.shape == Shape::Block {
                snapshot.save();
                snapshot.translate(&graphene::Point::new(x, y));
                snapshot.append_layout(&text, &mark.ink);
                snapshot.restore();
            }
        }
    }
}

glib::wrapper! {
    pub struct MarkedView(ObjectSubclass<imp::MarkedView>)
        @extends sourceview5::View, gtk::TextView, gtk::Widget,
        @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget, gtk::Scrollable;
}

impl MarkedView {
    pub fn new(buffer: &sourceview5::Buffer) -> MarkedView {
        let view: MarkedView = glib::Object::new();
        view.set_buffer(Some(buffer));
        view.connect_has_focus_notify(|view| view.queue_draw());
        view
    }

    pub fn set_marks(&self, marks: Vec<Mark>) {
        *self.imp().marks.borrow_mut() = marks;
        self.queue_draw();
    }
}
