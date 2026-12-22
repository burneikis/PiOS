//! Selecting transcript text with the mouse. GTK selects inside one label
//! only, and here every paragraph is a row of its own, so this keeps one range
//! across rows and paints it on whichever of them are on screen.

use std::cell::{Cell, RefCell};
use std::ops::Range;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::glib;
use gtk::graphene;
use gtk::pango;
use gtk::prelude::*;

use super::scroll::SmoothScroll;
use crate::markdown::CODE_PADDING;
use crate::theme;

/// On labels that are the app's words, not the conversation's.
pub const NOT_TEXT: &str = "not-text";
const DRAG_STARTS_AT_PX: f64 = 4.0;
const TINT: f32 = 0.38;

/// A place in the text. Orders as it reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Pos {
    row: usize,
    label: usize,
    byte: usize,
}

/// The part of one label between two positions.
fn part(from: Pos, to: Pos, row: usize, label: usize, len: usize) -> Range<usize> {
    let here = (row, label);
    if here < (from.row, from.label) || here > (to.row, to.label) {
        return 0..0;
    }
    let start = if here == (from.row, from.label) { from.byte.min(len) } else { 0 };
    let end = if here == (to.row, to.label) { to.byte.min(len) } else { len };
    start..end.max(start)
}

fn word_at(text: &str, byte: usize) -> Range<usize> {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let start = text[..byte].char_indices().rev().take_while(|(_, c)| is_word(*c)).last().map_or(byte, |(i, _)| i);
    let end = byte + text[byte..].chars().take_while(|c| is_word(*c)).map(char::len_utf8).sum::<usize>();
    start..end
}

/// Where a row's index goes when `removed` rows at `at` become `added`.
fn moved(row: usize, at: usize, removed: usize, added: usize) -> usize {
    if row >= at + removed { row - removed + added } else { row }
}

/// A row's text labels as they read, each with what separates it from the one before.
fn labels(widget: &gtk::Widget) -> Vec<(gtk::Label, &'static str)> {
    fn walk(w: &gtk::Widget, before: &'static str, out: &mut Vec<(gtk::Label, &'static str)>) {
        if w.has_css_class(NOT_TEXT) || w.is::<gtk::Button>() {
            return;
        }
        if let Some(l) = w.downcast_ref::<gtk::Label>() {
            return out.push((l.clone(), before));
        }
        let first = out.len();
        let mut child = w.first_child();
        while let Some(c) = child {
            let between = if let Some(grid) = w.downcast_ref::<gtk::Grid>() {
                if grid.query_child(&c).0 > 0 { "\t" } else { "\n" }
            } else if w.downcast_ref::<gtk::Box>().is_some_and(|b| b.orientation() == gtk::Orientation::Horizontal) {
                " "
            } else {
                "\n"
            };
            walk(&c, if out.len() == first { before } else { between }, out);
            child = c.next_sibling();
        }
    }
    let mut out = Vec::new();
    walk(widget, "", &mut out);
    out
}

type Items = Rc<RefCell<Vec<glib::WeakRef<gtk::ListItem>>>>;

#[derive(Clone)]
pub struct Selection {
    list: gtk::ListView,
    items: Items,
    scroll: SmoothScroll,
    /// The widget a row would show; off screen there is none to read.
    build_row: Rc<dyn Fn(usize) -> Option<gtk::Widget>>,
    /// Where it started, and where the pointer took it.
    ends: Rc<Cell<Option<(Pos, Pos)>>>,
    painted: Rc<RefCell<Vec<(gtk::Label, Range<usize>)>>>,
    pointer: Rc<Cell<(f64, f64)>>,
    dragging: Rc<Cell<bool>>,
}

impl Selection {
    pub fn new(
        list: &gtk::ListView,
        items: Items,
        scroll: SmoothScroll,
        build_row: impl Fn(usize) -> Option<gtk::Widget> + 'static,
    ) -> Selection {
        let s = Selection {
            list: list.clone(),
            items,
            scroll,
            build_row: Rc::new(build_row),
            ends: Rc::default(),
            painted: Rc::default(),
            pointer: Rc::default(),
            dragging: Rc::default(),
        };
        s.watch_clicks();
        s.watch_drags();
        s
    }

    fn watch_clicks(&self) {
        let click = gtk::GestureClick::new();
        click.set_propagation_phase(gtk::PropagationPhase::Capture);
        let s = self.clone();
        click.connect_pressed(move |_, presses, x, y| {
            let hit = s.hit(x, y).filter(|_| presses > 1);
            let Some((pos, label)) = hit else { return s.clear() };
            let text = label.text();
            let range = if presses == 2 { word_at(&text, pos.byte) } else { 0..text.len() };
            s.select(Pos { byte: range.start, ..pos }, Pos { byte: range.end, ..pos });
            s.offer_primary();
        });
        self.list.add_controller(click);
    }

