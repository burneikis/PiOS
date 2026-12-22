//! The one thread per host that owns the connection: dials, resyncs, applies
//! every frame to the shared models, and emits events. Callers never touch the
//! socket; they change the models or the outbox and post a `Cmd`.

use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::blocks::{unix_ms, SessionChange, Transcript};
use super::hosts::HostKind;
use super::outbox::Outbox;
use super::transport::{self, ConnTx, Connection, Guard, Incoming};
use super::{
    ClientEvent, ClientListener, ClientOptions, ConnectionState, HttpResponse, SessionInfo, UiRequest,
};
use crate::inbox::InboxModel;
use crate::paths::Paths;
use picode_protocol::{PanelLayout, WireServer, WIRE_VERSION};

/// Entries per page; the tail first, then older pages in the background.
pub const ENTRY_PAGE: usize = 400;
const ASK_STATUS_KEY: &str = "picode-ask";
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_START: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// A terminal_input frame is capped at 256 KiB of text on the daemon.
const TERMINAL_INPUT_CHUNK: usize = 64 * 1024;

pub type HttpDone = Box<dyn FnOnce(Result<HttpResponse, String>) + Send>;

pub type RequestDone = Box<dyn FnOnce(Result<Value, String>) + Send>;

pub enum TermCmd {
    Open { id: String, cwd: String, cols: u16, rows: u16, program: Option<&'static str> },
    Input { id: String, data: Vec<u8> },
    Resize { id: String, cols: u16, rows: u16 },
    Detach { id: String },
    CloseIfIdle { id: String },
}

pub enum Cmd {
    /// The outbox changed: announce it and send what is new.
    Flush,
    Sync(String),
    Unsync(String),
    /// Fire and forget; dropped when offline (answers, never queued).
    Send(Value),
    Activity(Value),
    /// One frame, one answer: whatever comes back with its `commandId`.
    Request { frame: Value, done: RequestDone },
    Http { method: String, path: String, body: Option<String>, done: HttpDone },
    Term(TermCmd),
    Shutdown,
}

/// What `Client` and the thread share.
pub struct Shared {
    pub host: super::HostConfig,
    pub state: Mutex<State>,
    pub tx: mpsc::UnboundedSender<Cmd>,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub struct State {
    pub conn: ConnectionState,
    pub inbox: InboxModel,
    pub sessions: HashMap<String, SessionDoc>,
    pub outbox: Outbox,
}

/// An open session as clients see it.
#[derive(Default)]
pub struct SessionDoc {
    pub transcript: Transcript,
    pub info: Option<SessionInfo>,
    pub pending_ui: Vec<UiRequest>,
    /// Prompts pi has taken but not started on: `(steering, follow-ups)`.
    pub queued: (Vec<String>, Vec<String>),
    ask_active: bool,
    last_seq: u64,
    subscribed: bool,
    loaded: bool,
}

impl SessionDoc {
    pub fn is_synced(&self) -> bool {
        self.subscribed && self.loaded
    }
}

#[derive(Clone, Debug)]
enum EntryReq {
    /// First load, or a refetch after the branch moved.
    Tail,
    /// Everything after the last held entry.
    Since,
    /// The page before the held ones.
    Older,
}

struct Term {
    instance: Option<String>,
    /// Where our copy of the output ends, in UTF-16 units like the daemon's offsets.
    offset: u64,
    cwd: String,
    cols: u16,
    rows: u16,
    program: Option<&'static str>,
    exited: bool,
}

pub struct Actor {
    shared: Arc<Shared>,
    paths: Paths,
    listener: Arc<dyn ClientListener>,
    opts: ClientOptions,
    events: Vec<ClientEvent>,
    tx: Option<ConnTx>,
    sent: HashSet<String>,
    entry_reqs: HashMap<String, (String, EntryReq)>,
    http: HashMap<String, HttpDone>,
    requests: HashMap<String, RequestDone>,
    terms: HashMap<String, Term>,
    activity: Option<Value>,
    shutdown: bool,
    first_attempt: bool,
}

type Rx = mpsc::UnboundedReceiver<Cmd>;

impl Actor {
    pub fn new(
        shared: Arc<Shared>,
        paths: Paths,
        listener: Arc<dyn ClientListener>,
        opts: ClientOptions,
    ) -> Actor {
        Actor {
            shared,
            paths,
            listener,
            opts,
            events: Vec::new(),
            tx: None,
            sent: HashSet::new(),
            entry_reqs: HashMap::new(),
            http: HashMap::new(),
            requests: HashMap::new(),
            terms: HashMap::new(),
            activity: None,
            shutdown: false,
            first_attempt: true,
        }
    }

