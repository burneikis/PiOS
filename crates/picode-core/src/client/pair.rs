//! Pairing with a daemon on another machine: trades the one-shot token in a
//! link from `picode-daemon pair` for a device token, and keeps the host.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use super::hosts::{HostConfig, HostKind, HostList};
use crate::paths::Paths;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ANSWER: u64 = 64 * 1024;
const DEFAULT_PORT: u16 = 4141;

#[derive(Clone, Debug, PartialEq)]
pub struct PairLink {
    pub host: String,
    pub port: u16,
    pub token: String,
}

impl PairLink {
    /// `picode://host:port/#pt=token`, or the same link with `http://`.
    pub fn parse(link: &str) -> Result<PairLink, String> {
        let bad = || "That is not a pairing link. Run picode-daemon pair on the machine to get one.".to_string();
        let (scheme, rest) = link.trim().split_once("://").ok_or_else(bad)?;
        match scheme.to_ascii_lowercase().as_str() {
            "picode" | "http" => {}
            "https" => return Err("This link is https, which picode can't use yet. Run picode-daemon pair without PICODE_PUBLIC_URL or PICODE_RELAY_URL.".into()),
            _ => return Err(bad()),
        }
        let (address, fragment) = rest.split_once('#').ok_or_else(bad)?;
        let address = address.split(['/', '?']).next().unwrap_or_default();
        let (host, port) = match address.rsplit_once(':') {
            Some((host, port)) if !port.contains(']') => (host, port.parse().map_err(|_| bad())?),
            _ => (address, DEFAULT_PORT),
        };
        let clean = |s: &str| !s.is_empty() && !s.contains(|c: char| c.is_whitespace() || c.is_control() || c == '@');
        let token = fragment.split('&').find_map(|p| p.strip_prefix("pt=")).unwrap_or_default();
        if !clean(host) || !clean(token) {
            return Err(bad());
        }
        Ok(PairLink { host: host.to_string(), port, token: token.to_string() })
    }

    /// The machine's own name: the first label of a DNS name, all of an address.
    pub fn name(&self) -> &str {
        let is_address = self.host.starts_with('[') || self.host.parse::<std::net::IpAddr>().is_ok();
        if is_address { &self.host } else { self.host.split('.').next().unwrap_or(&self.host) }
    }
}

/// Redeems `link` and saves the machine in `hosts.toml`. Pairing with the same
/// address again replaces its token. Blocks for as long as the network takes.
pub fn pair(paths: &Paths, link: &str, label: &str) -> Result<HostConfig, String> {
    let link = PairLink::parse(link)?;
    // Before the token is spent: a file that can't be read can't be saved to.
    read(paths)?;
    let token = redeem(&link, label)?;
    let host = HostConfig {
        id: format!("{}:{}", link.host, link.port),
        name: link.name().to_string(),
        group: "Personal".into(),
        kind: HostKind::Direct { url: format!("ws://{}:{}/ws", link.host, link.port), token },
    };
    save(paths, &host)?;
    // As the file has it: a name or group the user gave it stays.
    Ok(HostList::load(paths).hosts.into_iter().find(|h| h.id == host.id).unwrap_or(host))
}

/// Removes a host from `hosts.toml`. The daemon still knows the device until
/// `picode-daemon revoke`.
pub fn forget(paths: &Paths, id: &str) -> Result<(), String> {
    let mut doc = read(paths)?;
    if let Some(hosts) = doc.get_mut("host").and_then(|h| h.as_array_of_tables_mut()) {
        hosts.retain(|t| t.get("id").and_then(|v| v.as_str()) != Some(id));
    }
    write(paths, &doc)
}

