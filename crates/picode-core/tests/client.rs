//! The client against a real daemon (TypeScript, over the stub pi) in a temp
//! dir. Never touches ~/.picode or a real pi.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use picode_core::client::*;
use picode_core::config::MidRun;
use picode_core::paths::Paths;
use picode_protocol::{InboxState, SessionMode};

const WAIT: Duration = Duration::from_secs(20);

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap()
}

fn runner() -> PathBuf {
    repo_root().join("packages/server/test/run-picode-daemon.ts")
}

fn node() -> String {
    std::env::var("PICODE_NODE").unwrap_or_else(|_| "node".into())
}

struct Daemon {
    child: Child,
    _stdin: Option<ChildStdin>,
    repo: PathBuf,
}

impl Daemon {
    /// Starts the test daemon on `dir` (its home is `dir/home`) and waits for it to listen.
    fn start(dir: &Path) -> Daemon {
        let mut child = Command::new(node())
            .arg(runner())
            .arg(dir)
            .arg("--stdin-exit")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start node");
        let stdin = child.stdin.take();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).expect("daemon banner");
        let info: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_else(|e| panic!("banner {line:?}: {e}"));
        Daemon { repo: PathBuf::from(info["repo"].as_str().unwrap()), child, _stdin: stdin }
    }

    /// SIGKILL: no clean shutdown, as a crash.
    fn kill9(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.kill9();
    }
}

#[derive(Default)]
struct Collector {
    events: Mutex<Vec<ClientEvent>>,
}

impl ClientListener for Collector {
    fn on_event(&self, event: ClientEvent) {
        self.events.lock().unwrap().push(event);
    }
}

impl Collector {
    fn all(&self) -> Vec<ClientEvent> {
        self.events.lock().unwrap().clone()
    }
}

struct Rig {
    // Declared first so the client is dropped before the directory goes.
    client: Client,
    events: Arc<Collector>,
    paths: Paths,
    _tmp: Option<tempfile::TempDir>,
}

fn local_host(paths: &Paths) -> HostConfig {
    HostConfig {
        id: "local".into(),
        name: "This machine".into(),
        group: "Personal".into(),
        kind: HostKind::Local { socket: paths.socket() },
    }
}

impl Rig {
    fn with_dir(dir: &Path, tmp: Option<tempfile::TempDir>) -> Rig {
        let paths = Paths::at(dir.join("home"));
        let events = Arc::new(Collector::default());
        let client = Client::connect_with(
            local_host(&paths),
            &paths,
            events.clone(),
            ClientOptions { autostart: false, daemon_command: None },
        );
        Rig { client, events, paths, _tmp: tmp }
    }

    fn start() -> (Daemon, Rig) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_path_buf();
        let daemon = Daemon::start(&dir);
        let rig = Rig::with_dir(&dir, Some(tmp));
        rig.wait("connected", |r| r.client.state() == ConnectionState::Connected);
        (daemon, rig)
    }

    fn wait(&self, what: &str, cond: impl Fn(&Rig) -> bool) {
        let start = Instant::now();
        while start.elapsed() < WAIT {
            if cond(self) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("timed out waiting for {what}\nevents: {:#?}", tail(self.events.all()));
    }

    fn wait_event(&self, what: &str, m: impl Fn(&ClientEvent) -> bool) {
        self.wait(what, |r| r.events.all().iter().any(&m));
    }

    fn wait_inbox_row(&self, id: &str) -> picode_protocol::SessionRow {
        self.wait(&format!("inbox row {id}"), |r| r.client.inbox().get(id).is_some());
        self.client.inbox().get(id).unwrap().clone()
    }

    fn texts(&self, id: &str) -> Vec<(String, String)> {
        self.client
            .blocks(id)
            .into_iter()
            .map(|b| {
                let k = match b.kind {
                    BlockKind::User => "user",
                    BlockKind::Assistant => "assistant",
                    BlockKind::Code { .. } => "code",
                    BlockKind::Thinking => "thinking",
                    BlockKind::Tool { .. } => "tool",
                    BlockKind::Notice { .. } => "notice",
                    BlockKind::Image { .. } => "image",
                };
                (k.to_string(), b.text)
            })
            .collect()
    }

    fn open(&self, id: &str) {
        self.client.open_session(id);
        self.wait(&format!("{id} synced"), |r| r.client.is_synced(id));
    }
}