    pub async fn run(mut self, mut rx: Rx) {
        if let HostKind::Relay { .. } = self.shared.host.kind {
            let reason = "relay: use the web app for now".to_string();
            // `connect` already stored this state; announce it anyway.
            let state = ConnectionState::Unsupported { reason };
            self.shared.lock().conn = state.clone();
            self.events.push(ClientEvent::Connection(state));
            self.emit();
            // Nothing to dial; just keep the channel drained until dropped.
            while let Some(cmd) = rx.recv().await {
                if matches!(cmd, Cmd::Shutdown) {
                    return;
                }
                match cmd {
                    Cmd::Http { done, .. } => done(Err("relay: use the web app for now".into())),
                    Cmd::Request { done, .. } => done(Err("relay: use the web app for now".into())),
                    _ => {}
                }
            }
            return;
        }

        let mut backoff = BACKOFF_START;
        loop {
            if self.first_attempt {
                // `connect` already stored Connecting; announce it anyway.
                self.shared.lock().conn = ConnectionState::Connecting;
                self.events.push(ClientEvent::Connection(ConnectionState::Connecting));
                self.emit();
            }
            match self.dial(&mut rx).await {
                Ok((conn, welcome)) => {
                    backoff = BACKOFF_START;
                    let why = self.session(&mut rx, conn, welcome).await;
                    self.on_disconnect();
                    if self.shutdown {
                        return;
                    }
                    self.set_state(ConnectionState::Offline { error: why });
                }
                Err(why) => {
                    if self.shutdown {
                        return;
                    }
                    self.set_state(ConnectionState::Offline { error: why });
                }
            }
            self.first_attempt = false;
            self.emit();
            if !self.wait(&mut rx, backoff).await {
                return;
            }
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
    }

    /// Sleeps while still serving commands; false when told to stop.
    async fn wait(&mut self, rx: &mut Rx, d: Duration) -> bool {
        let sleep = tokio::time::sleep(d);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => return true,
                cmd = rx.recv() => {
                    match cmd {
                        None => return false,
                        Some(c) => self.handle_cmd(c),
                    }
                    self.emit();
                    if self.shutdown {
                        return false;
                    }
                }
            }
        }
    }

    async fn dial(&mut self, rx: &mut Rx) -> Result<(Connection, Value), String> {
        let kind = self.shared.host.kind.clone();
        if let HostKind::Local { .. } = kind {
            if self.opts.autostart {
                let paths = self.paths.clone();
                let command = self.opts.daemon_command.clone();
                let started = tokio::task::spawn_blocking(move || {
                    super::daemon::ensure_running_with(&paths, command.as_deref())
                });
                tokio::pin!(started);
                // Commands keep being served while a daemon starts.
                let result = loop {
                    tokio::select! {
                        r = &mut started => break r.map_err(|e| e.to_string())?,
                        cmd = rx.recv() => match cmd {
                            None => { self.shutdown = true; return Err("stopped".into()); }
                            Some(c) => { self.handle_cmd(c); self.emit(); if self.shutdown { return Err("stopped".into()); } }
                        }
                    }
                };
                result?;
            }
        }
        let mut conn = transport::connect(&kind).await?;
        let token = match &kind {
            HostKind::Direct { token, .. } => token.clone(),
            _ => String::new(),
        };
        let hello = json!({
            "v": WIRE_VERSION as u32, "type": "hello", "commandId": new_id(),
            "deviceToken": token, "clientVersion": concat!("picode-core/", env!("CARGO_PKG_VERSION")),
        });
        if !conn.tx.send(&hello) {
            return Err("connection closed".into());
        }
        let welcome = tokio::time::timeout(HELLO_TIMEOUT, async {
            loop {
                match conn.rx.recv().await {
                    Some(Incoming::Line(line)) => {
                        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                        match v.get("type").and_then(Value::as_str) {
                            Some("welcome") => return Ok(v),
                            Some("error") => {
                                let m = v.get("message").and_then(Value::as_str).unwrap_or("error");
                                return Err(m.to_string());
                            }
                            _ => {}
                        }
                    }
                    Some(Incoming::Closed(why)) => return Err(why),
                    None => return Err("connection closed".into()),
                }
            }
        })
        .await
        .map_err(|_| "no welcome from the daemon".to_string())??;
        Ok((conn, welcome))
    }

