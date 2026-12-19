//! Spike S1: GTK4 shell with virtualized lists, streaming transcript, WebKit pane, capture-phase shortcuts.
use gtk4 as gtk;
use gtk::prelude::*;
use webkit6::prelude::*;
use gtk::{gdk, gio, glib};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Instant;

/// Minimal picode-core: unix socket, LF-delimited JSON, background reader, main-loop delivery.
mod core {
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixStream;

    pub fn connect(path: &str) -> async_channel::Receiver<serde_json::Value> {
        let (tx, rx) = async_channel::unbounded();
        let path = path.to_string();
        std::thread::spawn(move || {
            let s = loop {
                match UnixStream::connect(&path) {
                    Ok(s) => break s,
                    Err(_) => std::thread::sleep(std::time::Duration::from_millis(200)),
                }
            };
            // split on b'\n' only (never U+2028)
            let mut r = BufReader::new(s);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match r.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Ok(v) = serde_json::from_slice(&buf) {
                            if tx.send_blocking(v).is_err() { break; }
                        }
                    }
                }
            }
        });
        rx
    }
}

mod msg {
    use gtk4::glib;
    use gtk4::glib::prelude::*;
    use gtk4::glib::subclass::prelude::*;
    use gtk4::glib::Properties;
    use std::cell::RefCell;
    mod imp {
        use super::*;
        #[derive(Properties, Default)]
        #[properties(wrapper_type = super::Msg)]
        pub struct Msg {
            #[property(get, set)]
            pub role: RefCell<String>,
            #[property(get, set)]
            pub text: RefCell<String>,
        }
        #[glib::object_subclass]
        impl ObjectSubclass for Msg {
            const NAME: &'static str = "S1Msg";
            type Type = super::Msg;
        }
        #[glib::derived_properties]
        impl ObjectImpl for Msg {}
    }
    glib::wrapper! { pub struct Msg(ObjectSubclass<imp::Msg>); }
    impl Msg {
        pub fn new(role: &str, text: &str) -> Self {
            glib::Object::builder().property("role", role).property("text", text).build()
        }
    }
}
use msg::Msg;

fn render(role: &str, text: &str) -> String {
    let mut out = String::new();
    let text: String = match std::env::var("S1_TRUNC").ok().and_then(|v| v.parse::<usize>().ok()) { Some(n) => text.chars().take(n).collect(), None => text.to_string() };
    let text = text.as_str();
    match role {
        "user" => out.push_str("<b>you</b>  "),
        "tool" => return format!("<span alpha=\"60%\"><tt>{}</tt></span>", glib::markup_escape_text(text)),
        _ => {}
    }
    for (i, seg) in text.split("```").enumerate() {
        let e = glib::markup_escape_text(seg.trim_matches('\n'));
        if i % 2 == 1 {
            out.push_str(&format!("\n<tt><span background=\"#161b22\">{e}</span></tt>\n"));
        } else {
            out.push_str(&e);
        }
    }
    out
}

thread_local! { static BIND: Cell<(u32, f64)> = Cell::new((0, 0.0)); }

fn pct(v: &mut Vec<f64>, p: f64) -> f64 {
    if v.is_empty() { return 0.0; }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[(((v.len() - 1) as f64) * p).round() as usize]
}

fn report(name: &str, v: &[f64]) {
    let mut v = v.to_vec();
    let over = v.iter().filter(|x| **x > 16.7).count();
    let max = v.iter().cloned().fold(0.0, f64::max);
    println!(
        "STATS {name}: n={} p50={:.2} p95={:.2} p99={:.2} max={:.2} over16.7={}",
        v.len(), pct(&mut v, 0.5), pct(&mut v, 0.95), pct(&mut v, 0.99), max, over
    );
}

#[derive(Default)]
struct Stats {
    rec: bool,
    upd_start: i64,
    last_upd: i64,
    rec_t0: i64,
    lay_start: i64,
    paint_start: i64,
    upd_ms: Vec<f64>,
    layout_ms: Vec<f64>,
    paint_ms: Vec<f64>,
    cost: Vec<f64>,
    interval: Vec<f64>,
}

