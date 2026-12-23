use std::path::PathBuf;
use std::sync::Arc;

use picode_core::client as c;
use picode_core::inbox::InboxModel;
use picode_protocol as proto;

use crate::config::Paths;

// ---- hosts -------------------------------------------------------------

#[derive(uniffi::Enum, Clone)]
pub enum HostKind {
    Local { socket: String },
    Direct { url: String, token: String },
    Relay { url: String },
}

#[derive(uniffi::Record, Clone)]
pub struct HostConfig {
    pub id: String,
    pub name: String,
    pub group: String,
    pub kind: HostKind,
}

#[derive(uniffi::Record, Clone)]
pub struct HostList {
    pub hosts: Vec<HostConfig>,
    pub warnings: Vec<String>,
}

impl From<c::HostConfig> for HostConfig {
    fn from(h: c::HostConfig) -> Self {
        HostConfig {
            id: h.id,
            name: h.name,
            group: h.group,
            kind: match h.kind {
                c::HostKind::Local { socket } => HostKind::Local { socket: socket.display().to_string() },
                c::HostKind::Direct { url, token } => HostKind::Direct { url, token },
                c::HostKind::Relay { url } => HostKind::Relay { url },
            },
        }
    }
}

impl From<HostConfig> for c::HostConfig {
    fn from(h: HostConfig) -> Self {
        c::HostConfig {
            id: h.id,
            name: h.name,
            group: h.group,
            kind: match h.kind {
                HostKind::Local { socket } => c::HostKind::Local { socket: PathBuf::from(socket) },
                HostKind::Direct { url, token } => c::HostKind::Direct { url, token },
                HostKind::Relay { url } => c::HostKind::Relay { url },
            },
        }
    }
}

/// "This machine" plus `hosts.toml`. On iOS the local host is listed too; it
/// reports itself offline, since there is no daemon socket on a phone.
#[uniffi::export]
pub fn load_hosts(paths: &Paths) -> HostList {
    let l = c::HostList::load(&paths.inner);
    HostList { hosts: l.hosts.into_iter().map(Into::into).collect(), warnings: l.warnings }
}

#[derive(uniffi::Error, Debug, thiserror::Error)]
pub enum PairError {
    #[error("{reason}")]
    Failed { reason: String },
}

/// Whether text (a paste, an opened link) is a pairing link.
#[uniffi::export]
pub fn is_pair_link(link: String) -> bool {
    c::pair::PairLink::parse(&link).is_ok()
}

/// Redeems a pairing link and saves the machine in `hosts.toml`. Blocks on the
/// network: call it off the main thread.
#[uniffi::export]
pub fn pair_host(paths: &Paths, link: String, label: String) -> Result<HostConfig, PairError> {
    c::pair::pair(&paths.inner, &link, &label).map(Into::into).map_err(|reason| PairError::Failed { reason })
}

#[uniffi::export]
pub fn forget_host(paths: &Paths, id: String) -> Result<(), PairError> {
    c::pair::forget(&paths.inner, &id).map_err(|reason| PairError::Failed { reason })
}

// ---- inbox -------------------------------------------------------------

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum InboxState {
    NeedsYou,
    DoneUnread,
    Running,
    Idle,
}

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum SessionMode {
    Full,
    Plain,
    Bare,
}

impl From<proto::SessionMode> for SessionMode {
    fn from(m: proto::SessionMode) -> Self {
        match m {
            proto::SessionMode::Full => SessionMode::Full,
            proto::SessionMode::Plain => SessionMode::Plain,
            proto::SessionMode::Bare => SessionMode::Bare,
        }
    }
}

impl From<SessionMode> for proto::SessionMode {
    fn from(m: SessionMode) -> Self {
        match m {
            SessionMode::Full => proto::SessionMode::Full,
            SessionMode::Plain => proto::SessionMode::Plain,
            SessionMode::Bare => proto::SessionMode::Bare,
        }
    }
}

