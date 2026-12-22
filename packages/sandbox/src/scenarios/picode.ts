import { scenario } from "../scenario.ts";
import type { EntrySeed } from "../transcript.ts";
import { say, tool, user } from "../transcript.ts";

const WORDS =
  "inbox session socket daemon render token block stream outbox replay worktree branch panel terminal keymap theme cursor scroll focus transcript".split(
    " ",
  );

/** Deterministic prose, so a screenshot of the long session is stable. */
function prose(seed: number, sentences: number): string {
  let state = seed * 2654435761;
  const next = () => (state = (state * 1103515245 + 12345) >>> 0);
  const out: string[] = [];
  for (let s = 0; s < sentences; s++) {
    const n = 6 + (next() % 12);
    const words = Array.from({ length: n }, () => WORDS[next() % WORDS.length]!);
    words[0] = words[0]![0]!.toUpperCase() + words[0]!.slice(1);
    out.push(`${words.join(" ")}.`);
  }
  return out.join(" ");
}

/** 2,000 messages: prompts, answers with paragraphs and code, and tool calls. */
function longTranscript(): EntrySeed[] {
  const seeds: EntrySeed[] = [];
  for (let i = 0; seeds.length < 2000; i++) {
    seeds.push(user(`Step ${i + 1}: ${prose(i, 1 + (i % 3))}`));
    if (i % 4 === 1) {
      seeds.push(...tool(`call-${i}`, "read", { path: `src/module_${i}.rs` }, prose(i + 7, 6)));
    }
    const code = i % 5 === 0 ? `\n\n\`\`\`rust\nfn step_${i}() -> usize {\n    ${i} * 2\n}\n\`\`\`\n\n` : "\n\n";
    seeds.push(say(`${prose(i + 3, 2 + (i % 4))}${code}${prose(i + 5, 1 + (i % 2))}`));
  }
  return seeds.slice(0, 2000);
}

/**
 * A realistic picode inbox: something in every state, a dirty repo for the
 * git tab, a 2,000-message session, and a Full session asking a question.
 */
/** One of everything the chat formats. */
const README_REPLY = `Drafted \`crates/picode-core/README.md\` with the module list and how the clients use it.

## What it covers

It is **wire, sync and state**, with *no* drawing and ~~no tests~~ 112 tests. See [CommonMark](https://commonmark.org) or [the client](src/client/mod.rs).

1. Connects over the unix socket and keeps the socket alive through a daemon restart, which is a long enough item to wrap
   - replays the \`outbox\`
   - resyncs by entry id
2. Resolves keys

- [x] Module list
- [ ] Examples

| Module | Lines | Notes |
|---|--:|---|
| \`keymap\` | 785 | binds and **actions** |
| \`outbox\` | 210 | idempotent delivery |

> Clients draw, the core decides.

---

\`\`\`rust
let client = Client::connect(paths)?;
\`\`\``;

export default scenario("picode", {
  description: "picode inbox: needs you (ask, dialog), done unread, running, idle, bare, a 2,000-message session.",
  sessions: [
    {
      id: "pc-sort-inbox",
      name: "Sort inbox by what needs me",
      picode: { mode: "full" },
      repo: {
        branch: "feat/inbox-sort",
        base: {
          "core/src/inbox.rs": "pub fn sort(rows: &mut Vec<Row>) {\n    rows.sort_by_key(|r| std::cmp::Reverse(r.updated_at));\n}\n",
          "core/src/lib.rs": "pub mod inbox;\n",
          "README.md": "# picode\n",
        },
        commits: [{ message: "core: state from rpc events", files: { "core/src/state.rs": "pub enum State { NeedsYou, DoneUnread, Running, Idle }\n" } }],
        branches: ["main", "fix/pairing", "wpe"],
        modified: {
          "core/src/inbox.rs":
            "pub fn sort(rows: &mut Vec<Row>) {\n    rows.sort_by(|a, b| {\n        a.state.rank()\n            .cmp(&b.state.rank())\n            .then(b.updated_at.cmp(&a.updated_at))\n    });\n}\n",
        },
        untracked: { "core/tests/inbox_sort.rs": "#[test]\nfn needs_you_first() {}\n" },
      },
      entries: [
        user("Sort the inbox so sessions that need me come first, then unread, then running. Keep sessions from the pi TUI in the list."),
        say("I'll add a rank to the session state and sort on it, newest first within a rank."),
        ...tool("t1", "read", { path: "packages/core/src/inbox.rs" }, "pub fn sort(rows: &mut Vec<Row>) {}\n"),
        ...tool("t2", "edit", { path: "packages/core/src/inbox.rs" }, "Applied 1 edit"),
        ...tool("t3", "bash", { command: "cd packages/core\ncargo test -p picode-core inbox" }, "running 14 tests\ntest result: ok. 14 passed"),
        say("Sorting works, and the 14 inbox tests pass. The pi TUI sessions keep their place because the sort reads pi's own session files."),
      ],
      prompt: "ASK_USER which order for idle sessions?",
    },
    {
      id: "pc-review-212",
      name: "Review relay reconnect PR #212",
      picode: { mode: "plain" },
      entries: [user("Review PR #212 and tell me if the reconnect backoff is right."), say("Reading the diff now.")],
      prompt: "ASK_SELECT before I post the review",
    },
    {
      id: "pc-readme",
      name: "Draft README for picode-core",
      picode: { mode: "plain", unread: true },
      entries: [user("Draft a README for picode-core"), say(README_REPLY)],
    },
    {
      id: "pc-spike",
      name: "Spike: WPE frames in GPUI",
      picode: { mode: "full" },
      entries: [user("Spike WPE frames in GPUI"), say("Starting with a frame source.")],
      prompt: "TOOL_STORM 400",
    },
    {
      id: "pc-spike-gl",
      name: "Read how GPUI imports textures",
      picode: { mode: "plain", origin: "subagent", parentId: "pc-spike" },
      entries: [user("Read how GPUI imports textures"), say("Through `wgpu`, one import per frame.")],
    },
    {
      id: "pc-spike-bench",
      name: "Benchmark frame copies",
      picode: { mode: "plain", origin: "subagent", parentId: "pc-spike" },
      entries: [user("Benchmark frame copies"), say("Running the first round.")],
      prompt: "TOOL_STORM 400",
    },
    {
      id: "pc-long",
      name: "Long transcript (2,000 messages)",
      picode: { mode: "plain" },
      entries: longTranscript(),
    },
    {
      id: "pc-copilot",
      name: "Copilot language server client",
      picode: { mode: "plain" },
      entries: [user("Sketch a Copilot language server client"), say("Sketched the request flow in `editor/copilot.rs`.")],
    },
    {
      id: "pc-tui",
      name: "",
      entries: [user("GTK4 shell layout from the TUI"), say("Done: three panes with a resizable panel.")],
    },
  ],
  bare: [{ id: "pc-bare-rope", prompt: "Quick question: which rope crates are worth a look?" }],
});
