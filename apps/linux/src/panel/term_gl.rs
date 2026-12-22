//! GL renderer for a terminal Grid: one instanced draw of quads (cell
//! backgrounds, cursor, glyphs from an R8 atlas, underline/strike).
use std::collections::HashMap;

use picode_core::terminal::{CursorStyle, Grid, Rgb, TerminalPalette};

use super::term_font::Fonts;

const ATLAS: i32 = 2048;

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
    full: bool,
}

pub struct Renderer {
    prog: u32,
    vao: u32,
    inst: u32,
    tex: u32,
    view_loc: i32,
    up_loc: i32,
    pub fonts: Fonts,
    atlas: Atlas,
    insts: Vec<Inst>,
    white: [f32; 4],
}

const VS: &str = r#"layout(location=0) in vec2 corner;
layout(location=1) in vec2 ipos;
layout(location=2) in vec2 isize;
layout(location=3) in vec4 iuv;
layout(location=4) in vec4 icol;
uniform vec2 view;
uniform float up;
out vec2 uv;
out vec4 col;
void main() {
    vec2 p = ipos + corner * isize - vec2(0.0, up);
    gl_Position = vec4(p.x / view.x * 2.0 - 1.0, 1.0 - p.y / view.y * 2.0, 0.0, 1.0);
    uv = mix(iuv.xy, iuv.zw, corner);
    col = icol;
}"#;
const FS: &str = r#"in vec2 uv;
in vec4 col;
uniform sampler2D atlas;
out vec4 o;
void main() {
    float a = texture(atlas, uv).r;
    o = vec4(col.rgb, col.a * a);
}"#;

/// Loads GL entry points through EGL, once per process (GTK itself uses EGL).
pub fn load_gl() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| unsafe {
        let Ok(lib) = libloading::os::unix::Library::new("libEGL.so.1") else { return };
        let Ok(gpa) = lib.get::<unsafe extern "C" fn(*const std::ffi::c_char) -> *const std::ffi::c_void>(b"eglGetProcAddress\0") else { return };
        let gpa = *gpa;
        gl::load_with(|n| {
            let c = std::ffi::CString::new(n).unwrap();
            gpa(c.as_ptr())
        });
        std::mem::forget(lib);
    });
}

/// GTK hands out desktop GL or GLES depending on the driver; the shader bodies suit both.
unsafe fn shader_header() -> &'static str {
    let v = gl::GetString(gl::VERSION);
    let es = !v.is_null() && std::ffi::CStr::from_ptr(v as *const _).to_bytes().starts_with(b"OpenGL ES");
    if es {
        "#version 300 es\nprecision highp float;\n"
    } else {
        "#version 330 core\n"
    }
}

unsafe fn compile(kind: u32, body: &str) -> u32 {
    let src = format!("{}{body}", shader_header());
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
        log::error!("terminal shader: {}", String::from_utf8_lossy(&buf[..n as usize]));
    }
    s
}

fn rgb(c: Rgb) -> [u8; 3] {
    [c.r, c.g, c.b]
}

fn mix(a: [u8; 3], b: [u8; 3], t: f32) -> [u8; 3] {
    let m = |x: u8, y: u8| (x as f32 * (1.0 - t) + y as f32 * t).round() as u8;
    [m(a[0], b[0]), m(a[1], b[1]), m(a[2], b[2])]
}

impl Renderer {
    /// Needs a current GL context with `load_gl` done.
    pub unsafe fn new(font_px: f32) -> Self {
        let prog = gl::CreateProgram();
        gl::AttachShader(prog, compile(gl::VERTEX_SHADER, VS));
        gl::AttachShader(prog, compile(gl::FRAGMENT_SHADER, FS));
        gl::LinkProgram(prog);
        let view_loc = gl::GetUniformLocation(prog, b"view\0".as_ptr() as _);
        let up_loc = gl::GetUniformLocation(prog, b"up\0".as_ptr() as _);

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
        // A solid 2x2 block in the corner colours every rect.
        let white = [255u8; 4];
        gl::TexSubImage2D(gl::TEXTURE_2D, 0, 0, 0, 2, 2, gl::RED, gl::UNSIGNED_BYTE, white.as_ptr() as _);
        let c = 1.0 / ATLAS as f32;
        Renderer {
            prog,
            vao,
            inst,
            tex,
            view_loc,
            up_loc,
            fonts: Fonts::new(font_px),
            atlas: Atlas { map: HashMap::new(), cx: 2, cy: 0, row_h: 2, full: false },
            insts: Vec::new(),
            white: [c, c, c, c],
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
                a.full = true; // the atlas restarts on the next frame
                return None;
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
        if !self.atlas.full {
            self.atlas.map.insert((ch, bold), e);
        }
        e
    }

    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, c: [u8; 3]) {
        let uv = self.white;
        self.insts.push(Inst { pos: [x, y], size: [w, h], uv, col: [c[0], c[1], c[2], 255] });
    }

    /// Colours of one cell after the UI overlays (selection, search, vi cursor).
    fn colors(c: &picode_core::terminal::Cell, pal: &TerminalPalette) -> ([u8; 3], [u8; 3]) {
        let (mut fg, mut bg) = (rgb(c.fg), rgb(c.bg));
        if c.faint {
            fg = mix(fg, bg, 0.5);
        }
        if c.selected {
            bg = rgb(pal.selection);
        }
        if c.search_match {
            bg = rgb(pal.ansi[3]);
            fg = rgb(pal.bg);
        }
        if c.vi_cursor {
            bg = rgb(pal.cursor);
            fg = rgb(pal.bg);
        }
        (fg, bg)
    }

