//! How much is used up: the session's context in the composer, and the Claude
//! plan in the status bar.

use gtk4 as gtk;
use gtk::glib;
use gtk::prelude::*;
use picode_core::client::ContextUsage;
use serde::Deserialize;

use super::{hbox, label};

const PLAN_BAR_WIDTH: i32 = 28;
const CONTEXT_BAR_WIDTH: i32 = 24;
/// The windows always shown, and their short names. Others only when they matter.
const PLAN_WINDOWS: [(&str, &str); 2] = [("session", "5h"), ("weekly_all", "Week")];
const HIGH: f64 = 75.0;
const NEARLY_OUT: f64 = 90.0;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanWindow {
    pub key: String,
    pub label: String,
    pub percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct PlanUsage {
    pub windows: Vec<PlanWindow>,
}

impl PlanWindow {
    fn time_left(&self, now: i64) -> Option<String> {
        self.resets_at.as_deref().and_then(unix_time).map(|at| duration(at - now))
    }
}

impl PlanUsage {
    /// Short name and window, for the ones worth a place in the status bar.
    fn shown(&self) -> Vec<(&str, &PlanWindow)> {
        let short = |w: &PlanWindow| PLAN_WINDOWS.iter().find(|(key, _)| *key == w.key).map(|(_, name)| *name);
        let mut shown: Vec<_> = self.windows.iter().filter_map(|w| Some((short(w)?, w))).collect();
        let others = self.windows.iter().filter(|w| short(w).is_none() && w.percent >= HIGH);
        shown.extend(others.map(|w| (w.label.as_str(), w)));
        shown
    }

    fn details(&self, now: i64) -> String {
        let line = |w: &PlanWindow| {
            let reset = w.time_left(now).map(|left| format!(", resets in {left}"));
            format!("{}: {:.0}% used{}", w.label, w.percent, reset.unwrap_or_default())
        };
        self.windows.iter().map(line).collect::<Vec<_>>().join("\n")
    }
}

fn unix_now() -> i64 {
    glib::DateTime::now_utc().map_or(0, |t| t.to_unix())
}

fn unix_time(iso: &str) -> Option<i64> {
    glib::DateTime::from_iso8601(iso, Some(&glib::TimeZone::utc())).ok().map(|t| t.to_unix())
}

fn duration(secs: i64) -> String {
    let minutes = secs.max(0) / 60;
    match (minutes / 1440, minutes / 60 % 24, minutes % 60) {
        (0, 0, m) => format!("{m}m"),
        (0, h, m) => format!("{h}h {m}m"),
        (d, h, _) => format!("{d}d {h}h"),
    }
}

fn level_class(percent: f64) -> Option<&'static str> {
    match percent {
        p if p >= NEARLY_OUT => Some("level-out"),
        p if p >= HIGH => Some("level-high"),
        _ => None,
    }
}

fn compact(tokens: u64) -> String {
    match tokens {
        0..=999 => tokens.to_string(),
        1_000..=999_499 => format!("{}k", (tokens + 500) / 1000),
        _ => format!("{:.1}M", tokens as f64 / 1e6),
    }
}

/// A share, or the tokens alone while pi sleeps and the window isn't known.
fn context_text(u: &ContextUsage) -> Option<String> {
    u.percent.map(|p| format!("{p:.0}%")).or_else(|| u.tokens.map(compact))
}

fn context_details(u: &ContextUsage) -> String {
    let of = u.window.map(|w| format!(" of {}", compact(w))).unwrap_or_default();
    format!("{}{of} tokens in context\nClick to compact", compact(u.tokens.unwrap_or(0)))
}

/// Small: the pills beside it need the width.
pub fn context_meter() -> gtk::Box {
    let meter = hbox(5);
    meter.add_css_class("context-usage");
    meter.set_visible(false);
    meter
}

pub fn show_context(meter: &gtk::Box, usage: Option<&ContextUsage>) {
    while let Some(c) = meter.first_child() {
        meter.remove(&c);
    }
    let text = usage.and_then(context_text);
    meter.set_visible(text.is_some());
    let (Some(text), Some(usage)) = (text, usage) else { return };
    if let Some(p) = usage.percent {
        meter.append(&bar(p, CONTEXT_BAR_WIDTH));
    }
    meter.append(&label(&text, &["muted"]));
    meter.set_tooltip_text(Some(&context_details(usage)));
    set_level(meter, usage.percent.unwrap_or(0.0));
}

