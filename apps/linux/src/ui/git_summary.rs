//! What git has pending in a session's folder, short enough for a pill.

use picode_core::client::HttpResponse;
use serde::Deserialize;

use super::composer::PillNote;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Upstream {
    name: String,
    ahead: u32,
    behind: u32,
}

/// The part of the daemon's `/git/status` that is about how much, not which files.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct GitSummary {
    branch: Option<String>,
    head: Option<String>,
    upstream: Option<Upstream>,
    staged: u32,
    unstaged: u32,
    untracked: u32,
    conflicted: u32,
    operation: Option<String>,
}

impl GitSummary {
    /// None when the folder isn't a repository.
    pub fn parse(r: Result<HttpResponse, String>) -> Result<Option<GitSummary>, String> {
        #[derive(Deserialize)]
        struct Body {
            status: Option<GitSummary>,
        }
        let r = r?;
        if r.status != 200 {
            return Err(format!("git status: {}", r.status));
        }
        serde_json::from_slice::<Body>(&r.body).map(|b| b.status).map_err(|e| e.to_string())
    }

    /// The branch, or the commit when none is checked out.
    pub fn place(&self) -> Option<&str> {
        self.branch.as_deref().or(self.head.as_deref())
    }

    /// As the web app's chip has it. An operation half done and conflicts stand
    /// apart, because they block the next commit.
    pub fn note(&self) -> PillNote {
        let some = |mark: &str, n: u32| (n > 0).then(|| format!("{mark}{n}"));
        let join = |parts: Vec<Option<String>>| parts.into_iter().flatten().collect::<Vec<_>>().join(" ");
        let (ahead, behind) = self.upstream.as_ref().map_or((0, 0), |u| (u.ahead, u.behind));
        PillNote {
            alert: join(vec![self.operation.as_ref().map(|o| o.to_uppercase()), some("!", self.conflicted)]),
            text: join(vec![
                some("\u{2193}", behind),
                some("\u{2191}", ahead),
                some("\u{b1}", self.staged + self.unstaged + self.untracked),
            ]),
            tooltip: self.in_words(),
        }
    }

    fn in_words(&self) -> String {
        let some = |n: u32, what: &str| (n > 0).then(|| format!("{n} {what}"));
        let list = |parts: Vec<Option<String>>, none: &str| {
            let parts: Vec<_> = parts.into_iter().flatten().collect();
            if parts.is_empty() { none.to_string() } else { parts.join(", ") }
        };
        let mut lines = vec![];
        lines.extend(self.operation.as_ref().map(|o| format!("In the middle of a {o}")));
        lines.push(list(
            vec![
                some(self.conflicted, "conflicted"),
                some(self.staged, "staged"),
                some(self.unstaged, "changed"),
                some(self.untracked, "untracked"),
            ],
            "Nothing to commit",
        ));
        lines.push(match &self.upstream {
            Some(u) => {
                let moves = list(vec![some(u.behind, "to pull"), some(u.ahead, "to push")], "up to date");
                format!("{}: {moves}", u.name)
            }
            None => "No upstream branch".into(),
        });
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(body: &str) -> Result<Option<GitSummary>, String> {
        GitSummary::parse(Ok(HttpResponse { status: 200, content_type: None, body: body.as_bytes().to_vec() }))
    }

    #[test]
    fn a_busy_tree_reads_like_the_web_chip() {
        let git = parse(
            r#"{"status":{"root":"/r","branch":"main","head":"abc","upstream":{"name":"origin/main","ahead":2,"behind":1},
                "staged":1,"unstaged":3,"untracked":1,"conflicted":2,"operation":"merge","files":[]}}"#,
        );
        let git = git.unwrap().unwrap();
        let note = git.note();
        assert_eq!((note.alert.as_str(), note.text.as_str()), ("MERGE !2", "\u{2193}1 \u{2191}2 \u{b1}5"));
        assert_eq!(
            note.tooltip,
            "In the middle of a merge\n2 conflicted, 1 staged, 3 changed, 1 untracked\norigin/main: 1 to pull, 2 to push"
        );
    }

    #[test]
    fn a_clean_tree_adds_nothing_and_a_detached_one_names_its_commit() {
        let git = parse(
            r#"{"status":{"branch":null,"head":"1a2b3c4d","upstream":null,"staged":0,"unstaged":0,"untracked":0,"conflicted":0,"operation":null}}"#,
        );
        let git = git.unwrap().unwrap();
        assert_eq!(git.place(), Some("1a2b3c4d"));
        let note = git.note();
        assert_eq!((note.alert.as_str(), note.text.as_str()), ("", ""));
        assert_eq!(note.tooltip, "Nothing to commit\nNo upstream branch");
    }

    #[test]
    fn no_repository_is_an_answer_and_a_failure_is_not() {
        assert_eq!(parse(r#"{"status":null}"#), Ok(None));
        assert!(GitSummary::parse(Err("offline".into())).is_err());
    }
}