#[derive(uniffi::Record, Clone)]
pub struct InboxRow {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub state: InboxState,
    pub last_line: String,
    pub mode: SessionMode,
    /// `ask`, `dialog` or `error` while the state is NeedsYou.
    pub needs_reason: Option<String>,
    /// `alex`, `tui`, `subagent`, `schedule`, `hook`.
    pub origin: String,
    pub parent_id: Option<String>,
    /// "▸ 2 agents · 1 asking" on a session that started some.
    pub agents: Option<String>,
    /// Drawn under its parent rather than on its own.
    pub nested: bool,
    pub unread: bool,
    pub archived: bool,
    /// Milliseconds since the epoch.
    pub updated_at: f64,
}

fn row(r: &proto::SessionRow, m: &InboxModel) -> InboxRow {
    InboxRow {
        id: r.id.clone(),
        title: r.title.clone(),
        cwd: r.cwd.clone(),
        branch: r.branch.clone(),
        worktree: r.worktree.clone(),
        state: match r.state {
            proto::InboxState::NeedsYou => InboxState::NeedsYou,
            proto::InboxState::DoneUnread => InboxState::DoneUnread,
            proto::InboxState::Running => InboxState::Running,
            proto::InboxState::Idle => InboxState::Idle,
        },
        last_line: (*r.last_line).clone(),
        mode: r.mode.clone().into(),
        needs_reason: r.needs_reason.as_ref().map(|n| n.to_string()),
        origin: r.origin.to_string(),
        parent_id: r.parent_id.clone(),
        agents: m.agents_label(&r.id),
        nested: m.is_nested(r),
        unread: r.unread,
        archived: r.archived,
        updated_at: r.updated_at,
    }
}

#[derive(uniffi::Record, Clone)]
pub struct InboxGroup {
    pub state: InboxState,
    pub label: String,
    pub rows: Vec<InboxRow>,
}

#[derive(uniffi::Record, Clone)]
pub struct InboxCounts {
    pub needs_you: u32,
    pub running: u32,
    pub done_unread: u32,
    pub idle: u32,
}

/// Already sorted and grouped by picode-core; Swift only draws it.
#[derive(uniffi::Record, Clone)]
pub struct InboxSnapshot {
    pub groups: Vec<InboxGroup>,
    pub counts: InboxCounts,
}

fn snapshot(m: &InboxModel) -> InboxSnapshot {
    let k = m.counts();
    InboxSnapshot {
        groups: m
            .groups()
            .into_iter()
            .map(|g| InboxGroup {
                state: row(g.rows[0], m).state,
                label: g.label.to_string(),
                rows: g.rows.into_iter().map(|r| row(r, m)).collect(),
            })
            .collect(),
        counts: InboxCounts {
            needs_you: k.needs_you as u32,
            running: k.running as u32,
            done_unread: k.done_unread as u32,
            idle: k.idle as u32,
        },
    }
}

// ---- blocks ------------------------------------------------------------

#[derive(uniffi::Enum, Clone, Copy, PartialEq, Eq)]
pub enum ToolStatus {
    Running,
    Ok,
    Error,
}

#[derive(uniffi::Record, Clone)]
pub struct ToolTime {
    pub started_at: Option<f64>,
    pub took_ms: Option<u64>,
    pub timeout_secs: Option<f64>,
    pub waiting: bool,
}

impl From<ToolTime> for c::ToolTime {
    fn from(t: ToolTime) -> Self {
        c::ToolTime { started_at: t.started_at, took_ms: t.took_ms, timeout_secs: t.timeout_secs, waiting: t.waiting }
    }
}

/// `running 12s of 2m`
#[uniffi::export]
pub fn tool_running_text(time: ToolTime, now_ms: f64) -> String {
    c::ToolTime::from(time).running_text(now_ms)
}

