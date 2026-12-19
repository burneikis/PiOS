//! Talking to one daemon: transports, the outbox, and the models clients draw
//! (inbox rows, session transcripts as blocks). One `Client` per host.
//!
//! Every method is non-blocking and safe from any thread: work goes to the
//! client's own runtime thread, and results come back through the
//! `ClientListener`, called on that thread. GTK hops to its main loop, Swift
//! to the main queue.

pub mod blocks;
pub mod daemon;
pub mod hosts;
pub mod outbox;
pub mod transport;

use std::sync::Arc;

use crate::inbox::InboxModel;
use crate::paths::Paths;
pub use blocks::{Block, BlockKind, SessionChange, ToolStatus};
pub use hosts::{HostConfig, HostKind, HostList};
use picode_protocol::{PanelLayout, SessionMode};

/// Where a host's connection is. A client keeps retrying while not connected.
#[derive(Clone, Debug, PartialEq)]
pub enum ConnectionState {
    Connecting,
    Connected,
    /// Could not reach it; retrying with backoff.
    Offline { error: String },
    /// Never tried: e.g. a relay-only host, which native clients can't reach yet.
    Unsupported { reason: String },
}

/// A pending pi extension dialog (`ask_user` is a `select` or `input`).
#[derive(Clone, Debug, PartialEq)]
pub struct UiRequest {
    pub session_id: String,
    pub request_id: String,
    /// `select`, `confirm`, `input` or `editor`.
    pub method: String,
    pub title: String,
    pub message: Option<String>,
    pub options: Vec<String>,
    pub placeholder: Option<String>,
    pub prefill: Option<String>,
    /// True when the harness's `ask_user` raised it (the session's status says so).
    pub is_ask: bool,
    /// An `ask_user` with `multi`: several options may be picked.
    pub multi: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum UiResponse {
    Value(String),
    Confirmed(bool),
    Cancelled,
}

/// What `session_state` says about a session right now.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    /// `running` while the agent works (prompts then queue as follow-ups).
    pub running: bool,
    pub model: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct CreateSession {
    pub cwd: String,
    pub branch: Option<String>,
    pub worktree: bool,
    pub mode: SessionMode,
    pub prompt: String,
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ClientEvent {
    Connection(ConnectionState),
    /// The daemon introduced itself (also after every reconnect).
    Welcome { host_name: String, platform: String, local: bool, pi_version: String },
    /// Rows changed; read them with `Client::inbox()`.
    Inbox,
    /// A session's transcript or info changed.
    Session { session_id: String, change: SessionChange },
    SessionInfo(SessionInfo),
    UiRequest(UiRequest),
    UiClosed { session_id: String, request_id: String },
    PanelLayout { session_id: String, layout: PanelLayout },
    SessionCreated { session_id: String, cwd: String },
    /// Terminal output bytes, in order. `reset` means clear the screen first.
    TerminalOutput { terminal_id: String, data: Vec<u8>, reset: bool },
    TerminalExit { terminal_id: String, code: i32 },
    /// The outbox gained or lost entries (for "N unsent" indicators).
    Outbox { pending: usize },
    /// A command failed on the daemon.
    Error { command_id: Option<String>, message: String },
}

pub trait ClientListener: Send + Sync {
    fn on_event(&self, event: ClientEvent);
}

/// One host's connection and models.
pub struct Client {
    inner: Arc<inner::Inner>,
}

mod inner {
    pub struct Inner;
}

impl Client {
    /// Starts connecting at once and keeps reconnecting until dropped. For a
    /// local host, starts the daemon first if its socket doesn't answer.
    pub fn connect(_host: HostConfig, _paths: &Paths, _listener: Arc<dyn ClientListener>) -> Client {
        unimplemented!()
    }

    pub fn host(&self) -> HostConfig {
        unimplemented!()
    }
    pub fn state(&self) -> ConnectionState {
        unimplemented!()
    }
    /// A copy of the inbox as it is now.
    pub fn inbox(&self) -> InboxModel {
        unimplemented!()
    }

    /// Queues the create in the outbox and returns the new session's id.
    pub fn create_session(&self, _params: CreateSession) -> String {
        unimplemented!()
    }
    /// Subscribes to the session (transcript, dialogs, panel layout) and marks it read.
    pub fn open_session(&self, _session_id: &str) {
        unimplemented!()
    }
    pub fn close_session(&self, _session_id: &str) {
        unimplemented!()
    }
    /// The transcript as blocks, if the session is open.
    pub fn blocks(&self, _session_id: &str) -> Vec<Block> {
        unimplemented!()
    }
    pub fn session_info(&self, _session_id: &str) -> Option<SessionInfo> {
        unimplemented!()
    }
    /// Dialogs waiting in an open session, oldest first.
    pub fn pending_ui(&self, _session_id: &str) -> Vec<UiRequest> {
        unimplemented!()
    }
    /// Through the outbox; queued as a follow-up while the agent runs.
    pub fn prompt(&self, _session_id: &str, _text: &str) {
        unimplemented!()
    }
    pub fn abort(&self, _session_id: &str) {
        unimplemented!()
    }
    pub fn resolve(&self, _session_id: &str) {
        unimplemented!()
    }
    pub fn mark_unread(&self, _session_id: &str) {
        unimplemented!()
    }
    pub fn respond_ui(&self, _session_id: &str, _request_id: &str, _response: UiResponse) {
        unimplemented!()
    }
    pub fn set_panel_layout(&self, _session_id: &str, _layout: PanelLayout) {
        unimplemented!()
    }
    /// What this client is looking at, so a run that settles in front of it is read.
    pub fn set_activity(&self, _focused: bool, _session_ids: Vec<String>) {
        unimplemented!()
    }
    /// An HTTP route on the daemon (git, files). The callback runs on the client thread.
    pub fn http(
        &self,
        _method: &str,
        _path: &str,
        _body: Option<String>,
        _done: Box<dyn FnOnce(Result<HttpResponse, String>) + Send>,
    ) {
        unimplemented!()
    }
    pub fn terminal_open(&self, _terminal_id: &str, _cwd: &str, _cols: u16, _rows: u16) {
        unimplemented!()
    }
    pub fn terminal_input(&self, _terminal_id: &str, _data: &[u8]) {
        unimplemented!()
    }
    pub fn terminal_resize(&self, _terminal_id: &str, _cols: u16, _rows: u16) {
        unimplemented!()
    }
    pub fn terminal_detach(&self, _terminal_id: &str) {
        unimplemented!()
    }
    pub fn outbox_pending(&self) -> usize {
        unimplemented!()
    }
}
