use serde_json::json;
use std::io::Write;
use std::os::unix::net::UnixListener;
use std::time::Duration;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn range(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

const WORDS: &[&str] = &[
    "the", "session", "daemon", "socket", "frame", "update", "render", "list", "model", "widget", "focus", "stream",
    "token", "agent", "transcript", "message", "scroll", "pane", "branch", "commit", "patch", "diff", "test",
    "build", "cache", "cursor", "entry", "leaf", "resume", "queue", "retry", "outbox", "keyboard", "shortcut",
    "browser", "terminal", "markdown", "paragraph", "because", "however", "should", "return", "value", "handle",
];

fn sentence(r: &mut Rng) -> String {
    let n = 5 + r.range(14);
    let mut s: Vec<&str> = (0..n).map(|_| WORDS[r.range(WORDS.len())]).collect();
    let first = s[0].to_string();
    let mut out = first[..1].to_uppercase() + &first[1..];
    for w in s.drain(1..) {
        out.push(' ');
        out.push_str(w);
    }
    out.push('.');
    out
}

fn paragraph(r: &mut Rng, max: usize) -> String {
    (0..1 + r.range(max)).map(|_| sentence(r)).collect::<Vec<_>>().join(" ")
}

fn code(r: &mut Rng) -> String {
    let lines = 3 + r.range(12);
    let mut s = String::from("```\n");
    for i in 0..lines {
        s.push_str(&format!("{}let {} = {}({});\n", "    ".repeat(i % 3), WORDS[r.range(WORDS.len())], WORDS[r.range(WORDS.len())], i));
    }
    s.push_str("```");
    s
}

fn message(r: &mut Rng, i: usize) -> serde_json::Value {
    match r.range(10) {
        0..=2 => json!({"role":"user","text":paragraph(r, 3)}),
        3..=4 => json!({"role":"tool","text":format!("read src/{}/{}.ts ({} lines)", WORDS[r.range(WORDS.len())], WORDS[r.range(WORDS.len())], 10 + i % 400)}),
        5 => json!({"role":"assistant","text":format!("{}\n{}\n{}", paragraph(r, 2), code(r), paragraph(r, 2))}),
        _ => json!({"role":"assistant","text":paragraph(r, 12)}),
    }
}

fn main() {
    let path = std::env::var("S1_SOCK").unwrap_or("/tmp/picode-s1.sock".into());
    let _ = std::fs::remove_file(&path);
    let l = UnixListener::bind(&path).unwrap();
    eprintln!("fake-daemon on {path}");
    for conn in l.incoming() {
        let mut c = conn.unwrap();
        std::thread::spawn(move || {
            let mut r = Rng(0x9E3779B97F4A7C15);
            let mut send = |v: serde_json::Value| -> bool {
                let mut b = v.to_string().into_bytes();
                b.push(b'\n');
                c.write_all(&b).is_ok()
            };
            let sessions: Vec<_> = (0..30).map(|i| json!({"id":format!("s{i}"),"title":format!("Session {i}: {}", sentence(&mut r))})).collect();
            send(json!({"t":"sessions","items":sessions}));
            let msgs: Vec<_> = (0..2000).map(|i| message(&mut r, i)).collect();
            send(json!({"t":"transcript","items":msgs}));
            let mut n = 0;
            loop {
                n += 1;
                let id = format!("live{n}");
                if !send(json!({"t":"start","id":id,"role":"assistant"})) { return; }
                let tokens = 3000 + r.range(2500);
                for k in 0..tokens {
                    let mut tok = format!("{} ", WORDS[r.range(WORDS.len())]);
                    if k % 40 == 39 { tok.push_str("\n\n"); }
                    if !send(json!({"t":"tok","id":id,"text":tok})) { return; }
                    std::thread::sleep(Duration::from_millis(20));
                }
                send(json!({"t":"end","id":id}));
                std::thread::sleep(Duration::from_secs(1));
            }
        });
    }
}