#[uniffi::export]
pub fn tool_took_text(time: ToolTime) -> Option<String> {
    c::ToolTime::from(time).took_text()
}

#[derive(uniffi::Enum, Clone)]
pub enum BlockKind {
    User,
    Assistant,
    Code { lang: Option<String> },
    Thinking,
    Tool { name: String, summary: String, status: ToolStatus, detail: Option<String>, time: ToolTime },
    Notice { error: bool },
}

#[derive(uniffi::Record, Clone)]
pub struct Block {
    pub id: String,
    pub kind: BlockKind,
    pub text: String,
    pub live: bool,
}

impl From<c::Block> for Block {
    fn from(b: c::Block) -> Self {
        Block {
            id: b.id,
            text: b.text,
            live: b.live,
            kind: match b.kind {
                c::BlockKind::User => BlockKind::User,
                c::BlockKind::Assistant => BlockKind::Assistant,
                c::BlockKind::Code { lang } => BlockKind::Code { lang },
                c::BlockKind::Thinking => BlockKind::Thinking,
                c::BlockKind::Tool { name, summary, command: _, status, detail, time } => BlockKind::Tool {
                    name,
                    summary,
                    detail,
                    status: match status {
                        c::ToolStatus::Running => ToolStatus::Running,
                        c::ToolStatus::Ok => ToolStatus::Ok,
                        c::ToolStatus::Error => ToolStatus::Error,
                    },
                    time: ToolTime {
                        started_at: time.started_at,
                        took_ms: time.took_ms,
                        timeout_secs: time.timeout_secs,
                        waiting: time.waiting,
                    },
                },
                c::BlockKind::Notice { error } => BlockKind::Notice { error },
                // The Apple app shows the text, `[image]`, until it draws them.
                c::BlockKind::Image { .. } => BlockKind::Notice { error: false },
            },
        }
    }
}

#[derive(uniffi::Enum, Clone)]
pub enum SessionChange {
    Reset,
    Insert { index: u32, count: u32 },
    Update { index: u32 },
    Remove { index: u32, count: u32 },
}

impl From<c::SessionChange> for SessionChange {
    fn from(s: c::SessionChange) -> Self {
        match s {
            c::SessionChange::Reset => SessionChange::Reset,
            c::SessionChange::Insert { index, count } => {
                SessionChange::Insert { index: index as u32, count: count as u32 }
            }
            c::SessionChange::Update { index } => SessionChange::Update { index: index as u32 },
            c::SessionChange::Remove { index, count } => {
                SessionChange::Remove { index: index as u32, count: count as u32 }
            }
        }
    }
}

// ---- dialogs, panel, info ----------------------------------------------

#[derive(uniffi::Record, Clone)]
pub struct UiRequest {
    pub session_id: String,
    pub request_id: String,
    pub method: String,
    pub title: String,
    pub message: Option<String>,
    pub options: Vec<String>,
    pub placeholder: Option<String>,
    pub prefill: Option<String>,
    pub is_ask: bool,
    pub multi: bool,
}

impl From<c::UiRequest> for UiRequest {
    fn from(u: c::UiRequest) -> Self {
        UiRequest {
            session_id: u.session_id,
            request_id: u.request_id,
            method: u.method,
            title: u.title,
            message: u.message,
            options: u.options,
            placeholder: u.placeholder,
            prefill: u.prefill,
            is_ask: u.is_ask,
            multi: u.multi,
        }
    }
}

#[derive(uniffi::Enum, Clone)]
pub enum UiResponse {
    Value { value: String },
    Confirmed { yes: bool },
    Cancelled,
}

#[derive(uniffi::Record, Clone)]
pub struct PanelTab {
    pub id: String,
    pub kind: String,
    /// The tab's `state` object as JSON text.
    pub state_json: String,
}

#[derive(uniffi::Record, Clone)]
pub struct PanelLayout {
    pub active: Option<String>,
    pub maximized: bool,
    pub tabs: Vec<PanelTab>,
}