fn ancestor_of(mut w: Option<gtk::Widget>, target: &gtk::Widget) -> bool {
    while let Some(x) = w {
        if &x == target { return true; }
        w = x.parent();
    }
    false
}

fn build(app: &gtk::Application) {
    let t_start = Instant::now();
    let scroll_mode = std::env::var("S1_MODE").unwrap_or("scroll".into());
    let focus_test = std::env::var("S1_FOCUS_TEST").is_ok();
    let url = std::env::var("S1_URL").unwrap_or("http://localhost:5199".into());
    let sock = std::env::var("S1_SOCK").unwrap_or("/tmp/picode-s1.sock".into());

    gtk::Settings::default().unwrap().set_gtk_application_prefer_dark_theme(true);
    let css = gtk::CssProvider::new();
    css.load_from_string("window,listview,scrolledwindow{background:#0d1117;color:#c9d1d9;} listview>row{padding:6px 10px;} .pane{border-right:1px solid #30363d;} listview>row:selected{background:#1f6feb44;} listview:focus-within{outline:1px solid #1f6feb;}");
    gtk::style_context_add_provider_for_display(&gdk::Display::default().unwrap(), &css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);

    // sessions
    let sessions = gtk::StringList::new(&[]);
    let sel = gtk::SingleSelection::new(Some(sessions.clone()));
    let sf = gtk::SignalListItemFactory::new();
    sf.connect_setup(|_, li| {
        let l = gtk::Label::new(None);
        l.set_xalign(0.0);
        l.set_ellipsize(gtk::pango::EllipsizeMode::End);
        li.downcast_ref::<gtk::ListItem>().unwrap().set_child(Some(&l));
    });
    sf.connect_bind(|_, li| {
        let li = li.downcast_ref::<gtk::ListItem>().unwrap();
        let s = li.item().and_downcast::<gtk::StringObject>().unwrap();
        li.child().and_downcast::<gtk::Label>().unwrap().set_text(&s.string());
    });
    let slist = gtk::ListView::new(Some(sel.clone()), Some(sf));
    let ssw = gtk::ScrolledWindow::builder().child(&slist).width_request(260).css_classes(["pane"]).build();

    // transcript
    let model = gio::ListStore::new::<Msg>();
    let tf = gtk::SignalListItemFactory::new();
    tf.connect_setup(|_, li| {
        let l = gtk::Label::new(None);
        l.set_xalign(0.0);
        l.set_yalign(0.0);
        if std::env::var("S1_FIXED").is_ok() { l.set_ellipsize(gtk::pango::EllipsizeMode::End); } else { l.set_wrap(true);
        l.set_wrap_mode(gtk::pango::WrapMode::WordChar); }
        l.set_use_markup(true);
        l.set_selectable(false);
        li.downcast_ref::<gtk::ListItem>().unwrap().set_child(Some(&l));
    });
    tf.connect_bind(|_, li| {
        let t = Instant::now();
        let li = li.downcast_ref::<gtk::ListItem>().unwrap();
        let m = li.item().and_downcast::<Msg>().unwrap();
        let l = li.child().and_downcast::<gtk::Label>().unwrap();
        if std::env::var("S1_PLAIN").is_ok() { l.set_use_markup(false); l.set_text(&m.text()); } else { l.set_markup(&render(&m.role(), &m.text())); }
        BIND.with(|b| { let (n, d) = b.get(); b.set((n + 1, d + t.elapsed().as_secs_f64() * 1000.0)); });
        let l2 = l.clone();
        let id = m.connect_notify_local(Some("text"), move |m, _| l2.set_markup(&render(&m.role(), &m.text())));
        unsafe { li.set_data("h", id) };
    });
    tf.connect_unbind(|_, li| {
        let li = li.downcast_ref::<gtk::ListItem>().unwrap();
        if let (Some(m), Some(id)) = (li.item().and_downcast::<Msg>(), unsafe { li.steal_data::<glib::SignalHandlerId>("h") }) {
            m.disconnect(id);
        }
    });
    let tview = gtk::ListView::new(Some(gtk::NoSelection::new(Some(model.clone()))), Some(tf));
    let tsw = gtk::ScrolledWindow::builder().child(&tview).hexpand(true).css_classes(["pane"]).build();
    let adj = tsw.vadjustment();

    // webview
    let ucm = webkit6::UserContentManager::new();
    ucm.register_script_message_handler("keylog", None);
    ucm.connect_script_message_received(Some("keylog"), |_, v| {
        println!("PAGEKEY {}", v.to_str());
    });
    ucm.add_script(&webkit6::UserScript::new(
        "window.addEventListener('keydown',e=>{if(e.ctrlKey||e.key==='a')window.webkit.messageHandlers.keylog.postMessage((e.ctrlKey?'ctrl-':'')+e.key)},true);",
        webkit6::UserContentInjectedFrames::AllFrames,
        webkit6::UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
    let web: webkit6::WebView = glib::Object::builder().property("user-content-manager", &ucm).build();
    web.set_width_request(520);
    web.load_uri(&url);
    web.connect_load_changed(move |w, ev| { println!("WEB load {ev:?}"); if focus_test && ev == webkit6::LoadEvent::Finished { println!("INITIAL grabbed={}", w.grab_focus()); } });

    let root = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    root.append(&ssw);
    root.append(&tsw);
    root.append(&web);
    let win = gtk::ApplicationWindow::builder().application(app).default_width(1440).default_height(900).title("picode s1").child(&root).build();

    // state
    let follow = Rc::new(Cell::new(true));
    let prog = Rc::new(Cell::new(false));
    let stats = Rc::new(RefCell::new(Stats::default()));
    let open_t: Rc<Cell<Option<Instant>>> = Rc::new(Cell::new(None));

    {
        let (follow, prog, a2) = (follow.clone(), prog.clone(), adj.clone());
        adj.connect_value_changed(move |_| {
            if !prog.get() { follow.set(a2.value() >= a2.upper() - a2.page_size() - 4.0); }
        });
    }
    // follow-bottom per frame
    {
        let (follow, prog, a2) = (follow.clone(), prog.clone(), adj.clone());
        tsw.add_tick_callback(move |_, _| {
            if follow.get() {
                prog.set(true);
                a2.set_value(a2.upper() - a2.page_size());
                prog.set(false);
            }
            glib::ControlFlow::Continue
        });
    }

    // frame clock instrumentation
    {
        let stats = stats.clone();
        let open_t = open_t.clone();
        win.connect_realize(move |w| {
            let open_t = open_t.clone();
            let fc = w.surface().unwrap().frame_clock();
            let now = || glib::monotonic_time();
            let s = stats.clone();
            fc.connect_update(move |_| { let mut s = s.borrow_mut(); s.upd_start = now(); });
            let s = stats.clone();
            let s = stats.clone();
            fc.connect_layout(move |_| { let mut s = s.borrow_mut(); s.lay_start = now(); let d = (s.lay_start - s.upd_start) as f64 / 1000.0; if s.rec { s.upd_ms.push(d); } });
            let s = stats.clone();
            fc.connect_paint(move |_| { let mut s = s.borrow_mut(); s.paint_start = now(); let d = (s.paint_start - s.lay_start) as f64 / 1000.0; if s.rec { s.layout_ms.push(d); } });
            let s = stats.clone();
            fc.connect_after_paint(move |_| {
                let open_t = open_t.clone();
                let mut s = s.borrow_mut();
                if let Some(t) = open_t.take() {
                    println!("OPEN first paint after transcript populated: {:.1} ms", t.elapsed().as_secs_f64() * 1000.0);
                }
                if s.rec {
                    let c = (now() - s.upd_start) as f64 / 1000.0;
                    if c > 30.0 && std::env::var("S1_SLOW").is_ok() { println!("SLOW {:.1} ms at {:.2}s", c, (now() - s.rec_t0) as f64 / 1e6); }
                    s.cost.push(c);
                    let pm = (now() - s.paint_start) as f64 / 1000.0;
                    s.paint_ms.push(pm);
                    if s.last_upd != 0 { let i = (s.upd_start - s.last_upd) as f64 / 1000.0; s.interval.push(i); }
                    s.last_upd = s.upd_start;
                }
            });
        });
    }

    // scroll driver + report
    let scroll_mode2 = scroll_mode.clone();
    let start_driver = {
        let (stats, follow, prog, adj, tsw) = (stats.clone(), follow.clone(), prog.clone(), adj.clone(), tsw.clone());
        let app = app.clone();
        Rc::new(move || {
            let segs: &[(f64, f64, f64)] = &[(4.0, 1.0, 0.0), (4.0, 0.0, 1.0), (3.0, 1.0, 0.5), (4.0, 0.0, 1.0), (5.0, 1.0, 0.0)];
            let total: f64 = if scroll_mode == "scroll" { 20.0 } else { 20.0 };
            follow.set(scroll_mode == "idle");
            { let mut s = stats.borrow_mut(); *s = Stats { rec: true, rec_t0: glib::monotonic_time(), ..Default::default() }; }
            let t0 = Instant::now();
            let (stats, follow, prog, adj, app) = (stats.clone(), follow.clone(), prog.clone(), adj.clone(), app.clone());
            let mode = scroll_mode.clone();
            tsw.add_tick_callback(move |_, _| {
                let t = t0.elapsed().as_secs_f64();
                if t >= total {
                    let mut s = stats.borrow_mut();
                    s.rec = false;
                    println!("MODE {mode} duration {total}s upper={:.0} page={:.0}", adj.upper(), adj.page_size());
                    report("frame_cost_ms", &s.cost);
                    report("frame_interval_ms", &s.interval);
                    BIND.with(|b| println!("BIND count={} total_ms={:.1}", b.get().0, b.get().1));
                    app.quit();
                    return glib::ControlFlow::Break;
                }
                if mode == "flick" {
                    // ~3000 px/s kinetic flick: bottom to top, jump to top at 10 s, then down
                    let max = adj.upper() - adj.page_size();
                    let spd: f64 = std::env::var("S1_SPEED").ok().and_then(|v| v.parse().ok()).unwrap_or(3000.0);
                    let v = if t < 10.0 { max - spd * t } else { spd * (t - 10.0) };
                    prog.set(true);
                    adj.set_value(v.clamp(0.0, max));
                    prog.set(false);
                }
                if mode == "scroll" {
                    let mut acc = 0.0;
                    for (d, a, b) in segs {
                        if t < acc + d {
                            let f = a + (b - a) * ((t - acc) / d);
                            prog.set(true);
                            adj.set_value(f * (adj.upper() - adj.page_size()));
                            prog.set(false);
                            break;
                        }
                        acc += d;
                    }
                }
                let _ = &follow;
                glib::ControlFlow::Continue
            });
        })
    };

    // pane focus + capture-phase shortcuts
    let panes: Vec<gtk::Widget> = vec![slist.clone().upcast(), tview.clone().upcast(), web.clone().upcast()];
    let pending = Rc::new(Cell::new(false));
    let cur = {
        let (panes, win) = (panes.clone(), win.clone());
        move || panes.iter().position(|p| ancestor_of(gtk::prelude::GtkWindowExt::focus(&win), p)).unwrap_or(1)
    };
    let log_after = {
        let (win, web) = (win.clone(), web.clone());
        move |name: &'static str| {
            let (win, web) = (win.clone(), web.clone());
            glib::timeout_add_local_once(std::time::Duration::from_millis(40), move || {
                let in_web = ancestor_of(gtk::prelude::GtkWindowExt::focus(&win), web.upcast_ref());
                println!("AFTER {name} webview_focused={in_web}");
                if focus_test {
                    let web = web.clone();
                    let win = win.clone();
                    glib::timeout_add_local_once(std::time::Duration::from_millis(150), move || {
                        let g = web.grab_focus();
                        println!("REFOCUS grabbed={g} in_webview={}", ancestor_of(gtk::prelude::GtkWindowExt::focus(&win), web.upcast_ref()));
                    });
                }
            });
        }
    };
    let kc = gtk::EventControllerKey::new();
    kc.set_propagation_phase(gtk::PropagationPhase::Capture);
    {
        let (panes, web, win, sel, slist) = (panes.clone(), web.clone(), win.clone(), sel.clone(), slist.clone());
        kc.connect_key_pressed(move |_, key, _, st| {
            let ctrl = st.contains(gdk::ModifierType::CONTROL_MASK);
            let in_web = ancestor_of(gtk::prelude::GtkWindowExt::focus(&win), web.upcast_ref());
            let go = |i: usize| { panes[i].grab_focus(); };
            if ctrl && key == gdk::Key::h {
                println!("KEY ctrl-h pre_webview_focused={in_web}");
                go(cur().saturating_sub(1));
                log_after("ctrl-h");
                return glib::Propagation::Stop;
            }
            if ctrl && key == gdk::Key::l {
                println!("KEY ctrl-l pre_webview_focused={in_web}");
                go((cur() + 1).min(2));
                log_after("ctrl-l");
                return glib::Propagation::Stop;
            }
            if ctrl && key == gdk::Key::backslash {
                pending.set(true);
                println!("KEY ctrl-backslash pre_webview_focused={in_web}");
                return glib::Propagation::Stop;
            }
            if pending.replace(false) && ctrl && key == gdk::Key::n {
                println!("KEY ctrl-n(seq) pre_webview_focused={in_web}");
                go(1);
                log_after("ctrl-\\ ctrl-n");
                return glib::Propagation::Stop;
            }
            if !in_web && !ctrl && (key == gdk::Key::j || key == gdk::Key::k) {
                let n = sel.n_items();
                let s = sel.selected();
                let t = if key == gdk::Key::j { (s + 1).min(n.saturating_sub(1)) } else { s.saturating_sub(1) };
                sel.set_selected(t);
                slist.scroll_to(t, gtk::ListScrollFlags::NONE, None);
                return glib::Propagation::Stop;
            }
            glib::Propagation::Proceed
        });
    }
    win.add_controller(kc);
    win.present();

    // frames from daemon
    let rx = core::connect(&sock);
    let (model, sessions) = (model.clone(), sessions.clone());
    let blocks = std::env::var("S1_BLOCKS").is_ok();
    let live: Rc<RefCell<Option<Msg>>> = Rc::new(RefCell::new(None));
    let start_driver2 = start_driver.clone();
    glib::spawn_future_local(async move {
        while let Ok(v) = rx.recv().await {
            match v["t"].as_str().unwrap_or("") {
                "sessions" => {
                    let titles: Vec<String> = v["items"].as_array().unwrap().iter().map(|s| s["title"].as_str().unwrap().to_string()).collect();
                    let refs: Vec<&str> = titles.iter().map(|s| s.as_str()).collect();
                    sessions.splice(0, 0, &refs);
                    println!("sessions: {}", titles.len());
                }
                "transcript" => {
                    let t = Instant::now();
                    let items: Vec<Msg> = v["items"].as_array().unwrap().iter().map(|m| Msg::new(m["role"].as_str().unwrap(), m["text"].as_str().unwrap())).collect();
                    model.splice(0, 0, &items);
                    println!("OPEN build+splice {} msgs: {:.1} ms (app start to now {:.0} ms)", items.len(), t.elapsed().as_secs_f64() * 1000.0, t_start.elapsed().as_secs_f64() * 1000.0);
                    open_t.set(Some(t));
                    if scroll_mode2 != "none" {
                        let sd = start_driver2.clone();
                        glib::timeout_add_local_once(std::time::Duration::from_secs(4), move || sd());
                    }
                }
                "start" => {
                    let m = Msg::new("assistant", "");
                    model.append(&m);
                    *live.borrow_mut() = Some(m);
                }
                "tok" if std::env::var("S1_NOSTREAM").is_ok() => {}
                "tok" => {
                    let mut need_new = false;
                    if let Some(m) = live.borrow().as_ref() {
                        let tok = v["text"].as_str().unwrap();
                        let mut s = m.text();
                        s.push_str(tok);
                        m.set_text(s);
                        if blocks && tok.ends_with("\n\n") {
                            // close the paragraph row; later tokens only relayout the new, short row
                            need_new = true;
                        }
                    }
                    if need_new {
                        let m = Msg::new("assistant", "");
                        model.append(&m);
                        *live.borrow_mut() = Some(m);
                    }
                }
                _ => {}
            }
        }
    });
}

fn main() {
    let app = gtk::Application::builder().application_id("dev.picode.s1").flags(gio::ApplicationFlags::NON_UNIQUE).build();
    app.connect_activate(build);
    app.run();
}
