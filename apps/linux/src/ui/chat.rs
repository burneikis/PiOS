//! The chat pane: header, transcript (a GtkListView of small block rows),
//! ask card slot and composer.
//!
//! Rows are one block each (a paragraph, a code block, a tool line) so that
//! streaming only re-lays-out the last small row (spike S1).

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashSet;
use std::rc::Rc;
use std::time::Duration;

use gtk4 as gtk;
use gtk::gio;
use gtk::glib;
use gtk::prelude::*;
use gtk::subclass::prelude::*;
use picode_core::client::{unix_ms, Block, BlockKind, ImageSource, ToolStatus, ToolTime, WaitingFor, WaitingPrompt};
use picode_core::keymap::Context;
use pulldown_cmark::Alignment;

use super::ask::AskCard;
use super::composer::Composer;
use super::images::Images;
use super::scroll::SmoothScroll;
use super::select::{Selection, NOT_TEXT};
use super::{clickable, hbox, label, spacer, vbox};
use crate::keys::{hint, only_with_hints};
use crate::markdown::{self, PieceKind};

mod obj {
    use super::*;
    use glib::Properties;

    mod imp {
        use super::*;

        #[derive(Properties, Default)]
        #[properties(wrapper_type = super::BlockObj)]
        pub struct BlockObj {
            #[property(get, set)]
            pub rev: Cell<u32>,
            /// None is the "Working" row at the end.
            pub block: RefCell<Option<Block>>,
        }

        #[glib::object_subclass]
        impl ObjectSubclass for BlockObj {
            const NAME: &'static str = "PicodeBlockObj";
            type Type = super::BlockObj;
        }

        #[glib::derived_properties]
        impl ObjectImpl for BlockObj {}
    }

    glib::wrapper! { pub struct BlockObj(ObjectSubclass<imp::BlockObj>); }

    impl BlockObj {
        pub fn new(b: Block) -> Self {
            let o: Self = glib::Object::new();
            *o.imp().block.borrow_mut() = Some(b);
            o
        }
        pub fn working() -> Self {
            glib::Object::new()
        }
        pub fn block(&self) -> Option<Block> {
            self.imp().block.borrow().clone()
        }
        pub fn id(&self) -> String {
            self.imp().block.borrow().as_ref().map(|b| b.id.clone()).unwrap_or_default()
        }
        pub fn same_as(&self, b: &Block) -> bool {
            self.imp().block.borrow().as_ref() == Some(b)
        }
        pub fn set_block(&self, b: Block) {
            *self.imp().block.borrow_mut() = Some(b);
            self.bump();
        }
        pub fn bump(&self) {
            self.set_rev(self.rev().wrapping_add(1));
        }
    }
}
pub use obj::BlockObj;

const CODE_LINES: usize = 24;
const DETAIL_LINES: usize = 60;
const DETAIL_CHARS: usize = 12_000;
const LIST_INDENT: i32 = 20;
const COUNT_EVERY: Duration = Duration::from_millis(500);
const COPIED_SHOWN: Duration = Duration::from_millis(1500);
const MAX_WAITING_SHOWN: usize = 5;

fn expandable(b: &Block) -> bool {
    match &b.kind {
        BlockKind::Tool { command, detail, .. } => command.is_some() || detail.as_ref().is_some_and(|d| !d.trim().is_empty()),
        BlockKind::Thinking | BlockKind::Image { .. } => true,
        BlockKind::Code { .. } => b.text.lines().count() > CODE_LINES,
        _ => false,
    }
}

fn capped(text: &str, lines: usize) -> (String, usize) {
    let total = text.lines().count();
    if total <= lines {
        return (text.trim_end().to_string(), 0);
    }
    (text.lines().take(lines).collect::<Vec<_>>().join("\n"), total - lines)
}

/// As much of a call's command or output as an expanded row shows.
fn excerpt(text: &str) -> String {
    let (lines, more) = capped(text, DETAIL_LINES);
    let mut shown: String = lines.chars().take(DETAIL_CHARS).collect();
    if more > 0 {
        shown.push_str(&format!("\n\u{2026} {more} more lines"));
    }
    shown
}