impl From<proto::PanelLayout> for PanelLayout {
    fn from(l: proto::PanelLayout) -> Self {
        PanelLayout {
            active: l.active,
            maximized: l.maximized,
            tabs: l
                .tabs
                .into_iter()
                .map(|t| PanelTab {
                    id: t.id,
                    kind: t.kind,
                    state_json: serde_json::Value::Object(t.state).to_string(),
                })
                .collect(),
        }
    }
}

impl From<PanelLayout> for proto::PanelLayout {
    fn from(l: PanelLayout) -> Self {
        proto::PanelLayout {
            active: l.active,
            maximized: l.maximized,
            tabs: l
                .tabs
                .into_iter()
                .map(|t| proto::PanelTab {
                    id: t.id,
                    kind: t.kind,
                    state: match serde_json::from_str(&t.state_json) {
                        Ok(serde_json::Value::Object(m)) => m,
                        _ => Default::default(),
                    },
                })
                .collect(),
        }
    }
}

#[derive(uniffi::Record, Clone)]
pub struct SessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub running: bool,
    pub model: Option<String>,
}

impl From<c::SessionInfo> for SessionInfo {
    fn from(s: c::SessionInfo) -> Self {
        SessionInfo { id: s.id, title: s.title, cwd: s.cwd, running: s.running, model: s.model }
    }
}

#[derive(uniffi::Record, Clone)]
pub struct CreateSession {
    pub cwd: String,
    pub branch: Option<String>,
    pub worktree: bool,
    pub mode: SessionMode,
    pub prompt: String,
    pub title: Option<String>,
}

// ---- events ------------------------------------------------------------

#[derive(uniffi::Enum, Clone)]
pub enum ConnectionState {
    Connecting,
    Connected,
    Offline { error: String },
    Unsupported { reason: String },
}

impl From<c::ConnectionState> for ConnectionState {
    fn from(s: c::ConnectionState) -> Self {
        match s {
            c::ConnectionState::Connecting => ConnectionState::Connecting,
            c::ConnectionState::Connected => ConnectionState::Connected,
            c::ConnectionState::Offline { error } => ConnectionState::Offline { error },
            c::ConnectionState::Unsupported { reason } => ConnectionState::Unsupported { reason },
        }
    }
}

#[derive(uniffi::Enum, Clone)]
pub enum ClientEvent {
    Connection { state: ConnectionState },
    Welcome { host_name: String, platform: String, local: bool, pi_version: String },
    Inbox,
    Session { session_id: String, change: SessionChange },
    SessionInfo { info: SessionInfo },
    UiRequest { request: UiRequest },
    UiClosed { session_id: String, request_id: String },
    Queue { session_id: String },
    PanelLayout { session_id: String, layout: PanelLayout },
    SessionCreated { session_id: String, cwd: String },
    TerminalOutput { terminal_id: String, data: Vec<u8>, reset: bool },
    TerminalExit { terminal_id: String, code: i32 },
    Outbox { pending: u32 },
    Error { command_id: Option<String>, message: String },
}

impl From<c::ClientEvent> for ClientEvent {
    fn from(e: c::ClientEvent) -> Self {
        use c::ClientEvent as E;
        match e {
            E::Connection(s) => ClientEvent::Connection { state: s.into() },
            E::Welcome { host_name, platform, local, pi_version } => {
                ClientEvent::Welcome { host_name, platform, local, pi_version }
            }
            E::Inbox => ClientEvent::Inbox,
            E::Session { session_id, change } => {
                ClientEvent::Session { session_id, change: change.into() }
            }
            E::SessionInfo(i) => ClientEvent::SessionInfo { info: i.into() },
            E::UiRequest(u) => ClientEvent::UiRequest { request: u.into() },
            E::UiClosed { session_id, request_id } => ClientEvent::UiClosed { session_id, request_id },
            E::Queue { session_id } => ClientEvent::Queue { session_id },
            E::PanelLayout { session_id, layout } => {
                ClientEvent::PanelLayout { session_id, layout: layout.into() }
            }
            E::SessionCreated { session_id, cwd } => ClientEvent::SessionCreated { session_id, cwd },
            E::TerminalOutput { terminal_id, data, reset } => {
                ClientEvent::TerminalOutput { terminal_id, data, reset }
            }
            E::TerminalExit { terminal_id, code } => ClientEvent::TerminalExit { terminal_id, code },
            E::Outbox { pending } => ClientEvent::Outbox { pending: pending as u32 },
            E::Error { command_id, message } => ClientEvent::Error { command_id, message },
        }
    }
}

