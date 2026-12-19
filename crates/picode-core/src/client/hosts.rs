//! The hosts a client knows: this machine, always, plus paired remote ones
//! from `hosts.toml`.

use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq)]
pub struct HostConfig {
    pub id: String,
    pub name: String,
    /// Login group in the host list, e.g. "Personal" or "Work".
    pub group: String,
    pub kind: HostKind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum HostKind {
    /// The daemon on this machine, over its unix socket. No pairing.
    Local { socket: PathBuf },
    /// A daemon reached directly over Tailscale: `ws://host:port/ws` + device token.
    Direct { url: String, token: String },
    /// Reachable only through the relay; native clients show it as unsupported in M1.
    Relay { url: String },
}

#[derive(Clone, Debug, Default)]
pub struct HostList {
    pub hosts: Vec<HostConfig>,
    pub warnings: Vec<String>,
}
