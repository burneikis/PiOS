//! Images in the transcript. The daemon sends large ones by name, so they are
//! fetched when their row first comes into view and kept while recent.

use std::cell::RefCell;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::gdk;
use gtk::glib;
use gtk::graphene;
use gtk::gsk;
use gtk::prelude::*;
use picode_core::client::{BlockImage, ImageSource};

use super::label;

const MAX_WIDTH: f32 = 420.0;
const MAX_HEIGHT: f32 = 320.0;
/// Clicked open: as wide as the chat allows.
const OPEN_WIDTH: f32 = 1600.0;
const OPEN_HEIGHT: f32 = 4000.0;
/// A screenshot is some 8 MB once decoded.
const KEPT: usize = 40;

enum State {
    Fetching,
    Ready(gdk::Texture),
    Failed,
}

type FetchCb = Rc<RefCell<Option<Rc<dyn Fn(String)>>>>;

#[derive(Clone, Default)]
pub struct Images {
    /// Oldest first.
    known: Rc<RefCell<Vec<(String, State)>>>,
    on_fetch: FetchCb,
}

impl Images {
    /// Asked for a stored image once; answer with `loaded`.
    pub fn connect_fetch(&self, f: impl Fn(String) + 'static) {
        *self.on_fetch.borrow_mut() = Some(Rc::new(f));
    }

    pub fn loaded(&self, name: &str, texture: Option<gdk::Texture>) {
        let mut known = self.known.borrow_mut();
        if let Some(entry) = known.iter_mut().find(|(n, _)| n == name) {
            entry.1 = texture.map_or(State::Failed, State::Ready);
        }
        if known.len() > KEPT {
            known.remove(0);
        }
    }

    /// Gives what could not be loaded another chance.
    pub fn forget_failures(&self) {
        self.known.borrow_mut().retain(|(_, s)| !matches!(s, State::Failed));
    }

    pub fn widget(&self, image: &BlockImage, open: bool) -> gtk::Widget {
        let texture = match &image.source {
            ImageSource::Inline(data) => gdk::Texture::from_bytes(&glib::Bytes::from_owned(glib::base64_decode(data))).ok(),
            ImageSource::Stored(name) => match self.stored(name) {
                Some(texture) => texture,
                None => return placeholder(image.size, open).upcast(),
            },
        };
        match texture {
            Some(t) => picture(&t, open).upcast(),
            None => label("[image that could not be shown]", &["muted"]).upcast(),
        }
    }

    /// None while it is on its way; `Some(None)` when it won't come.
    fn stored(&self, name: &str) -> Option<Option<gdk::Texture>> {
        if let Some((_, state)) = self.known.borrow().iter().find(|(n, _)| n == name) {
            return match state {
                State::Fetching => None,
                State::Ready(t) => Some(Some(t.clone())),
                State::Failed => Some(None),
            };
        }
        self.known.borrow_mut().push((name.to_string(), State::Fetching));
        let fetch = self.on_fetch.borrow().clone();
        if let Some(fetch) = fetch {
            fetch(name.to_string());
        }
        None
    }
}

/// Shown size: never enlarged, and small enough to read past until clicked.
fn shown_size(width: f32, height: f32, open: bool) -> (f32, f32) {
    let (max_w, max_h) = if open { (OPEN_WIDTH, OPEN_HEIGHT) } else { (MAX_WIDTH, MAX_HEIGHT) };
    let scale = (max_w / width).min(max_h / height).min(1.0);
    ((width * scale).max(1.0), (height * scale).max(1.0))
}

mod imp {
    use std::cell::{Cell, RefCell};

    use super::*;
    use gtk::subclass::prelude::*;

    /// A list row is given its minimum height, which for a GtkPicture that may
    /// shrink is nothing. This one insists on the height its width calls for.
    #[derive(Default)]
    pub struct InlineImage {
        pub size: Cell<(f32, f32)>,
        pub texture: RefCell<Option<gdk::Texture>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for InlineImage {
        const NAME: &'static str = "PicodeInlineImage";
        type Type = super::InlineImage;
        type ParentType = gtk::Widget;
    }

    impl ObjectImpl for InlineImage {}

    impl WidgetImpl for InlineImage {
        fn request_mode(&self) -> gtk::SizeRequestMode {
            gtk::SizeRequestMode::HeightForWidth
        }

        fn measure(&self, orientation: gtk::Orientation, for_size: i32) -> (i32, i32, i32, i32) {
            let (w, h) = self.size.get();
            if orientation == gtk::Orientation::Horizontal {
                return (0, w.ceil() as i32, -1, -1);
            }
            let width = if for_size < 0 { w } else { w.min(for_size as f32) };
            let height = (width * h / w).ceil() as i32;
            (height, height, -1, -1)
        }

        fn snapshot(&self, snapshot: &gtk::Snapshot) {
            let Some(texture) = self.texture.borrow().clone() else { return };
            let widget = self.obj();
            let area = graphene::Rect::new(0.0, 0.0, widget.width() as f32, widget.height() as f32);
            snapshot.append_scaled_texture(&texture, gsk::ScalingFilter::Trilinear, &area);
        }
    }
}

glib::wrapper! {
    pub struct InlineImage(ObjectSubclass<imp::InlineImage>) @extends gtk::Widget,
        @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl InlineImage {
    fn new(texture: Option<&gdk::Texture>, (w, h): (f32, f32)) -> InlineImage {
        use gtk::subclass::prelude::ObjectSubclassIsExt;
        let image: InlineImage = glib::Object::new();
        image.imp().size.set((w, h));
        *image.imp().texture.borrow_mut() = texture.cloned();
        image.set_halign(gtk::Align::Start);
        image.set_overflow(gtk::Overflow::Hidden);
        image.add_css_class("inline-image");
        image
    }
}

fn picture(texture: &gdk::Texture, open: bool) -> InlineImage {
    InlineImage::new(Some(texture), shown_size(texture.width() as f32, texture.height() as f32, open))
}

/// Holds the space, so the chat doesn't jump when the image arrives.
fn placeholder(size: Option<(u32, u32)>, open: bool) -> InlineImage {
    InlineImage::new(None, size.map_or((MAX_WIDTH, MAX_HEIGHT / 2.0), |(w, h)| shown_size(w as f32, h as f32, open)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_shrink_to_fit_and_never_grow() {
        assert_eq!(shown_size(840.0, 420.0, false), (420.0, 210.0));
        assert_eq!(shown_size(100.0, 3200.0, false), (10.0, 320.0));
        assert_eq!(shown_size(64.0, 64.0, false), (64.0, 64.0));
        assert_eq!(shown_size(840.0, 420.0, true), (840.0, 420.0));
    }
}