fn mono_label(text: &str, classes: &[&str]) -> gtk::Label {
    let l = label(text, classes);
    l.add_css_class("mono");
    l
}

fn wrapped(text: &str, classes: &[&str]) -> gtk::Label {
    let l = label(text, classes);
    l.set_wrap(true);
    l.set_wrap_mode(gtk::pango::WrapMode::WordChar);
    l.set_yalign(0.0);
    l
}

fn markup_label(markup: &str, classes: &[&str]) -> gtk::Label {
    let l = wrapped("", classes);
    l.set_markup(markup);
    l.set_hexpand(true);
    l
}

fn markdown_view(text: &str, classes: &[&str]) -> gtk::Box {
    let root = vbox(4);
    let mut quote: Option<gtk::Box> = None;
    for piece in markdown::parse(text) {
        let widget = piece_widget(&piece.kind, classes);
        if piece.quoted {
            quote
                .get_or_insert_with(|| {
                    let q = vbox(4);
                    q.add_css_class("md-quote");
                    root.append(&q);
                    q
                })
                .append(&widget);
        } else {
            quote = None;
            root.append(&widget);
        }
    }
    root
}

fn piece_widget(kind: &PieceKind, classes: &[&str]) -> gtk::Widget {
    match kind {
        PieceKind::Text(markup) => markup_label(markup, classes).upcast(),
        PieceKind::Item { depth, marker, markup } => {
            let row = hbox(6);
            row.set_margin_start(LIST_INDENT * *depth as i32);
            let m = label(marker, classes);
            m.set_width_chars(2);
            m.set_xalign(1.0);
            m.set_yalign(0.0);
            row.append(&m);
            row.append(&markup_label(markup, classes));
            row.upcast()
        }
        PieceKind::Table { aligns, rows } => {
            let grid = gtk::Grid::new();
            grid.add_css_class("md-table");
            grid.set_halign(gtk::Align::Start);
            for (r, cells) in rows.iter().enumerate() {
                for (c, markup) in cells.iter().enumerate() {
                    let l = markup_label(markup, classes);
                    l.add_css_class(if r == 0 { "md-th" } else { "md-td" });
                    l.set_xalign(match aligns.get(c) {
                        Some(Alignment::Right) => 1.0,
                        Some(Alignment::Center) => 0.5,
                        _ => 0.0,
                    });
                    grid.attach(&l, c as i32, r as i32, 1, 1);
                }
            }
            grid.upcast()
        }
        PieceKind::Rule => {
            let s = gtk::Separator::new(gtk::Orientation::Horizontal);
            s.add_css_class("md-rule");
            s.upcast()
        }
    }
}

