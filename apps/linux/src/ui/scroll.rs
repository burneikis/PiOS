//! Eased vertical scrolling for keys and wheel clicks. Touchpads already
//! scroll by the pixel, so GTK keeps those.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gtk4 as gtk;
use gtk::glib;
use gtk::prelude::*;

const TIME_CONSTANT_SECS: f64 = 0.06;
const FIRST_FRAME_SECS: f64 = 1.0 / 60.0;
/// A slow frame (rows laid out after a jump) must not swallow the glide.
const MAX_FRAME_SECS: f64 = 1.0 / 30.0;
/// Further than this is jumped, so `gg` in a long chat needn't lay out every row.
const MAX_GLIDE_PAGES: f64 = 2.0;
const VIEW_MARGIN: f64 = 8.0;
const LINE_PX: f64 = 56.0;
/// Key repeat lands while the last line still glides, so holding a key speeds up.
const HELD_LINE_PX: f64 = 140.0;

/// Distances are what is left to go, not a position: a list view moves its own
/// value while it measures rows, and an absolute target would drift.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Goal {
    By(f64),
    Top,
    Bottom,
}

impl Goal {
    fn remaining(self, value: f64, max: f64) -> f64 {
        match self {
            Goal::By(px) => px,
            Goal::Top => -value,
            Goal::Bottom => max - value,
        }
    }

    /// Adds `px`; turning around drops what was left in the old direction.
    fn plus(current: Option<Goal>, px: f64, value: f64, max: f64) -> Goal {
        let left = current.map_or(0.0, |g| g.remaining(value, max));
        let total = if left * px > 0.0 { left + px } else { px };
        if value + total >= max {
            Goal::Bottom
        } else if value + total <= 0.0 {
            Goal::Top
        } else {
            Goal::By(total)
        }
    }
}

/// Whole pixels only: a list view drops the fraction on every layout, which
/// would add up over a glide.
fn eased(remaining: f64, secs: f64) -> f64 {
    if remaining.abs() <= 1.0 {
        return remaining;
    }
    let step = (remaining * (1.0 - (-secs / TIME_CONSTANT_SECS).exp())).round();
    if step == 0.0 { remaining.signum() } else { step }
}

#[derive(Default)]
struct Motion {
    goal: Cell<Option<Goal>>,
    ticking: Cell<bool>,
    on_start: RefCell<Option<Box<dyn Fn(bool)>>>,
}

#[derive(Clone)]
pub struct SmoothScroll {
    scroller: gtk::ScrolledWindow,
    motion: Rc<Motion>,
}

impl SmoothScroll {
    pub fn new(scroller: &gtk::ScrolledWindow) -> SmoothScroll {
        let smooth = SmoothScroll { scroller: scroller.clone(), motion: Rc::default() };
        let wheel = gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
        wheel.set_propagation_phase(gtk::PropagationPhase::Capture);
        let motion = smooth.motion.clone();
        wheel.connect_scroll(move |c, _, dy| {
            let Some(scroller) = c.widget().and_downcast::<gtk::ScrolledWindow>() else {
                return glib::Propagation::Proceed;
            };
            let smooth = SmoothScroll { scroller, motion: motion.clone() };
            if c.unit() != gtk::gdk::ScrollUnit::Wheel {
                smooth.cancel();
                return glib::Propagation::Proceed;
            }
            // Shift turns the wheel sideways, which GTK handles.
            let sideways = c.current_event_state().contains(gtk::gdk::ModifierType::SHIFT_MASK);
            if dy == 0.0 || sideways || smooth.max() <= 0.0 {
                return glib::Propagation::Proceed;
            }
            // The step GTK itself uses for a wheel click.
            smooth.by(dy * smooth.scroller.vadjustment().page_size().powf(2.0 / 3.0));
            glib::Propagation::Stop
        });
        scroller.add_controller(wheel);
        smooth
    }

    /// Called as a scroll starts, with whether it ends at the bottom.
    pub fn connect_start(&self, f: impl Fn(bool) + 'static) {
        *self.motion.on_start.borrow_mut() = Some(Box::new(f));
    }

    pub fn is_moving(&self) -> bool {
        self.motion.goal.get().is_some()
    }

    /// Where the view is, or will be once the current glide ends.
    pub fn destination(&self) -> f64 {
        let value = self.scroller.vadjustment().value();
        value + self.motion.goal.get().map_or(0.0, |g| g.remaining(value, self.max()))
    }

    pub fn cancel(&self) {
        self.motion.goal.set(None);
    }