fn redeem(link: &PairLink, label: &str) -> Result<String, String> {
    let at = format!("{}:{}", link.host, link.port);
    let unreachable = |e: std::io::Error| format!("Can't reach {at}: {e}. Is Tailscale on, on both devices?");
    let addresses = (link.host.trim_matches(['[', ']']), link.port).to_socket_addrs().map_err(unreachable)?;
    let mut failed = std::io::Error::new(std::io::ErrorKind::NotFound, "no address");
    let mut stream = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, TIMEOUT) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => failed = e,
        }
    }
    let Some(mut stream) = stream else { return Err(unreachable(failed)) };
    let _ = stream.set_read_timeout(Some(TIMEOUT));
    let _ = stream.set_write_timeout(Some(TIMEOUT));

    let body = serde_json::json!({ "pairingToken": link.token, "label": label }).to_string();
    // HTTP/1.0, so that the answer is never chunked and ends with the connection.
    let request = format!(
        "POST /pair HTTP/1.0\r\nHost: {at}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let mut answer = Vec::new();
    stream.write_all(request.as_bytes()).map_err(unreachable)?;
    stream.take(MAX_ANSWER).read_to_end(&mut answer).map_err(unreachable)?;

    let answer = String::from_utf8_lossy(&answer);
    let (head, body) = answer.split_once("\r\n\r\n").ok_or_else(|| format!("{at} did not answer like a picode daemon"))?;
    match head.split_whitespace().nth(1) {
        Some("200") => {}
        Some("401") => return Err("This link was already used or has expired. Run picode-daemon pair for a new one.".into()),
        Some("502") => return Err(format!("{at} answers, but picode-daemon isn't running there")),
        code => return Err(format!("{at} refused to pair ({})", code.unwrap_or("no status"))),
    }
    let body: serde_json::Value = serde_json::from_str(body).map_err(|_| format!("{at} did not answer like a picode daemon"))?;
    let token = body.get("deviceToken").and_then(|t| t.as_str()).filter(|t| !t.is_empty());
    token.map(str::to_string).ok_or_else(|| format!("{at} did not answer like a picode daemon"))
}

fn read(paths: &Paths) -> Result<toml_edit::DocumentMut, String> {
    let text = match std::fs::read_to_string(paths.hosts()) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("hosts.toml: {e}")),
    };
    let doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| format!("hosts.toml: {}", e.message()))?;
    match doc.get("host") {
        Some(item) if !item.is_array_of_tables() => Err("hosts.toml: `host` must be an array of tables ([[host]])".into()),
        _ => Ok(doc),
    }
}

fn save(paths: &Paths, host: &HostConfig) -> Result<(), String> {
    let HostKind::Direct { url, token } = &host.kind else { return Err("only direct hosts are paired".into()) };
    let mut doc = read(paths)?;
    let hosts = doc.entry("host").or_insert(toml_edit::Item::ArrayOfTables(Default::default()));
    let hosts = hosts.as_array_of_tables_mut().ok_or("hosts.toml: `host` must be an array of tables")?;
    let known = hosts.iter().position(|t| t.get("id").and_then(|v| v.as_str()) == Some(&host.id));
    let at = known.unwrap_or_else(|| {
        let mut table = toml_edit::Table::new();
        table["id"] = toml_edit::value(&host.id);
        table["name"] = toml_edit::value(&host.name);
        hosts.push(table);
        hosts.len() - 1
    });
    let table = hosts.get_mut(at).ok_or("hosts.toml: lost the entry")?;
    table["url"] = toml_edit::value(url);
    table["token"] = toml_edit::value(token);
    write(paths, &doc)
}