fn bar(percent: f64, width: i32) -> gtk::Box {
    let bar = hbox(0);
    bar.add_css_class("usage-bar");
    bar.set_size_request(width, -1);
    bar.set_valign(gtk::Align::Center);
    let fill = hbox(0);
    fill.add_css_class("usage-fill");
    fill.set_size_request((width as f64 * percent.clamp(0.0, 100.0) / 100.0).round() as i32, -1);
    bar.append(&fill);
    bar
}

fn set_level(w: &impl IsA<gtk::Widget>, percent: f64) {
    for class in ["level-high", "level-out"] {
        w.remove_css_class(class);
    }
    if let Some(class) = level_class(percent) {
        w.add_css_class(class);
    }
}

/// Call again as time passes: it shows how long until each window resets.
pub fn show_plan(row: &gtk::Box, usage: Option<&PlanUsage>) {
    while let Some(c) = row.first_child() {
        row.remove(&c);
    }
    let shown = usage.map(PlanUsage::shown).unwrap_or_default();
    row.set_visible(!shown.is_empty());
    for (name, window) in shown {
        let one = hbox(6);
        one.add_css_class("plan-window");
        set_level(&one, window.percent);
        one.append(&label(name, &["muted"]));
        one.append(&bar(window.percent, PLAN_BAR_WIDTH));
        one.append(&label(&format!("{:.0}%", window.percent), &["plan-percent"]));
        // When it is nearly used up, how long until it isn't is the question.
        if let Some(left) = window.time_left(unix_now()).filter(|_| window.percent >= HIGH) {
            one.append(&label(&left, &["muted"]));
        }
        if let Some(u) = usage {
            // Worked out on hover, so the time left is never old.
            let u = u.clone();
            one.set_has_tooltip(true);
            one.connect_query_tooltip(move |_, _, _, _, tooltip| {
                tooltip.set_text(Some(&format!("Claude plan\n{}", u.details(unix_now()))));
                true
            });
        }
        row.append(&one);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(key: &str, percent: f64) -> PlanWindow {
        PlanWindow { key: key.into(), label: key.into(), percent, resets_at: None }
    }

    #[test]
    fn a_model_limit_shows_only_when_it_is_close() {
        let u = PlanUsage { windows: vec![window("session", 10.0), window("weekly_all", 20.0), window("weekly_opus", 30.0)] };
        let names = |u: &PlanUsage| u.shown().iter().map(|(n, _)| n.to_string()).collect::<Vec<_>>();
        assert_eq!(names(&u), ["5h", "Week"]);
        let u = PlanUsage { windows: vec![window("weekly_all", 20.0), window("weekly_opus", 80.0)] };
        assert_eq!(names(&u), ["Week", "weekly_opus"]);
    }

    #[test]
    fn details_say_when_a_window_resets() {
        let mut w = window("session", 33.6);
        w.resets_at = Some("2026-12-22T05:00:00.943648+00:00".into());
        let now = unix_time("2026-12-22T02:48:00Z").unwrap();
        assert_eq!(PlanUsage { windows: vec![w] }.details(now), "session: 34% used, resets in 2h 12m");
        assert_eq!((duration(-5), duration(3 * 86_400 + 7_200)), ("0m".into(), "3d 2h".into()));
    }

    #[test]
    fn context_is_a_share_when_the_window_is_known() {
        let u = |tokens, window, percent| ContextUsage { tokens, window, percent };
        assert_eq!(context_text(&u(Some(84_200), Some(200_000), Some(42.1))).unwrap(), "42%");
        assert_eq!(context_text(&u(Some(84_200), None, None)).unwrap(), "84k");
        assert_eq!(context_text(&u(None, Some(200_000), None)), None, "just compacted");
        assert_eq!((compact(999_600), compact(12)), ("1.0M".into(), "12".into()));
    }
}
