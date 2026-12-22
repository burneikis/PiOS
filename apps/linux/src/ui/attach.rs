//! Images attached to a prompt: pasted, dropped or picked up from copied
//! files, shown as thumbnails until the prompt goes.

use std::cell::RefCell;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::gdk;
use gtk::gdk_pixbuf::{InterpType, Pixbuf};
use gtk::gio;
use gtk::glib;
use gtk::prelude::*;
use picode_core::client::PromptImage;

use super::complete::insert_mention;
use super::hbox;

/// Models scale anything larger down to this, and the outbox stores every byte.
const MAX_EDGE: i32 = 1568;
/// Screenshots stay sharp as PNG; photos would be huge.
const MAX_PNG_BYTES: usize = 1_000_000;
const THUMBNAIL_PX: i32 = 56;
const WHITE: u32 = 0xffffff;

#[derive(Clone)]
pub struct Attachments {
    pub row: gtk::Box,
    images: Rc<RefCell<Vec<(gtk::Widget, PromptImage)>>>,
    on_change: Rc<RefCell<Option<Box<dyn Fn()>>>>,
}

impl Attachments {
    pub fn new() -> Attachments {
        let row = hbox(8);
        row.set_visible(false);
        Attachments { row, images: Rc::default(), on_change: Rc::default() }
    }

    pub fn connect_changed(&self, f: impl Fn() + 'static) {
        *self.on_change.borrow_mut() = Some(Box::new(f));
    }

    fn changed(&self) {
        if let Some(f) = self.on_change.borrow().as_ref() {
            f();
        }
    }

    pub fn is_empty(&self) -> bool {
        self.images.borrow().is_empty()
    }

    pub fn images(&self) -> Vec<PromptImage> {
        self.images.borrow().iter().map(|(_, i)| i.clone()).collect()
    }

    pub fn clear(&self) {
        while self.remove_last() {}
    }

    pub fn remove_last(&self) -> bool {
        let last = self.images.borrow().last().map(|(w, _)| w.clone());
        match last {
            Some(w) => {
                self.remove(&w);
                true
            }
            None => false,
        }
    }

    fn remove(&self, thumbnail: &gtk::Widget) {
        self.images.borrow_mut().retain(|(w, _)| w != thumbnail);
        self.row.remove(thumbnail);
        self.row.set_visible(!self.is_empty());
        self.changed();
    }

    fn add(&self, pixbuf: &Pixbuf) {
        match encode(pixbuf) {
            Ok(image) => self.show(pixbuf, image),
            Err(e) => log::warn!("attach image: {e}"),
        }
    }

    /// Puts back one that was attached before.
    pub fn restore(&self, image: PromptImage) {
        let bytes = glib::Bytes::from_owned(glib::base64_decode(&image.data));
        match Pixbuf::from_stream(&gio::MemoryInputStream::from_bytes(&bytes), gio::Cancellable::NONE) {
            Ok(p) => self.show(&p, image),
            Err(e) => log::warn!("restore image: {e}"),
        }
    }

    fn show(&self, pixbuf: &Pixbuf, image: PromptImage) {
        let (w, h) = fit(pixbuf.width(), pixbuf.height(), THUMBNAIL_PX * 2);
        let small = pixbuf.scale_simple(w, h, InterpType::Bilinear).unwrap_or_else(|| pixbuf.clone());
        #[allow(deprecated)]
        let picture = gtk::Picture::for_pixbuf(&small);
        picture.set_content_fit(gtk::ContentFit::Cover);
        picture.set_size_request(THUMBNAIL_PX, THUMBNAIL_PX);
        picture.set_overflow(gtk::Overflow::Hidden);
        picture.set_halign(gtk::Align::Start);
        picture.add_css_class("thumbnail");
        picture.set_tooltip_text(Some("Click to remove"));
        let click = gtk::GestureClick::new();
        let me = self.clone();
        click.connect_released(move |c, _, _, _| {
            if let Some(w) = c.widget() {
                me.remove(&w);
            }
        });
        picture.add_controller(click);
        super::clickable(&picture);
        self.row.append(&picture);
        self.row.set_visible(true);
        self.images.borrow_mut().push((picture.upcast(), image));
        self.changed();
    }