    fn watch_drags(&self) {
        let drag = gtk::GestureDrag::new();
        drag.set_propagation_phase(gtk::PropagationPhase::Capture);
        let anchor: Rc<Cell<Option<Pos>>> = Rc::default();
        {
            let (s, anchor) = (self.clone(), anchor.clone());
            drag.connect_drag_begin(move |_, x, y| anchor.set(s.hit(x, y).map(|(p, _)| p)));
        }
        {
            let s = self.clone();
            drag.connect_drag_update(move |g, dx, dy| {
                let (Some(from), Some((x, y))) = (anchor.get(), g.start_point()) else { return };
                if !s.dragging.get() {
                    if dx.hypot(dy) < DRAG_STARTS_AT_PX {
                        return;
                    }
                    // From here it isn't a click on whatever is under it.
                    g.set_state(gtk::EventSequenceState::Claimed);
                    s.dragging.set(true);
                    s.scroll_past_edges(from);
                }
                s.pointer.set((x + dx, y + dy));
                s.drag_to_pointer(from);
            });
        }
        let s = self.clone();
        drag.connect_end(move |_, _| {
            if s.dragging.replace(false) {
                s.offer_primary();
            }
        });
        self.list.add_controller(drag);
    }

    fn drag_to_pointer(&self, from: Pos) {
        let (x, y) = self.pointer.get();
        if let Some((to, _)) = self.hit(x, y) {
            self.select(from, to);
        }
    }

    fn scroll_past_edges(&self, from: Pos) {
        let s = self.clone();
        self.list.add_tick_callback(move |list, _| {
            if !s.dragging.get() {
                return glib::ControlFlow::Break;
            }
            let y = s.pointer.get().1;
            let past = y.min(0.0) + (y - list.height() as f64).max(0.0);
            if past != 0.0 {
                s.scroll.by((past / 4.0).clamp(-30.0, 30.0));
                s.drag_to_pointer(from);
            }
            glib::ControlFlow::Continue
        });
    }

    pub fn is_dragging(&self) -> bool {
        self.dragging.get()
    }

    fn range(&self) -> Option<(Pos, Pos)> {
        self.ends.get().map(|(a, b)| (a.min(b), a.max(b))).filter(|(a, b)| a != b)
    }

    pub fn is_empty(&self) -> bool {
        self.range().is_none()
    }

    pub fn clear(&self) {
        self.ends.set(None);
        self.paint();
    }

    fn select(&self, from: Pos, to: Pos) {
        self.ends.set(Some((from, to)));
        self.paint();
    }

    /// Keeps to the same text when rows come and go around it.
    pub fn rows_changed(&self, at: usize, removed: usize, added: usize) {
        if let Some((a, b)) = self.ends.get() {
            let follow = |p: Pos| Pos { row: moved(p.row, at, removed, added), ..p };
            self.ends.set(Some((follow(a), follow(b))));
        }
    }

    pub fn text(&self) -> String {
        let Some((from, to)) = self.range() else { return String::new() };
        let mut out = String::new();
        for row in from.row..=to.row {
            let Some(widget) = (self.build_row)(row) else { continue };
            let mut line = String::new();
            for (n, (label, before)) in labels(&widget).iter().enumerate() {
                let text = label.text();
                let chosen = text.get(part(from, to, row, n, text.len())).unwrap_or("");
                if !chosen.is_empty() {
                    line.push_str(if line.is_empty() { "" } else { before });
                    line.push_str(&chosen.replace(CODE_PADDING, ""));
                }
            }
            if !line.is_empty() {
                out.push_str(if out.is_empty() { "" } else { "\n\n" });
                out.push_str(&line);
            }
        }
        out
    }

    /// Middle click pastes it, as with any selected text.
    fn offer_primary(&self) {
        if !self.is_empty() {
            self.list.primary_clipboard().set_text(&self.text());
        }
    }

