//! What the settings screen offers, for any client to draw. `config.toml` stays
//! the only place a setting is kept.

use crate::config::{Config, MidRun};
use crate::paths::Paths;
use crate::theme::ThemeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Setting {
    Theme,
    VimMode,
    EditorVimMode,
    EnterWhileRunning,
}

struct Choice {
    value: toml_edit::Value,
    label: String,
}

fn choice(value: impl Into<toml_edit::Value>, label: impl Into<String>) -> Choice {
    Choice { value: value.into(), label: label.into() }
}

impl Setting {
    pub const ALL: [Setting; 4] = [Setting::Theme, Setting::VimMode, Setting::EditorVimMode, Setting::EnterWhileRunning];

    pub fn title(self) -> &'static str {
        match self {
            Setting::Theme => "Theme",
            Setting::VimMode => "Vim keys in the app",
            Setting::EditorVimMode => "Vim keys in the editor",
            Setting::EnterWhileRunning => "Enter while the agent runs",
        }
    }

    pub fn about(self) -> &'static str {
        match self {
            Setting::Theme => "Your own go in ~/.picode/themes",
            Setting::VimMode => "Normal and Visual modes in the prompt",
            Setting::EditorVimMode => "Normal and Visual modes in the file editor",
            Setting::EnterWhileRunning => "Alt-Enter does the other",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Setting::Theme => "theme",
            Setting::VimMode => "vim_mode",
            Setting::EditorVimMode => "editor_vim_mode",
            Setting::EnterWhileRunning => "enter_while_running",
        }
    }

    /// Every choice, and which one is in effect.
    fn choices(self, config: &Config, themes: &ThemeSet) -> (Vec<Choice>, usize) {
        match self {
            Setting::Theme => {
                let ids = themes.ids();
                let shown = themes.resolve(&config.theme).id;
                let at = ids.iter().position(|id| *id == shown).unwrap_or(0);
                (ids.iter().map(|id| choice(id.as_str(), themes.resolve(id).name)).collect(), at)
            }
            Setting::VimMode => (vec![choice(true, "On"), choice(false, "Off")], usize::from(!config.vim_mode)),
            Setting::EditorVimMode => (vec![choice(true, "On"), choice(false, "Off")], usize::from(!config.editor_vim())),
            Setting::EnterWhileRunning => {
                let at = usize::from(config.enter_while_running == MidRun::FollowUp);
                (vec![choice("steer", "Steers it"), choice("follow-up", "Waits for the end")], at)
            }
        }
    }

    /// The choice in effect, in words.
    pub fn current(self, config: &Config, themes: &ThemeSet) -> String {
        let (mut choices, at) = self.choices(config, themes);
        choices.swap_remove(at).label
    }

    /// Writes the next or previous choice to `config.toml`, round the end.
    pub fn step(self, config: &Config, themes: &ThemeSet, forward: bool, paths: &Paths) -> Result<(), String> {
        let (mut choices, at) = self.choices(config, themes);
        let to = (at + if forward { 1 } else { choices.len() - 1 }) % choices.len();
        Config::store(paths, self.key(), choices.swap_remove(to).value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stepping_goes_through_every_choice_and_back_to_the_first() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        let themes = ThemeSet::builtin();
        for setting in Setting::ALL {
            for forward in [true, false] {
                let first = setting.current(&Config::load(&paths), &themes);
                let mut seen = vec![];
                loop {
                    setting.step(&Config::load(&paths), &themes, forward, &paths).unwrap();
                    let (config, problem) = Config::load_checked(&paths);
                    assert_eq!(problem, None);
                    let now = setting.current(&config, &themes);
                    assert!(!seen.contains(&now), "{setting:?} {now} twice");
                    seen.push(now.clone());
                    if now == first {
                        break;
                    }
                }
                assert!(seen.len() > 1, "{setting:?}");
            }
        }
    }
}