    async fn session(&mut self, rx: &mut Rx, conn: Connection, welcome: Value) -> String {
        let Connection { tx, rx: mut incoming, guard } = conn;
        let _guard: Guard = guard;
        self.tx = Some(tx);
        self.on_connected(&welcome);
        self.emit();
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    None => { self.shutdown = true; return "stopped".into(); }
                    Some(c) => {
                        self.handle_cmd(c);
                        self.emit();
                        if self.shutdown { return "stopped".into(); }
                    }
                },
                inc = incoming.recv() => match inc {
                    Some(Incoming::Line(line)) => {
                        let r = catch_unwind(AssertUnwindSafe(|| self.on_line(&line)));
                        if r.is_err() {
                            log::error!("panic while handling a frame; skipped: {}", truncate(&line, 200));
                        }
                        self.emit();
                    }
                    Some(Incoming::Closed(why)) => return why,
                    None => return "connection closed".into(),
                },
            }
        }
    }

    // -- connection lifecycle ---------------------------------------------

    fn on_connected(&mut self, welcome: &Value) {
        self.set_state(ConnectionState::Connected);
        let host = welcome.get("host");
        let text = |v: Option<&Value>, k: &str| v.and_then(|h| h.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
        self.events.push(ClientEvent::Welcome {
            host_name: text(host, "name"),
            platform: text(host, "platform"),
            local: host.and_then(|h| h.get("local")).and_then(Value::as_bool).unwrap_or(false),
            pi_version: text(Some(welcome), "piVersion"),
        });

        if let Some(a) = self.activity.clone() {
            self.send(a);
        }
        let archived = self.shared.lock().inbox.show_archived;
        self.send(frame("inbox_subscribe", json!({ "includeArchived": archived })));

        let ids: Vec<String> = self.terms.iter().filter(|(_, t)| !t.exited).map(|(k, _)| k.clone()).collect();
        for id in ids {
            self.send_terminal_open(&id);
        }

        // Dialogs that closed while we were away never send their close; the
        // daemon resends the ones still waiting when the session is reopened.
        let mut closed = Vec::new();
        let ids: Vec<String> = {
            let mut st = self.shared.lock();
            for (id, doc) in st.sessions.iter_mut() {
                for r in doc.pending_ui.drain(..) {
                    closed.push((id.clone(), r.request_id));
                }
                doc.subscribed = false;
                doc.loaded = false;
            }
            st.sessions.keys().cloned().collect()
        };
        for (session_id, request_id) in closed {
            self.events.push(ClientEvent::UiClosed { session_id, request_id });
        }
        for id in ids {
            self.sync_session(&id);
        }
        self.flush_outbox();
    }

    fn on_disconnect(&mut self) {
        self.tx = None;
        self.sent.clear();
        self.entry_reqs.clear();
        for (_, done) in self.http.drain() {
            done(Err("connection lost".into()));
        }
        for (_, done) in self.requests.drain() {
            done(Err("connection lost".into()));
        }
    }

    fn set_state(&mut self, state: ConnectionState) {
        let mut st = self.shared.lock();
        if st.conn == state {
            return;
        }
        st.conn = state.clone();
        drop(st);
        self.events.push(ClientEvent::Connection(state));
    }

    fn emit(&mut self) {
        let events: Vec<ClientEvent> = self.events.drain(..).collect();
        for e in events {
            self.listener.on_event(e);
        }
    }

    fn send(&self, frame: Value) -> bool {
        match &self.tx {
            Some(tx) => tx.send(&frame),
            None => false,
        }
    }

    // -- commands from callers --------------------------------------------

    fn handle_cmd(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Flush => {
                let pending = self.shared.lock().outbox.len();
                self.events.push(ClientEvent::Outbox { pending });
                self.flush_outbox();
            }
            Cmd::Sync(id) => {
                if self.tx.is_some() {
                    self.sync_session(&id);
                }
            }
            Cmd::Unsync(id) => {
                self.send(frame("session_close", json!({ "sessionId": id })));
            }
            Cmd::Send(f) => {
                if !self.send(f) {
                    log::debug!("dropped a frame while offline");
                }
            }
            Cmd::Activity(f) => {
                self.activity = Some(f.clone());
                self.send(f);
            }
            Cmd::Request { frame, done } => {
                if self.tx.is_none() {
                    return done(Err("offline".into()));
                }
                self.requests.insert(s(&frame, "commandId"), done);
                self.send(frame);
            }
            Cmd::Http { method, path, body, done } => {
                if self.tx.is_none() {
                    done(Err("offline".into()));
                    return;
                }
                let mut request = json!({ "method": method, "path": path });
                if let Some(b) = body {
                    request["body"] = Value::String(b);
                }
                let f = frame("http_request", json!({ "request": request }));
                let id = f["commandId"].as_str().unwrap_or_default().to_string();
                self.http.insert(id, done);
                self.send(f);
            }
            Cmd::Term(t) => self.handle_term_cmd(t),
            Cmd::Shutdown => self.shutdown = true,
        }
    }

    fn flush_outbox(&mut self) {
        if self.tx.is_none() {
            return;
        }
        // A prompt queued while offline could not know whether the agent would
        // be running when it arrives: a prompt behind another one for the same
        // session (or for a running session) must ask to be queued as a
        // follow-up, or the daemon refuses it. The stored entry stays as it was.
        let fresh: Vec<Value> = {
            let st = self.shared.lock();
            let mut busy: HashSet<String> = HashSet::new();
            let mut out = Vec::new();
            for e in st.outbox.entries() {
                let id = e.get("commandId").and_then(Value::as_str);
                let mut e = e.clone();
                if e.get("type").and_then(Value::as_str) == Some("prompt") {
                    if let Some(sid) = e.get("sessionId").and_then(Value::as_str).map(str::to_string) {
                        let running = st.sessions.get(&sid).and_then(|d| d.info.as_ref()).map(|i| i.running).unwrap_or_else(|| {
                            st.inbox.get(&sid).is_some_and(|r| r.state == picode_protocol::InboxState::Running)
                        });
                        if (running || busy.contains(&sid)) && e.get("streamingBehavior").is_none() {
                            e["streamingBehavior"] = json!("followUp");
                        }
                        busy.insert(sid);
                    }
                }
                if id.is_some_and(|id| !self.sent.contains(id)) {
                    out.push(e);
                }
            }
            out
        };
        for f in fresh {
            if let Some(id) = f.get("commandId").and_then(Value::as_str) {
                self.sent.insert(id.to_string());
            }
            self.send(f);
        }
    }

    /// An outbox entry's reply arrived: it can leave.
    fn settle(&mut self, command_id: &str) {
        self.sent.remove(command_id);
        let (removed, pending) = {
            let mut st = self.shared.lock();
            let removed = st.outbox.remove(command_id);
            (removed, st.outbox.len())
        };
        if removed {
            self.events.push(ClientEvent::Outbox { pending });
        }
    }

    // -- sessions ----------------------------------------------------------

    fn sync_session(&mut self, id: &str) {
        let (since_seq, last_entry, has_entries) = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(id) else { return };
            doc.subscribed = false;
            doc.loaded = false;
            // The daemon resends it if anything still waits.
            doc.queued = Default::default();
            (doc.last_seq, doc.transcript.last_entry_id().map(str::to_string), doc.transcript.entry_count() > 0)
        };
        let mut open = json!({ "sessionId": id });
        if since_seq > 0 {
            open["sinceSeq"] = json!(since_seq);
        }
        self.send(frame("session_open", open));
        match (has_entries, last_entry) {
            (true, Some(last)) => self.request_entries(id, EntryReq::Since, Some(&last), None),
            _ => self.request_entries(id, EntryReq::Tail, None, None),
        }
    }

    fn request_entries(&mut self, session: &str, kind: EntryReq, since: Option<&str>, before: Option<usize>) {
        let mut body = json!({ "sessionId": session });
        match kind {
            EntryReq::Tail => body["limit"] = json!(ENTRY_PAGE),
            EntryReq::Since => body["since"] = json!(since.unwrap_or_default()),
            EntryReq::Older => {
                body["before"] = json!(before.unwrap_or(0));
                body["limit"] = json!(ENTRY_PAGE);
            }
        }
        let f = frame("get_entries", body);
        let id = f["commandId"].as_str().unwrap_or_default().to_string();
        self.entry_reqs.insert(id, (session.to_string(), kind));
        self.send(f);
    }

    /// Fetches what a settled turn persisted (or the tail when nothing is held).
    fn refresh_entries(&mut self, session: &str) {
        let last = {
            let st = self.shared.lock();
            let Some(doc) = st.sessions.get(session) else { return };
            doc.transcript.last_entry_id().map(str::to_string)
        };
        match last {
            Some(l) => self.request_entries(session, EntryReq::Since, Some(&l), None),
            None => self.request_entries(session, EntryReq::Tail, None, None),
        }
    }

    fn emit_changes(&mut self, session: &str, changes: Vec<SessionChange>) {
        for change in changes {
            self.events.push(ClientEvent::Session { session_id: session.to_string(), change });
        }
    }

    // -- frames from the daemon -------------------------------------------

    fn on_line(&mut self, line: &str) {
        let v: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("bad frame ({e}): {}", truncate(line, 200));
                return;
            }
        };
        let Some(kind) = v.get("type").and_then(Value::as_str) else {
            log::warn!("frame without a type: {}", truncate(line, 200));
            return;
        };
        if kind != "error" {
            if let Some(done) = v.get("commandId").and_then(Value::as_str).and_then(|id| self.requests.remove(id)) {
                done(Ok(v.clone()));
            }
        }
        match kind {
            "ack" => {
                if let Some(id) = v.get("commandId").and_then(Value::as_str) {
                    self.settle(id);
                }
            }
            "error" => self.on_error(&v),
            "session_created" => {
                if let Some(id) = v.get("commandId").and_then(Value::as_str) {
                    self.settle(id);
                }
                self.events.push(ClientEvent::SessionCreated { session_id: s(&v, "sessionId"), cwd: s(&v, "cwd") });
            }
            "inbox_snapshot" | "inbox_upsert" | "inbox_remove" => self.on_inbox(v),
            "session_state" => self.on_session_state(&v),
            "entries" => self.on_entries(&v),
            "agent_event" => self.on_agent_event(&v),
            "subscribed" => self.on_subscribed(&v),
            "session_recovered" => {
                let id = s(&v, "sessionId");
                if self.shared.lock().sessions.contains_key(&id) {
                    self.request_entries(&id, EntryReq::Tail, None, None);
                }
            }
            "extension_ui_request" => self.on_ui_request(&v),
            "extension_ui_closed" => self.on_ui_closed(&v),
            "extension_ui_state" => self.on_ui_state(&v),
            "panel_layout" => match serde_json::from_value::<PanelLayout>(v["layout"].clone()) {
                Ok(layout) => self.events.push(ClientEvent::PanelLayout { session_id: s(&v, "sessionId"), layout }),
                Err(e) => log::warn!("bad panel_layout: {e}"),
            },
            "terminal_attached" => self.on_terminal_attached(&v),
            "terminal_output" => self.on_terminal_output(&v),
            "terminal_exit" => self.on_terminal_exit(&v),
            "http_response" => self.on_http_response(&v),
            "terminals" => {
                let ids = v["terminals"].as_array().into_iter().flatten().filter_map(|t| t["terminalId"].as_str());
                if self.shared.lock().inbox.set_terminals(ids) {
                    self.events.push(ClientEvent::Inbox);
                }
            }
            "welcome" | "sessions" | "sessions_changed" | "bash_state" => {}
            other => log::debug!("ignoring frame type {other}"),
        }
    }

    fn on_error(&mut self, v: &Value) {
        let command_id = v.get("commandId").and_then(Value::as_str).map(str::to_string);
        let message = s(v, "message");
        let code = s(v, "code");
        if let Some(id) = &command_id {
            // `internal` may be a crash mid-command: keep it for the next replay.
            if code != "internal" {
                self.settle(id);
            }
            if let Some(done) = self.http.remove(id) {
                done(Err(message.clone()));
            }
            self.entry_reqs.remove(id);
            // Whoever asked says what went wrong.
            if let Some(done) = self.requests.remove(id) {
                return done(Err(message));
            }
        }
        self.events.push(ClientEvent::Error { command_id, message });
    }

    fn on_inbox(&mut self, v: Value) {
        let frame: WireServer = match serde_json::from_value(v) {
            Ok(f) => f,
            Err(e) => {
                log::warn!("bad inbox frame: {e}");
                return;
            }
        };
        let changed = self.shared.lock().inbox.apply(&frame);
        if changed {
            self.events.push(ClientEvent::Inbox);
        }
    }

    fn on_subscribed(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let gap = v.get("gap").and_then(Value::as_bool).unwrap_or(false);
        let changes = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            doc.subscribed = true;
            doc.last_seq = v.get("seq").and_then(Value::as_u64).unwrap_or(0);
            if gap {
                // The buffered tail is missing a middle: rebuild from entries.
                doc.last_seq = 0;
                doc.transcript.clear_live()
            } else {
                Vec::new()
            }
        };
        self.emit_changes(&id, changes);
        if gap {
            self.refresh_entries(&id);
        }
    }

    fn on_session_state(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let summary = &v["summary"];
        let (info_event, changes) = {
            let mut st = self.shared.lock();
            let row_title = st.inbox.get(&id).map(|r| r.title.clone());
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            let title = summary
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(row_title)
                .or_else(|| summary.get("preview").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_default();
            let running = summary.get("status").and_then(Value::as_str) == Some("running");
            let info = SessionInfo {
                id: id.clone(),
                title,
                cwd: s(summary, "cwd"),
                running,
                model: summary.pointer("/model/modelId").and_then(Value::as_str).map(str::to_string),
                thinking_levels: summary["thinkingLevels"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|l| l.as_str().map(str::to_string))
                    .collect(),
                awake: summary.get("status").and_then(Value::as_str).is_some_and(|s| s != "cold" && s != "crashed"),
            };
            let changes = doc.transcript.set_running(running);
            let event = (doc.info.as_ref() != Some(&info)).then(|| info.clone());
            doc.info = Some(info);
            (event, changes)
        };
        if let Some(i) = info_event {
            self.events.push(ClientEvent::SessionInfo(i));
        }
        self.emit_changes(&id, changes);
    }

    fn on_entries(&mut self, v: &Value) {
        let Some(cid) = v.get("commandId").and_then(Value::as_str) else { return };
        let Some((id, kind)) = self.entry_reqs.remove(cid) else { return };
        let entries: Vec<Value> = v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
        let leaf = v.get("leafId").and_then(Value::as_str).map(str::to_string);
        let reset = v.get("reset").and_then(Value::as_bool).unwrap_or(false);
        let offset = v.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let total = v.get("total").and_then(Value::as_u64).unwrap_or(0) as usize;

        let mut refetch = false;
        let mut older: Option<usize> = None;
        let changes = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            let t = &mut doc.transcript;
            let changes = match kind {
                EntryReq::Tail => {
                    doc.loaded = true;
                    t.replace_entries(&entries, offset, total)
                }
                EntryReq::Since if reset => {
                    doc.loaded = true;
                    t.replace_entries(&entries, offset, total)
                }
                EntryReq::Since => {
                    doc.loaded = true;
                    let c = t.append_entries(&entries, total);
                    // A leaf we can't find means the branch moved under us.
                    refetch = !entries.is_empty() && leaf.as_deref().is_some_and(|l| !t.has_entry(l));
                    c
                }
                EntryReq::Older => t.prepend_entries(&entries, offset),
            };
            if t.has_older() {
                older = Some(t.offset());
            }
            changes
        };
        self.emit_changes(&id, changes);
        if refetch {
            self.request_entries(&id, EntryReq::Tail, None, None);
        } else if let Some(before) = older {
            // Background paging, tail first. One page is in flight at a time.
            let busy = self.entry_reqs.values().any(|(sid, k)| *sid == id && matches!(k, EntryReq::Older));
            if !busy {
                self.request_entries(&id, EntryReq::Older, None, Some(before));
            }
        }
    }

    fn on_agent_event(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let event = &v["event"];
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        let (changes, info_event) = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            if let Some(seq) = v.get("seq").and_then(Value::as_u64) {
                doc.last_seq = seq;
            }
            if kind == "queue_update" {
                let texts = |k: &str| -> Vec<String> {
                    event[k].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
                };
                doc.queued = (texts("steering"), texts("followUp"));
            }
            let sent_at = v.get("at").and_then(Value::as_f64);
            let changes = doc.transcript.apply_event_at(event, sent_at, unix_ms());
            let running = doc.transcript.running();
            let mut ev = None;
            let info = doc.info.get_or_insert_with(|| SessionInfo { id: id.clone(), ..Default::default() });
            // Only a live process sends events.
            if info.running != running || !info.awake {
                info.running = running;
                info.awake = true;
                ev = Some(info.clone());
            }
            (changes, ev)
        };
        if let Some(i) = info_event {
            self.events.push(ClientEvent::SessionInfo(i));
        }
        if kind == "queue_update" {
            self.events.push(ClientEvent::Queue { session_id: id.clone() });
        }
        self.emit_changes(&id, changes);
        // A settled turn is on disk now, so its entry ids exist.
        if kind == "agent_settled" || kind == "compaction_end" {
            self.refresh_entries(&id);
        }
    }

    fn on_ui_request(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let req = &v["request"];
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let mut event = None;
        {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            if method == "setStatus" && req.get("statusKey").and_then(Value::as_str) == Some(ASK_STATUS_KEY) {
                doc.ask_active = req.get("statusText").and_then(Value::as_str).is_some_and(|t| !t.is_empty());
                return;
            }
            let Some(ui) = UiRequest::parse(&id, req, doc.ask_active) else { return };
            match doc.pending_ui.iter_mut().find(|r| r.request_id == ui.request_id) {
                Some(existing) if *existing == ui => {}
                Some(existing) => {
                    *existing = ui.clone();
                    event = Some(ui);
                }
                None => {
                    doc.pending_ui.push(ui.clone());
                    event = Some(ui);
                }
            }
        }
        if let Some(ui) = event {
            self.events.push(ClientEvent::UiRequest(ui));
        }
        self.sync_waiting(&id);
    }

    /// Calls in flight wait while the user is asked something.
    fn sync_waiting(&mut self, id: &str) {
        let changes = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(id) else { return };
            doc.transcript.set_waiting(!doc.pending_ui.is_empty(), unix_ms())
        };
        self.emit_changes(id, changes);
    }

    fn on_ui_closed(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let rid = s(v, "requestId");
        let removed = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            let before = doc.pending_ui.len();
            doc.pending_ui.retain(|r| r.request_id != rid);
            doc.pending_ui.len() != before
        };
        if removed {
            self.events.push(ClientEvent::UiClosed { session_id: id.clone(), request_id: rid });
        }
        self.sync_waiting(&id);
    }

    /// The snapshot arrives after resent dialogs on a reconnect, so it can
    /// be the first thing that says a pending select is an ask.
    fn on_ui_state(&mut self, v: &Value) {
        let id = s(v, "sessionId");
        let ask = v
            .pointer("/presentation/status")
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(|i| i.get("key").and_then(Value::as_str) == Some(ASK_STATUS_KEY)));
        let updated: Vec<UiRequest> = {
            let mut st = self.shared.lock();
            let Some(doc) = st.sessions.get_mut(&id) else { return };
            doc.ask_active = ask;
            let mut out = Vec::new();
            if ask {
                for r in doc.pending_ui.iter_mut().filter(|r| !r.is_ask && (r.method == "select" || r.method == "input")) {
                    r.is_ask = true;
                    out.push(r.clone());
                }
            }
            out
        };
        for r in updated {
            self.events.push(ClientEvent::UiRequest(r));
        }
        self.sync_waiting(&id);
    }

    // -- terminals ---------------------------------------------------------

    fn handle_term_cmd(&mut self, cmd: TermCmd) {
        match cmd {
            TermCmd::Open { id, cwd, cols, rows, program } => {
                self.terms.insert(
                    id.clone(),
                    Term { instance: None, offset: 0, cwd, cols, rows, program, exited: false },
                );
                self.send_terminal_open(&id);
            }
            TermCmd::Input { id, data } => {
                let text = String::from_utf8_lossy(&data).into_owned();
                let chars: Vec<char> = text.chars().collect();
                for chunk in chars.chunks(TERMINAL_INPUT_CHUNK) {
                    let data: String = chunk.iter().collect();
                    self.send(frame("terminal_input", json!({ "terminalId": id, "data": data })));
                }
            }
            TermCmd::Resize { id, cols, rows } => {
                if let Some(t) = self.terms.get_mut(&id) {
                    t.cols = cols;
                    t.rows = rows;
                }
                self.send(frame("terminal_resize", json!({ "terminalId": id, "cols": cols, "rows": rows })));
            }
            TermCmd::Detach { id } => {
                self.terms.remove(&id);
                self.send(frame("terminal_detach", json!({ "terminalId": id })));
            }
            TermCmd::CloseIfIdle { id } => {
                self.send(frame("terminal_close", json!({ "terminalId": id, "ifIdle": true })));
            }
        }
    }

    fn send_terminal_open(&mut self, id: &str) {
        let Some(t) = self.terms.get(id) else { return };
        let mut body = json!({ "terminalId": id, "cwd": t.cwd, "cols": t.cols, "rows": t.rows });
        if let Some(program) = t.program {
            body["program"] = program.into();
        }
        // After a reconnect the daemon only replays what we missed.
        if let Some(instance) = &t.instance {
            body["since"] = json!({ "instance": instance, "offset": t.offset });
        }
        self.send(frame("terminal_open", body));
    }

    fn on_terminal_attached(&mut self, v: &Value) {
        let id = s(v, "terminalId");
        let Some(t) = self.terms.get_mut(&id) else { return };
        t.instance = Some(s(v, "instance"));
        t.offset = v.get("offset").and_then(Value::as_u64).unwrap_or(0);
        t.exited = false;
        if v.get("reset").and_then(Value::as_bool).unwrap_or(false) {
            self.events.push(ClientEvent::TerminalOutput { terminal_id: id, data: Vec::new(), reset: true });
        }
    }

    fn on_terminal_output(&mut self, v: &Value) {
        let id = s(v, "terminalId");
        let Some(t) = self.terms.get_mut(&id) else { return };
        let data = v.get("data").and_then(Value::as_str).unwrap_or("");
        let at = v.get("offset").and_then(Value::as_u64).unwrap_or(t.offset);
        let units: Vec<u16> = data.encode_utf16().collect();
        let end = at + units.len() as u64;
        if end <= t.offset {
            return; // a replay of what we already drew
        }
        let text = if at < t.offset {
            String::from_utf16_lossy(&units[(t.offset - at) as usize..])
        } else {
            data.to_string()
        };
        t.offset = end;
        self.events.push(ClientEvent::TerminalOutput { terminal_id: id, data: text.into_bytes(), reset: false });
    }

    fn on_terminal_exit(&mut self, v: &Value) {
        let id = s(v, "terminalId");
        let Some(t) = self.terms.get_mut(&id) else { return };
        if t.exited {
            return;
        }
        t.exited = true;
        let code = v.get("exitCode").and_then(Value::as_i64).unwrap_or(0) as i32;
        self.events.push(ClientEvent::TerminalExit { terminal_id: id, code });
    }

    fn on_http_response(&mut self, v: &Value) {
        let Some(cid) = v.get("commandId").and_then(Value::as_str) else { return };
        let Some(done) = self.http.remove(cid) else { return };
        let body = v.get("body").and_then(Value::as_str).unwrap_or("");
        let bytes = if v.get("base64").and_then(Value::as_bool).unwrap_or(false) {
            use base64::Engine;
            match base64::engine::general_purpose::STANDARD.decode(body) {
                Ok(b) => b,
                Err(e) => return done(Err(format!("bad base64 body: {e}"))),
            }
        } else {
            body.as_bytes().to_vec()
        };
        done(Ok(HttpResponse {
            status: v.get("status").and_then(Value::as_u64).unwrap_or(0) as u16,
            content_type: v.get("contentType").and_then(Value::as_str).map(str::to_string),
            body: bytes,
        }));
    }
}

/// A client frame with the wire envelope and a fresh `commandId`.
pub fn frame(kind: &str, fields: Value) -> Value {
    let mut f = json!({ "v": WIRE_VERSION as u32, "type": kind, "commandId": new_id() });
    if let (Some(dst), Value::Object(src)) = (f.as_object_mut(), fields) {
        dst.extend(src);
    }
    f
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn s(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