fn build(b: &Block, expanded: bool, images: &Images) -> gtk::Widget {
    match &b.kind {
        BlockKind::Image { image, from_user } => {
            let w = images.widget(image, expanded);
            if *from_user {
                w.set_halign(gtk::Align::End);
            }
            w
        }
        BlockKind::User => {
            let row = hbox(0);
            row.append(&spacer());
            let l = wrapped("", &["bubble"]);
            l.set_markup(&markdown::linkify(&b.text));
            l.set_max_width_chars(64);
            l.set_halign(gtk::Align::End);
            row.append(&l);
            row.upcast()
        }
        BlockKind::Assistant => markdown_view(&b.text, &["assistant"]).upcast(),
        BlockKind::Code { lang } => {
            let v = vbox(4);
            v.add_css_class("codeblock");
            let head = hbox(8);
            head.append(&mono_label(lang.as_deref().unwrap_or(""), &["code-lang", NOT_TEXT]));
            head.append(&spacer());
            head.append(&copy_button(&b.text));
            v.append(&head);
            let limit = if expanded { usize::MAX } else { CODE_LINES };
            let (t, more) = capped(&b.text, limit);
            let l = mono_label("", &["code"]);
            l.set_markup(&markdown::linkify(&t));
            l.set_wrap(true);
            l.set_wrap_mode(gtk::pango::WrapMode::Char);
            v.append(&l);
            if more > 0 {
                v.append(&mono_label(&format!("\u{2026} {more} more lines (Enter or click)"), &["muted", NOT_TEXT]));
            }
            v.upcast()
        }
        BlockKind::Thinking => {
            let v = vbox(2);
            v.add_css_class("thinking");
            let head = hbox(8);
            head.append(&label(if expanded { "\u{25be} thinking" } else { "\u{25b8} thinking" }, &["muted", "thinking-head", NOT_TEXT]));
            if !expanded {
                let first = b.text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
                let l = label(first, &["muted", "thinking-line"]);
                l.set_ellipsize(gtk::pango::EllipsizeMode::End);
                l.set_hexpand(true);
                head.append(&l);
            }
            v.append(&head);
            if expanded {
                v.append(&markdown_view(b.text.trim(), &["muted", "thinking-body"]));
            }
            v.upcast()
        }
        BlockKind::Tool { name, summary, command, status, detail, time } => {
            let v = vbox(0);
            v.add_css_class("toolrow");
            let top = hbox(14);
            let n = mono_label(name, &["tool-name"]);
            n.set_width_chars(6);
            n.set_valign(gtk::Align::Start);
            top.append(&n);
            let rest = summary.strip_prefix(name.as_str()).map(str::trim_start).unwrap_or(summary);
            let s = match command.as_ref().filter(|_| expanded) {
                Some(command) => {
                    let l = mono_label(&excerpt(command), &["tool-summary"]);
                    l.set_wrap(true);
                    l.set_wrap_mode(gtk::pango::WrapMode::WordChar);
                    l
                }
                None => {
                    let l = mono_label(rest, &["tool-summary"]);
                    l.set_ellipsize(gtk::pango::EllipsizeMode::Middle);
                    l
                }
            };
            s.set_hexpand(true);
            top.append(&s);
            let (txt, cls) = match status {
                ToolStatus::Running => (time.running_text(unix_ms()), "tool-running"),
                ToolStatus::Error => ("failed".to_string(), "tool-error"),
                ToolStatus::Ok => (
                    detail
                        .as_ref()
                        .map(|d| d.lines().count())
                        .filter(|n| *n > 0)
                        .map(|n| format!("{n} line{}", if n == 1 { "" } else { "s" }))
                        .unwrap_or_else(|| "ok".into()),
                    "tool-ok",
                ),
            };
            let took = time.took_text().filter(|_| *status != ToolStatus::Running);
            let txt = took.map_or(txt.clone(), |took| format!("{txt} \u{b7} {took}"));
            let outcome = mono_label(&txt, &[cls, NOT_TEXT]);
            if *status == ToolStatus::Running && time.started_at.is_some() {
                keep_counting(&outcome, *time);
            }
            outcome.set_valign(gtk::Align::Start);
            top.append(&outcome);
            v.append(&top);
            if expanded {
                if let Some(d) = detail.as_ref().filter(|d| !d.trim().is_empty()) {
                    let l = mono_label("", &["tool-detail"]);
                    l.set_markup(&markdown::linkify(&excerpt(d)));
                    l.set_wrap(true);
                    l.set_wrap_mode(gtk::pango::WrapMode::Char);
                    v.append(&l);
                }
            }
            v.upcast()
        }
        BlockKind::Notice { error } => {
            let l = wrapped(&b.text, &["notice"]);
            if *error {
                l.add_css_class("notice-error");
            }
            l.upcast()
        }
    }
}

/// Until the row is drawn anew, which is how a call ends.
fn keep_counting(label: &gtk::Label, time: ToolTime) {
    let label = label.downgrade();
    glib::timeout_add_local(COUNT_EVERY, move || {
        let Some(label) = label.upgrade() else { return glib::ControlFlow::Break };
        label.set_text(&time.running_text(unix_ms()));
        glib::ControlFlow::Continue
    });
}

/// A block of a document outside the chat: nothing is folded.
/// The I-beam only where a drag selects: labels the selection skips get the arrow.
fn arrow_where_not_text(w: &gtk::Widget) {
    if w.has_css_class(NOT_TEXT) {
        w.set_cursor_from_name(Some("default"));
        return;
    }
    let mut child = w.first_child();
    while let Some(c) = child {
        arrow_where_not_text(&c);
        child = c.next_sibling();
    }
}

