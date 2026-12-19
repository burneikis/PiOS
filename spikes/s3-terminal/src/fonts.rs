//! CPU glyph rasterization with fontdue and a fallback chain.
use fontdue::{Font, FontSettings};
use std::collections::HashMap;

const REGULAR: &[&str] = &[
    "~/.local/share/fonts/JetBrainsMonoNLNerdFontMono-Regular.ttf",
    "/usr/share/fonts/noto/NotoSansMono-Regular.ttf",
    "/usr/share/fonts/noto/NotoSansSymbols-Regular.ttf",
    "/usr/share/fonts/liberation/LiberationMono-Regular.ttf",
];
const BOLD: &[&str] = &[
    "~/.local/share/fonts/JetBrainsMonoNLNerdFontMono-Bold.ttf",
    "/usr/share/fonts/noto/NotoSansMono-Bold.ttf",
    "/usr/share/fonts/noto/NotoSansSymbols-Bold.ttf",
    "/usr/share/fonts/liberation/LiberationMono-Bold.ttf",
];

#[derive(Clone, Copy, Debug)]
pub struct Metrics {
    pub cell_w: u32,
    pub cell_h: u32,
    /// Baseline distance from the top of the cell.
    pub baseline: i32,
}

pub struct Glyph {
    pub w: u32,
    pub h: u32,
    /// Offset from the cell origin (top-left) to the bitmap's top-left.
    pub x: i32,
    pub y: i32,
    pub pixels: Vec<u8>,
}

pub struct Fonts {
    regular: Vec<Font>,
    bold: Vec<Font>,
    pub px: f32,
    pub metrics: Metrics,
    cache: HashMap<(char, bool), Option<usize>>,
}

fn load(paths: &[&str]) -> Vec<Font> {
    let home = std::env::var("HOME").unwrap_or_default();
    paths
        .iter()
        .filter_map(|p| std::fs::read(p.replace('~', &home)).ok())
        .filter_map(|b| Font::from_bytes(b, FontSettings::default()).ok())
        .collect()
}

impl Fonts {
    pub fn new(px: f32) -> Self {
        let regular = load(REGULAR);
        let bold = load(BOLD);
        assert!(!regular.is_empty(), "no monospace font found");
        let lm = regular[0].horizontal_line_metrics(px).unwrap();
        let adv = regular[0].metrics('M', px).advance_width;
        let cell_h = (lm.ascent - lm.descent + lm.line_gap).ceil() as u32;
        let baseline = (lm.ascent + lm.line_gap / 2.0).round() as i32;
        let metrics = Metrics { cell_w: adv.round() as u32, cell_h, baseline };
        Self { regular, bold, px, metrics, cache: HashMap::new() }
    }

    pub fn rasterize(&mut self, ch: char, bold: bool) -> Option<Glyph> {
        let chain = if bold && !self.bold.is_empty() { &self.bold } else { &self.regular };
        let idx = *self.cache.entry((ch, bold)).or_insert_with(|| {
            chain.iter().position(|f| f.lookup_glyph_index(ch) != 0)
        });
        let font = &chain[idx?];
        let (m, pixels) = font.rasterize(ch, self.px);
        if m.width == 0 || m.height == 0 {
            return None;
        }
        Some(Glyph {
            w: m.width as u32,
            h: m.height as u32,
            x: m.xmin,
            y: self.metrics.baseline - (m.ymin + m.height as i32),
            pixels,
        })
    }
}
