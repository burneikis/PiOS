use gtk4 as gtk;
use gtk::prelude::*;
use gtk::{gdk, glib};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use s3::fonts::Fonts;
use s3::palette;
use s3::vt::*;
use ghostty_vt_sys::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

const ATLAS: i32 = 2048;
const BASE_FONT_PX: f32 = 17.0;

#[repr(C)]
#[derive(Clone, Copy)]
struct Inst {
    pos: [f32; 2],
    size: [f32; 2],
    uv: [f32; 4],
    col: [u8; 4],
}

#[derive(Clone, Copy)]
struct Entry {
    uv: [f32; 4],
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

struct Atlas {
    map: HashMap<(char, bool), Option<Entry>>,
    cx: i32,
    cy: i32,
    row_h: i32,
}

struct Gfx {
    prog: u32,
    vao: u32,
    quad: u32,
    inst: u32,
    tex: u32,
    view_loc: i32,
    fonts: Fonts,
    atlas: Atlas,
    insts: Vec<Inst>,
    frame: Frame,
    white: [f32; 4],
}

#[derive(Default)]
struct Stats {
    bytes: AtomicU64,
    frames: AtomicU64,
    end_seen: AtomicBool,
    end_reported: AtomicBool,
    frames_at_begin: AtomicU64,
}

struct Shared {
    term: Mutex<Term>,
    dirty: AtomicBool,
    stats: Stats,
    t0: Instant,
    begin_ns: AtomicU64,
}

unsafe extern "C" fn write_pty(_t: GhosttyTerminal, ud: *mut std::ffi::c_void, data: *const u8, len: usize) {
    let tx = &*(ud as *const Sender<Vec<u8>>);
    let _ = tx.send(std::slice::from_raw_parts(data, len).to_vec());
}

fn find(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

const VS: &str = r#"#version 330 core
layout(location=0) in vec2 corner;
layout(location=1) in vec2 ipos;
layout(location=2) in vec2 isize;
layout(location=3) in vec4 iuv;
layout(location=4) in vec4 icol;
uniform vec2 view;
out vec2 uv;
out vec4 col;
void main() {
    vec2 p = ipos + corner * isize;
    gl_Position = vec4(p.x / view.x * 2.0 - 1.0, 1.0 - p.y / view.y * 2.0, 0.0, 1.0);
    uv = mix(iuv.xy, iuv.zw, corner);
    col = icol;
}"#;
const FS: &str = r#"#version 330 core
in vec2 uv;
in vec4 col;
uniform sampler2D atlas;
out vec4 o;
void main() {
    float a = texture(atlas, uv).r;
    o = vec4(col.rgb, col.a * a);
}"#;

unsafe fn compile(kind: u32, src: &str) -> u32 {
    let s = gl::CreateShader(kind);
    let p = src.as_ptr() as *const i8;
    let l = src.len() as i32;
    gl::ShaderSource(s, 1, &p, &l);
    gl::CompileShader(s);
    let mut ok = 0;
    gl::GetShaderiv(s, gl::COMPILE_STATUS, &mut ok);
    if ok == 0 {
        let mut buf = vec![0u8; 2048];
        let mut n = 0;
        gl::GetShaderInfoLog(s, 2048, &mut n, buf.as_mut_ptr() as *mut _);
        panic!("shader: {}", String::from_utf8_lossy(&buf[..n as usize]));
    }
    s
}

impl Gfx {
    unsafe fn new(scale: i32) -> Self {
        let prog = gl::CreateProgram();
        gl::AttachShader(prog, compile(gl::VERTEX_SHADER, VS));
        gl::AttachShader(prog, compile(gl::FRAGMENT_SHADER, FS));
        gl::LinkProgram(prog);
        let view_loc = gl::GetUniformLocation(prog, b"view\0".as_ptr() as _);

        let (mut vao, mut quad, mut inst, mut tex) = (0, 0, 0, 0);
        gl::GenVertexArrays(1, &mut vao);
        gl::BindVertexArray(vao);
        gl::GenBuffers(1, &mut quad);
        gl::BindBuffer(gl::ARRAY_BUFFER, quad);
        let q: [f32; 8] = [0., 0., 1., 0., 0., 1., 1., 1.];
        gl::BufferData(gl::ARRAY_BUFFER, 32, q.as_ptr() as _, gl::STATIC_DRAW);
        gl::EnableVertexAttribArray(0);
        gl::VertexAttribPointer(0, 2, gl::FLOAT, 0, 8, std::ptr::null());
        gl::GenBuffers(1, &mut inst);
        gl::BindBuffer(gl::ARRAY_BUFFER, inst);
        let stride = std::mem::size_of::<Inst>() as i32;
        for (loc, n, ty, norm, off) in [
            (1u32, 2, gl::FLOAT, 0u8, 0usize),
            (2, 2, gl::FLOAT, 0, 8),
            (3, 4, gl::FLOAT, 0, 16),
            (4, 4, gl::UNSIGNED_BYTE, 1, 32),
        ] {
            gl::EnableVertexAttribArray(loc);
            gl::VertexAttribPointer(loc, n, ty, norm, stride, off as *const _);
            gl::VertexAttribDivisor(loc, 1);
        }

        gl::GenTextures(1, &mut tex);
        gl::BindTexture(gl::TEXTURE_2D, tex);
        gl::PixelStorei(gl::UNPACK_ALIGNMENT, 1);
        gl::TexImage2D(gl::TEXTURE_2D, 0, gl::R8 as i32, ATLAS, ATLAS, 0, gl::RED, gl::UNSIGNED_BYTE, std::ptr::null());
        gl::TexParameteri(gl::TEXTURE_2D, gl::TEXTURE_MIN_FILTER, gl::NEAREST as i32);
        gl::TexParameteri(gl::TEXTURE_2D, gl::TEXTURE_MAG_FILTER, gl::NEAREST as i32);
        gl::TexParameteri(gl::TEXTURE_2D, gl::TEXTURE_WRAP_S, gl::CLAMP_TO_EDGE as i32);
        gl::TexParameteri(gl::TEXTURE_2D, gl::TEXTURE_WRAP_T, gl::CLAMP_TO_EDGE as i32);
        let white = [255u8; 4];
        gl::TexSubImage2D(gl::TEXTURE_2D, 0, 0, 0, 2, 2, gl::RED, gl::UNSIGNED_BYTE, white.as_ptr() as _);
        let c = 1.0 / ATLAS as f32;
        // Sample the centre of the 2x2 white block.
        let white = [c, c, c, c];

        let fonts = Fonts::new(BASE_FONT_PX * scale as f32);
        Gfx {
            prog, vao, quad, inst, tex, view_loc, fonts,
            atlas: Atlas { map: HashMap::new(), cx: 2, cy: 0, row_h: 2 },
            insts: Vec::new(),
            frame: Frame::default(),
            white,
        }
    }

    fn entry(&mut self, ch: char, bold: bool) -> Option<Entry> {
        if let Some(e) = self.atlas.map.get(&(ch, bold)) {
            return *e;
        }
        let e = self.fonts.rasterize(ch, bold).and_then(|g| {
            let a = &mut self.atlas;
            if a.cx + g.w as i32 + 1 > ATLAS {
                a.cx = 0;
                a.cy += a.row_h + 1;
                a.row_h = 0;
            }
            if a.cy + g.h as i32 > ATLAS {
                return None; // full: spike does not evict
            }
            let (x, y) = (a.cx, a.cy);
            a.cx += g.w as i32 + 1;
            a.row_h = a.row_h.max(g.h as i32);
            unsafe {
                gl::TexSubImage2D(gl::TEXTURE_2D, 0, x, y, g.w as i32, g.h as i32, gl::RED, gl::UNSIGNED_BYTE, g.pixels.as_ptr() as _);
            }
            let s = ATLAS as f32;
            Some(Entry {
                uv: [x as f32 / s, y as f32 / s, (x + g.w as i32) as f32 / s, (y + g.h as i32) as f32 / s],
                x: g.x,
                y: g.y,
                w: g.w,
                h: g.h,
            })
        });
        self.atlas.map.insert((ch, bold), e);
        e
    }

    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, c: [u8; 3]) {
        let uv = self.white;
        self.insts.push(Inst { pos: [x, y], size: [w, h], uv, col: [c[0], c[1], c[2], 255] });
    }

    fn build(&mut self, focused: bool) {
        let m = self.fonts.metrics;
        let (cw, chh) = (m.cell_w as f32, m.cell_h as f32);
        self.insts.clear();
        // Glyph uploads happen lazily while building; GTK may have rebound textures.
        unsafe {
            gl::ActiveTexture(gl::TEXTURE0);
            gl::BindTexture(gl::TEXTURE_2D, self.tex);
            gl::PixelStorei(gl::UNPACK_ALIGNMENT, 1);
        }
        let f = std::mem::take(&mut self.frame);
        let def_bg = f.bg;
        let colors = |c: &Cell| -> ([u8; 3], [u8; 3]) {
            let (mut fg, mut bg) = (c.fg, c.bg);
            if c.flags & F_INVERSE != 0 {
                std::mem::swap(&mut fg, &mut bg);
            }
            if c.flags & F_SELECTED != 0 {
                bg = palette::SELECTION_BG;
            }
            if c.flags & F_FAINT != 0 {
                for i in 0..3 {
                    fg[i] = ((fg[i] as u16 + bg[i] as u16) / 2) as u8;
                }
            }
            (fg, bg)
        };
        // Backgrounds.
        for y in 0..f.rows {
            let mut x = 0;
            while x < f.cols {
                let c = &f.cells[y * f.cols + x];
                let (_, bg) = colors(c);
                if bg != def_bg {
                    let mut run = 1;
                    while x + run < f.cols {
                        let n = &f.cells[y * f.cols + x + run];
                        if colors(n).1 != bg {
                            break;
                        }
                        run += 1;
                    }
                    self.rect(x as f32 * cw, y as f32 * chh, run as f32 * cw, chh, bg);
                    x += run;
                } else {
                    x += 1;
                }
            }
        }
        // Cursor block under the glyph.
        let cur = f.cursor;
        let cursor_col = palette::FG;
        let mut cursor_cell: Option<(usize, usize)> = None;
        if cur.visible && (cur.x as usize) < f.cols && (cur.y as usize) < f.rows {
            let (cx, cy) = (cur.x as f32 * cw, cur.y as f32 * chh);
            match (focused, cur.style) {
                (true, 1) => {
                    self.rect(cx, cy, cw, chh, cursor_col);
                    cursor_cell = Some((cur.x as usize, cur.y as usize));
                }
                (true, 0) => self.rect(cx, cy, 2.0, chh, cursor_col),
                (true, 2) => self.rect(cx, cy + chh - 2.0, cw, 2.0, cursor_col),
                _ => {
                    for (x, y, w, h) in [(cx, cy, cw, 1.0), (cx, cy + chh - 1.0, cw, 1.0), (cx, cy, 1.0, chh), (cx + cw - 1.0, cy, 1.0, chh)] {
                        self.rect(x, y, w, h, cursor_col);
                    }
                }
            }
        }
        // Glyphs and decorations.
        for y in 0..f.rows {
            for x in 0..f.cols {
                let c = f.cells[y * f.cols + x];
                let (mut fg, _) = colors(&c);
                if cursor_cell == Some((x, y)) {
                    fg = def_bg;
                }
                let (ox, oy) = (x as f32 * cw, y as f32 * chh);
                if c.ch > ' ' && c.flags & F_INVISIBLE == 0 {
                    if let Some(e) = self.entry(c.ch, c.flags & F_BOLD != 0) {
                        self.insts.push(Inst {
                            pos: [ox + e.x as f32, oy + e.y as f32],
                            size: [e.w as f32, e.h as f32],
                            uv: e.uv,
                            col: [fg[0], fg[1], fg[2], 255],
                        });
                    }
                }
                let w = if c.flags & F_WIDE != 0 { cw * 2.0 } else { cw };
                if c.flags & F_UNDERLINE != 0 {
                    self.rect(ox, oy + m.baseline as f32 + 2.0, w, 1.0, fg);
                }
                if c.flags & F_STRIKE != 0 {
                    self.rect(ox, oy + m.baseline as f32 * 0.6, w, 1.0, fg);
                }
            }
        }
        self.frame = f;
    }

    unsafe fn draw(&mut self, w: i32, h: i32) {
        let bg = self.frame.bg;
        gl::Viewport(0, 0, w, h);
        gl::ClearColor(bg[0] as f32 / 255.0, bg[1] as f32 / 255.0, bg[2] as f32 / 255.0, 1.0);
        gl::Clear(gl::COLOR_BUFFER_BIT);
        if self.insts.is_empty() {
            return;
        }
        gl::Enable(gl::BLEND);
        gl::BlendFunc(gl::SRC_ALPHA, gl::ONE_MINUS_SRC_ALPHA);
        gl::UseProgram(self.prog);
        gl::Uniform2f(self.view_loc, w as f32, h as f32);
        gl::ActiveTexture(gl::TEXTURE0);
        gl::BindTexture(gl::TEXTURE_2D, self.tex);
        gl::BindVertexArray(self.vao);
        gl::BindBuffer(gl::ARRAY_BUFFER, self.inst);
        let bytes = self.insts.len() * std::mem::size_of::<Inst>();
        gl::BufferData(gl::ARRAY_BUFFER, bytes as isize, self.insts.as_ptr() as _, gl::STREAM_DRAW);
        gl::DrawArraysInstanced(gl::TRIANGLE_STRIP, 0, 4, self.insts.len() as i32);
    }
}

// ---- keyboard ----

fn char_key(c: char) -> Option<(GhosttyKey, char)> {
    let lower = c.to_ascii_lowercase();
    if lower.is_ascii_lowercase() {
        return Some((GHOSTTY_KEY_A + (lower as u32 - 'a' as u32), lower));
    }
    let shifted = "!@#$%^&*()";
    if let Some(i) = shifted.find(c) {
        let d = (i + 1) % 10;
        return Some((GHOSTTY_KEY_DIGIT_0 + d as u32, char::from(b'0' + d as u8)));
    }
    if c.is_ascii_digit() {
        return Some((GHOSTTY_KEY_DIGIT_0 + (c as u32 - '0' as u32), c));
    }
    let (k, u) = match c {
        '-' | '_' => (GHOSTTY_KEY_MINUS, '-'),
        '=' | '+' => (GHOSTTY_KEY_EQUAL, '='),
        '[' | '{' => (GHOSTTY_KEY_BRACKET_LEFT, '['),
        ']' | '}' => (GHOSTTY_KEY_BRACKET_RIGHT, ']'),
        '\\' | '|' => (GHOSTTY_KEY_BACKSLASH, '\\'),
        ';' | ':' => (GHOSTTY_KEY_SEMICOLON, ';'),
        '\'' | '"' => (GHOSTTY_KEY_QUOTE, '\''),
        ',' | '<' => (GHOSTTY_KEY_COMMA, ','),
        '.' | '>' => (GHOSTTY_KEY_PERIOD, '.'),
        '/' | '?' => (GHOSTTY_KEY_SLASH, '/'),
        '`' | '~' => (GHOSTTY_KEY_BACKQUOTE, '`'),
        ' ' => (GHOSTTY_KEY_SPACE, ' '),
        _ => return None,
    };
    Some((k, u))
}

fn named_key(k: gdk::Key) -> Option<GhosttyKey> {
    use gdk::Key as K;
    Some(match k {
        K::Return | K::KP_Enter => GHOSTTY_KEY_ENTER,
        K::BackSpace => GHOSTTY_KEY_BACKSPACE,
        K::Tab | K::ISO_Left_Tab => GHOSTTY_KEY_TAB,
        K::Escape => GHOSTTY_KEY_ESCAPE,
        K::Up => GHOSTTY_KEY_ARROW_UP,
        K::Down => GHOSTTY_KEY_ARROW_DOWN,
        K::Left => GHOSTTY_KEY_ARROW_LEFT,
        K::Right => GHOSTTY_KEY_ARROW_RIGHT,
        K::Home => GHOSTTY_KEY_HOME,
        K::End => GHOSTTY_KEY_END,
        K::Page_Up => GHOSTTY_KEY_PAGE_UP,
        K::Page_Down => GHOSTTY_KEY_PAGE_DOWN,
        K::Insert => GHOSTTY_KEY_INSERT,
        K::Delete => GHOSTTY_KEY_DELETE,
        K::F1 => GHOSTTY_KEY_F1,
        K::F2 => GHOSTTY_KEY_F1 + 1,
        K::F3 => GHOSTTY_KEY_F1 + 2,
        K::F4 => GHOSTTY_KEY_F1 + 3,
        K::F5 => GHOSTTY_KEY_F1 + 4,
        K::F6 => GHOSTTY_KEY_F1 + 5,
        K::F7 => GHOSTTY_KEY_F1 + 6,
        K::F8 => GHOSTTY_KEY_F1 + 7,
        K::F9 => GHOSTTY_KEY_F1 + 8,
        K::F10 => GHOSTTY_KEY_F1 + 9,
        K::F11 => GHOSTTY_KEY_F1 + 10,
        K::F12 => GHOSTTY_KEY_F1 + 11,
        _ => return None,
    })
}

struct KeyEnc {
    enc: GhosttyKeyEncoder,
    ev: GhosttyKeyEvent,
}

impl KeyEnc {
    fn new() -> Self {
        unsafe {
            let (mut enc, mut ev) = (std::ptr::null_mut(), std::ptr::null_mut());
            ghostty_key_encoder_new(std::ptr::null(), &mut enc);
            ghostty_key_event_new(std::ptr::null(), &mut ev);
            Self { enc, ev }
        }
    }