pub fn document_row(b: &Block, images: &Images) -> gtk::Widget {
    build(b, true, images)
}

/// Copies the whole block, folded or not.
fn copy_button(code: &str) -> gtk::Button {
    let button = gtk::Button::with_label("Copy");
    button.add_css_class("copy-code");
    button.set_focusable(false);
    clickable(&button);
    let code = code.to_string();
    button.connect_clicked(move |b| {
        b.clipboard().set_text(&code);
        b.set_label("Copied");
        let b = b.downgrade();
        glib::timeout_add_local_once(COPIED_SHOWN, move || {
            if let Some(b) = b.upgrade() {
                b.set_label("Copy");
            }
        });
    });
    button
}

fn working_row() -> gtk::Box {
    let row = hbox(8);
    row.add_css_class("working");
    let spinner = gtk::Spinner::new();
    spinner.start();
    row.append(&spinner);
    row.append(&label("Working\u{2026}", &["muted", NOT_TEXT]));
    row
}

pub struct Transcript {
    pub scroller: gtk::ScrolledWindow,
    pub scroll: SmoothScroll,
    pub list: gtk::ListView,
    store: gio::ListStore,
    /// Holds the "Working" row while there is one; shown after `store`.
    tail: gio::ListStore,
    follow: Rc<Cell<bool>>,
    programmatic: Rc<Cell<bool>>,
    expanded: Rc<RefCell<HashSet<String>>>,
    items: Rc<RefCell<Vec<glib::WeakRef<gtk::ListItem>>>>,
    pub images: Images,
    pub selection: Selection,
}

fn toggle_item(expanded: &Rc<RefCell<HashSet<String>>>, li: &gtk::ListItem) {
    let Some(o) = li.item().and_downcast::<BlockObj>() else { return };
    if !o.block().is_some_and(|b| expandable(&b)) {
        return;
    }
    let id = o.id();
    {
        let mut e = expanded.borrow_mut();
        if !e.remove(&id) {
            e.insert(id);
        }
    }
    o.bump();
}

