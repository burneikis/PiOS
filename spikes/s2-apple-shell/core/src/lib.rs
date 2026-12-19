use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

uniffi::setup_scaffolding!();

#[derive(uniffi::Record, Clone)]
pub struct SessionInfo {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub message_count: u32,
}

#[derive(uniffi::Enum, Clone, Copy, PartialEq)]
pub enum Role {
    User,
    Assistant,
    Tool,
}

#[derive(uniffi::Record, Clone)]
pub struct Message {
    pub id: u32,
    pub role: Role,
    pub text: String,
}

/// Implemented in Swift; called from a Rust thread.
#[uniffi::export(with_foreign)]
pub trait StreamListener: Send + Sync {
    fn on_token(&self, token: String);
    fn on_done(&self);
}

#[derive(uniffi::Object)]
pub struct Core {
    cancel: Mutex<Arc<AtomicBool>>,
}

const WORDS: &[&str] = &[
    "the", "agent", "reads", "a", "file", "then", "runs", "tests", "and", "edits", "code", "while",
    "streaming", "tokens", "over", "the", "bridge", "without", "blocking", "the", "main", "thread",
];

fn body(i: u32) -> String {
    let n = 8 + (i * 7919) % 60;
    (0..n)
        .map(|k| WORDS[((i + k * 13) % WORDS.len() as u32) as usize])
        .collect::<Vec<_>>()
        .join(" ")
}

#[uniffi::export]
impl Core {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self { cancel: Mutex::new(Arc::new(AtomicBool::new(false))) })
    }

    pub fn list_sessions(&self) -> Vec<SessionInfo> {
        (0..40)
            .map(|i| SessionInfo {
                id: format!("s{i}"),
                title: format!("Session {i}: {}", &body(i)[..24.min(body(i).len())]),
                cwd: format!("~/Code/project-{}", i % 7),
                message_count: 2000,
            })
            .collect()
    }

    pub fn transcript(&self, _session_id: String) -> Vec<Message> {
        (0..2000)
            .map(|i| Message {
                id: i,
                role: match i % 3 { 0 => Role::User, 1 => Role::Assistant, _ => Role::Tool },
                text: format!("#{i} {}", body(i)),
            })
            .collect()
    }

    /// Spawns a thread emitting ~50 tokens/s (every 20 ms).
    pub fn start_stream(&self, listener: Arc<dyn StreamListener>, tokens: u32) {
        // A new stream stops the previous one: each stream owns its own flag.
        let cancel = Arc::new(AtomicBool::new(false));
        self.cancel.lock().unwrap().store(true, Ordering::SeqCst);
        *self.cancel.lock().unwrap() = cancel.clone();
        std::thread::spawn(move || {
            for i in 0..tokens {
                if cancel.load(Ordering::SeqCst) { break; }
                listener.on_token(format!("{} ", WORDS[(i as usize * 5) % WORDS.len()]));
                std::thread::sleep(Duration::from_millis(20));
            }
            listener.on_done();
        });
    }

    pub fn cancel_stream(&self) {
        self.cancel.lock().unwrap().store(true, Ordering::SeqCst);
    }
}
