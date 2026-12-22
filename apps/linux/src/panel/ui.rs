//! Small helpers shared by the tabs.
use gtk::prelude::*;
use gtk4 as gtk;
use picode_core::client::HttpResponse;
use picode_core::theme::Rgb;
use serde::Deserialize;

pub fn rgba(c: Rgb) -> gtk::gdk::RGBA {
    gtk::gdk::RGBA::new(c.r as f32 / 255.0, c.g as f32 / 255.0, c.b as f32 / 255.0, 1.0)
}

/// The body of a good answer, or the reason there is none.
pub fn http_json(r: Result<HttpResponse, String>) -> Result<Vec<u8>, String> {
    let r = r?;
    if (200..300).contains(&r.status) {
        return Ok(r.body);
    }
    #[derive(Deserialize)]
    struct E {
        message: Option<String>,
        error: Option<String>,
    }
    let msg = serde_json::from_slice::<E>(&r.body).ok().and_then(|e| e.message.or(e.error));
    Err(msg.unwrap_or_else(|| format!("request failed ({})", r.status)))
}

/// Percent-encodes a query value.
pub fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn encodes() {
        assert_eq!(super::enc("a b/c"), "a%20b%2Fc");
        assert_eq!(super::enc("x-1_2.3~"), "x-1_2.3~");
    }
}

/// "y copy  / search": key in the text colour, description muted.
pub fn hint_line(items: &[(String, &str)]) -> gtk::Box {
    let row = gtk::Box::new(gtk::Orientation::Horizontal, 14);
    row.set_valign(gtk::Align::Center);
    for (k, d) in items {
        let pair = gtk::Box::new(gtk::Orientation::Horizontal, 5);
        let key = gtk::Label::new(Some(k));
        key.add_css_class("hint-key");
        let desc = gtk::Label::new(Some(d));
        desc.add_css_class("hint-desc");
        pair.append(&key);
        pair.append(&desc);
        row.append(&pair);
    }
    row
}