impl Transcript {
    pub fn new() -> Transcript {
        let store = gio::ListStore::new::<BlockObj>();
        let expanded: Rc<RefCell<HashSet<String>>> = Rc::default();
        let items: Rc<RefCell<Vec<glib::WeakRef<gtk::ListItem>>>> = Rc::default();
        let images = Images::default();
        // Rows are drawn by the factory, which the list, and so the selection, needs first.
        let selection: Rc<OnceCell<Selection>> = Rc::default();
        let factory = gtk::SignalListItemFactory::new();
        {
            let (expanded, items) = (expanded.clone(), items.clone());
            factory.connect_setup(move |_, o| {
                let li = o.downcast_ref::<gtk::ListItem>().unwrap();
                let holder = vbox(0);
                holder.add_css_class("blockrow");
                let g = gtk::GestureClick::new();
                let (li2, ex) = (li.clone(), expanded.clone());
                g.connect_released(move |g, _, x, y| {
                    let under = g.widget().and_then(|w| w.pick(x, y, gtk::PickFlags::DEFAULT));
                    let on_link = under.and_downcast::<gtk::Label>().is_some_and(|l| l.current_uri().is_some());
                    if !on_link {
                        toggle_item(&ex, &li2);
                    }
                });
                holder.add_controller(g);
                li.set_child(Some(&holder));
                li.set_activatable(false);
                li.set_selectable(false);
                let mut v = items.borrow_mut();
                v.retain(|w| w.upgrade().is_some());
                v.push(li.downgrade());
            });
        }
        {
            let (expanded, images, selection) = (expanded.clone(), images.clone(), selection.clone());
            factory.connect_bind(move |_, o| {
                let li = o.downcast_ref::<gtk::ListItem>().unwrap();
                let Some(obj) = li.item().and_downcast::<BlockObj>() else { return };
                let holder = li.child().and_downcast::<gtk::Box>().unwrap();
                let draw = {
                    let (holder, obj, expanded, images) = (holder.clone(), obj.clone(), expanded.clone(), images.clone());
                    let selection = selection.clone();
                    move || {
                        while let Some(c) = holder.first_child() {
                            holder.remove(&c);
                        }
                        let Some(b) = obj.block() else {
                            holder.append(&working_row());
                            holder.remove_css_class("expandable");
                            holder.set_cursor(None);
                            return;
                        };
                        let open = expanded.borrow().contains(&b.id);
                        holder.append(&build(&b, open, &images));
                        if expandable(&b) {
                            holder.add_css_class("expandable");
                            holder.set_cursor_from_name(Some("pointer"));
                        } else {
                            holder.remove_css_class("expandable");
                            holder.set_cursor_from_name(Some("text"));
                            arrow_where_not_text(holder.upcast_ref());
                        }
                        if let Some(s) = selection.get().filter(|s| !s.is_empty()) {
                            s.paint();
                        }
                    }
                };
                draw();
                let id = obj.connect_notify_local(Some("rev"), move |_, _| draw());
                // SAFETY: only this factory touches the key, always with this type.
                unsafe { li.set_data("rev-handler", id) };
            });
        }
        factory.connect_unbind(|_, o| {
            let li = o.downcast_ref::<gtk::ListItem>().unwrap();
            // SAFETY: matches the set_data in bind.
            let id = unsafe { li.steal_data::<glib::SignalHandlerId>("rev-handler") };
            if let (Some(obj), Some(id)) = (li.item(), id) {
                obj.disconnect(id);
            }
        });
        let tail = gio::ListStore::new::<BlockObj>();
        let parts = gio::ListStore::new::<gio::ListStore>();
        parts.append(&store);
        parts.append(&tail);
        let rows = gtk::FlattenListModel::new(Some(parts));
        let list = gtk::ListView::new(Some(gtk::NoSelection::new(Some(rows))), Some(factory));
        list.add_css_class("transcript");
        list.set_focusable(true);
        let scroller = gtk::ScrolledWindow::new();
        scroller.set_child(Some(&list));
        scroller.set_vexpand(true);
        scroller.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);