fn tail(mut v: Vec<ClientEvent>) -> Vec<ClientEvent> {
    let n = v.len().saturating_sub(25);
    v.drain(..n);
    v
}

fn create(rig: &Rig, daemon_repo: &Path, mode: SessionMode, prompt: &str) -> String {
    let id = rig.client.create_session(CreateSession {
        cwd: daemon_repo.to_string_lossy().into_owned(),
        branch: None,
        worktree: false,
        mode,
        prompt: prompt.into(),
        images: Vec::new(),
        title: None,
    });
    rig.wait_event("SessionCreated", |e| matches!(e, ClientEvent::SessionCreated { session_id, .. } if *session_id == id));
    id
}

#[test]
fn connects_and_inbox_snapshot_orders_through_the_model() {
    let (daemon, rig) = Rig::start();
    rig.wait_event("inbox", |e| matches!(e, ClientEvent::Inbox));

    let events = rig.events.all();
    let pos = |m: &dyn Fn(&ClientEvent) -> bool| events.iter().position(m).unwrap();
    let connecting = pos(&|e| matches!(e, ClientEvent::Connection(ConnectionState::Connecting)));
    let connected = pos(&|e| matches!(e, ClientEvent::Connection(ConnectionState::Connected)));
    let welcome = pos(&|e| matches!(e, ClientEvent::Welcome { .. }));
    let inbox = pos(&|e| matches!(e, ClientEvent::Inbox));
    assert!(connecting < connected && connected < welcome && welcome < inbox, "{events:?}");
    match &events[welcome] {
        ClientEvent::Welcome { local, pi_version, .. } => assert!(*local && !pi_version.is_empty()),
        _ => unreachable!(),
    }

    let model = rig.client.inbox();
    assert!(model.get("seed-tui-1").is_some() && model.get("seed-long").is_some());
    // A needs-you row sorts above idle ones: make one by asking.
    let ask = create(&rig, &daemon.repo, SessionMode::Full, "ASK_USER");
    rig.wait("needs_you row", |r| r.client.inbox().get(&ask).is_some_and(|row| row.state == InboxState::NeedsYou));
    let model = rig.client.inbox();
    let rows = model.rows();
    assert_eq!(rows[0].id, ask, "needs you comes first");
    let groups = model.groups();
    assert_eq!(groups[0].label, "Needs you");
    assert!(groups.iter().any(|g| g.label == "Resolved"));
}

#[test]
fn create_session_shows_in_the_inbox_and_replies() {
    let (daemon, rig) = Rig::start();
    let id = create(&rig, &daemon.repo, SessionMode::Plain, "hello there");
    let row = rig.wait_inbox_row(&id);
    assert_eq!(row.mode, SessionMode::Plain);
    assert_eq!(rig.client.outbox_pending(), 0, "the reply removed the entry");

    rig.open(&id);
    rig.wait("reply blocks", |r| {
        let t = r.texts(&id);
        t.contains(&("user".into(), "hello there".into())) && t.contains(&("assistant".into(), "echo: hello there".into()))
    });
}

