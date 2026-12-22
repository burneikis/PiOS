//! Themes: flat token maps, built-ins plus user files with inheritance.

use crate::paths::Paths;
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    pub const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    /// `#rgb` or `#rrggbb`, case-insensitive.
    pub fn from_hex(s: &str) -> Option<Self> {
        let h = s.trim().strip_prefix('#')?;
        if !h.is_ascii() {
            return None;
        }
        let p = |i: usize, n: usize| u8::from_str_radix(&h[i..i + n], 16).ok();
        match h.len() {
            3 => Some(Self::new(p(0, 1)? * 17, p(1, 1)? * 17, p(2, 1)? * 17)),
            6 => Some(Self::new(p(0, 2)?, p(2, 2)?, p(4, 2)?)),
            _ => None,
        }
    }

    /// `#RRGGBB`.
    pub fn hex(&self) -> String {
        format!("#{:02X}{:02X}{:02X}", self.r, self.g, self.b)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalPalette {
    pub ansi: [Rgb; 16],
    pub fg: Rgb,
    pub bg: Rgb,
    pub cursor: Rgb,
    pub selection: Rgb,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Theme {
    pub id: String,
    pub name: String,
    /// The interface tokens (everything in [`UI_TOKENS`]).
    pub colors: BTreeMap<String, Rgb>,
    pub terminal: TerminalPalette,
}

pub const UI_TOKENS: &[&str] = &[
    "bg", "term-bg", "panel", "side", "surface", "raised", "line", "line2", "text", "code", "text2",
    "muted", "gutter", "accent", "needs", "ok", "danger", "sel", "visual", "cursorline",
    "accent-soft", "needs-soft", "needs-line", "add-bg", "del-bg", "kw", "type", "num", "comment", "reply", "aside",
];

const TERM_TOKENS: &[&str] = &["term-fg", "term-cursor", "term-sel"];

fn ansi_token(i: usize) -> String {
    format!("ansi{i}")
}

fn all_tokens() -> Vec<String> {
    UI_TOKENS
        .iter()
        .map(|s| s.to_string())
        .chain((0..16).map(ansi_token))
        .chain(TERM_TOKENS.iter().map(|s| s.to_string()))
        .collect()
}

impl Theme {
    pub fn color(&self, token: &str) -> Option<Rgb> {
        self.colors.get(token).copied()
    }

    /// Every token as `@define-color name #rrggbb;`, dashes turned into underscores.
    pub fn gtk_css(&self) -> String {
        let mut out = String::new();
        let mut put = |name: &str, c: Rgb| {
            let _ = writeln!(out, "@define-color {} {};", name.replace('-', "_"), c.hex());
        };
        for (k, v) in &self.colors {
            put(k, *v);
        }
        for (i, c) in self.terminal.ansi.iter().enumerate() {
            put(&ansi_token(i), *c);
        }
        put("term-fg", self.terminal.fg);
        put("term-cursor", self.terminal.cursor);
        put("term-sel", self.terminal.selection);
        out
    }
}

#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum ThemeError {
    #[error("{file}: {msg}")]
    Parse { file: String, msg: String },
    #[error("theme {id}: unknown parent {parent}")]
    UnknownParent { id: String, parent: String },
    #[error("theme {id}: inheritance cycle")]
    Cycle { id: String },
    #[error("theme {id}: missing token {token}")]
    Missing { id: String, token: String },
}

#[derive(Clone, Debug)]
struct Raw {
    id: String,
    name: String,
    inherits: Option<String>,
    tokens: BTreeMap<String, Rgb>,
}

fn parse_raw(text: &str, stem: &str, file: &str) -> Result<Raw, ThemeError> {
    let err = |msg: String| ThemeError::Parse { file: file.to_string(), msg };
    let table: toml::Table = text.parse().map_err(|e: toml::de::Error| err(e.to_string()))?;
    let mut raw = Raw { id: stem.to_string(), name: String::new(), inherits: None, tokens: BTreeMap::new() };
    let known = all_tokens();
    for (k, v) in table {
        let s = v.as_str().ok_or_else(|| err(format!("`{k}` must be a string")))?;
        match k.as_str() {
            "id" => raw.id = s.to_string(),
            "name" => raw.name = s.to_string(),
            "inherits" => raw.inherits = Some(s.to_string()),
            _ if known.contains(&k) => {
                let c = Rgb::from_hex(s).ok_or_else(|| err(format!("`{k}`: bad colour {s:?}")))?;
                raw.tokens.insert(k, c);
            }
            _ => log::warn!("{file}: ignoring unknown token `{k}`"),
        }
    }
    if raw.name.is_empty() {
        raw.name = raw.id.clone();
    }
    Ok(raw)
}

const BUILTINS: &[(&str, &str)] = &[
    ("minimal", include_str!("../themes/minimal.toml")),
    ("nord", include_str!("../themes/nord.toml")),
    ("tokyo-storm", include_str!("../themes/tokyo-storm.toml")),
];

pub const DEFAULT_THEME: &str = "minimal";

#[derive(Debug)]
pub struct ThemeSet {
    themes: BTreeMap<String, Theme>,
    order: Vec<String>,
    pub errors: Vec<ThemeError>,
}

impl ThemeSet {
    /// Built-ins only.
    pub fn builtin() -> Self {
        Self::from_raws(Vec::new(), Vec::new())
    }

    /// Built-ins plus `themes/*.toml`; a bad file is reported in `errors` and skipped.
    pub fn load(paths: &Paths) -> Self {
        Self::load_dir(&paths.themes())
    }

    fn load_dir(dir: &Path) -> Self {
        let mut raws = Vec::new();
        let mut errors = Vec::new();
        let mut files: Vec<_> = std::fs::read_dir(dir)
            .map(|rd| rd.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        files.sort();
        for p in files.into_iter().filter(|p| p.extension().is_some_and(|e| e == "toml")) {
            let file = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            match std::fs::read_to_string(&p)
                .map_err(|e| ThemeError::Parse { file: file.clone(), msg: e.to_string() })
                .and_then(|t| parse_raw(&t, &stem, &file))
            {
                Ok(r) => raws.push(r),
                Err(e) => errors.push(e),
            }
        }
        Self::from_raws(raws, errors)
    }

    fn from_raws(user: Vec<Raw>, mut errors: Vec<ThemeError>) -> Self {
        let mut raws: BTreeMap<String, Raw> = BTreeMap::new();
        let mut order = Vec::new();
        for (id, text) in BUILTINS {
            let r = parse_raw(text, id, id).expect("built-in theme parses");
            order.push(r.id.clone());
            raws.insert(r.id.clone(), r);
        }
        for r in user {
            if !raws.contains_key(&r.id) {
                order.push(r.id.clone());
            }
            raws.insert(r.id.clone(), r);
        }
        let mut themes = BTreeMap::new();
        let mut keep = Vec::new();
        for id in &order {
            match flatten(id, &raws) {
                Ok(t) => {
                    themes.insert(id.clone(), t);
                    keep.push(id.clone());
                }
                Err(e) => errors.push(e),
            }
        }
        Self { themes, order: keep, errors }
    }

    /// Ids in display order: built-ins first, then user themes by file name.
    pub fn ids(&self) -> &[String] {
        &self.order
    }

    pub fn get(&self, id: &str) -> Option<&Theme> {
        self.themes.get(id)
    }

    /// Unknown id falls back to `minimal`.
    pub fn resolve(&self, id: &str) -> Theme {
        self.themes
            .get(id)
            .or_else(|| self.themes.get(DEFAULT_THEME))
            .cloned()
            .expect("minimal is built in")
    }
}

fn flatten(id: &str, raws: &BTreeMap<String, Raw>) -> Result<Theme, ThemeError> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = id.to_string();
    loop {
        if !seen.insert(cur.clone()) {
            return Err(ThemeError::Cycle { id: id.to_string() });
        }
        let r = &raws[&cur];
        chain.push(r);
        match &r.inherits {
            None => break,
            Some(p) => {
                if !raws.contains_key(p) {
                    return Err(ThemeError::UnknownParent { id: id.to_string(), parent: p.clone() });
                }
                cur = p.clone();
            }
        }
    }
    let mut tokens: BTreeMap<&str, Rgb> = BTreeMap::new();
    for r in chain.iter().rev() {
        for (k, v) in &r.tokens {
            tokens.insert(k, *v);
        }
    }
    let get = |t: &str| {
        tokens
            .get(t)
            .copied()
            .ok_or_else(|| ThemeError::Missing { id: id.to_string(), token: t.to_string() })
    };
    let mut colors = BTreeMap::new();
    for t in UI_TOKENS {
        colors.insert(t.to_string(), get(t)?);
    }
    let mut ansi = [Rgb::new(0, 0, 0); 16];
    for (i, slot) in ansi.iter_mut().enumerate() {
        *slot = get(&ansi_token(i))?;
    }
    let terminal = TerminalPalette {
        ansi,
        fg: get("term-fg")?,
        bg: get("term-bg")?,
        cursor: get("term-cursor")?,
        selection: get("term-sel")?,
    };
    Ok(Theme { id: id.to_string(), name: chain[0].name.clone(), colors, terminal })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, text: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(name), text).unwrap();
    }

    #[test]
    fn rgb_roundtrip() {
        assert_eq!(Rgb::from_hex("#fff"), Some(Rgb::new(255, 255, 255)));
        assert_eq!(Rgb::from_hex("#88c0d0").unwrap().hex(), "#88C0D0");
        assert_eq!(Rgb::from_hex("88c0d0"), None);
        assert_eq!(Rgb::from_hex("#12345"), None);
        assert_eq!(Rgb::from_hex("#gg0000"), None);
    }

    #[test]
    fn builtins_have_every_token() {
        let set = ThemeSet::builtin();
        assert!(set.errors.is_empty(), "{:?}", set.errors);
        assert_eq!(set.ids(), ["minimal", "nord", "tokyo-storm"]);
        for id in set.ids() {
            let t = set.get(id).unwrap();
            for tok in UI_TOKENS {
                assert!(t.color(tok).is_some(), "{id} lacks {tok}");
            }
            assert_eq!(t.terminal.bg, t.color("term-bg").unwrap());
        }
        let nord = set.resolve("nord");
        assert_eq!(nord.color("accent").unwrap().hex(), "#88C0D0");
        assert_eq!(nord.terminal.ansi[14].hex(), "#8FBCBB");
        let tokyo = set.resolve("tokyo-storm");
        assert_eq!(tokyo.terminal.ansi[9].hex(), "#FF899D");
        assert_eq!(tokyo.terminal.selection.hex(), "#2E3C64");
        assert_eq!(set.resolve("minimal").terminal.ansi[8].hex(), "#5A5A5A");
    }

    #[test]
    fn unknown_id_falls_back_to_minimal() {
        assert_eq!(ThemeSet::builtin().resolve("nope").id, "minimal");
    }

    #[test]
    fn user_theme_inherits() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        write(&paths.themes(), "mine.toml", "inherits = \"nord\"\nname = \"Mine\"\naccent = \"#ff0000\"\n");
        let set = ThemeSet::load(&paths);
        assert!(set.errors.is_empty(), "{:?}", set.errors);
        let mine = set.resolve("mine");
        let nord = set.resolve("nord");
        assert_eq!(mine.name, "Mine");
        assert_eq!(mine.color("accent").unwrap().hex(), "#FF0000");
        for (k, v) in &nord.colors {
            if k != "accent" {
                assert_eq!(mine.colors[k], *v, "{k}");
            }
        }
        assert_eq!(mine.terminal, nord.terminal);
    }

    #[test]
    fn chains_resolve() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        write(&paths.themes(), "a.toml", "inherits = \"b\"\nkw = \"#010101\"\n");
        write(&paths.themes(), "b.toml", "inherits = \"minimal\"\nnum = \"#020202\"\n");
        let set = ThemeSet::load(&paths);
        let a = set.resolve("a");
        assert_eq!(a.color("kw").unwrap().hex(), "#010101");
        assert_eq!(a.color("num").unwrap().hex(), "#020202");
    }

    #[test]
    fn cycles_and_unknown_parents_error_without_hiding_others() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        write(&paths.themes(), "x.toml", "inherits = \"y\"\n");
        write(&paths.themes(), "y.toml", "inherits = \"x\"\n");
        write(&paths.themes(), "orphan.toml", "inherits = \"ghost\"\n");
        write(&paths.themes(), "broken.toml", "accent = \n");
        write(&paths.themes(), "badcolor.toml", "inherits = \"nord\"\naccent = \"red\"\n");
        write(&paths.themes(), "good.toml", "inherits = \"nord\"\nkw = \"#123456\"\n");
        let set = ThemeSet::load(&paths);
        assert!(set.errors.iter().any(|e| matches!(e, ThemeError::Cycle { .. })));
        assert!(set.errors.iter().any(|e| matches!(e, ThemeError::UnknownParent { parent, .. } if parent == "ghost")));
        assert_eq!(set.errors.len(), 5, "{:?}", set.errors);
        assert!(set.get("x").is_none() && set.get("orphan").is_none());
        assert_eq!(set.resolve("good").color("kw").unwrap().hex(), "#123456");
        assert!(set.get("nord").is_some());
    }

    #[test]
    fn missing_token_without_parent_is_an_error() {
        let d = tempfile::tempdir().unwrap();
        let paths = Paths::at(d.path());
        write(&paths.themes(), "thin.toml", "accent = \"#ffffff\"\n");
        let set = ThemeSet::load(&paths);
        assert!(set.errors.iter().any(|e| matches!(e, ThemeError::Missing { .. })));
    }

    #[test]
    fn css_has_every_token() {
        let css = ThemeSet::builtin().resolve("nord").gtk_css();
        for t in all_tokens() {
            let line = format!("@define-color {} ", t.replace('-', "_"));
            assert!(css.contains(&line), "{t}");
        }
        assert!(css.contains("@define-color accent_soft #3B4252;"));
        assert!(css.contains("@define-color term_bg #2E3440;"));
    }
}