        let follow = Rc::new(Cell::new(true));
        let programmatic = Rc::new(Cell::new(false));
        let scroll = SmoothScroll::new(&scroller);
        {
            let f = follow.clone();
            scroll.connect_start(move |to_bottom| f.set(to_bottom));
        }
        let shown = {
            let (store, expanded, images) = (store.clone(), expanded.clone(), images.clone());
            move |row: usize| {
                let b = store.item(row as u32).and_downcast::<BlockObj>()?.block()?;
                let open = expanded.borrow().contains(&b.id);
                (!matches!(b.kind, BlockKind::Image { .. })).then(|| build(&b, open, &images))
            }
        };
        let selection = selection.get_or_init(|| Selection::new(&list, items.clone(), scroll.clone(), shown)).clone();
        let adj = scroller.vadjustment();
        {
            // The list re-estimates its height while rows get measured, which
            // moves the value without the user scrolling; only react when the
            // height stayed put.
            let (f, p, a, s) = (follow.clone(), programmatic.clone(), adj.clone(), scroll.clone());
            let last_upper = Cell::new(0.0f64);
            adj.connect_value_changed(move |_| {
                let up = a.upper();
                let moved = (up - last_upper.get()).abs() > 0.5;
                last_upper.set(up);
                if !p.get() && !moved && !s.is_moving() {
                    f.set(a.value() >= up - a.page_size() - 40.0);
                }
            });
        }
        {
            let (f, p, a, s) = (follow.clone(), programmatic.clone(), adj.clone(), scroll.clone());
            let sel = selection.clone();
            scroller.add_tick_callback(move |_, _| {
                if f.get() && !s.is_moving() && !sel.is_dragging() {
                    let target = (a.upper() - a.page_size()).max(0.0);
                    if (a.value() - target).abs() > 0.5 {
                        p.set(true);
                        a.set_value(target);
                        p.set(false);
                    }
                }
                glib::ControlFlow::Continue
            });
        }
        Transcript { scroller, scroll, list, store, tail, follow, programmatic, expanded, items, images, selection }
    }

    pub fn image_loaded(&self, name: &str, texture: Option<gtk::gdk::Texture>) {
        self.images.loaded(name, texture);
        // Only rows on screen have a widget to redraw; the rest ask when they do.
        for row in self.items.borrow().iter().filter_map(|w| w.upgrade()) {
            let Some(o) = row.item().and_downcast::<BlockObj>() else { continue };
            let is_it = |b: Block| matches!(b.kind, BlockKind::Image { image, .. } if image.source == ImageSource::Stored(name.into()));
            if o.block().is_some_and(is_it) {
                o.bump();
            }
        }
    }

    pub fn set_working(&self, on: bool) {
        match (on, self.tail.n_items()) {
            (true, 0) => self.tail.append(&BlockObj::working()),
            (false, 1..) => self.tail.remove_all(),
            _ => {}
        }
    }

    pub fn len(&self) -> usize {
        self.store.n_items() as usize
    }

    /// Makes the rows equal `blocks`, touching only what differs: common
    /// prefix and suffix are updated in place, the middle is spliced.
    pub fn sync(&self, blocks: &[Block]) {
        let old = self.store.n_items() as usize;
        let at = |i: usize| self.store.item(i as u32).and_downcast::<BlockObj>().unwrap();
        let mut p = 0;
        while p < old.min(blocks.len()) {
            let o = at(p);
            if o.id() != blocks[p].id {
                break;
            }
            if !o.same_as(&blocks[p]) {
                o.set_block(blocks[p].clone());
            }
            p += 1;
        }
        let mut s = 0;
        while s < old - p && s < blocks.len() - p {
            let o = at(old - 1 - s);
            let b = &blocks[blocks.len() - 1 - s];
            if o.id() != b.id {
                break;
            }
            if !o.same_as(b) {
                o.set_block(b.clone());
            }
            s += 1;
        }
        let fresh: Vec<BlockObj> = blocks[p..blocks.len() - s].iter().cloned().map(BlockObj::new).collect();
        if old - p - s > 0 || !fresh.is_empty() {
            self.selection.rows_changed(p, old - p - s, fresh.len());
            self.store.splice(p as u32, (old - p - s) as u32, &fresh);
        }
    }

    pub fn reset(&self) {
        self.scroll.cancel();
        self.images.forget_failures();
        self.selection.clear();
        self.store.remove_all();
        self.expanded.borrow_mut().clear();
        self.follow.set(true);
    }

    /// Straight to the newest row, for opening a session or sending a prompt.
    pub fn jump_to_bottom(&self) {
        self.scroll.cancel();
        self.follow.set(true);
        let a = self.scroller.vadjustment();
        self.programmatic.set(true);
        a.set_value((a.upper() - a.page_size()).max(0.0));
        self.programmatic.set(false);
    }

    /// Enter: expands or collapses the last expandable row in view.
    pub fn toggle_visible(&self) -> bool {
        let row = self.last_in_view(expandable);
        if let Some(li) = &row {
            toggle_item(&self.expanded, li);
        }
        row.is_some()
    }

    /// The last row in view that `f` makes something of.
    pub fn last_in_view_as<T>(&self, f: impl Fn(&Block) -> Option<T>) -> Option<T> {
        let row = self.last_in_view(|b| f(b).is_some())?;
        f(&row.item().and_downcast::<BlockObj>()?.block()?)
    }

    fn last_in_view(&self, wanted: impl Fn(&Block) -> bool) -> Option<gtk::ListItem> {
        let h = self.scroller.height() as f32;
        let mut best: Option<(u32, gtk::ListItem)> = None;
        for w in self.items.borrow().iter() {
            let Some(li) = w.upgrade() else { continue };
            let (Some(child), Some(obj)) = (li.child(), li.item().and_downcast::<BlockObj>()) else { continue };
            if !obj.block().is_some_and(|b| wanted(&b)) {
                continue;
            }
            let Some(b) = child.compute_bounds(&self.scroller) else { continue };
            if b.y() + b.height() > 0.0 && b.y() < h && best.as_ref().is_none_or(|(p, _)| li.position() > *p) {
                best = Some((li.position(), li));
            }
        }
        best.map(|(_, li)| li)
    }
}