#[test]
fn open_shows_blocks_of_a_seeded_session() {
    let (_daemon, rig) = Rig::start();
    rig.wait_inbox_row("seed-tui-1");
    rig.open("seed-tui-1");
    assert_eq!(
        rig.texts("seed-tui-1"),
        vec![("user".into(), "seeded question".into()), ("assistant".into(), "done from the TUI".into())]
    );
    let blocks = rig.client.blocks("seed-tui-1");
    assert_eq!(blocks[0].id, "seed-tui-1-1:0");
    assert!(rig.events.all().iter().any(|e| matches!(e, ClientEvent::Session { change: SessionChange::Reset, .. })));
    assert!(rig.client.session_info("seed-tui-1").is_some());
    rig.client.close_session("seed-tui-1");
    assert!(rig.client.blocks("seed-tui-1").is_empty());
}

#[test]
fn long_transcripts_load_tail_first_then_page_back() {
    let (_daemon, rig) = Rig::start();
    rig.open("seed-long");
    rig.wait("all 600 blocks", |r| r.client.blocks("seed-long").len() == 600);
    let blocks = rig.client.blocks("seed-long");
    assert_eq!(blocks[0].text, "question 0");
    assert_eq!(blocks[599].text, "answer 599");
    assert_eq!(blocks[0].id, "long-0:0");
    // Blocks are readable a moment before their events are delivered.
    let first_page_back = SessionChange::Insert { index: 0, count: 200 };
    rig.wait_event("the page before", |e| matches!(e, ClientEvent::Session { change, .. } if *change == first_page_back));
    let changes: Vec<SessionChange> = rig
        .events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::Session { session_id, change } if session_id == "seed-long" => Some(change),
            _ => None,
        })
        .collect();
    assert_eq!(changes[0], SessionChange::Reset);
}

#[test]
fn prompt_streams_into_tail_blocks_and_entries_replace_live_ones() {
    let (daemon, rig) = Rig::start();
    let id = create(&rig, &daemon.repo, SessionMode::Plain, "one");
    rig.open(&id);
    rig.wait("first reply", |r| r.texts(&id).iter().any(|(_, t)| t == "echo: one"));
    // Let the turn settle and its entries land.
    rig.wait("idle", |r| r.client.session_info(&id).is_some_and(|i| !i.running));
    rig.wait("entries for the first turn", |r| r.client.blocks(&id).iter().all(|b| !b.id.starts_with("live:")));
    let before = rig.client.blocks(&id);
    let marker = rig.events.all().len();

    rig.client.prompt(&id, "a longer second prompt so the reply streams in several deltas", Vec::new(), MidRun::FollowUp);
    rig.wait("second reply", |r| {
        r.texts(&id).iter().any(|(_, t)| t == "echo: a longer second prompt so the reply streams in several deltas")
    });
    rig.wait("entries replaced live blocks", |r| r.client.blocks(&id).iter().all(|b| !b.id.starts_with("live:")) && r.client.blocks(&id).len() == 4);

    let after = rig.client.blocks(&id);
    assert_eq!(&after[..before.len()], &before[..], "earlier blocks are untouched");
    for c in rig.events.all()[marker..].iter() {
        if let ClientEvent::Session { change, .. } = c {
            match change {
                SessionChange::Insert { index, .. } | SessionChange::Update { index } | SessionChange::Remove { index, .. } => {
                    assert!(*index >= before.len(), "{change:?} touched settled history")
                }
                SessionChange::Reset => panic!("a live turn must not reset"),
            }
        }
    }
    let infos: Vec<bool> = rig
        .events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::SessionInfo(i) if i.id == id => Some(i.running),
            _ => None,
        })
        .collect();
    assert!(infos.contains(&true) && infos.last() == Some(&false), "{infos:?}");
}

