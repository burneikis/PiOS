//! Everything below the screen for picode clients. See docs/picode/core-api.md.

pub mod client;
pub mod config;
pub mod editor;
pub mod inbox;
pub mod keymap;
pub mod numbers;
pub mod paths;
pub mod settings;
pub mod theme;
#[cfg(feature = "terminal")]
pub mod terminal;