fn one_line(prompt: &str) -> String {
    let line = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() { "[image]".into() } else { line }
}

pub struct ChatView {
    pub root: gtk::Stack,
    title: gtk::Label,
    sub: gtk::Label,
    pub transcript: Transcript,
    pub waiting: gtk::Box,
    shown_waiting: RefCell<Vec<WaitingPrompt>>,
    pub ask: Rc<AskCard>,
    pub composer: Composer,
    pub focus: gtk::Box,
}

impl ChatView {
    pub fn new() -> ChatView {
        let root = gtk::Stack::new();
        let empty = vbox(6);
        empty.set_valign(gtk::Align::Center);
        let t = label("Pick a session", &["page-title", "center"]);
        t.set_halign(gtk::Align::Center);
        empty.append(&t);
        let l = label(&format!("{} opens it. {} starts a new one.", hint(Context::Inbox, &["inbox.open"]), hint(Context::Inbox, &["session.new"])), &["muted", "center"]);
        l.set_halign(gtk::Align::Center);
        empty.append(&l);
        root.add_named(&empty, Some("empty"));

        let col = vbox(0);
        col.set_focusable(true);
        let head = vbox(3);
        head.add_css_class("chat-head");
        let title = label("", &["chat-title"]);
        title.set_ellipsize(gtk::pango::EllipsizeMode::End);
        let sub = label("", &["muted"]);
        sub.set_ellipsize(gtk::pango::EllipsizeMode::End);
        head.append(&title);
        head.append(&sub);
        let transcript = Transcript::new();
        let waiting = vbox(4);
        waiting.add_css_class("waiting");
        clickable(&waiting);
        waiting.set_visible(false);
        let ask = AskCard::new();
        let composer = Composer::new();
        col.append(&head);
        col.append(&transcript.scroller);
        col.append(&waiting);
        col.append(&ask.root);
        col.append(&composer.root);
        root.add_named(&col, Some("session"));
        root.set_visible_child_name("empty");
        root.set_hexpand(true);
        ChatView { root, title, sub, transcript, waiting, shown_waiting: RefCell::default(), ask, composer, focus: col }
    }

    pub fn set_header(&self, title: &str, sub: &str) {
        self.title.set_text(title);
        self.sub.set_text(sub);
    }

    /// Prompts that are sent but not in the conversation yet, next one first.
    pub fn set_waiting(&self, prompts: Vec<WaitingPrompt>) {
        if *self.shown_waiting.borrow() == prompts {
            return;
        }
        while let Some(row) = self.waiting.first_child() {
            self.waiting.remove(&row);
        }
        for p in prompts.iter().take(MAX_WAITING_SHOWN) {
            let row = hbox(8);
            row.append(&label(
                match p.waiting_for {
                    WaitingFor::NextStep => "Steer",
                    WaitingFor::RunEnd => "Follow-up",
                    WaitingFor::Connection => "Not sent",
                },
                &["badge"],
            ));
            let text = label(&one_line(&p.text), &["muted"]);
            text.set_ellipsize(gtk::pango::EllipsizeMode::End);
            text.set_hexpand(true);
            row.append(&text);
            self.waiting.append(&row);
        }
        if prompts.len() > MAX_WAITING_SHOWN {
            let more = format!("\u{2026} {} more", prompts.len() - MAX_WAITING_SHOWN);
            self.waiting.append(&label(&more, &["muted"]));
        }
        if !prompts.is_empty() {
            let edit = label(&format!("{} to edit", hint(Context::Chat, &["queue.edit"])), &["muted", "waiting-hint"]);
            only_with_hints(&edit);
            self.waiting.append(&edit);
        }
        self.waiting.set_visible(!prompts.is_empty());
        *self.shown_waiting.borrow_mut() = prompts;
    }

    pub fn show_session(&self, on: bool) {
        self.root.set_visible_child_name(if on { "session" } else { "empty" });
    }
}