    fn rows_on_screen(&self) -> Vec<(usize, Vec<(gtk::Label, &'static str)>)> {
        let items = self.items.borrow();
        let bound = items.iter().filter_map(|w| w.upgrade()).filter(|li| li.item().is_some());
        bound.filter_map(|li| Some((li.position() as usize, labels(&li.child()?)))).collect()
    }

    /// The text nearest a point of the list.
    fn hit(&self, x: f64, y: f64) -> Option<(Pos, gtk::Label)> {
        let outside = |at: f32, start: f32, len: f32| (start - at).max(at - start - len).max(0.0);
        let (x, y) = (x as f32, y as f32);
        let mut nearest: Option<((f32, f32), usize, usize, gtk::Label)> = None;
        for (row, labels) in self.rows_on_screen() {
            for (n, (label, _)) in labels.into_iter().enumerate() {
                let Some(b) = label.compute_bounds(&self.list) else { continue };
                let away = (outside(y, b.y(), b.height()), outside(x, b.x(), b.width()));
                if nearest.as_ref().is_none_or(|(best, ..)| away < *best) {
                    nearest = Some((away, row, n, label));
                }
            }
        }
        let (_, row, n, label) = nearest?;
        let at = self.list.compute_point(&label, &graphene::Point::new(x, y))?;
        let byte = if at.y() < 0.0 {
            0
        } else if at.y() > label.height() as f32 {
            label.text().len()
        } else {
            let (left, top) = label.layout_offsets();
            let units = |px: f32, offset: i32| ((px - offset as f32) * pango::SCALE as f32) as i32;
            let (_, index, trailing) = label.layout().xy_to_index(units(at.x(), left), units(at.y(), top));
            let text = label.text();
            let index = (index.max(0) as usize).min(text.len());
            index + text.get(index..)?.chars().take(trailing.max(0) as usize).map(char::len_utf8).sum::<usize>()
        };
        Some((Pos { row, label: n, byte }, label))
    }

    /// Call after rows were drawn anew, too.
    pub fn paint(&self) {
        let mut wanted = Vec::new();
        if let Some((from, to)) = self.range() {
            for (row, labels) in self.rows_on_screen() {
                for (n, (label, _)) in labels.into_iter().enumerate() {
                    let range = part(from, to, row, n, label.text().len());
                    if !range.is_empty() {
                        wanted.push((label, range));
                    }
                }
            }
        }
        let mut painted = self.painted.borrow_mut();
        for (label, _) in painted.iter().filter(|(l, _)| !wanted.iter().any(|(w, _)| w == l)) {
            unpaint(label);
        }
        for (label, range) in wanted.iter().filter(|w| !painted.contains(w)) {
            unpaint(label);
            label.set_attributes(Some(&tint(label, range)));
        }
        *painted = wanted;
    }
}

/// A label whose CSS sets no text attributes has GTK add the tint to those of
/// its markup, for good; only parsing the markup again gets rid of it there.
fn unpaint(label: &gtk::Label) {
    label.set_attributes(None);
    if label.uses_markup() {
        label.set_use_markup(false);
        label.set_use_markup(true);
    }
}

/// Pango lets the attribute that starts last win, and inline code has a
/// background of its own, so the tint starts again wherever the style changes.
fn tint(label: &gtk::Label, range: &Range<usize>) -> pango::AttrList {
    let theme = theme::current_theme();
    let channel = |of: fn(&picode_core::theme::Rgb) -> u8| {
        let value = |token: &str| theme.color(token).map_or(128.0, |c| of(&c) as f32);
        let (bg, accent) = (value("bg"), value("accent"));
        (bg + (accent - bg) * TINT) as u16 * 257
    };
    let (r, g, b) = (channel(|c| c.r), channel(|c| c.g), channel(|c| c.b));
    let mut starts = vec![range.start];
    if let Some(styles) = label.layout().attributes() {
        let mut runs = styles.iterator();
        loop {
            starts.push(runs.range().0.max(0) as usize);
            if !runs.next_style_change() {
                break;
            }
        }
    }
    starts.retain(|s| range.contains(s));
    starts.sort_unstable();
    starts.dedup();
    let attributes = pango::AttrList::new();
    for (n, start) in starts.iter().enumerate() {
        let mut background = pango::AttrColor::new_background(r, g, b);
        background.set_start_index(*start as u32);
        background.set_end_index(*starts.get(n + 1).unwrap_or(&range.end) as u32);
        attributes.insert(background);
    }
    attributes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pos(row: usize, label: usize, byte: usize) -> Pos {
        Pos { row, label, byte }
    }

    #[test]
    fn a_range_takes_the_ends_in_part_and_the_middle_whole() {
        let (from, to) = (pos(1, 1, 3), pos(3, 0, 2));
        assert_eq!(part(from, to, 1, 0, 9), 0..0);
        assert_eq!(part(from, to, 1, 1, 9), 3..9);
        assert_eq!(part(from, to, 2, 0, 9), 0..9);
        assert_eq!(part(from, to, 3, 0, 9), 0..2);
        assert_eq!(part(from, to, 3, 1, 9), 0..0);
        assert_eq!(part(from, to, 3, 0, 1), 0..1, "the text got shorter");
    }

    #[test]
    fn words_are_what_a_double_click_takes() {
        assert_eq!(word_at("let max_len = 3", 6), 4..11);
        assert_eq!(word_at("é été", 5), 3..8);
        assert_eq!(word_at("a  b", 2), 2..2);
    }

    #[test]
    fn a_selection_follows_its_rows() {
        assert_eq!(moved(5, 0, 0, 100), 105, "older messages loaded above");
        assert_eq!(moved(5, 6, 1, 3), 5, "a reply grew below");
        assert_eq!(moved(5, 4, 3, 3), 5, "replaced one for one");
    }
}
