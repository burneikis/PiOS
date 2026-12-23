//! Talking to one daemon: transports, the outbox, and the models clients draw
//! (inbox rows, session transcripts as blocks). One `Client` per host.
//!
//! Every method is non-blocking and safe from any thread: work goes to the
//! client's own runtime thread, and results come back through the
//! `ClientListener`, called on that thread. GTK hops to its main loop, Swift
//! to the main queue.

mod actor;
pub mod blocks;
pub mod daemon;
pub mod hosts;
pub mod outbox;
pub mod pair;
pub mod transport;

use std::ffi::OsString;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::config::MidRun;
use crate::inbox::InboxModel;
use crate::paths::Paths;
pub use blocks::{unix_ms, Block, BlockImage, BlockKind, ImageSource, SessionChange, ToolStatus, ToolTime};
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WaitingFor {
    /// Steering: goes in after the current tool calls.
    NextStep,
    /// A follow-up: goes in when the run is over.
    RunEnd,
    /// Not with the daemon yet.
    Connection,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WaitingPrompt {
    pub text: String,
    pub waiting_for: WaitingFor,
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
    /// `running` while the agent works (prompts then steer or queue).
    pub running: bool,
    pub model: Option<String>,
    /// What the model accepts, lowest first.
    pub thinking_levels: Vec<String>,
    /// It has a process. Asking a sleeping session anything starts one.
    pub awake: bool,
}

/// How full the model's context is.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ContextUsage {
    /// Unknown right after a compaction, until the next reply.
    pub tokens: Option<u64>,
    pub window: Option<u64>,
    pub percent: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

/// One of pi's own slash commands: sent as a prompt, `/name args`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlashCommand {
    /// Without the slash.
    pub name: String,
    pub description: String,
    /// `extension`, `prompt` or `skill`.
    pub source: String,
    /// Only in the project it was listed for.
    pub project_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelChoice {
    pub provider: String,
    pub id: String,
    pub name: String,
}

/// An image sent with a prompt.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PromptImage {
    /// Base64.
    pub data: String,
    pub mime_type: String,
}

fn images_json(images: Vec<PromptImage>) -> Value {
    images.into_iter().map(|i| json!({ "type": "image", "data": i.data, "mimeType": i.mime_type })).collect()
}

fn images_from(images: &Value) -> Vec<PromptImage> {
    let text = |i: &Value, k: &str| i[k].as_str().unwrap_or("").to_string();
    let images = images.as_array().into_iter().flatten();
    images.map(|i| PromptImage { data: text(i, "data"), mime_type: text(i, "mimeType") }).collect()
}

#[derive(Clone, Debug)]
pub struct CreateSession {
    pub cwd: String,
    pub branch: Option<String>,
    pub worktree: bool,
    pub mode: SessionMode,
    pub prompt: String,
    pub images: Vec<PromptImage>,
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
    /// Prompts started or stopped waiting; read them with `Client::waiting_prompts()`.
    Queue { session_id: String },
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

impl UiRequest {
    /// A dialog request from the daemon; `None` for methods that don't block
    /// (notify, setStatus, ...). `is_ask` is what the session's status says.
    pub fn parse(session_id: &str, req: &Value, is_ask: bool) -> Option<UiRequest> {
        let method = req.get("method")?.as_str()?;
        if !matches!(method, "select" | "confirm" | "input" | "editor") {
            return None;
        }
        let text = |k: &str| req.get(k).and_then(Value::as_str).map(str::to_string);
        let mut title = text("title").unwrap_or_default();
        let multi = method == "select" && title.ends_with(MULTI_MARKER);
        if multi {
            title.truncate(title.len() - MULTI_MARKER.len());
        }
        Some(UiRequest {
            session_id: session_id.to_string(),
            request_id: text("id")?,
            method: method.to_string(),
            title,
            message: text("message"),
            options: req
                .get("options")
                .and_then(Value::as_array)
                .map(|o| o.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
            placeholder: text("placeholder"),
            prefill: text("prefill"),
            is_ask,
            multi,
        })
    }
}

/// Appended by the harness to an `ask_user` question that allows several picks.
const MULTI_MARKER: &str = " (pick any)";

/// Knobs for `Client::connect_with`; `connect` uses the defaults.
#[derive(Clone, Debug)]
pub struct ClientOptions {
    /// Start the local daemon when its socket doesn't answer.
    pub autostart: bool,
    /// The daemon to start instead of `$PICODE_DAEMON` / `picode-daemon`.
    pub daemon_command: Option<OsString>,
}

impl Default for ClientOptions {
    fn default() -> Self {
        Self { autostart: true, daemon_command: None }
    }
}

/// One host's connection and models.
pub struct Client {
    shared: Arc<actor::Shared>,
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.shared.tx.send(actor::Cmd::Shutdown);
    }
}

fn state_dir_name(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' }).collect()
}

impl Client {
    /// Starts connecting at once and keeps reconnecting until dropped. For a
    /// local host, starts the daemon first if its socket doesn't answer.
    pub fn connect(host: HostConfig, paths: &Paths, listener: Arc<dyn ClientListener>) -> Client {
        Self::connect_with(host, paths, listener, ClientOptions::default())
    }