/// Called on the client's runtime thread; hop to the main thread before touching UI.
#[uniffi::export(with_foreign)]
pub trait ClientListener: Send + Sync {
    fn on_event(&self, event: ClientEvent);
}

struct Bridge(Arc<dyn ClientListener>);

impl c::ClientListener for Bridge {
    fn on_event(&self, event: c::ClientEvent) {
        self.0.on_event(event.into());
    }
}

#[derive(uniffi::Record, Clone)]
pub struct HttpResult {
    /// 0 when the request failed before a response (see `error`).
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
    pub error: Option<String>,
}

#[uniffi::export(with_foreign)]
pub trait HttpCallback: Send + Sync {
    fn on_done(&self, result: HttpResult);
}

// ---- the client --------------------------------------------------------

#[derive(uniffi::Object)]
pub struct Client {
    inner: c::Client,
}

#[uniffi::export]
impl Client {
    #[uniffi::constructor]
    pub fn connect(host: HostConfig, paths: &Paths, listener: Arc<dyn ClientListener>) -> Arc<Client> {
        Arc::new(Client { inner: c::Client::connect(host.into(), &paths.inner, Arc::new(Bridge(listener))) })
    }

    pub fn host(&self) -> HostConfig {
        self.inner.host().into()
    }
    pub fn state(&self) -> ConnectionState {
        self.inner.state().into()
    }
    pub fn inbox(&self, show_archived: bool) -> InboxSnapshot {
        let mut m = self.inner.inbox();
        m.set_show_archived(show_archived);
        snapshot(&m)
    }
    /// Display-order navigation, so J/K and ]/[ match every client.
    pub fn inbox_next(&self, id: String, show_archived: bool) -> Option<String> {
        let mut m = self.inner.inbox();
        m.set_show_archived(show_archived);
        m.next(&id).map(|r| r.id.clone())
    }
    pub fn inbox_prev(&self, id: String, show_archived: bool) -> Option<String> {
        let mut m = self.inner.inbox();
        m.set_show_archived(show_archived);
        m.prev(&id).map(|r| r.id.clone())
    }
    pub fn inbox_next_needs_you(&self, after: Option<String>) -> Option<String> {
        self.inner.inbox().next_needs_you(after.as_deref()).map(|r| r.id.clone())
    }
    pub fn inbox_prev_needs_you(&self, before: Option<String>) -> Option<String> {
        self.inner.inbox().prev_needs_you(before.as_deref()).map(|r| r.id.clone())
    }

