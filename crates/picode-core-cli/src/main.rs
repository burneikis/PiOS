//! Headless picode client: the same `picode_core::client` the apps use, driven
//! from a shell. Handy for scripts and for checking a daemon without a GUI.

use std::process::ExitCode;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use picode_core::client::*;
use picode_core::paths::Paths;
use picode_protocol::{InboxState, SessionMode, SessionRow};

const USAGE: &str = "usage: picode-core-cli [--home DIR] [--url URL --token T] COMMAND

commands:
  inbox                      the inbox, grouped
  watch [SECONDS]            print inbox changes as they come (until Ctrl-C)
  create --cwd DIR [--mode full|plain|bare] [--branch B] [--worktree] PROMPT
  prompt ID TEXT             send a prompt to a session
  asks                       pending dialogs in sessions that need you
  answer ID VALUE            answer the session's dialog (y/n for confirm)
  resolve ID                 mark a session resolved
  pair LINK                  add the machine `picode-daemon pair` printed LINK on
  forget HOST                remove a paired machine from hosts.toml";

const WAIT: Duration = Duration::from_secs(15);

struct Tap(Mutex<mpsc::Sender<ClientEvent>>);

impl ClientListener for Tap {
    fn on_event(&self, event: ClientEvent) {
        let _ = self.0.lock().unwrap().send(event);
    }
}

fn main() -> ExitCode {
    match run(std::env::args().skip(1).collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

struct Opts {
    home: Option<String>,
    url: Option<String>,
    token: Option<String>,
    rest: Vec<String>,
}

fn parse_global(args: Vec<String>) -> Result<Opts, String> {
    let mut o = Opts { home: None, url: None, token: None, rest: Vec::new() };
    let mut it = args.into_iter();
    while let Some(a) = it.next() {
        let mut value = |name: &str| it.next().ok_or_else(|| format!("{name} needs a value"));
        match a.as_str() {
            "--home" => o.home = Some(value("--home")?),
            "--url" => o.url = Some(value("--url")?),
            "--token" => o.token = Some(value("--token")?),
            "-h" | "--help" => return Err(USAGE.into()),
            _ => o.rest.push(a),
        }
    }
    Ok(o)
}

struct Session {
    client: Client,
    events: mpsc::Receiver<ClientEvent>,
}

impl Session {
    fn wait(&self, what: &str, cond: impl Fn(&Client) -> bool) -> Result<(), String> {
        let start = Instant::now();
        while start.elapsed() < WAIT {
            if cond(&self.client) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        match self.client.state() {
            ConnectionState::Offline { error } => Err(format!("timed out waiting for {what}: offline ({error})")),
            _ => Err(format!("timed out waiting for {what}")),
        }
    }

    fn ready(&self) -> Result<(), String> {
        self.wait("the daemon", |c| c.state() == ConnectionState::Connected)?;
        // The snapshot arrives right after the welcome.
        self.wait("the inbox", |c| !c.inbox().rows().is_empty())
    }
}

fn run(args: Vec<String>) -> Result<(), String> {
    let o = parse_global(args)?;
    let Some((cmd, rest)) = o.rest.split_first() else { return Err(USAGE.into()) };
    let paths = match &o.home {
        Some(h) => Paths::at(h),
        None => Paths::from_env(),
    };
    match (cmd.as_str(), rest) {
        ("pair", [link]) => {
            let label = std::fs::read_to_string("/etc/hostname").unwrap_or_default();
            let label = Some(label.trim()).filter(|l| !l.is_empty()).unwrap_or("picode");
            let host = pair::pair(&paths, link, label)?;
            println!("paired with {} ({}); restart picode to see it", host.name, host.id);
            return Ok(());
        }
        ("forget", [id]) => {
            pair::forget(&paths, id)?;
            println!("forgot {id}");
            return Ok(());
        }
        ("pair", _) => return Err("usage: pair LINK".into()),
        ("forget", _) => return Err("usage: forget HOST".into()),
        _ => {}
    }
    let host = match (&o.url, &o.token) {
        (Some(url), Some(token)) => HostConfig {
            id: "direct".into(),
            name: url.clone(),
            group: "Personal".into(),
            kind: HostKind::Direct { url: url.clone(), token: token.clone() },
        },
        (None, None) => HostConfig {
            id: "local".into(),
            name: "This machine".into(),
            group: "Personal".into(),
            kind: HostKind::Local { socket: paths.socket() },
        },
        _ => return Err("--url and --token go together".into()),
    };
    let (tx, events) = mpsc::channel();
    let client = Client::connect(host, &paths, Arc::new(Tap(Mutex::new(tx))));
    let s = Session { client, events };

    match cmd.as_str() {
        "inbox" => {
            s.ready()?;
            print_inbox(&s.client);
        }
        "watch" => {
            let limit = rest.first().and_then(|v| v.parse::<u64>().ok()).map(Duration::from_secs);
            watch(&s, limit);
        }
        "create" => create(&s, rest)?,
        "prompt" => {
            let [id, text] = rest else { return Err("usage: prompt ID TEXT".into()) };
            s.ready()?;
            s.client.prompt(id, text, Vec::new(), picode_core::config::MidRun::Steer);
            s.wait("the daemon to take the prompt", |c| c.outbox_pending() == 0)?;
            println!("sent");
        }
        "resolve" => {
            let [id] = rest else { return Err("usage: resolve ID".into()) };
            s.ready()?;
            s.client.resolve(id);
            s.wait("the daemon to take it", |c| c.outbox_pending() == 0)?;
            println!("resolved {id}");
        }
        "asks" => {
            s.ready()?;
            asks(&s)?;
        }
        "answer" => {
            let [id, value] = rest else { return Err("usage: answer ID VALUE".into()) };
            answer(&s, id, value)?;
        }
        other => return Err(format!("unknown command {other:?}\n{USAGE}")),
    }
    Ok(())
}

fn short(id: &str) -> &str {
    &id[..id.len().min(14)]
}

fn row_line(r: &SessionRow) -> String {
    let reason = r.needs_reason.as_ref().map(|n| format!(" [{n:?}]")).unwrap_or_default();
    format!("{:<14} {:<5} {}{} :: {}", short(&r.id), mode(&r.mode), r.title, reason, r.last_line.as_str())
}

fn mode(m: &SessionMode) -> &'static str {
    match m {
        SessionMode::Full => "full",
        SessionMode::Plain => "plain",
        SessionMode::Bare => "bare",
    }
}

fn print_inbox(client: &Client) {
    let model = client.inbox();
    for g in model.groups() {
        if g.rows.is_empty() {
            continue;
        }
        println!("{} ({})", g.label, g.rows.len());
        for r in g.rows {
            println!("  {}", row_line(r));
        }
    }
}

fn watch(s: &Session, limit: Option<Duration>) {
    let start = Instant::now();
    let mut seen: std::collections::HashMap<String, String> = Default::default();
    while limit.is_none_or(|l| start.elapsed() < l) {
        let Ok(e) = s.events.recv_timeout(Duration::from_millis(200)) else { continue };
        match e {
            ClientEvent::Connection(c) => println!("connection: {c:?}"),
            ClientEvent::Welcome { host_name, pi_version, .. } => println!("welcome: {host_name} (pi {pi_version})"),
            ClientEvent::Inbox => {
                let model = s.client.inbox();
                let mut now: std::collections::HashMap<String, String> = Default::default();
                for r in model.rows() {
                    let line = format!("{:?} {}", r.state, row_line(r));
                    if seen.get(&r.id) != Some(&line) {
                        println!("{line}");
                    }
                    now.insert(r.id.clone(), line);
                }
                for id in seen.keys().filter(|k| !now.contains_key(*k)) {
                    println!("removed {}", short(id));
                }
                seen = now;
            }
            ClientEvent::Error { message, .. } => eprintln!("error: {message}"),
            _ => {}
        }
    }
}

fn create(s: &Session, args: &[String]) -> Result<(), String> {
    let (mut cwd, mut m, mut branch, mut worktree, mut prompt) = (None, SessionMode::Plain, None, false, None);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--cwd" => cwd = it.next().cloned(),
            "--branch" => branch = it.next().cloned(),
            "--worktree" => worktree = true,
            "--mode" => {
                m = match it.next().map(String::as_str) {
                    Some("full") => SessionMode::Full,
                    Some("plain") => SessionMode::Plain,
                    Some("bare") => SessionMode::Bare,
                    other => return Err(format!("--mode full|plain|bare, not {other:?}")),
                }
            }
            _ => prompt = Some(a.clone()),
        }
    }
    let (Some(cwd), Some(prompt)) = (cwd, prompt) else { return Err("usage: create --cwd DIR [--mode M] PROMPT".into()) };
    s.ready()?;
    let id = s.client.create_session(CreateSession { cwd, branch, worktree, mode: m, prompt, images: Vec::new(), title: None });
    s.wait("the session to be created", |c| c.outbox_pending() == 0)?;
    println!("created {id}");
    Ok(())
}