#[test]
fn answering_an_ask_user_dialog() {
    let (daemon, rig) = Rig::start();
    let id = create(&rig, &daemon.repo, SessionMode::Full, "ASK_USER please");
    rig.open(&id);
    rig.wait("pending dialog", |r| !r.client.pending_ui(&id).is_empty());
    let ui = rig.client.pending_ui(&id).remove(0);
    assert_eq!(ui.method, "select");
    assert!(ui.is_ask, "{ui:?}");
    assert!(!ui.multi);
    assert_eq!(ui.options, ["Last activity", "When they started", "Ask me per folder"]);
    assert!(ui.title.starts_with("Idle sessions"));

    rig.client.respond_ui(&id, &ui.request_id, UiResponse::Value("When they started".into()));
    rig.wait_event("UiClosed", |e| matches!(e, ClientEvent::UiClosed { request_id, .. } if *request_id == ui.request_id));
    assert!(rig.client.pending_ui(&id).is_empty());
    // The agent carries on with the answer.
    rig.wait("tool result with the answer", |r| {
        r.client.blocks(&id).iter().any(|b| matches!(&b.kind, BlockKind::Tool { name, status: ToolStatus::Ok, .. } if name == "ask_user") && b.text == "When they started")
    });
}

#[test]
fn http_git_status_over_the_socket() {
    let (_daemon, rig) = Rig::start();
    let (tx, rx) = std::sync::mpsc::channel();
    rig.client.http("GET", "/git/status?session=seed-tui-1", None, Box::new(move |r| tx.send(r).unwrap()));
    let res = rx.recv_timeout(WAIT).unwrap().expect("http");
    assert_eq!(res.status, 200);
    let body: serde_json::Value = serde_json::from_slice(&res.body).unwrap();
    assert_eq!(body["status"]["branch"], "main", "{body}");

    let (tx, rx) = std::sync::mpsc::channel();
    rig.client.http("GET", "/nope", None, Box::new(move |r| tx.send(r).unwrap()));
    let res = rx.recv_timeout(WAIT).unwrap();
    // Either an error frame or a 4xx answer, never a hang.
    assert!(res.map(|r| r.status >= 400).unwrap_or(true));
}

#[test]
fn terminal_open_input_echo_and_detach() {
    let (daemon, rig) = Rig::start();
    rig.client.terminal_open("t1", &daemon.repo.to_string_lossy(), 80, 24);
    rig.client.terminal_input("t1", b"echo picode-$((20+22))\n");
    let output = |r: &Rig| {
        r.events
            .all()
            .into_iter()
            .filter_map(|e| match e {
                ClientEvent::TerminalOutput { data, .. } => Some(String::from_utf8_lossy(&data).into_owned()),
                _ => None,
            })
            .collect::<String>()
    };
    rig.wait("echo output", |r| output(r).contains("picode-42"));
    assert!(rig.events.all().iter().any(|e| matches!(e, ClientEvent::TerminalOutput { reset: true, .. })));
    rig.client.terminal_resize("t1", 100, 30);
    rig.client.terminal_detach("t1");
    // Re-attaching replays the scrollback from the start.
    let seen = output(&rig).len();
    rig.client.terminal_open("t1", &daemon.repo.to_string_lossy(), 80, 24);
    rig.wait("replay", |r| output(r).len() > seen);
    assert!(output(&rig)[seen..].contains("picode-42"));
}

