//! The hosts a client knows: this machine, always, plus paired remote ones
//! from `hosts.toml`.

use std::path::PathBuf;

use crate::paths::Paths;

#[derive(Clone, Debug, PartialEq)]
pub struct HostConfig {
    pub id: String,
    pub name: String,
    /// Login group in the host list, e.g. "Personal" or "Work".
    pub group: String,
    pub kind: HostKind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum HostKind {
    /// The daemon on this machine, over its unix socket. No pairing.
    Local { socket: PathBuf },
    /// A daemon reached directly over Tailscale: `ws://host:port/ws` + device token.
    Direct { url: String, token: String },
    /// Reachable only through the relay; native clients show it as unsupported in M1.
    Relay { url: String },
}

#[derive(Clone, Debug, Default)]
pub struct HostList {
    pub hosts: Vec<HostConfig>,
    pub warnings: Vec<String>,
}

impl HostList {
    /// "This machine" first, then `hosts.toml`. A missing file is fine; a bad
    /// file or entry becomes a warning and never hides the good ones.
    pub fn load(paths: &Paths) -> HostList {
        let mut list = HostList {
            hosts: vec![HostConfig {
                id: "local".into(),
                name: "This machine".into(),
                group: "Personal".into(),
                kind: HostKind::Local { socket: paths.socket() },
            }],
            warnings: Vec::new(),
        };
        let path = paths.hosts();
        let Ok(text) = std::fs::read_to_string(&path) else { return list };
        list.add_toml(&text);
        list
    }

    /// Parses the text of a `hosts.toml` into this list (also used by tests).
    pub fn add_toml(&mut self, text: &str) {
        let doc: toml::Table = match text.parse() {
            Ok(t) => t,
            Err(e) => {
                self.warnings.push(format!("hosts.toml: {e}"));
                return;
            }
        };
        let Some(entries) = doc.get("host") else { return };
        let Some(entries) = entries.as_array() else {
            self.warnings.push("hosts.toml: `host` must be an array of tables ([[host]])".into());
            return;
        };
        for (n, entry) in entries.iter().enumerate() {
            match parse_host(entry) {
                Ok(host) if self.hosts.iter().any(|h| h.id == host.id) => {
                    self.warnings.push(format!("hosts.toml: host #{} repeats id \"{}\"; skipped", n + 1, host.id));
                }
                Ok(host) => self.hosts.push(host),
                Err(why) => self.warnings.push(format!("hosts.toml: host #{}: {why}", n + 1)),
            }
        }
    }
}

fn parse_host(entry: &toml::Value) -> Result<HostConfig, String> {
    let table = entry.as_table().ok_or("not a table")?;
    let text = |key: &str| -> Result<Option<String>, String> {
        match table.get(key) {
            None => Ok(None),
            Some(v) => v.as_str().map(|s| Some(s.trim().to_string())).ok_or(format!("`{key}` must be a string")),
        }
    };
    let id = text("id")?.filter(|s| !s.is_empty()).ok_or("missing `id`")?;
    let name = text("name")?.filter(|s| !s.is_empty()).unwrap_or_else(|| id.clone());
    let group = text("group")?.filter(|s| !s.is_empty()).unwrap_or_else(|| "Personal".into());
    let kind = match (text("url")?, text("relay")?) {
        (Some(url), None) => {
            let token = text("token")?.filter(|s| !s.is_empty()).ok_or("`url` needs a `token`")?;
            HostKind::Direct { url, token }
        }
        (None, Some(url)) => HostKind::Relay { url },
        (Some(_), Some(_)) => return Err("has both `url` and `relay`".into()),
        (None, None) => return Err("needs `url` + `token`, or `relay`".into()),
    };
    Ok(HostConfig { id, name, group, kind })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_first_then_file_entries_with_warnings() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        std::fs::write(
            paths.hosts(),
            r#"
[[host]]
id = "work"
name = "Work box"
group = "Work"
url = "ws://100.1.2.3:4141/ws"
token = "t0k"

[[host]]
id = "phone-relay"
relay = "https://relay.example"

[[host]]
id = "broken"
url = "ws://x"

[[host]]
id = "local"
url = "ws://dup"
token = "t"
"#,
        )
        .unwrap();
        let list = HostList::load(&paths);
        let ids: Vec<_> = list.hosts.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["local", "work", "phone-relay"]);
        assert_eq!(list.hosts[0].kind, HostKind::Local { socket: paths.socket() });
        assert_eq!(list.hosts[1].group, "Work");
        assert_eq!(list.hosts[1].kind, HostKind::Direct { url: "ws://100.1.2.3:4141/ws".into(), token: "t0k".into() });
        assert_eq!(list.hosts[2].kind, HostKind::Relay { url: "https://relay.example".into() });
        assert_eq!(list.warnings.len(), 2, "{:?}", list.warnings);
    }

    #[test]
    fn missing_or_unparsable_file_leaves_this_machine() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        assert_eq!(HostList::load(&paths).hosts.len(), 1);
        std::fs::write(paths.hosts(), "[[host
").unwrap();
        let list = HostList::load(&paths);
        assert_eq!(list.hosts.len(), 1);
        assert_eq!(list.warnings.len(), 1);
    }
}