    fn build(&mut self, g: &Grid, pal: &TerminalPalette, focused: bool, show_cursor: bool) {
        if self.atlas.full {
            self.atlas.map.clear();
            self.atlas.cx = 2;
            self.atlas.cy = 0;
            self.atlas.row_h = 2;
            self.atlas.full = false;
        }
        let m = self.fonts.metrics;
        let (cw, ch) = (m.cell_w as f32, m.cell_h as f32);
        self.insts.clear();
        unsafe {
            gl::ActiveTexture(gl::TEXTURE0);
            gl::BindTexture(gl::TEXTURE_2D, self.tex);
            gl::PixelStorei(gl::UNPACK_ALIGNMENT, 1);
        }
        let (cols, rows) = (g.cols as usize, g.rows as usize);
        let def_bg = rgb(pal.bg);
        for y in 0..rows {
            let mut x = 0;
            while x < cols {
                let bg = Self::colors(&g.cells[y * cols + x], pal).1;
                if bg == def_bg {
                    x += 1;
                    continue;
                }
                let mut run = 1;
                while x + run < cols && Self::colors(&g.cells[y * cols + x + run], pal).1 == bg {
                    run += 1;
                }
                self.rect(x as f32 * cw, y as f32 * ch, run as f32 * cw, ch, bg);
                x += run;
            }
        }
        let cur_col = rgb(pal.cursor);
        let mut cursor_cell = None;
        if let Some(cur) = g.cursor.filter(|c| c.visible && show_cursor) {
            let (cx, cy) = (cur.col as f32 * cw, cur.row as f32 * ch);
            let style = if focused { cur.style } else { CursorStyle::BlockHollow };
            match style {
                CursorStyle::Block => {
                    self.rect(cx, cy, cw, ch, cur_col);
                    cursor_cell = Some((cur.col as usize, cur.row as usize));
                }
                CursorStyle::Bar => self.rect(cx, cy, 2.0, ch, cur_col),
                CursorStyle::Underline => self.rect(cx, cy + ch - 2.0, cw, 2.0, cur_col),
                CursorStyle::BlockHollow => {
                    for (x, y, w, h) in [(cx, cy, cw, 1.0), (cx, cy + ch - 1.0, cw, 1.0), (cx, cy, 1.0, ch), (cx + cw - 1.0, cy, 1.0, ch)] {
                        self.rect(x, y, w, h, cur_col);
                    }
                }
            }
        }
        for y in 0..rows {
            for x in 0..cols {
                let c = &g.cells[y * cols + x];
                if c.width == 0 {
                    continue;
                }
                let (mut fg, _) = Self::colors(c, pal);
                if cursor_cell == Some((x, y)) {
                    fg = def_bg;
                }
                let (ox, oy) = (x as f32 * cw, y as f32 * ch);
                if let Some(chr) = c.text.chars().next().filter(|c| *c > ' ') {
                    if let Some(e) = self.entry(chr, c.bold) {
                        self.insts.push(Inst {
                            pos: [ox + e.x as f32, oy + e.y as f32],
                            size: [e.w as f32, e.h as f32],
                            uv: e.uv,
                            col: [fg[0], fg[1], fg[2], 255],
                        });
                    }
                }
                let w = if c.width == 2 { cw * 2.0 } else { cw };
                if c.underline {
                    self.rect(ox, oy + m.baseline as f32 + 2.0, w, 1.0, fg);
                }
                if c.strike {
                    self.rect(ox, oy + m.baseline as f32 * 0.6, w, 1.0, fg);
                }
            }
        }
    }

    /// Draws `grid`, moved up by `up` pixels, into the bound framebuffer of `w` x `h`
    /// device pixels. Only `rows` rows of it show: the grid has one more while between two.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn draw(&mut self, grid: &Grid, pal: &TerminalPalette, focused: bool, show_cursor: bool, w: i32, h: i32, rows: u16, up: i32) {
        self.build(grid, pal, focused, show_cursor);
        let bg = pal.bg;
        gl::Viewport(0, 0, w, h);
        gl::ClearColor(bg.r as f32 / 255.0, bg.g as f32 / 255.0, bg.b as f32 / 255.0, 1.0);
        gl::Clear(gl::COLOR_BUFFER_BIT);
        if self.insts.is_empty() {
            return;
        }
        gl::Enable(gl::BLEND);
        gl::BlendFunc(gl::SRC_ALPHA, gl::ONE_MINUS_SRC_ALPHA);
        gl::UseProgram(self.prog);
        gl::Uniform2f(self.view_loc, w as f32, h as f32);
        gl::Uniform1f(self.up_loc, up as f32);
        let shown = rows as i32 * self.fonts.metrics.cell_h as i32;
        gl::Enable(gl::SCISSOR_TEST);
        gl::Scissor(0, h - shown, w, shown);
        gl::ActiveTexture(gl::TEXTURE0);
        gl::BindTexture(gl::TEXTURE_2D, self.tex);
        gl::BindVertexArray(self.vao);
        gl::BindBuffer(gl::ARRAY_BUFFER, self.inst);
        let bytes = self.insts.len() * std::mem::size_of::<Inst>();
        gl::BufferData(gl::ARRAY_BUFFER, bytes as isize, self.insts.as_ptr() as _, gl::STREAM_DRAW);
        gl::DrawArraysInstanced(gl::TRIANGLE_STRIP, 0, 4, self.insts.len() as i32);
        gl::Disable(gl::SCISSOR_TEST);
    }
}
