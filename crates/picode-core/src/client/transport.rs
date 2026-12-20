//! The two ways to a daemon, one frame format: unix socket lines locally,
//! WebSocket text frames remotely. Both come out as a channel of frames, so
//! the client loop never cares which it has.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use super::hosts::HostKind;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// What the reader side hands to the client loop.
#[derive(Debug)]
pub enum Incoming {
    /// One frame's JSON text.
    Line(String),
    /// The connection ended; the text says why.
    Closed(String),
}

/// Where frames go out.
#[derive(Clone)]
pub struct ConnTx {
    out: mpsc::UnboundedSender<String>,
}

impl ConnTx {
    /// Queues a frame; false when the writer is already gone.
    pub fn send(&self, frame: &serde_json::Value) -> bool {
        self.out.send(frame.to_string()).is_ok()
    }
}

/// Stops the reader and writer tasks when dropped.
pub struct Guard(Vec<JoinHandle<()>>);

impl Drop for Guard {
    fn drop(&mut self) {
        for t in &self.0 {
            t.abort();
        }
    }
}

/// An open connection: frames out through `tx`, frames in from `rx`. Kept as
/// separate fields so a loop can wait on `rx` while handlers use `tx`.
pub struct Connection {
    pub tx: ConnTx,
    pub rx: mpsc::UnboundedReceiver<Incoming>,
    pub guard: Guard,
}

pub async fn connect(kind: &HostKind) -> Result<Connection, String> {
    match kind {
        HostKind::Local { socket } => connect_unix(socket).await,
        HostKind::Direct { url, .. } => connect_ws(url).await,
        HostKind::Relay { .. } => Err("relay: use the web app for now".into()),
    }
}

async fn connect_unix(path: &std::path::Path) -> Result<Connection, String> {
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::UnixStream::connect(path))
        .await
        .map_err(|_| format!("timed out connecting to {}", path.display()))?
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let (mut read, mut write) = stream.into_split();
    let (in_tx, rx) = mpsc::unbounded_channel();
    let (out, mut out_rx) = mpsc::unbounded_channel::<String>();

    let reader_tx = in_tx.clone();
    let reader = tokio::spawn(async move {
        let mut framer = LineFramer::default();
        let mut buf = vec![0u8; 64 * 1024];
        let why = loop {
            match read.read(&mut buf).await {
                Ok(0) => break "socket closed".to_string(),
                Ok(n) => {
                    for line in framer.push(&buf[..n]) {
                        if reader_tx.send(Incoming::Line(line)).is_err() {
                            return;
                        }
                    }
                }
                Err(e) => break e.to_string(),
            }
        };
        let _ = reader_tx.send(Incoming::Closed(why));
    });
    let writer = tokio::spawn(async move {
        while let Some(mut line) = out_rx.recv().await {
            line.push('\n');
            if let Err(e) = write.write_all(line.as_bytes()).await {
                let _ = in_tx.send(Incoming::Closed(e.to_string()));
                return;
            }
        }
    });
    Ok(Connection { tx: ConnTx { out }, rx, guard: Guard(vec![reader, writer]) })
}

/// `http://h:p` is accepted for `ws://h:p/ws`: what a pairing link gives.
pub fn ws_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://").ok_or_else(|| format!("not a URL: {url}"))?;
    let scheme = match scheme {
        "ws" | "http" => "ws",
        other => return Err(format!("unsupported scheme {other}: only plain ws:// is built in")),
    };
    let rest = if rest.contains('/') { rest.to_string() } else { format!("{rest}/ws") };
    let rest = if rest.ends_with('/') { format!("{rest}ws") } else { rest };
    Ok(format!("{scheme}://{rest}"))
}

async fn connect_ws(url: &str) -> Result<Connection, String> {
    let url = ws_url(url)?;
    let (stream, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(url.as_str()))
        .await
        .map_err(|_| format!("timed out connecting to {url}"))?
        .map_err(|e| format!("{url}: {e}"))?;
    let (mut sink, mut source) = stream.split();
    let (in_tx, rx) = mpsc::unbounded_channel();
    let (out, mut out_rx) = mpsc::unbounded_channel::<String>();

    let reader_tx = in_tx.clone();
    let reader = tokio::spawn(async move {
        let why = loop {
            match source.next().await {
                Some(Ok(Message::Text(text))) => {
                    if reader_tx.send(Incoming::Line(text.to_string())).is_err() {
                        return;
                    }
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if let Ok(text) = String::from_utf8(bytes.to_vec()) {
                        if reader_tx.send(Incoming::Line(text)).is_err() {
                            return;
                        }
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    break frame.map(|f| f.reason.to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| "closed".into())
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => break e.to_string(),
                None => break "socket closed".to_string(),
            }
        };
        let _ = reader_tx.send(Incoming::Closed(why));
    });
    let writer = tokio::spawn(async move {
        while let Some(line) = out_rx.recv().await {
            if let Err(e) = sink.send(Message::text(line)).await {
                let _ = in_tx.send(Incoming::Closed(e.to_string()));
                return;
            }
        }
    });
    Ok(Connection { tx: ConnTx { out }, rx, guard: Guard(vec![reader, writer]) })
}

/// Splits a byte stream into lines on LF only. `str::lines` and readline also
/// split on U+2028/U+2029, which are legal inside JSON strings.
#[derive(Default)]
pub struct LineFramer {
    buf: Vec<u8>,
}

impl LineFramer {
    /// Complete non-blank lines in `chunk`; a partial tail waits for more.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut lines = Vec::new();
        let mut start = 0;
        while let Some(i) = self.buf[start..].iter().position(|b| *b == b'\n') {
            let raw = &self.buf[start..start + i];
            let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
            if !raw.iter().all(u8::is_ascii_whitespace) {
                lines.push(String::from_utf8_lossy(raw).into_owned());
            }
            start += i + 1;
        }
        self.buf.drain(..start);
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_lf_only() {
        let mut f = LineFramer::default();
        let json = "{\"a\":\"x\u{2028}y\u{2029}z\"}";
        let lines = f.push(format!("{json}\n{{\"b\":1}}\n").as_bytes());
        assert_eq!(lines, vec![json.to_string(), "{\"b\":1}".to_string()]);
    }

    #[test]
    fn joins_a_line_split_across_chunks_even_inside_a_char() {
        let mut f = LineFramer::default();
        let bytes = "{\"a\":\"é\"}\n".as_bytes();
        assert!(f.push(&bytes[..7]).is_empty());
        assert_eq!(f.push(&bytes[7..]), vec!["{\"a\":\"é\"}".to_string()]);
    }

    #[test]
    fn skips_blank_lines_and_crlf() {
        let mut f = LineFramer::default();
        assert_eq!(f.push(b"\n  \n{}\r\n"), vec!["{}".to_string()]);
    }

    #[test]
    fn ws_urls() {
        assert_eq!(ws_url("ws://h:1/ws").unwrap(), "ws://h:1/ws");
        assert_eq!(ws_url("http://h:1").unwrap(), "ws://h:1/ws");
        assert_eq!(ws_url("ws://h:1/").unwrap(), "ws://h:1/ws");
        assert!(ws_url("wss://h").is_err());
        assert!(ws_url("nonsense").is_err());
    }
}
