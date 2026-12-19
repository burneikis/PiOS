//! Wire types shared with the daemon. `generated.rs` comes from the same
//! JSON Schema the TypeScript side emits; never edit it by hand.

mod generated;
pub use generated::*;

/// A frame a client sends.
pub type ClientFrame = WireClient;
/// A frame the daemon sends.
pub type ServerFrame = WireServer;

/// Bumped by the daemon on any breaking envelope change.
pub const WIRE_VERSION: f64 = 2.0;