    pub fn create_session(&self, params: CreateSession) -> String {
        self.inner.create_session(c::CreateSession {
            cwd: params.cwd,
            branch: params.branch,
            worktree: params.worktree,
            mode: params.mode.into(),
            prompt: params.prompt,
            images: Vec::new(),
            title: params.title,
        })
    }
    pub fn open_session(&self, session_id: String) {
        self.inner.open_session(&session_id)
    }
    pub fn close_session(&self, session_id: String) {
        self.inner.close_session(&session_id)
    }
    pub fn blocks(&self, session_id: String) -> Vec<Block> {
        self.inner.blocks(&session_id).into_iter().map(Into::into).collect()
    }
    /// Blocks `[start, start + count)`, clamped; keeps big sessions cheap to cross the bridge.
    pub fn blocks_range(&self, session_id: String, start: u32, count: u32) -> Vec<Block> {
        self.inner
            .blocks(&session_id)
            .into_iter()
            .skip(start as usize)
            .take(count as usize)
            .map(Into::into)
            .collect()
    }
    pub fn block_count(&self, session_id: String) -> u32 {
        self.inner.blocks(&session_id).len() as u32
    }
    pub fn session_info(&self, session_id: String) -> Option<SessionInfo> {
        self.inner.session_info(&session_id).map(Into::into)
    }
    pub fn pending_ui(&self, session_id: String) -> Vec<UiRequest> {
        self.inner.pending_ui(&session_id).into_iter().map(Into::into).collect()
    }
    pub fn prompt(&self, session_id: String, text: String) {
        self.inner.prompt(&session_id, &text, Vec::new(), picode_core::config::MidRun::Steer)
    }
    pub fn abort(&self, session_id: String) {
        self.inner.abort(&session_id)
    }
    pub fn resolve(&self, session_id: String) {
        self.inner.resolve(&session_id)
    }
    pub fn archive(&self, session_id: String) {
        self.inner.archive(&session_id)
    }
    pub fn toggle_agents(&self, session_id: String) -> bool {
        self.inner.toggle_agents(&session_id)
    }
    pub fn mark_unread(&self, session_id: String) {
        self.inner.mark_unread(&session_id)
    }
    pub fn respond_ui(&self, session_id: String, request_id: String, response: UiResponse) {
        let r = match response {
            UiResponse::Value { value } => c::UiResponse::Value(value),
            UiResponse::Confirmed { yes } => c::UiResponse::Confirmed(yes),
            UiResponse::Cancelled => c::UiResponse::Cancelled,
        };
        self.inner.respond_ui(&session_id, &request_id, r)
    }
    pub fn set_panel_layout(&self, session_id: String, layout: PanelLayout) {
        self.inner.set_panel_layout(&session_id, layout.into())
    }
    pub fn set_activity(&self, focused: bool, session_ids: Vec<String>) {
        self.inner.set_activity(focused, session_ids)
    }

    /// `path` is the daemon route, e.g. `/git/status?session=<id>`. The callback runs on the client thread.
    pub fn http(&self, method: String, path: String, body: Option<String>, callback: Arc<dyn HttpCallback>) {
        self.inner.http(
            &method,
            &path,
            body,
            Box::new(move |r| {
                callback.on_done(match r {
                    Ok(h) => HttpResult { status: h.status, content_type: h.content_type, body: h.body, error: None },
                    Err(e) => HttpResult { status: 0, content_type: None, body: vec![], error: Some(e) },
                })
            }),
        )
    }

    pub fn terminal_open(&self, terminal_id: String, cwd: String, cols: u16, rows: u16) {
        self.inner.terminal_open(&terminal_id, &cwd, cols, rows)
    }
    /// A terminal with lazygit in it instead of a shell: the git tab on the Mac.
    pub fn lazygit_open(&self, terminal_id: String, cwd: String, cols: u16, rows: u16) {
        self.inner.lazygit_open(&terminal_id, &cwd, cols, rows)
    }
    pub fn terminal_input(&self, terminal_id: String, data: Vec<u8>) {
        self.inner.terminal_input(&terminal_id, &data)
    }
    pub fn terminal_resize(&self, terminal_id: String, cols: u16, rows: u16) {
        self.inner.terminal_resize(&terminal_id, cols, rows)
    }
    pub fn terminal_detach(&self, terminal_id: String) {
        self.inner.terminal_detach(&terminal_id)
    }
    pub fn outbox_pending(&self) -> u32 {
        self.inner.outbox_pending() as u32
    }
}
