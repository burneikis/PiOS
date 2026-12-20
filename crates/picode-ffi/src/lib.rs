//! UniFFI layer over picode-core. Flat records and enums only: Swift draws and
//! maps key events; every decision (keymap, sorting, blocks, terminal cells)
//! stays in picode-core.

mod client;
mod config;
mod keys;
mod term;

uniffi::setup_scaffolding!();