#[test]
fn outbox_replays_after_the_daemon_is_killed_and_restarted() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().to_path_buf();
    let mut daemon = Daemon::start(&dir);
    let rig = Rig::with_dir(&dir, Some(tmp));
    rig.wait("connected", |r| r.client.state() == ConnectionState::Connected);
    let repo = daemon.repo.clone();

    let id = create(&rig, &repo, SessionMode::Plain, "before the crash");
    rig.open(&id);
    rig.wait("first reply", |r| r.texts(&id).iter().any(|(_, t)| t == "echo: before the crash"));
    rig.wait("idle", |r| r.client.session_info(&id).is_some_and(|i| !i.running));
    rig.open("seed-tui-1");

    daemon.kill9();
    rig.wait("offline", |r| matches!(r.client.state(), ConnectionState::Offline { .. }));

    // While it is down: two prompts and a whole new session.
    rig.client.prompt(&id, "offline one", Vec::new(), MidRun::FollowUp);
    rig.client.prompt(&id, "offline two", Vec::new(), MidRun::FollowUp);
    let new_id = rig.client.create_session(CreateSession {
        cwd: repo.to_string_lossy().into_owned(),
        branch: None,
        worktree: false,
        mode: SessionMode::Plain,
        prompt: "created offline".into(),
        images: Vec::new(),
        title: None,
    });
    assert_eq!(rig.client.outbox_pending(), 3);
    assert_eq!(rig.client.unsent_prompts(&id), ["offline one", "offline two"]);
    let waiting = rig.client.waiting_prompts(&id);
    assert_eq!(waiting.len(), 2);
    assert!(waiting.iter().all(|w| w.waiting_for == WaitingFor::Connection));
    let outbox_file = rig.paths.client_state().join("local").join("outbox.json");
    let on_disk: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&outbox_file).unwrap()).unwrap();
    assert_eq!(on_disk["version"], 1);
    let entries = on_disk["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0]["text"], "offline one");
    assert_eq!(entries[1]["text"], "offline two");
    assert_eq!(entries[2]["type"], "session_create");
    assert!(entries[0]["messageId"].is_string() && entries[0]["commandId"].is_string());

    // Same home, same socket path.
    let daemon2 = Daemon::start(&dir);
    rig.wait("reconnected", |r| r.client.state() == ConnectionState::Connected);
    rig.wait("outbox drained", |r| r.client.outbox_pending() == 0);
    rig.wait_event("SessionCreated for the offline create", |e| {
        matches!(e, ClientEvent::SessionCreated { session_id, .. } if *session_id == new_id)
    });

    // Each prompt exactly once, in order, in the transcript.
    rig.wait("both replies", |r| {
        let t = r.texts(&id);
        t.contains(&("assistant".into(), "echo: offline one".into())) && t.contains(&("assistant".into(), "echo: offline two".into()))
    });
    rig.wait("settled", |r| r.client.session_info(&id).is_some_and(|i| !i.running) && r.client.blocks(&id).iter().all(|b| !b.id.starts_with("live:")));
    let users: Vec<String> = rig.texts(&id).into_iter().filter(|(k, _)| k == "user").map(|(_, t)| t).collect();
    assert_eq!(users, ["before the crash", "offline one", "offline two"]);
    let replies = rig.texts(&id).into_iter().filter(|(k, t)| k == "assistant" && t.starts_with("echo: offline")).count();
    assert_eq!(replies, 2);

    // And the same story from the daemon's side of the file, with a fresh
    // client that has no cached state at all.
    let fresh = Rig::with_dir(&dir, None);
    fresh.wait("connected", |r| r.client.state() == ConnectionState::Connected);
    fresh.open(&id);
    let users: Vec<String> = fresh.texts(&id).into_iter().filter(|(k, _)| k == "user").map(|(_, t)| t).collect();
    assert_eq!(users, ["before the crash", "offline one", "offline two"]);
    drop(fresh);

    // The created-offline session exists and answered.
    rig.wait_inbox_row(&new_id);
    rig.open(&new_id);
    rig.wait("offline create replied", |r| r.texts(&new_id).iter().any(|(_, t)| t == "echo: created offline"));

    // The connection states went Offline, then Connected.
    let states: Vec<ConnectionState> = rig
        .events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::Connection(s) => Some(s),
            _ => None,
        })
        .collect();
    let off = states.iter().position(|s| matches!(s, ConnectionState::Offline { .. })).expect("offline");
    assert!(states[off..].contains(&ConnectionState::Connected), "{states:?}");
    drop(daemon2);
}

