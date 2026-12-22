//! Slash commands. pi reports only the ones it runs from a prompt (extensions,
//! prompt templates, skills); the rest belong to its terminal UI, and those
//! picode has an equal for are run here.

use picode_core::client::{ModelChoice, SlashCommand};

use crate::ui::complete::Choice;
use crate::ui::picker::fuzzy;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Native {
    Compact,
    Copy,
    Export,
    Hotkeys,
    Model,
    Name,
    New,
    Quit,
    Reload,
    Resume,
    Settings,
    Thinking,
}

struct Entry {
    command: Native,
    name: &'static str,
    description: &'static str,
    needs_argument: bool,
}

const fn entry(command: Native, name: &'static str, description: &'static str, needs_argument: bool) -> Entry {
    Entry { command, name, description, needs_argument }
}

const NATIVE: &[Entry] = &[
    entry(Native::Compact, "compact", "Summarise the history to free up context", false),
    entry(Native::Copy, "copy", "Copy the last answer", false),
    entry(Native::Export, "export", "Export the session as HTML", false),
    entry(Native::Hotkeys, "hotkeys", "Show every key", false),
    entry(Native::Model, "model", "Switch model", true),
    entry(Native::Name, "name", "Rename this session", true),
    entry(Native::New, "new", "Start a new session", false),
    entry(Native::Quit, "quit", "Close picode; sessions keep running", false),
    entry(Native::Reload, "reload", "Reload extensions, skills, prompts and context files", false),
    entry(Native::Resume, "resume", "Pick another session in the inbox", false),
    entry(Native::Settings, "settings", "Theme, vim keys and other settings", false),
    entry(Native::Thinking, "thinking", "Set the thinking level", true),
];

/// pi's other terminal commands. As a prompt they would only puzzle the model.
const TUI_ONLY: &[&str] = &[
    "tree", "scoped-models", "import", "share", "bug", "session", "changelog", "fork", "clone", "trust",
    "login", "logout",
];

#[derive(Debug, PartialEq)]
pub enum Line<'a> {
    Native(Native, &'a str),
    TuiOnly(&'a str),
    /// For pi: prose, or a command of its own.
    Prompt,
}

pub fn parse(text: &str) -> Line<'_> {
    let text = text.trim();
    let Some(line) = text.strip_prefix('/') else { return Line::Prompt };
    let (name, argument) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
    if let Some(e) = NATIVE.iter().find(|e| e.name == name) {
        return Line::Native(e.command, argument.trim());
    }
    if TUI_ONLY.contains(&name) { Line::TuiOnly(name) } else { Line::Prompt }
}

/// Best match first, an exact name before all.
fn ranked<T>(query: &str, items: impl Iterator<Item = (String, T)>) -> Vec<T> {
    let mut found: Vec<(bool, i32, T)> =
        items.filter_map(|(name, item)| fuzzy(query, &name).map(|score| (name == query, score, item))).collect();
    found.sort_by_key(|(exact, score, _)| std::cmp::Reverse((*exact, *score)));
    found.into_iter().map(|(_, _, item)| item).collect()
}

pub fn command_choices(query: &str, from_pi: &[SlashCommand]) -> Vec<Choice> {
    let native = NATIVE.iter().map(|e| (e.name, e.description.to_string(), !e.needs_argument));
    let pi = from_pi.iter().map(|c| {
        let detail = if c.description.is_empty() { c.source.clone() } else { c.description.clone() };
        (c.name.as_str(), detail, true)
    });
    ranked(
        query,
        native.chain(pi).map(|(name, detail, sends)| {
            let choice = Choice { label: format!("/{name}"), detail, insert: format!("/{name} "), back: 0, sends };
            (name.to_string(), choice)
        }),
    )
}

pub fn model_choices(query: &str, models: &[ModelChoice]) -> Vec<Choice> {
    ranked(
        query,
        models.iter().map(|m| {
            let label = model_label(m);
            (label.clone(), Choice { insert: label.clone(), label, detail: m.name.clone(), back: 0, sends: true })
        }),
    )
}

pub fn level_choices(query: &str, levels: &[String]) -> Vec<Choice> {
    ranked(
        query,
        levels.iter().map(|l| {
            (l.clone(), Choice { label: l.clone(), detail: String::new(), insert: l.clone(), back: 0, sends: true })
        }),
    )
}

pub fn model_label(m: &ModelChoice) -> String {
    format!("{}/{}", m.provider, m.id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_go_to_picode_to_nowhere_or_to_pi() {
        assert_eq!(parse("/compact keep the API notes "), Line::Native(Native::Compact, "keep the API notes"));
        assert_eq!(parse("/tree"), Line::TuiOnly("tree"));
        for prompt in ["/skill:search ropes", "/home/me/x is broken", "compact this", "/"] {
            assert_eq!(parse(prompt), Line::Prompt, "{prompt}");
        }
    }

    #[test]
    fn choices_mix_both_kinds_and_put_an_exact_name_first() {
        let pi = [SlashCommand {
            name: "newsletter".into(),
            description: String::new(),
            source: "prompt".into(),
            project_only: false,
        }];
        let choices = command_choices("new", &pi);
        assert_eq!(choices[0].label, "/new");
        assert!(choices.iter().any(|c| c.label == "/newsletter" && c.detail == "prompt"));
        assert!(!command_choices("name", &pi)[0].sends, "a name has to be typed first");
    }

    #[test]
    fn models_match_loosely() {
        let model = |id: &str| ModelChoice { provider: "anthropic".into(), id: id.into(), name: id.into() };
        let models = [model("claude-opus-5-6"), model("claude-sonnet-5-6")];
        assert_eq!(model_choices("sonn", &models)[0].insert, "anthropic/claude-sonnet-5-6");
    }
}
