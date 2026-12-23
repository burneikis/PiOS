//! The dialog that lets a phone in: a one-time link as a QR code.

use std::cell::{Cell, RefCell};
use std::process::Command;
use std::rc::Rc;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::keymap::Context;
use picode_core::paths::Paths;
use qrcode::{Color, QrCode};

use super::{hbox, label, vbox};
use crate::keys::hint;

const QR_SIZE: i32 = 280;
/// Light modules around the code, which scanners need to find it.
const QUIET: usize = 4;

/// Runs `picode-daemon pair --json`, which also publishes the port over
/// Tailscale. Takes a few seconds; not for the main thread.
pub fn ask_daemon(paths: &Paths) -> Result<String, String> {
    let command = std::env::var_os("PICODE_DAEMON").filter(|c| !c.is_empty()).unwrap_or_else(|| "picode-daemon".into());
    let out = Command::new(&command)
        .args(["pair", "--json"])
        .env("PICODE_HOME", &paths.root)
        .output()
        .map_err(|e| format!("{}: {e}", command.to_string_lossy()))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().trim_start_matches("picode-daemon pair: ").to_string());
    }
    let answer: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|_| "The link goes through a relay or public URL; run `picode-daemon pair` in a terminal to see it".to_string())?;
    answer["link"].as_str().map(str::to_string).ok_or_else(|| "picode-daemon printed no link".into())
}

pub struct Pair {
    pub root: gtk::Box,
    pub copy: gtk::Box,
    pub close: gtk::Box,
    text: gtk::Label,
    qr: gtk::DrawingArea,
    code: Rc<RefCell<Option<QrCode>>>,
    link: RefCell<Option<String>>,
    turn: Cell<u32>,
}

impl Pair {
    pub fn new() -> Pair {
        let root = vbox(14);
        root.add_css_class("help");
        root.set_halign(gtk::Align::Center);
        root.set_valign(gtk::Align::Center);
        root.set_visible(false);
        root.append(&label("Pair a phone", &["help-title"]));

        let code: Rc<RefCell<Option<QrCode>>> = Rc::default();
        let qr = gtk::DrawingArea::new();
        qr.set_content_width(QR_SIZE);
        qr.set_content_height(QR_SIZE);
        qr.set_halign(gtk::Align::Center);
        let drawn = code.clone();
        qr.set_draw_func(move |_, cr, w, h| {
            let code = drawn.borrow();
            let Some(code) = code.as_ref() else { return };
            // Black on white in every theme, and whole pixels: scanners want both.
            let modules = code.width() + 2 * QUIET;
            let step = (w.min(h) as usize / modules).max(1) as f64;
            let edge = ((w.min(h) as f64 - step * modules as f64) / 2.0).floor();
            cr.set_source_rgb(1.0, 1.0, 1.0);
            let _ = cr.paint();
            cr.set_source_rgb(0.0, 0.0, 0.0);
            for y in 0..code.width() {
                for x in (0..code.width()).filter(|x| code[(*x, y)] == Color::Dark) {
                    cr.rectangle(edge + (x + QUIET) as f64 * step, edge + (y + QUIET) as f64 * step, step, step);
                }
            }
            let _ = cr.fill();
        });
        root.append(&qr);

        let text = label("", &["muted"]);
        text.set_wrap(true);
        text.set_max_width_chars(44);
        root.append(&text);

        let choices = hbox(8);
        let copy = hbox(6);
        copy.append(&label("copy link", &["muted"]));
        let close = hbox(6);
        close.append(&label(&hint(Context::Settings, &["settings.close"]), &["kbd"]));
        close.append(&label("close", &["muted"]));
        for choice in [&copy, &close] {
            choice.add_css_class("confirm-choice");
            choices.append(choice);
        }
        root.append(&choices);
        Pair { root, copy, close, text, qr, code, link: RefCell::default(), turn: Cell::new(0) }
    }

    /// Opens without a code yet. The number ties the answer to this opening.
    pub fn wait(&self) -> u32 {
        self.clear();
        self.text.set_text("Setting up the link over Tailscale...");
        self.root.set_visible(true);
        self.turn.get()
    }

    pub fn show(&self, turn: u32, answer: Result<String, String>) {
        if turn != self.turn.get() || !self.is_open() {
            return;
        }
        match answer.and_then(|link| QrCode::new(&link).map(|qr| (link, qr)).map_err(|e| e.to_string())) {
            Ok((link, code)) => {
                *self.code.borrow_mut() = Some(code);
                *self.link.borrow_mut() = Some(link);
                self.text.set_text("Scan with the phone's camera to open picode there. Tailscale has to be on. The link works once, for 10 minutes.");
                self.qr.set_visible(true);
                self.copy.set_visible(true);
                self.qr.queue_draw();
            }
            Err(why) => self.text.set_text(&why),
        }
    }

    pub fn link(&self) -> Option<String> {
        self.link.borrow().clone()
    }

    pub fn is_open(&self) -> bool {
        self.root.is_visible()
    }

    pub fn hide(&self) {
        self.root.set_visible(false);
        self.clear();
    }

    fn clear(&self) {
        self.turn.set(self.turn.get().wrapping_add(1));
        *self.code.borrow_mut() = None;
        *self.link.borrow_mut() = None;
        self.qr.set_visible(false);
        self.copy.set_visible(false);
    }
}
