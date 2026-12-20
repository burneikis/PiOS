//! Monospace font stack for the terminal renderer: fontdue rasterising with a
//! fallback chain found through fontconfig.
use std::collections::HashMap;
use std::process::Command;

use fontdue::{Font, FontSettings};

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

const PRIMARY: &[&str] = &["JetBrainsMonoNL Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "JetBrains Mono", "monospace"];
const FALLBACK: &[&str] = &["Symbols Nerd Font Mono", "Noto Sans Mono", "DejaVu Sans Mono", "Noto Sans Symbols", "Noto Sans Symbols 2", "Noto Sans CJK JP"];

/// Font file for a fontconfig pattern, or None when fontconfig only offers a
/// substitute with another family name than asked (so a missing JetBrains
/// Mono does not silently turn into three copies of the default).
fn fc_file(family: &str, bold: bool, strict: bool) -> Option<String> {
    let pat = format!("{family}:spacing=mono{}", if bold { ":weight=bold" } else { "" });
    let out = Command::new("fc-match").args(["-f", "%{family}|%{file}", &pat]).output().ok()?;
    let s = String::from_utf8(out.stdout).ok()?;
    let (fam, file) = s.split_once('|')?;
    if strict && family != "monospace" && !fam.to_lowercase().contains(&family.to_lowercase().replace(" mono", "")) {
        return None;
    }
    Some(file.to_string()).filter(|f| !f.is_empty())
}

fn load(bold: bool) -> Vec<Font> {
    let mut files: Vec<String> = Vec::new();
    for fam in PRIMARY.iter().chain(FALLBACK) {
        if let Some(p) = fc_file(fam, bold, true) {
            if !files.contains(&p) {
                files.push(p);
            }
        }
    }
    if files.is_empty() {
        for p in ["/usr/share/fonts/TTF/DejaVuSansMono.ttf", "/usr/share/fonts/noto/NotoSansMono-Regular.ttf", "/usr/share/fonts/liberation/LiberationMono-Regular.ttf"] {
            files.push(p.to_string());
        }
    }
    files
        .iter()
        .filter_map(|p| std::fs::read(p).ok())
        .filter_map(|b| Font::from_bytes(b, FontSettings::default()).ok())
        .collect()
}

impl Fonts {
    pub fn new(px: f32) -> Self {
        let regular = load(false);
        let mut bold = load(true);
        if bold.is_empty() {
            bold = load(false);
        }
        let metrics = match regular.first().and_then(|f| f.horizontal_line_metrics(px).map(|lm| (f, lm))) {
            Some((f, lm)) => {
                let adv = f.metrics('M', px).advance_width;
                Metrics {
                    cell_w: (adv.round() as u32).max(1),
                    cell_h: ((lm.ascent - lm.descent + lm.line_gap).ceil() as u32).max(1),
                    baseline: (lm.ascent + lm.line_gap / 2.0).round() as i32,
                }
            }
            None => Metrics { cell_w: (px * 0.6) as u32, cell_h: (px * 1.3) as u32, baseline: px as i32 },
        };
        Self { regular, bold, px, metrics, cache: HashMap::new() }
    }

    pub fn rasterize(&mut self, ch: char, bold: bool) -> Option<Glyph> {
        let chain = if bold && !self.bold.is_empty() { &self.bold } else { &self.regular };
        let idx = *self
            .cache
            .entry((ch, bold))
            .or_insert_with(|| chain.iter().position(|f| f.lookup_glyph_index(ch) != 0));
        let font = chain.get(idx?)?;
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