    /// Takes files or an image from the clipboard. False when it holds neither.
    pub fn paste(&self, view: &gtk::TextView) -> bool {
        let clipboard = view.clipboard();
        let formats = clipboard.formats().union_deserialize_types();
        let me = self.clone();
        if formats.contains_type(gdk::FileList::static_type()) {
            let view = view.clone();
            clipboard.read_value_async(
                gdk::FileList::static_type(),
                glib::Priority::DEFAULT,
                gio::Cancellable::NONE,
                move |value| match value.map(|v| v.get::<gdk::FileList>()) {
                    Ok(Ok(list)) => me.add_files(&list.files(), &view),
                    other => log::warn!("paste files: {other:?}"),
                },
            );
        } else if formats.contains_type(gdk::Texture::static_type()) {
            clipboard.read_texture_async(gio::Cancellable::NONE, move |texture| match texture {
                Ok(Some(t)) => {
                    #[allow(deprecated)]
                    if let Some(p) = gdk::pixbuf_get_from_texture(&t) {
                        me.add(&p);
                    }
                }
                other => log::warn!("paste image: {other:?}"),
            });
        } else {
            return false;
        }
        true
    }

    /// Images are attached; any other file is referred to by path.
    fn add_files(&self, files: &[gio::File], view: &gtk::TextView) {
        for path in files.iter().filter_map(|f| f.path()) {
            let (kind, _) = gio::content_type_guess(Some(&path), None::<&[u8]>);
            let pixbuf = kind.starts_with("image/").then(|| Pixbuf::from_file(&path).ok()).flatten();
            match pixbuf {
                // Phones store photos on their side and a flag that says so.
                Some(p) => self.add(&p.apply_embedded_orientation().unwrap_or(p)),
                None => insert_mention(&view.buffer(), &path.to_string_lossy()),
            }
        }
    }

    pub fn accept_drops(&self, target: &impl IsA<gtk::Widget>, view: &impl IsA<gtk::TextView>) {
        let drop = gtk::DropTarget::new(gdk::FileList::static_type(), gdk::DragAction::COPY);
        drop.set_propagation_phase(gtk::PropagationPhase::Capture);
        let (me, view) = (self.clone(), view.clone().upcast::<gtk::TextView>());
        drop.connect_drop(move |_, value, _, _| match value.get::<gdk::FileList>() {
            Ok(list) => {
                me.add_files(&list.files(), &view);
                true
            }
            Err(_) => false,
        });
        target.add_controller(drop);
    }
}

fn fit(width: i32, height: i32, edge: i32) -> (i32, i32) {
    let scale = (edge as f64 / width.max(height) as f64).min(1.0);
    let side = |px: i32| ((px as f64 * scale).round() as i32).max(1);
    (side(width), side(height))
}

fn encode(pixbuf: &Pixbuf) -> Result<PromptImage, String> {
    let (w, h) = fit(pixbuf.width(), pixbuf.height(), MAX_EDGE);
    let scaled = pixbuf.scale_simple(w, h, InterpType::Bilinear).ok_or("could not scale it")?;
    let png = scaled.save_to_bufferv("png", &[]).map_err(|e| e.to_string())?;
    if png.len() <= MAX_PNG_BYTES {
        return Ok(PromptImage { data: glib::base64_encode(&png).into(), mime_type: "image/png".into() });
    }
    // JPEG has no transparency, and would show it as black.
    let opaque = scaled
        .composite_color_simple(w, h, InterpType::Nearest, 255, 8, WHITE, WHITE)
        .ok_or("could not flatten it")?;
    let jpeg = opaque.save_to_bufferv("jpeg", &[("quality", "85")]).map_err(|e| e.to_string())?;
    Ok(PromptImage { data: glib::base64_encode(&jpeg).into(), mime_type: "image/jpeg".into() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk::gdk_pixbuf::Colorspace;

    #[test]
    fn images_shrink_to_the_edge_and_never_grow() {
        assert_eq!(fit(3136, 1568, MAX_EDGE), (1568, 784));
        assert_eq!(fit(200, 100, MAX_EDGE), (200, 100));
        assert_eq!(fit(100_000, 1, MAX_EDGE), (1568, 1));
    }

    #[test]
    fn a_screenshot_is_png_and_noise_is_jpeg() {
        let flat = Pixbuf::new(Colorspace::Rgb, true, 8, 400, 300).unwrap();
        flat.fill(0x336699ff);
        assert_eq!(encode(&flat).unwrap().mime_type, "image/png");
        let mut seed = 1u32;
        let noise: Vec<u8> = (0..1000 * 1000 * 3)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (seed >> 24) as u8
            })
            .collect();
        let noise = Pixbuf::from_bytes(&glib::Bytes::from_owned(noise), Colorspace::Rgb, false, 8, 1000, 1000, 3000);
        assert_eq!(encode(&noise).unwrap().mime_type, "image/jpeg");
    }
}