/// Owner-only: every entry holds a token that runs code on that machine.
fn write(paths: &Paths, doc: &toml_edit::DocumentMut) -> Result<(), String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let failed = |e: std::io::Error| format!("hosts.toml: {e}");
    // A link into someone's dotfiles stays a link.
    let target = std::fs::canonicalize(paths.hosts()).unwrap_or_else(|_| paths.hosts());
    let next = target.with_extension("toml.new");
    std::fs::create_dir_all(&paths.root).map_err(failed)?;
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&next).map_err(failed)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(failed)?;
    file.write_all(doc.to_string().as_bytes()).map_err(failed)?;
    std::fs::rename(&next, &target).map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::os::unix::fs::PermissionsExt;

    /// Answers one request and returns what was asked.
    fn answer_once(status: &'static str, body: &'static str) -> (u16, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let asked = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut got = String::new();
            let mut buf = [0u8; 4096];
            while !got.ends_with('}') {
                let n = s.read(&mut buf).unwrap();
                got.push_str(std::str::from_utf8(&buf[..n]).unwrap());
            }
            write!(s, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\r\n{body}").unwrap();
            got
        });
        (port, asked)
    }

    #[test]
    fn reads_the_links_the_daemon_prints() {
        let want = PairLink { host: "box.tail1.ts.net".into(), port: 4141, token: "a_b-c".into() };
        for link in ["picode://box.tail1.ts.net:4141/#pt=a_b-c", " http://box.tail1.ts.net:4141/#pt=a_b-c\n", "picode://box.tail1.ts.net#pt=a_b-c"] {
            assert_eq!(PairLink::parse(link).unwrap(), want, "{link}");
        }
        assert_eq!(want.name(), "box");
        assert_eq!(PairLink::parse("picode://100.1.2.3:9/#pt=t").unwrap().name(), "100.1.2.3");
        for bad in ["", "hello", "picode://box/", "picode:///#pt=x", "picode://box:99999/#pt=x", "picode://box/#pt=", "picode://b\r\nx/#pt=x", "ftp://box/#pt=x"] {
            assert!(PairLink::parse(bad).is_err(), "{bad:?}");
        }
        assert!(PairLink::parse("https://box/#pt=x").unwrap_err().contains("https"));
    }

    #[test]
    fn pairs_again_and_forgets_without_losing_the_rest_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        std::fs::write(paths.hosts(), "# mine\n[[host]]\nid = \"work\"\nurl = \"ws://w:1/ws\"\ntoken = \"w\"\n").unwrap();

        let (port, asked) = answer_once("200 OK", r#"{"deviceToken":"one","deviceId":"d"}"#);
        let link = format!("picode://127.0.0.1:{port}/#pt=secret");
        let host = pair(&paths, &link, "Phone").unwrap();
        let asked = asked.join().unwrap();
        assert!(asked.starts_with("POST /pair ") && asked.contains(r#""pairingToken":"secret""#) && asked.contains(r#""label":"Phone""#), "{asked}");
        assert_eq!(host.kind, HostKind::Direct { url: format!("ws://127.0.0.1:{port}/ws"), token: "one".into() });
        assert_eq!(std::fs::metadata(paths.hosts()).unwrap().permissions().mode() & 0o777, 0o600);

        let renamed = std::fs::read_to_string(paths.hosts()).unwrap().replace("name = \"127.0.0.1\"", "name = \"Desk\"");
        std::fs::write(paths.hosts(), renamed).unwrap();
        let mut again = host.clone();
        again.kind = HostKind::Direct { url: format!("ws://127.0.0.1:{port}/ws"), token: "two".into() };
        save(&paths, &again).unwrap();
        let list = HostList::load(&paths);
        assert_eq!(list.hosts.iter().map(|h| h.name.as_str()).collect::<Vec<_>>(), ["This machine", "work", "Desk"]);
        assert_eq!(list.hosts[2].kind, again.kind);

        forget(&paths, &host.id).unwrap();
        assert_eq!(HostList::load(&paths).hosts.len(), 2);
        assert!(std::fs::read_to_string(paths.hosts()).unwrap().starts_with("# mine"));
    }

    #[test]
    fn a_refused_or_unreachable_link_says_why_and_saves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        let (port, _) = answer_once("401 Unauthorized", r#"{"error":"invalid_pairing_token"}"#);
        let link = format!("picode://127.0.0.1:{port}/#pt=old");
        assert!(pair(&paths, &link, "Phone").unwrap_err().contains("expired"));
        let free = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert!(pair(&paths, &format!("picode://127.0.0.1:{free}/#pt=x"), "Phone").unwrap_err().contains("Can't reach"));
        assert!(!paths.hosts().exists());
    }
}