/// Opens every session that needs you and waits for its dialog, if any.
fn asks(s: &Session) -> Result<(), String> {
    let ids: Vec<String> =
        s.client.inbox().rows().iter().filter(|r| r.state == InboxState::NeedsYou).map(|r| r.id.clone()).collect();
    for id in &ids {
        s.client.open_session(id);
    }
    for id in &ids {
        s.wait("a session to load", |c| c.is_synced(id))?;
    }
    // Dialogs are resent after the subscription is confirmed.
    std::thread::sleep(Duration::from_millis(300));
    let mut any = false;
    for id in &ids {
        for ui in s.client.pending_ui(id) {
            any = true;
            print_ui(&ui);
        }
    }
    if !any {
        println!("nothing is waiting for you");
    }
    Ok(())
}

fn print_ui(ui: &UiRequest) {
    println!("{} [{}{}] {}", short(&ui.session_id), ui.method, if ui.multi { ", multi" } else { "" }, ui.title);
    if let Some(m) = &ui.message {
        println!("    {m}");
    }
    for o in &ui.options {
        println!("    - {o}");
    }
}

fn answer(s: &Session, id: &str, value: &str) -> Result<(), String> {
    s.ready()?;
    s.client.open_session(id);
    s.wait("the session to load", |c| c.is_synced(id))?;
    s.wait("a dialog", |c| !c.pending_ui(id).is_empty())?;
    let ui = s.client.pending_ui(id).remove(0);
    let response = match ui.method.as_str() {
        "confirm" => UiResponse::Confirmed(matches!(value, "y" | "yes" | "true")),
        _ => UiResponse::Value(value.to_string()),
    };
    s.client.respond_ui(id, &ui.request_id, response);
    s.wait("the dialog to close", |c| c.pending_ui(id).is_empty())?;
    println!("answered {:?} with {value:?}", ui.title);
    Ok(())
}