#[test]
fn ensure_running_starts_the_daemon_when_the_socket_is_missing() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let script = dir.join("start-daemon.sh");
    std::fs::write(
        &script,
        format!("#!/bin/sh\nexec {} {} {}\n", node(), runner().display(), dir.display()),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let paths = Paths::at(dir.join("home"));
    assert!(!paths.socket().exists());
    // The one test that reads PICODE_DAEMON; the others pass `autostart: false`.
    std::env::set_var("PICODE_DAEMON", &script);
    let result = picode_core::client::daemon::ensure_running(&paths);
    std::env::remove_var("PICODE_DAEMON");
    result.expect("daemon started");
    assert!(std::os::unix::net::UnixStream::connect(paths.socket()).is_ok());
    assert!(paths.logs().join("daemon.log").exists(), "log opened for the detached daemon");
    // Already up: a second call is a plain connect.
    picode_core::client::daemon::ensure_running_with(&paths, Some(std::ffi::OsStr::new("/nonexistent"))).unwrap();

    // Stop it (the daemon exits when its socket's last stdin... it has none: signal it).
    let pid = pid_on_socket(dir);
    unsafe { libc_kill(pid) };
}

/// A client built with autostart brings its own daemon up.
#[test]
fn a_client_with_autostart_starts_the_daemon() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().to_path_buf();
    let script = dir.join("start-daemon.sh");
    std::fs::write(&script, format!("#!/bin/sh\nexec {} {} {}\n", node(), runner().display(), dir.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let paths = Paths::at(dir.join("home"));
    let events = Arc::new(Collector::default());
    let client = Client::connect_with(
        local_host(&paths),
        &paths,
        events.clone(),
        ClientOptions { autostart: true, daemon_command: Some(script.clone().into_os_string()) },
    );
    let start = Instant::now();
    while client.state() != ConnectionState::Connected {
        assert!(start.elapsed() < WAIT, "never connected: {:?}", events.all());
        std::thread::sleep(Duration::from_millis(50));
    }
    let pid = pid_on_socket(&dir);
    drop(client);
    unsafe { libc_kill(pid) };
}

/// The pid of whoever started under `dir`: found through its command line, so
/// only a process this test started is ever signalled.
fn pid_on_socket(dir: &Path) -> i32 {
    let out = Command::new("pgrep").arg("-f").arg(format!("run-picode-daemon.ts {}", dir.display())).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().next().and_then(|l| l.trim().parse().ok()).expect("daemon pid")
}

unsafe fn libc_kill(pid: i32) {
    let _ = Command::new("kill").arg(pid.to_string()).status();
}

#[test]
fn relay_hosts_are_unsupported_and_never_dialled() {
    let tmp = tempfile::tempdir().unwrap();
    let paths = Paths::at(tmp.path());
    let events = Arc::new(Collector::default());
    let host = HostConfig { id: "r".into(), name: "r".into(), group: "g".into(), kind: HostKind::Relay { url: "https://relay.example".into() } };
    let client = Client::connect(host, &paths, events.clone());
    let want = ConnectionState::Unsupported { reason: "relay: use the web app for now".into() };
    assert_eq!(client.state(), want);
    std::thread::sleep(Duration::from_millis(100));
    assert!(events.all().contains(&ClientEvent::Connection(want)));
    // Commands are harmless.
    client.prompt("s", "x", Vec::new(), MidRun::FollowUp);
    let (tx, rx) = std::sync::mpsc::channel();
    client.http("GET", "/x", None, Box::new(move |r| tx.send(r).unwrap()));
    assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap().is_err());
}

#[test]
fn a_prompt_sent_mid_run_waits_and_a_client_that_joins_later_sees_it() {
    let (daemon, rig) = Rig::start();
    let id = create(&rig, &daemon.repo, SessionMode::Plain, "TOOL_STORM 4");
    rig.open(&id);
    rig.wait("running", |r| r.client.session_info(&id).is_some_and(|i| i.running));
    rig.client.prompt(&id, "and then this", Vec::new(), MidRun::FollowUp);
    rig.client.prompt(&id, "no, this way", Vec::new(), MidRun::Steer);
    let expected = [
        WaitingPrompt { text: "no, this way".into(), waiting_for: WaitingFor::NextStep },
        WaitingPrompt { text: "and then this".into(), waiting_for: WaitingFor::RunEnd },
    ];
    rig.wait("the follow-up to wait", |r| r.client.waiting_prompts(&id) == expected);

    let late = Rig::with_dir(rig.paths.root.parent().unwrap(), None);
    late.wait("connected", |r| r.client.state() == ConnectionState::Connected);
    late.open(&id);
    assert_eq!(late.client.waiting_prompts(&id), expected);

    rig.wait("its reply", |r| r.texts(&id).iter().any(|(_, t)| t == "echo: and then this"));
    rig.wait("nothing left waiting", |r| r.client.waiting_prompts(&id).is_empty());
}