    fn encode(&mut self, term: &Term, keyval: gdk::Key, state: gdk::ModifierType) -> Option<Vec<u8>> {
        use gdk::ModifierType as M;
        let ch = keyval.to_unicode().filter(|c| !c.is_control() || *c == ' ');
        let (key, unshifted) = if let Some(k) = named_key(keyval) {
            (k, None)
        } else if let Some((k, u)) = ch.and_then(char_key) {
            (k, Some(u))
        } else if ch.is_some() {
            (GHOSTTY_KEY_UNIDENTIFIED, None)
        } else {
            return None; // bare modifier etc.
        };
        let mut mods: GhosttyMods = 0;
        if state.contains(M::SHIFT_MASK) { mods |= GHOSTTY_MODS_SHIFT as GhosttyMods; }
        if state.contains(M::CONTROL_MASK) { mods |= GHOSTTY_MODS_CTRL as GhosttyMods; }
        if state.contains(M::ALT_MASK) { mods |= GHOSTTY_MODS_ALT as GhosttyMods; }
        if state.contains(M::SUPER_MASK) { mods |= GHOSTTY_MODS_SUPER as GhosttyMods; }
        // Shift is "consumed" when it only selected the shifted glyph.
        let consumed = if ch.is_some() && unshifted.is_some() && mods & GHOSTTY_MODS_SHIFT as GhosttyMods != 0 {
            GHOSTTY_MODS_SHIFT as GhosttyMods
        } else {
            0
        };
        let text = ch.map(|c| c.to_string()).unwrap_or_default();
        let mut buf = [0u8; 128];
        let mut n = 0usize;
        unsafe {
            ghostty_key_event_set_action(self.ev, GHOSTTY_KEY_ACTION_PRESS);
            ghostty_key_event_set_key(self.ev, key);
            ghostty_key_event_set_mods(self.ev, mods);
            ghostty_key_event_set_consumed_mods(self.ev, consumed);
            ghostty_key_event_set_unshifted_codepoint(self.ev, unshifted.map(|c| c as u32).unwrap_or(0));
            ghostty_key_event_set_utf8(self.ev, GhosttyString { ptr: text.as_ptr(), len: text.len() });
            ghostty_key_encoder_set_from_terminal(self.enc, term.raw());
            let r = ghostty_key_encoder_encode(self.enc, self.ev, buf.as_mut_ptr(), buf.len(), &mut n);
            (r == GHOSTTY_SUCCESS && n > 0).then(|| buf[..n].to_vec())
        }
    }
}

// ---- app ----

fn main() -> glib::ExitCode {
    let app = gtk::Application::builder().application_id("dev.picode.s3terminal").build();
    app.connect_activate(build_ui);
    app.run_with_args::<&str>(&[])
}

fn build_ui(app: &gtk::Application) {
    let (tx, rx) = channel::<Vec<u8>>();
    let tx_box = Box::into_raw(Box::new(tx.clone())) as *mut std::ffi::c_void;
    let pal = palette::palette256();
    let term = Term::new(80, 24, palette::BG, palette::FG, &pal, Some((write_pty, tx_box)));
    let shared = Arc::new(Shared {
        term: Mutex::new(term),
        dirty: AtomicBool::new(true),
        stats: Stats::default(),
        t0: Instant::now(),
        begin_ns: AtomicU64::new(0),
    });

    // PTY + shell.
    let pty = native_pty_system()
        .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
        .expect("openpty");
    let shell = std::env::var("S3_SHELL").unwrap_or_else(|_| "bash".into());
    let mut cmd = CommandBuilder::new(&shell);
    if shell == "bash" {
        cmd.args(["--noprofile", "--norc"]);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("PS1", "\\w $ ");
    if let Ok(d) = std::env::var("S3_CWD") {
        cmd.cwd(d);
    }
    let child = std::cell::RefCell::new(pty.slave.spawn_command(cmd).expect("spawn"));
    let mut reader = pty.master.try_clone_reader().unwrap();
    let mut writer = pty.master.take_writer().unwrap();
    let master = Arc::new(Mutex::new(pty.master));

    std::thread::spawn(move || {
        while let Ok(b) = rx.recv() {
            if writer.write_all(&b).is_err() || writer.flush().is_err() {
                break;
            }
        }
    });

    let sh = shared.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 256 * 1024];
        let mut tail: Vec<u8> = Vec::new();
        let mut started = false;
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            // Bench markers: the test command prints BEGIN_2 before and END_4 after the payload.
            let chunk = &buf[..n];
            let mut look = std::mem::take(&mut tail);
            look.extend_from_slice(&chunk[..n.min(4096)]);
            if !started && find(&look, b"BEGIN_2") {
                started = true;
                sh.stats.bytes.store(0, Ordering::Relaxed);
                sh.stats.frames_at_begin.store(sh.stats.frames.load(Ordering::Relaxed), Ordering::Relaxed);
                sh.begin_ns.store(sh.t0.elapsed().as_nanos() as u64, Ordering::Relaxed);
                eprintln!("BENCH begin t={:.3}", sh.t0.elapsed().as_secs_f64());
            }
            if started {
                sh.stats.bytes.fetch_add(n as u64, Ordering::Relaxed);
            }
            let ended = started && find(&look, b"END_4");
            sh.term.lock().unwrap().write(chunk);
            sh.dirty.store(true, Ordering::Release);
            if ended {
                let t = sh.t0.elapsed().as_secs_f64();
                let b = sh.stats.bytes.load(Ordering::Relaxed);
                let dt = t - sh.begin_ns.load(Ordering::Relaxed) as f64 / 1e9;
                eprintln!("BENCH parsed_end t={:.3} bytes={} dt={:.3}s {:.1} MB/s frames_during={}", t, b, dt, b as f64 / 1e6 / dt,
                    sh.stats.frames.load(Ordering::Relaxed) - sh.stats.frames_at_begin.load(Ordering::Relaxed));
                sh.stats.end_seen.store(true, Ordering::Release);
                started = false;
            }
            tail = chunk[n.saturating_sub(16)..].to_vec();
        }
        eprintln!("pty reader exit");
    });

    // UI.
    let window = gtk::ApplicationWindow::builder().application(app).title("s3-terminal").default_width(1100).default_height(700).build();
    let area = gtk::GLArea::new();
    area.set_required_version(3, 3);
    area.set_has_depth_buffer(false);
    area.set_auto_render(false);
    area.set_focusable(true);
    area.set_can_focus(true);
    window.set_child(Some(&area));

    let gfx: Rc<RefCell<Option<Gfx>>> = Rc::new(RefCell::new(None));
    let size = Rc::new(RefCell::new((1i32, 1i32)));

    {
        let gfx = gfx.clone();
        area.connect_realize(move |a| {
            a.make_current();
            if a.error().is_some() {
                eprintln!("GL error: {:?}", a.error());
                return;
            }
            let lib = unsafe { libloading::os::unix::Library::new("libEGL.so.1").unwrap() };
            let gpa: unsafe extern "C" fn(*const std::ffi::c_char) -> *const std::ffi::c_void =
                unsafe { *lib.get(b"eglGetProcAddress\0").unwrap() };
            gl::load_with(|n| {
                let c = std::ffi::CString::new(n).unwrap();
                unsafe { gpa(c.as_ptr()) }
            });
            std::mem::forget(lib);
            let v = unsafe { std::ffi::CStr::from_ptr(gl::GetString(gl::VERSION) as _) };
            eprintln!("GL {:?}", v);
            *gfx.borrow_mut() = Some(unsafe { Gfx::new(a.scale_factor()) });
        });
    }
    {
        let (gfx, shared, master, size) = (gfx.clone(), shared.clone(), master.clone(), size.clone());
        area.connect_resize(move |_, w, h| {
            *size.borrow_mut() = (w, h);
            let g = gfx.borrow();
            let Some(g) = g.as_ref() else { return };
            let m = g.fonts.metrics;
            let cols = (w as u32 / m.cell_w).max(2) as u16;
            let rows = (h as u32 / m.cell_h).max(2) as u16;
            shared.term.lock().unwrap().resize(cols, rows, m.cell_w, m.cell_h);
            let _ = master.lock().unwrap().resize(PtySize { rows, cols, pixel_width: w as u16, pixel_height: h as u16 });
            shared.dirty.store(true, Ordering::Release);
            eprintln!("resize {}x{} px -> {}x{} cells (cell {}x{})", w, h, cols, rows, m.cell_w, m.cell_h);
        });
    }
    let focused = Rc::new(RefCell::new(true));
    {
        let (gfx, shared, size, focused) = (gfx.clone(), shared.clone(), size.clone(), focused.clone());
        let win = window.clone();
        area.connect_render(move |_, _| {
            *focused.borrow_mut() = win.is_active();
            let mut g = gfx.borrow_mut();
            let Some(g) = g.as_mut() else { return glib::Propagation::Stop };
            let (w, h) = *size.borrow();
            {
                let mut t = shared.term.lock().unwrap();
                t.snapshot(&mut g.frame);
            }
            if std::env::var_os("S3_DUMP").is_some() {
                let f = &g.frame;
                let mut out = String::new();
                for y in 0..f.rows {
                    let l: String = (0..f.cols).map(|x| f.cells[y * f.cols + x].ch).collect();
                    out.push_str(l.trim_end());
                    out.push('\n');
                }
                let _ = std::fs::write("/tmp/s3work/dump.txt", out);
            }
            g.build(*focused.borrow());
            unsafe { g.draw(w, h) };
            shared.stats.frames.fetch_add(1, Ordering::Relaxed);
            if shared.stats.end_seen.load(Ordering::Acquire) && !shared.stats.end_reported.swap(true, Ordering::Relaxed) {
                let t = shared.t0.elapsed().as_secs_f64();
                eprintln!("BENCH first_frame_after_end t={:.3} total_frames={}", t, shared.stats.frames.load(Ordering::Relaxed));
            }
            glib::Propagation::Stop
        });
    }
    {
        let shared = shared.clone();
        area.add_tick_callback(move |a, _| {
            if shared.dirty.swap(false, Ordering::AcqRel) {
                a.queue_render();
            }
            glib::ControlFlow::Continue
        });
    }

    // Keyboard.
    {
        let keys = Rc::new(RefCell::new(KeyEnc::new()));
        let (shared, tx) = (shared.clone(), tx.clone());
        let kc = gtk::EventControllerKey::new();
        let area2 = area.clone();
        kc.connect_key_pressed(move |_, keyval, _code, state| {
            use gdk::ModifierType as M;
            if state.contains(M::CONTROL_MASK | M::SHIFT_MASK) && matches!(keyval, gdk::Key::C | gdk::Key::c) {
                return glib::Propagation::Stop; // copy happens on mouse release
            }
            if state.contains(M::CONTROL_MASK | M::SHIFT_MASK) && matches!(keyval, gdk::Key::V | gdk::Key::v) {
                let tx = tx.clone();
                area2.clipboard().read_text_async(None::<&gtk::gio::Cancellable>, move |r| {
                    if let Ok(Some(t)) = r {
                        let _ = tx.send(t.as_bytes().to_vec());
                    }
                });
                return glib::Propagation::Stop;
            }
            if state.contains(M::CONTROL_MASK | M::SHIFT_MASK) && matches!(keyval, gdk::Key::X | gdk::Key::x) {
                // Test hook: headless sway has no pointer, so select programmatically.
                let mut t = shared.term.lock().unwrap();
                t.select((8, 5), (30, 9), state.contains(M::ALT_MASK));
                let txt = t.selection_text((8, 5), (30, 9), false);
                eprintln!("selection text: {:?}", txt);
                shared.dirty.store(true, Ordering::Release);
                return glib::Propagation::Stop;
            }
            if state.contains(M::SHIFT_MASK) && matches!(keyval, gdk::Key::Page_Up | gdk::Key::Page_Down) {
                let mut t = shared.term.lock().unwrap();
                let d = t.rows as isize - 1;
                t.scroll_delta(if keyval == gdk::Key::Page_Up { -d } else { d });
                shared.dirty.store(true, Ordering::Release);
                return glib::Propagation::Stop;
            }
            let bytes = {
                let mut t = shared.term.lock().unwrap();
                let b = keys.borrow_mut().encode(&t, keyval, state);
                if b.is_some() {
                    t.scroll_bottom();
                    t.clear_selection();
                    shared.dirty.store(true, Ordering::Release);
                }
                b
            };
            if std::env::var_os("S3_KEYLOG").is_some() {
                eprintln!("key {:?} state {:?} -> {:?}", keyval, state, bytes);
            }
            if let Some(b) = bytes {
                let _ = tx.send(b);
            }
            glib::Propagation::Stop
        });
        area.add_controller(kc);
    }
    // Wheel scrolls the viewport.
    {
        let shared = shared.clone();
        let sc = gtk::EventControllerScroll::new(gtk::EventControllerScrollFlags::VERTICAL);
        sc.connect_scroll(move |_, _, dy| {
            shared.term.lock().unwrap().scroll_delta((dy * 3.0) as isize);
            shared.dirty.store(true, Ordering::Release);
            glib::Propagation::Stop
        });
        area.add_controller(sc);
    }
    // Mouse selection.
    {
        let anchor: Rc<RefCell<(u16, u32)>> = Rc::new(RefCell::new((0, 0)));
        let cur: Rc<RefCell<(u16, u32)>> = Rc::new(RefCell::new((0, 0)));
        let g = gtk::GestureDrag::new();
        g.set_button(1);
        let cell_at = {
            let gfx = gfx.clone();
            let shared = shared.clone();
            move |area: &gtk::GLArea, x: f64, y: f64| -> (u16, u32) {
                let s = area.scale_factor() as f64;
                let m = gfx.borrow().as_ref().map(|g| g.fonts.metrics);
                let Some(m) = m else { return (0, 0) };
                let t = shared.term.lock().unwrap();
                let c = ((x * s) as u32 / m.cell_w).min(t.cols as u32 - 1) as u16;
                let r = ((y * s).max(0.0) as u32 / m.cell_h).min(t.rows as u32 - 1);
                (c, r)
            }
        };
        let cell_at = Rc::new(cell_at);
        {
            let (anchor, cur, shared, cell_at, area) = (anchor.clone(), cur.clone(), shared.clone(), cell_at.clone(), area.clone());
            g.connect_drag_begin(move |_, x, y| {
                area.grab_focus();
                let c = cell_at(&area, x, y);
                *anchor.borrow_mut() = c;
                *cur.borrow_mut() = c;
                shared.term.lock().unwrap().clear_selection();
                shared.dirty.store(true, Ordering::Release);
            });
        }
        {
            let (anchor, cur, shared, cell_at, area) = (anchor.clone(), cur.clone(), shared.clone(), cell_at.clone(), area.clone());
            g.connect_drag_update(move |g, ox, oy| {
                let (sx, sy) = g.start_point().unwrap_or((0.0, 0.0));
                let c = cell_at(&area, sx + ox, sy + oy);
                *cur.borrow_mut() = c;
                let rect = g.current_event_state().contains(gdk::ModifierType::ALT_MASK);
                shared.term.lock().unwrap().select(*anchor.borrow(), c, rect);
                shared.dirty.store(true, Ordering::Release);
            });
        }
        {
            let (anchor, cur, shared, area) = (anchor.clone(), cur.clone(), shared.clone(), area.clone());
            g.connect_drag_end(move |g, ox, oy| {
                if ox.abs() + oy.abs() < 2.0 {
                    return;
                }
                let rect = g.current_event_state().contains(gdk::ModifierType::ALT_MASK);
                let text = shared.term.lock().unwrap().selection_text(*anchor.borrow(), *cur.borrow(), rect);
                if let Some(t) = text {
                    area.clipboard().set_text(&t);
                    eprintln!("copied {} bytes", t.len());
                }
            });
        }
        area.add_controller(g);
        let click = gtk::GestureClick::new();
        {
            let (shared, cell_at, area) = (shared.clone(), cell_at.clone(), area.clone());
            click.connect_pressed(move |_, n, x, y| {
                if n == 2 {
                    let c = cell_at(&area, x, y);
                    shared.term.lock().unwrap().select_word(c.0, c.1);
                    shared.dirty.store(true, Ordering::Release);
                }
            });
        }
        area.add_controller(click);
    }
    {
        let focused = focused.clone();
        let fc = gtk::EventControllerFocus::new();
        let f2 = focused.clone();
        fc.connect_enter(move |_| *focused.borrow_mut() = true);
        fc.connect_leave(move |_| *f2.borrow_mut() = false);
        area.add_controller(fc);
    }

    window.connect_close_request(move |_| {
        let _ = child.borrow_mut().kill();
        glib::Propagation::Proceed
    });
    window.present();
    area.grab_focus();
}