    pub fn connect_with(
        host: HostConfig,
        paths: &Paths,
        listener: Arc<dyn ClientListener>,
        options: ClientOptions,
    ) -> Client {
        let outbox_path = paths.client_state().join(state_dir_name(&host.id)).join("outbox.json");
        let (tx, rx) = mpsc::unbounded_channel();
        let initial = match host.kind {
            HostKind::Relay { .. } => ConnectionState::Unsupported { reason: "relay: use the web app for now".into() },
            _ => ConnectionState::Connecting,
        };
        let shared = Arc::new(actor::Shared {
            host,
            state: Mutex::new(actor::State {
                conn: initial,
                inbox: InboxModel::new(),
                sessions: Default::default(),
                outbox: outbox::Outbox::load(outbox_path),
            }),
            tx,
        });
        let actor = actor::Actor::new(shared.clone(), paths.clone(), listener, options);
        let spawned = std::thread::Builder::new().name("picode-client".into()).spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build();
            match rt {
                Ok(rt) => rt.block_on(actor.run(rx)),
                Err(e) => log::error!("client runtime: {e}"),
            }
        });
        if let Err(e) = spawned {
            log::error!("client thread: {e}");
        }
        Client { shared }
    }

    pub fn host(&self) -> HostConfig {
        self.shared.host.clone()
    }
    pub fn state(&self) -> ConnectionState {
        self.shared.lock().conn.clone()
    }
    /// A copy of the inbox as it is now.
    pub fn inbox(&self) -> InboxModel {
        self.shared.lock().inbox.clone()
    }

    /// Lists a session's agents under it in the inbox, or folds them; false if it has none.
    pub fn toggle_agents(&self, session_id: &str) -> bool {
        self.shared.lock().inbox.toggle_agents(session_id)
    }

    fn post(&self, cmd: actor::Cmd) {
        let _ = self.shared.tx.send(cmd);
    }

    /// Writes a frame to the outbox (on disk before this returns) and wakes the sender.
    fn queue(&self, kind: &str, fields: Value) -> String {
        let f = actor::frame(kind, fields);
        let id = f["commandId"].as_str().unwrap_or_default().to_string();
        self.shared.lock().outbox.push(f);
        self.post(actor::Cmd::Flush);
        id
    }

    /// Queues the create in the outbox and returns the new session's id.
    pub fn create_session(&self, params: CreateSession) -> String {
        let session_id = actor::new_id();
        let mut fields = json!({
            "sessionId": session_id,
            "cwd": params.cwd,
            "worktree": params.worktree,
            "mode": serde_json::to_value(params.mode).unwrap_or(Value::Null),
            "prompt": params.prompt,
            "images": images_json(params.images),
            "messageId": actor::new_id(),
        });
        if let Some(b) = params.branch {
            fields["branch"] = Value::String(b);
        }
        if let Some(t) = params.title {
            fields["title"] = Value::String(t);
        }
        self.queue("session_create", fields);
        session_id
    }
    /// Subscribes to the session (transcript, dialogs, panel layout) and marks it read.
    pub fn open_session(&self, session_id: &str) {
        {
            let mut st = self.shared.lock();
            if st.sessions.contains_key(session_id) {
                return;
            }
            st.sessions.insert(session_id.to_string(), Default::default());
        }
        self.post(actor::Cmd::Sync(session_id.to_string()));
    }
    pub fn close_session(&self, session_id: &str) {
        if self.shared.lock().sessions.remove(session_id).is_some() {
            self.post(actor::Cmd::Unsync(session_id.to_string()));
        }
    }
    /// The transcript as blocks, if the session is open.
    pub fn blocks(&self, session_id: &str) -> Vec<Block> {
        self.shared.lock().sessions.get(session_id).map(|d| d.transcript.blocks()).unwrap_or_default()
    }
    pub fn session_info(&self, session_id: &str) -> Option<SessionInfo> {
        self.shared.lock().sessions.get(session_id).and_then(|d| d.info.clone())
    }
    /// Dialogs waiting in an open session, oldest first.
    pub fn pending_ui(&self, session_id: &str) -> Vec<UiRequest> {
        self.shared.lock().sessions.get(session_id).map(|d| d.pending_ui.clone()).unwrap_or_default()
    }
    /// True once an open session has its subscription confirmed and its
    /// transcript loaded (the first page; older ones keep arriving).
    pub fn is_synced(&self, session_id: &str) -> bool {
        self.shared.lock().sessions.get(session_id).is_some_and(|d| d.is_synced())
    }
    /// Through the outbox; `mid_run` only matters while the agent runs.
    pub fn prompt(&self, session_id: &str, text: &str, images: Vec<PromptImage>, mid_run: MidRun) {
        let running = {
            let st = self.shared.lock();
            match st.sessions.get(session_id).and_then(|d| d.info.as_ref()) {
                Some(info) => info.running,
                None => st.inbox.get(session_id).is_some_and(|r| r.state == picode_protocol::InboxState::Running),
            }
        };
        let mut fields = json!({
            "sessionId": session_id,
            "messageId": actor::new_id(),
            "text": text,
            "images": images_json(images),
        });
        if running {
            fields["streamingBehavior"] = json!(match mid_run {
                MidRun::Steer => "steer",
                MidRun::FollowUp => "followUp",
            });
        }
        self.queue("prompt", fields);
    }
    /// Prompts waiting in the outbox for this session, oldest first.
    pub fn unsent_prompts(&self, session_id: &str) -> Vec<String> {
        let st = self.shared.lock();
        st.outbox
            .entries()
            .iter()
            .filter(|e| {
                e.get("type").and_then(Value::as_str) == Some("prompt")
                    && e.get("sessionId").and_then(Value::as_str) == Some(session_id)
            })
            .filter_map(|e| e.get("text").and_then(Value::as_str).map(str::to_string))
            .collect()
    }
    /// Every prompt sent but not started, in the order they will go in.
    /// While connected an unsent one is a moment from arriving, so it isn't listed.
    pub fn waiting_prompts(&self, session_id: &str) -> Vec<WaitingPrompt> {
        let (steering, follow_ups) =
            self.shared.lock().sessions.get(session_id).map(|d| d.queued.clone()).unwrap_or_default();
        let unsent = if self.state() == ConnectionState::Connected { Vec::new() } else { self.unsent_prompts(session_id) };
        let waiting = |texts: Vec<String>, waiting_for| texts.into_iter().map(move |text| WaitingPrompt { text, waiting_for });
        waiting(steering, WaitingFor::NextStep)
            .chain(waiting(follow_ups, WaitingFor::RunEnd))
            .chain(waiting(unsent, WaitingFor::Connection))
            .collect()
    }
    /// Takes back every prompt still waiting, to edit: all of `waiting_prompts`.
    /// Images come back only for unsent ones; pi returns text.
    pub fn recall_prompts(
        &self,
        session_id: &str,
        done: impl FnOnce(Result<Vec<(String, Vec<PromptImage>)>, String>) + Send + 'static,
    ) {
        if self.state() != ConnectionState::Connected {
            let taken = self.shared.lock().outbox.take_prompts(session_id);
            self.post(actor::Cmd::Flush);
            return done(Ok(taken.iter().map(|e| (e["text"].as_str().unwrap_or("").to_string(), images_from(&e["images"]))).collect()));
        }
        self.request("clear_queue", json!({ "sessionId": session_id }), move |r| {
            done(r.map(|v| {
                let texts = [&v["steering"], &v["followUp"]].into_iter().filter_map(Value::as_array).flatten();
                texts.filter_map(Value::as_str).map(|t| (t.to_string(), Vec::new())).collect()
            }))
        });
    }
    pub fn abort(&self, session_id: &str) {
        self.queue("interrupt", json!({ "sessionId": session_id }));
    }
    pub fn resolve(&self, session_id: &str) {
        self.queue("session_resolve", json!({ "sessionId": session_id }));
    }
    pub fn archive(&self, session_id: &str) {
        self.queue("session_archive", json!({ "sessionId": session_id }));
    }
    pub fn mark_unread(&self, session_id: &str) {
        self.queue("session_mark_unread", json!({ "sessionId": session_id }));
    }
    /// Never queued: an answer to a dialog that has since closed is wrong.
    pub fn respond_ui(&self, session_id: &str, request_id: &str, response: UiResponse) {
        let mut fields = json!({ "sessionId": session_id, "requestId": request_id });
        match response {
            UiResponse::Value(v) => fields["value"] = Value::String(v),
            UiResponse::Confirmed(c) => fields["confirmed"] = Value::Bool(c),
            UiResponse::Cancelled => fields["cancelled"] = Value::Bool(true),
        }
        self.post(actor::Cmd::Send(actor::frame("extension_ui_response", fields)));
    }
    pub fn set_panel_layout(&self, session_id: &str, layout: PanelLayout) {
        let layout = serde_json::to_value(&layout).unwrap_or(Value::Null);
        self.queue("panel_set_layout", json!({ "sessionId": session_id, "layout": layout }));
    }
    /// Opens or updates a tab in the session's panel, and answers with its id;
    /// the layout with it in arrives as an event, sooner or later than that.
    /// `item` has the fields of the `panel` frame: `kind`, `path` or `content`, `title`.
    pub fn show_in_panel(&self, session_id: &str, item: Value, done: impl FnOnce(Result<String, String>) + Send + 'static) {
        self.panel_request("show", session_id, item, done);
    }
    pub fn close_panel_tab(&self, session_id: &str, tab_id: &str, done: impl FnOnce(Result<String, String>) + Send + 'static) {
        self.panel_request("close", session_id, json!({ "tabId": tab_id }), done);
    }
    fn panel_request(
        &self,
        action: &str,
        session_id: &str,
        mut fields: Value,
        done: impl FnOnce(Result<String, String>) + Send + 'static,
    ) {
        fields["sessionId"] = session_id.into();
        fields["action"] = action.into();
        self.request("panel", fields, move |r| done(r.map(|v| v["tabId"].as_str().unwrap_or_default().to_string())));
    }
    /// What this client is looking at, so a run that settles in front of it is read.
    pub fn set_activity(&self, focused: bool, session_ids: Vec<String>) {
        let f = actor::frame(
            "activity",
            json!({
                "visible": focused,
                "focused": focused,
                "appState": if focused { "active" } else { "inactive" },
                "sessionIds": session_ids,
            }),
        );
        self.post(actor::Cmd::Activity(f));
    }
    /// An HTTP route on the daemon (git, files). The callback runs on the client thread.
    pub fn http(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
        done: Box<dyn FnOnce(Result<HttpResponse, String>) + Send>,
    ) {
        self.post(actor::Cmd::Http { method: method.to_uppercase(), path: path.to_string(), body, done });
    }
    /// What the session's pi offers after a `/`. Wakes a sleeping session.
    pub fn slash_commands(&self, session_id: &str, done: impl FnOnce(Result<Vec<SlashCommand>, String>) + Send + 'static) {
        self.request("list_commands", json!({ "sessionId": session_id }), move |r| {
            let text = |c: &Value, k: &str| c[k].as_str().unwrap_or_default().to_string();
            done(r.map(|v| {
                let commands = v["commands"].as_array().into_iter().flatten();
                commands
                    .map(|c| SlashCommand {
                        name: text(c, "name"),
                        description: text(c, "description"),
                        source: text(c, "source"),
                        project_only: c["scope"] == "project",
                    })
                    .collect()
            }))
        });
    }
    /// Asks pi. Wakes a sleeping session; `context_tokens` doesn't.
    pub fn context_usage(&self, session_id: &str, done: impl FnOnce(Result<ContextUsage, String>) + Send + 'static) {
        self.request("get_stats", json!({ "sessionId": session_id }), move |r| {
            done(r.map(|v| {
                let usage = &v["stats"]["contextUsage"];
                ContextUsage {
                    tokens: usage["tokens"].as_u64(),
                    window: usage["contextWindow"].as_u64(),
                    percent: usage["percent"].as_f64(),
                }
            }))
        });
    }
    /// What the last reply reported, from the transcript.
    pub fn context_tokens(&self, session_id: &str) -> Option<u64> {
        self.shared.lock().sessions.get(session_id)?.transcript.context_tokens()
    }
    pub fn models(&self, session_id: &str, done: impl FnOnce(Result<Vec<ModelChoice>, String>) + Send + 'static) {
        self.request("list_models", json!({ "sessionId": session_id }), move |r| {
            let text = |m: &Value, k: &str| m[k].as_str().unwrap_or_default().to_string();
            done(r.map(|v| {
                let models = v["models"].as_array().into_iter().flatten();
                models.map(|m| ModelChoice { provider: text(m, "provider"), id: text(m, "modelId"), name: text(m, "name") }).collect()
            }))
        });
    }
    /// A frame that is answered once and never queued: offline is an error.
    pub fn request(&self, kind: &str, fields: Value, done: impl FnOnce(Result<Value, String>) + Send + 'static) {
        self.post(actor::Cmd::Request { frame: actor::frame(kind, fields), done: Box::new(done) });
    }
    pub fn terminal_open(&self, terminal_id: &str, cwd: &str, cols: u16, rows: u16) {
        self.open_terminal(terminal_id, cwd, cols, rows, None);
    }
    /// A terminal with lazygit in it instead of a shell.
    pub fn lazygit_open(&self, terminal_id: &str, cwd: &str, cols: u16, rows: u16) {
        self.open_terminal(terminal_id, cwd, cols, rows, Some("lazygit"));
    }
    fn open_terminal(&self, terminal_id: &str, cwd: &str, cols: u16, rows: u16, program: Option<&'static str>) {
        self.post(actor::Cmd::Term(actor::TermCmd::Open {
            id: terminal_id.to_string(),
            cwd: cwd.to_string(),
            cols,
            rows,
            program,
        }));
    }
    pub fn terminal_input(&self, terminal_id: &str, data: &[u8]) {
        self.post(actor::Cmd::Term(actor::TermCmd::Input { id: terminal_id.to_string(), data: data.to_vec() }));
    }
    pub fn terminal_resize(&self, terminal_id: &str, cols: u16, rows: u16) {
        self.post(actor::Cmd::Term(actor::TermCmd::Resize { id: terminal_id.to_string(), cols, rows }));
    }
    pub fn terminal_detach(&self, terminal_id: &str) {
        self.post(actor::Cmd::Term(actor::TermCmd::Detach { id: terminal_id.to_string() }));
    }
    /// Ends the shell, unless a command is running in it.
    pub fn terminal_close_if_idle(&self, terminal_id: &str) {
        self.post(actor::Cmd::Term(actor::TermCmd::CloseIfIdle { id: terminal_id.to_string() }));
    }
    pub fn outbox_pending(&self) -> usize {
        self.shared.lock().outbox.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dialog_requests_parse_with_ask_and_multi() {
        let req = json!({
            "type": "extension_ui_request", "id": "r1", "method": "select",
            "title": "Which ones? (pick any)", "options": ["a", "b"], "timeout": 5,
        });
        let ui = UiRequest::parse("s1", &req, true).unwrap();
        assert_eq!(ui.title, "Which ones?");
        assert!(ui.multi && ui.is_ask);
        assert_eq!(ui.options, ["a", "b"]);
        assert_eq!(ui.session_id, "s1");

        let plain = UiRequest::parse("s1", &json!({ "id": "r2", "method": "select", "title": "Pick", "options": ["x"] }), false)
            .unwrap();
        assert!(!plain.multi && !plain.is_ask);

        let input = UiRequest::parse("s1", &json!({ "id": "r3", "method": "input", "title": "Name? (pick any)" }), true).unwrap();
        assert!(!input.multi, "only a select can be multi");

        let confirm = UiRequest::parse("s1", &json!({ "id": "r4", "method": "confirm", "title": "Sure?", "message": "m" }), false)
            .unwrap();
        assert_eq!(confirm.message.as_deref(), Some("m"));
        let editor = UiRequest::parse("s1", &json!({ "id": "r5", "method": "editor", "title": "E", "prefill": "x" }), false).unwrap();
        assert_eq!(editor.prefill.as_deref(), Some("x"));
    }

    #[test]
    fn non_dialog_requests_are_not_ui_requests() {
        for m in ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"] {
            assert!(UiRequest::parse("s", &json!({ "id": "x", "method": m }), false).is_none(), "{m}");
        }
        assert!(UiRequest::parse("s", &json!({ "method": "select" }), false).is_none(), "no id");
        assert!(UiRequest::parse("s", &json!({ "id": "x" }), false).is_none(), "no method");
    }
}