#[test]
fn images_reach_pi_with_the_first_prompt_and_later_ones() {
    let (daemon, rig) = Rig::start();
    let image = || vec![PromptImage { data: "iVBORw0KGgo=".into(), mime_type: "image/png".into() }];
    let id = rig.client.create_session(CreateSession {
        cwd: daemon.repo.to_string_lossy().into_owned(),
        branch: None,
        worktree: false,
        mode: SessionMode::Plain,
        prompt: "what is this".into(),
        images: image(),
        title: None,
    });
    rig.wait_event("created", |e| matches!(e, ClientEvent::SessionCreated { session_id, .. } if *session_id == id));
    rig.open(&id);
    let images = |r: &Rig| r.texts(&id).iter().filter(|(kind, _)| kind == "image").count();
    rig.wait("the first image", |r| images(r) == 1);
    rig.wait("idle", |r| r.client.session_info(&id).is_some_and(|i| !i.running));
    rig.client.prompt(&id, "", image(), MidRun::Steer);
    rig.wait("an image alone", |r| images(r) == 2);
}

#[test]
fn waiting_prompts_can_be_taken_back_and_never_run() {
    let (daemon, rig) = Rig::start();
    let id = create(&rig, &daemon.repo, SessionMode::Plain, "TOOL_STORM 4");
    rig.open(&id);
    rig.wait("running", |r| r.client.session_info(&id).is_some_and(|i| i.running));
    rig.client.prompt(&id, "later", Vec::new(), MidRun::FollowUp);
    rig.client.prompt(&id, "sooner", Vec::new(), MidRun::Steer);
    rig.wait("both to wait", |r| r.client.waiting_prompts(&id).len() == 2);
    let (tx, rx) = std::sync::mpsc::channel();
    rig.client.recall_prompts(&id, move |r| tx.send(r).unwrap());
    let texts: Vec<String> = rx.recv_timeout(WAIT).unwrap().unwrap().into_iter().map(|(t, _)| t).collect();
    assert_eq!(texts, ["sooner", "later"]);
    rig.wait("nothing waiting", |r| r.client.waiting_prompts(&id).is_empty());
    rig.wait("idle", |r| r.client.session_info(&id).is_some_and(|i| !i.running));
    assert!(!rig.texts(&id).iter().any(|(_, t)| t.contains("sooner") || t.contains("later")));
}

#[test]
fn context_is_known_without_waking_a_session_only_looked_at() {
    let (daemon, rig) = Rig::start();
    rig.open("seed-tui-1");
    rig.wait("its state", |r| r.client.session_info("seed-tui-1").is_some());
    assert!(!rig.client.session_info("seed-tui-1").unwrap().awake);

    let id = create(&rig, &daemon.repo, SessionMode::Plain, "hi");
    rig.open(&id);
    rig.wait("awake", |r| r.client.session_info(&id).is_some_and(|i| i.awake));
    let (tx, rx) = std::sync::mpsc::channel();
    rig.client.context_usage(&id, move |r| tx.send(r).unwrap());
    let usage = rx.recv_timeout(WAIT).unwrap().unwrap();
    assert_eq!(usage, ContextUsage { tokens: Some(24_000), window: Some(200_000), percent: Some(12.0) });
}