    pub fn by(&self, px: f64) {
        let value = self.scroller.vadjustment().value();
        self.start(Goal::plus(self.motion.goal.get(), px.round(), value, self.max()));
    }

    pub fn line(&self, down: bool) {
        let direction = if down { 1.0 } else { -1.0 };
        let heading = self.destination() - self.scroller.vadjustment().value();
        let px = if heading * direction > 0.0 { HELD_LINE_PX } else { LINE_PX };
        self.by(px * direction);
    }

    pub fn half_page(&self, down: bool) {
        let half = self.scroller.vadjustment().page_size() / 2.0;
        self.by(if down { half } else { -half });
    }

    pub fn to(&self, y: f64) {
        self.cancel();
        self.by(y - self.scroller.vadjustment().value());
    }

    pub fn top(&self) {
        self.start(Goal::Top);
    }

    pub fn bottom(&self) {
        self.start(Goal::Bottom);
    }

    /// Scrolls just enough to show `child`, a descendant of the content.
    pub fn into_view(&self, child: &impl IsA<gtk::Widget>) {
        let Some(outer) = self.scroller.child() else { return };
        // Content that can't scroll itself sits in a viewport GTK added.
        let content = outer.downcast_ref::<gtk::Viewport>().and_then(|v| v.child()).unwrap_or(outer);
        let Some(b) = child.compute_bounds(&content) else { return };
        let (top, bottom) = (b.y() as f64, (b.y() + b.height()) as f64);
        let adj = self.scroller.vadjustment();
        let heading_for = self.destination();
        if top < heading_for {
            self.to(top - VIEW_MARGIN);
        } else if bottom > heading_for + adj.page_size() {
            self.to(bottom - adj.page_size() + VIEW_MARGIN);
        }
    }

    fn max(&self) -> f64 {
        let a = self.scroller.vadjustment();
        (a.upper() - a.page_size()).max(0.0)
    }

    fn start(&self, goal: Goal) {
        if self.max() <= 0.0 {
            return;
        }
        self.motion.goal.set(Some(goal));
        if let Some(f) = self.motion.on_start.borrow().as_ref() {
            f(goal == Goal::Bottom);
        }
        let adj = self.scroller.vadjustment();
        let remaining = goal.remaining(adj.value(), self.max());
        let furthest = adj.page_size() * MAX_GLIDE_PAGES;
        if !matches!(goal, Goal::By(_)) && remaining.abs() > furthest {
            adj.set_value(adj.value() + remaining - furthest.copysign(remaining));
        }
        if !self.motion.ticking.replace(true) {
            self.tick();
        }
    }

    fn tick(&self) {
        let motion = self.motion.clone();
        let last_frame = Cell::new(None);
        self.scroller.add_tick_callback(move |scroller, clock| {
            let Some(goal) = motion.goal.get() else {
                motion.ticking.set(false);
                return glib::ControlFlow::Break;
            };
            let now = clock.frame_time();
            let secs = last_frame.replace(Some(now)).map_or(FIRST_FRAME_SECS, |t: i64| (now - t) as f64 / 1e6).min(MAX_FRAME_SECS);
            let adj = scroller.vadjustment();
            let remaining = goal.remaining(adj.value(), (adj.upper() - adj.page_size()).max(0.0));
            let step = if scroller.settings().is_gtk_enable_animations() { eased(remaining, secs) } else { remaining };
            adj.set_value(adj.value() + step);
            motion.goal.set(match goal {
                _ if step == remaining => None,
                Goal::By(px) => Some(Goal::By(px - step)),
                edge => Some(edge),
            });
            glib::ControlFlow::Continue
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_keys_add_up_and_turning_around_does_not_lag() {
        assert_eq!(Goal::plus(Some(Goal::By(30.0)), 50.0, 100.0, 1000.0), Goal::By(80.0));
        assert_eq!(Goal::plus(Some(Goal::By(30.0)), -50.0, 100.0, 1000.0), Goal::By(-50.0));
    }

    #[test]
    fn reaching_an_edge_sticks_to_it() {
        assert_eq!(Goal::plus(None, 50.0, 960.0, 1000.0), Goal::Bottom);
        assert_eq!(Goal::plus(None, -50.0, 20.0, 1000.0), Goal::Top);
    }

    #[test]
    fn easing_arrives_exactly_whatever_the_frame_rate() {
        for hz in [30.0, 60.0, 144.0] {
            let (mut left, mut frames) = (400.0, 0);
            while left != 0.0 {
                left -= eased(left, 1.0 / hz);
                frames += 1;
            }
            assert!(frames as f64 / hz < 0.6, "{frames} frames at {hz} Hz");
        }
    }
}
