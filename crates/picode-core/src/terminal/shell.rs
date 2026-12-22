//! Tells when a shell with vi keys is in its normal mode, from the cursor shape
//! such shells set (DECSCUSR): a bar to insert, anything else in normal mode.
//! The same block shape is set as a command starts, so what was typed counts too.

use super::TermKey;

#[derive(Clone, Copy, Debug, Default)]
enum Scan {
    #[default]
    Text,
    Escape,
    Params(u16),
    Space(u16),
}

#[derive(Debug)]
pub(super) struct ShellMode {
    scan: Scan,
    is_bar: bool,
    /// The line went off to run, so a block cursor is the command's.
    submitted: bool,
    is_normal: bool,
    escape_was_last: bool,
}

impl Default for ShellMode {
    fn default() -> Self {
        // Until a bar shows up this may not be a vi shell at all.
        ShellMode { scan: Scan::Text, is_bar: false, submitted: true, is_normal: false, escape_was_last: false }
    }
}

impl ShellMode {
    pub fn output(&mut self, data: &[u8]) {
        for &b in data {
            self.scan = match (self.scan, b) {
                (_, 0x1b) => Scan::Escape,
                (Scan::Escape, b'[') => Scan::Params(0),
                (Scan::Params(n), b'0'..=b'9') => Scan::Params(n.saturating_mul(10).saturating_add((b - b'0') as u16)),
                (Scan::Params(n), b' ') => Scan::Space(n),
                (Scan::Space(n), b'q') => {
                    self.shape(matches!(n, 5 | 6));
                    Scan::Text
                }
                _ => Scan::Text,
            };
        }
    }

    fn shape(&mut self, is_bar: bool) {
        self.is_bar = is_bar;
        if is_bar {
            self.submitted = false;
        }
        self.is_normal = !is_bar && !self.submitted;
    }

    pub fn key(&mut self, key: &TermKey) {
        self.escape_was_last = *key == TermKey::new("Escape");
        if key.name == "Enter" || (key.ctrl && matches!(key.name.as_str(), "j" | "m" | "o")) {
            self.submitted = true;
            self.is_normal = false;
        }
    }

    /// The output so far was a replay, without the keys that went with it.
    pub fn replayed(&mut self) {
        self.submitted = !self.is_bar;
        self.is_normal = false;
    }

    pub fn is_normal(&self) -> bool {
        self.is_normal
    }

    /// Escape has nothing left to end there: no visual mode, no half-typed command.
    pub fn is_idle(&self) -> bool {
        self.is_normal && self.escape_was_last
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BAR: &[u8] = b"\x1b[6 q";
    const BLOCK: &[u8] = b"\x1b[2 q";

    fn prompt() -> ShellMode {
        let mut s = ShellMode::default();
        s.output(BAR);
        s
    }

    fn press(s: &mut ShellMode, name: &str) {
        s.key(&TermKey::new(name));
    }

    #[test]
    fn escape_is_the_shells_until_it_is_in_normal_mode() {
        let mut s = prompt();
        assert!(!s.is_idle());
        press(&mut s, "Escape");
        assert!(!s.is_idle(), "the shell hasn't answered yet");
        s.output(BLOCK);
        assert!(s.is_idle());
        // Visual mode or a pending operator: that Escape is the shell's again.
        press(&mut s, "v");
        assert!(s.is_normal() && !s.is_idle());
        press(&mut s, "Escape");
        assert!(s.is_idle());
        press(&mut s, "i");
        s.output(BAR);
        assert!(!s.is_normal());
    }

    #[test]
    fn a_running_command_keeps_every_escape() {
        let mut s = prompt();
        press(&mut s, "Enter");
        s.output(b"\r\n");
        s.output(BLOCK);
        press(&mut s, "Escape");
        assert!(!s.is_idle());
        // Run from normal mode.
        s.output(BAR);
        press(&mut s, "Escape");
        s.output(BLOCK);
        press(&mut s, "Enter");
        s.output(BLOCK);
        press(&mut s, "Escape");
        assert!(!s.is_idle());
    }

    #[test]
    fn an_empty_line_starts_over() {
        let mut s = prompt();
        press(&mut s, "Enter");
        s.output(&[BLOCK, b"\r\n", BAR].concat());
        press(&mut s, "Escape");
        s.output(BLOCK);
        assert!(s.is_idle());
    }

    #[test]
    fn a_shell_without_vi_keys_or_a_replay_never_gives_escape_up() {
        let mut plain = ShellMode::default();
        plain.output(BLOCK);
        press(&mut plain, "Escape");
        assert!(!plain.is_idle());
        let mut s = ShellMode::default();
        s.output(&[BAR, b"$ pi\r\n", BLOCK].concat());
        s.replayed();
        press(&mut s, "Escape");
        assert!(!s.is_idle());
    }

    #[test]
    fn a_sequence_may_arrive_in_pieces() {
        let mut s = prompt();
        press(&mut s, "Escape");
        for b in BLOCK {
            s.output(&[*b]);
        }
        assert!(s.is_idle());
    }
}
