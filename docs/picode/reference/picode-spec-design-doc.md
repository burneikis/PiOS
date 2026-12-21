# picode spec

Dec 17, 2026 · @Alex

## Goal

picode is one keyboard-first GUI for all of Alex’s agentic dev work, built on pi and the pi setup and extensions Alex already has. It runs as a daemon on each dev machine and is reached from a desktop, a laptop or a phone.

- **Inbox of sessions:** every task, conversation and output in one triaged list.
- **A side panel per session:** browser, git, terminal, tool output, markdown, files, or whatever the agent puts there.
- **A thin harness:** a few tools let pi spawn visible sub-sessions, ask Alex questions and fill the panel, without bloating context.
- **Extensible triggers:** schedules and event hooks (GitHub bundled, Phabricator done by Alex) live outside core.
- **Many hosts, one client:** switch between work and personal machines from the same app.

In short: PiOS grown into a desktop-class environment, with t3code’s server-owns-everything shape, and pi as the only agent.

**Mockups:** every flow in this spec, on desktop and iPhone, is drawn in [picode mockups](https://claude.ai/artifact/7b3sGAYfUn4y99CsjxemCC): hosts, the session inbox, a session with each panel dock, asking, subagents, new-session modes, automations, settings with the Keys page, and the Space popup.

## Building on pi, PiOS and t3code

PiOS already does most of the plumbing picode needs, so picode should be PiOS’s next major version rather than a new codebase (inferred; see open questions). pi gives the agent and every hook picode needs; t3code gives the server-owns-everything pattern worth copying.

| Source | What it already gives | picode reuses | picode builds |
| --- | --- | --- | --- |
| [pi](https://pi.dev/) | RPC mode over JSONL, SDK, extensions (`registerTool`, `registerCommand`, `pi.on` events), skills, AGENTS.md loading, JSONL session tree in `~/.pi/agent/sessions/`, flags `--no-tools`, `--no-skills`, `--skill`, `--no-context-files`, `--no-extensions`, `-e`, `--system-prompt`, `--no-session` | All of it, unchanged. Alex’s own extensions keep running because each session is a real pi process | One pi extension, `picode-harness`, that adds the harness tools |
| [PiOS](https://github.com/burneikis/PiOS) | `pios-server` daemon running one `pi --mode rpc` per session, Cloudflare relay with outbound dial, device pairing with hashed tokens, React PWA, git view, file browser, PTY terminal, push, extension dialogs as native sheets, outbox | Daemon, `pi-host`, `protocol`, `client-core`, relay, pairing, git, files, terminal, push | Desktop layout, inbox, panel system, multi-host, trigger runner |
| [t3code](https://github.com/pingdotgg/t3code) | One server per machine that owns agents, terminals, git and state; clients on desktop, web and phone over LAN, Tailscale or a hosted relay; worktree per thread; event log with transactional projections | The architecture rules: the server owns all state, clients only render; worktree per session; durable event log | Nothing directly: t3code targets many agents, picode targets pi only and stays smaller |

Two pi facts shape the design. pi has no built-in subagents, so picode provides them as harness tools. pi’s RPC mode already forwards extension dialogs (`select`, `confirm`, `input`, `editor`) and widgets (`notify`, `setStatus`, `setWidget`), so ask-user and simple panel content need almost no new protocol.

I read the public repos and docs only. Alex’s local `../PiOS` and `../t3code` folders may be ahead of what is on GitHub.

## Moving from PiOS to picode

I’d rename the GitHub repo rather than fork it:

1. Tag the last PiOS commit as `pios-v1`, and push a `pios` branch too if you may want to patch it later. The original then stays one checkout away.
2. Rename burneikis/PiOS to picode in the repo’s settings. GitHub redirects the web pages, issues and stars, and every git clone, fetch and push to the old name keeps working ([GitHub’s rename docs](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)).
3. Point local clones at the new address with `git remote set-url origin`, then start picode’s changes on main.

The same docs give two catches: GitHub Pages project addresses, and other repos’ workflows that use an action from this repo, aren’t redirected, and creating a new repo called PiOS later breaks the redirects. Neither seems to apply to PiOS (inferred). The PWA on your phone is served by your own daemon, not GitHub, so the rename doesn’t touch it (inferred).

A fork isn’t a way to keep the original: GitHub’s fork docs only describe forking into another account or an organization ([GitHub’s fork docs](https://docs.github.com/en/pull-requests/reference/forks)). A second copy in your own account would be a new repo with PiOS’s history pushed to it. That leaves PiOS untouched beside picode, but issues and stars stay behind and fixes have to be carried across by hand. The tag gives you the original without that.

## Architecture

One picode daemon runs on each dev machine and owns everything: pi processes, terminals, git, files, triggers and state. Clients only render and send commands, as in PiOS and t3code.

*Diagram: Every client reaches one daemon per host, which runs one pi per session (picode architecture · 3 clients, 2 paths, 1 daemon per host)*

- **Daemon** (today’s `pios-server`): a Node user service. It starts one `pi --mode rpc` per session through `pi-host`, keeps the metadata store (SQLite, my suggestion), serves terminals, git, files and the port proxy, and runs trigger plugins. It listens on a unix socket for local clients, and on 127.0.0.1 and the Tailscale address for the rest.
- **Protocol:** PiOS’s message frames, extended with inbox, panel and host events. pi’s RPC events pass through mostly unchanged. The same frames travel over the unix socket locally and over WebSocket remotely.
- **Clients:** native apps over one Rust core (GTK4 on Linux, SwiftUI on macOS and iOS), and PiOS’s React web app for tier two. They share the protocol, not the UI; see Native clients.
- **Remote access:** a unix socket when the client is on the host itself; direct over Tailscale when the client is on the tailnet; otherwise PiOS’s relay, which the daemon dials out to, so nothing on the machine is exposed. Pairing and device tokens are the same on both remote paths.
- **Multi-host:** the client keeps a list of paired hosts, such as Personal and Work, each with its own token and path. Switching hosts swaps the whole inbox. Hosts never talk to each other.

## Native clients

Tier one is Wayland, macOS and iOS, and the browser panel has to be docked on Wayland from day one, with no separate window. So picode uses platform-native UIs over one shared Rust core, the way Ghostty is built: GTK4 (through gtk4-rs) on Linux, and SwiftUI on macOS and iOS. Each platform’s own WebKit view then docks as an ordinary widget, so the browser panel is no longer the risky piece. Terminals use libghostty-vt everywhere, and the desktop apps talk to the daemon over a unix socket when both run on the same machine. Tier two keeps PiOS’s web app for web and Android, and X11 runs the same GTK4 app.

**What native buys:** GPU-drawn text at display refresh, no web layout work per frame, lower memory, one keyboard system for the whole window, and no network hop on the host machine.

**What it costs:** two UI codebases (GTK4 in Rust, and SwiftUI shared by macOS and iOS), Swift alongside Rust, keymaps wired up per toolkit, markdown, diff and code views built twice, and GTK4’s look and long-text speed in place of an editor-grade GPU toolkit (inferred).

### UI framework

| Framework | Status (checked Dec 2026) | Keyboard-first fit | Main risk |
| --- | --- | --- | --- |
| [GPUI](https://gpui.rs) | Moved out of Zed into [its own repo](https://zed.dev/blog/gpui-own-repository) on Dec 9, 2026; Apache 2.0; macOS, Windows, Linux and web, iOS experimental; Zed itself is 1.0 | Best: actions, keybindings and key contexts are built in, made for an editor | Young as a standalone library; few stock widgets; API may still move |
| [iced](https://github.com/iced-rs/iced/releases) | 0.14: input methods, table and grid widgets, headless tests, hot reload | Good; focus and key routing are yours to write | Pre-1.0 with breaking releases |
| [egui](https://docs.rs/crate/egui/latest) | 0.38, Dec 1, 2026; immediate mode | Fine for tools; long chat transcripts and rich text cost more each frame (inferred) | Less polished text and look for a daily driver |
| [Slint](https://slint.dev/blog/slint-1.17-released) | 1.17, Jun 2026; declarative markup; stable 1.x | Widgets have keyboard navigation; a custom vim keymap takes more work | Licence terms to check; less suited to dense text (inferred) |
| Tauri (hybrid) | Rust shell around a web UI in the system webview | Same as a web app | Keeps the web-app limits picode wants to avoid |

**Pick: GTK4 on Linux, SwiftUI on macOS and iOS.** Neither is in the table above, because neither is a cross-platform Rust framework, but together they give a docked webview on every tier-one platform today. GTK4 runs natively on Wayland and X11, and WebKitGTK’s GTK4 webview has Rust bindings in the [webkit6 crate](https://lib.rs/crates/webkit6). Ghostty proves the split: its Linux app is a GTK app on its shared core, and its macOS app is Swift ([Ghostty’s GTK rewrite](https://mitchellh.com/writing/ghostty-gtk-rewrite)).

GPUI would be the better fit for dense text and keymaps, but it can’t dock a webview on Wayland: it has no subsurface support or GPU buffer import, only CPU copies of pixels ([research notes on GPUI 0.3.9](https://github.com/m4rocks/m4TV/issues/8)). With a docked browser required from day one, GPUI moves from first pick to fallback for Linux. It’s worth another look if it gains Wayland subsurfaces.

### Terminal

| Option | What it is | Fit for picode |
| --- | --- | --- |
| libghostty-vt | Ghostty’s terminal core as a C library; [1.0 on Nov 6, 2026](https://nextdiff.com/posts/ghostty-terminal-libghostty-1-0-jetbrains/) with a stable C ABI; tested on Linux, macOS, Windows, iOS, Android and WebAssembly; runs the terminal in JetBrains IDEs | Best. Each client draws the cells itself, and the same core builds to WebAssembly for the phone. Costs a Zig build step and a small Rust binding |
| [alacritty\_terminal](https://docs.rs/crate/alacritty_terminal/latest) | Alacritty’s core as a Rust crate, 0.26 (Apr 2026), Apache 2.0, marked beta | Pure Rust, no Zig; the route Zed took. A good fallback |
| WezTerm crates | WezTerm’s internal terminal crates | Not offered as a stable library (inferred); skip |
| xterm.js | JavaScript terminal | Only for the phone or a Tauri build |

Only Ghostty’s VT core is a stable embeddable API; its renderer is not, so picode draws its own terminal whichever core it uses ([Ghostty repo](https://github.com/ghostty-org/ghostty)).

The PTY stays on the daemon, so shells survive closing a client, as in PiOS. Each client receives raw PTY bytes and runs libghostty-vt itself: the GTK4 app draws it in an OpenGL area, and the Apple apps draw it with Metal. The bytes on the wire are the same over the local socket, Tailscale and the relay.

### Browser panel

| Platform | Engine | How it docks | Status |
| --- | --- | --- | --- |
| Wayland and X11 | WebKitGTK 6 through [webkit6](https://lib.rs/crates/webkit6) | An ordinary GTK4 widget in the panel | Works today, on both display servers |
| macOS | WKWebView | An ordinary SwiftUI view in the panel | Works today |
| iOS | WKWebView | An ordinary SwiftUI view | Works today |

Every tier-one platform gets the same WebKit engine, so a page behaves the same in each, and each has WebKit’s own inspector for devtools. Chromium isn’t needed, which avoids its size and its off-screen rendering work on Linux.

**Default:** the platform’s own WebKit view, docked in the panel from the first milestone. Keep the panel streamlined: address bar, back, reload, a devtools button, nothing more. A reserved shortcut takes keyboard focus back from the page, so vim keys keep working.

**Fallback if GTK4 is too slow for long transcripts on Linux:** GPUI for the Linux app, with WPE WebKit drawing the page into buffers that picode copies into the pane ([WPE WebKit 2.54](https://wpewebkit.org/blog/2026-09-16-wpewebkit-2.54.html)). That keeps the browser docked, but it needs WPE bindings and key forwarding written for picode, and copies pixels on the CPU until GPUI’s renderer is patched.

### Local transport

- Client and daemon stay separate processes, so sessions keep running when the app closes and the phone can still reach them. An in-process daemon is ruled out for that reason.
- On the same machine they talk over a unix domain socket (a named pipe on Windows): no TCP port, no TLS, no relay. The socket file’s permissions are the access check.
- The client starts the daemon if it isn’t running.
- The same message frames go over the socket locally and over WebSocket for Tailscale or the relay, so the client has one protocol and two transports.
- When the host is local, the browser panel loads `localhost` directly; only remote hosts go through the daemon’s port proxy.

### iOS and tier-two clients

- **iOS app:** the same SwiftUI code as the macOS app, laid out for one column, with the Rust core linked in through [UniFFI’s Swift bindings](https://mozilla.github.io/uniffi-rs/latest/swift/overview.html). Hardware-keyboard shortcuts use the same keymap as desktop, WKWebView shows the browser panel, and libghostty-vt runs terminals.
- **Free Apple account, for now:** Apple says apps installed this way stop working 7 days after the build, so the app is reinstalled from Xcode each week. It allows 3 apps per device and 3 devices ([Apple’s membership comparison](https://developer.apple.com/support/compare-memberships/)).
- **No native push on a free account:** Apple lists push notifications, time-sensitive notifications and associated domains as paid-only, while background modes, app groups and keychain sharing work on a free account ([Apple’s capability list](https://developer.apple.com/help/account/reference/supported-capabilities-ios/)). So the iPhone keeps PiOS’s web app on the Home Screen for push, and a tap on a push opens the web app, not the native one. Native push arrives with a paid account, once others use picode.
- **iOS limits to design for:** the app is suspended in the background, so the core reconnects and replays from its outbox when the app returns, as PiOS’s client core already does in TypeScript.
- **Tier two:** web and Android keep PiOS’s web app. X11 runs the GTK4 app.

### What the clients share

Everything below the screen lives in one Rust crate, `picode-core`; each client only draws it.

| Layer | In `picode-core` (shared) | Written per client |
| --- | --- | --- |
| Protocol | Message types generated from one schema the Node daemon also uses | Nothing |
| Connection | Unix socket, WebSocket over Tailscale, relay client, pairing, tokens | Nothing |
| Sync | Outbox, reconnect, replay, inbox and session state | Nothing |
| Terminal | libghostty-vt state and grid | Drawing it (OpenGL in GTK4, Metal on Apple) |
| Keys | Actions, default bindings and your changes, as data | Wiring keys into GTK4 or SwiftUI |
| Editor | Text, vim engine, undo, search, highlighting and Copilot requests | Drawing text, cursor, selections and ghost text |
| Content | Markdown and diff parsing into trees | Rendering those trees |
| Screens | Nothing | Layout, panels, browser embedding, notifications |

Later, `picode-core` can compile to WebAssembly and replace the TypeScript client core in the web app, so every client runs one core (inferred; browser transports differ).

### Prototype first

Three throwaway spikes, riskiest first:

1. **Linux shell:** a gtk4-rs app on `picode-core` over the unix socket, on Wayland. A session list with vim keys, a long streaming transcript, and a WebKitGTK pane showing a real dev server, with a shortcut that takes focus back. Pass if the transcript stays smooth; otherwise try the GPUI fallback.
2. **Apple shell:** one SwiftUI codebase for macOS and iOS over `picode-core` through UniFFI, with WKWebView docked on macOS, installed on the iPhone with the free account and paired over Tailscale or the relay.
3. **Terminal:** libghostty-vt drawn in GTK4 and with Metal from a real PTY. Run vim and lazygit, and compare speed with Ghostty.

The browser and the unix socket need no spike of their own: each platform’s webview docks as a normal widget, and the socket carries the same frames as the network paths. If spike 1 fails, only the Linux UI changes; the core, the Apple apps and the daemon stay as they are.

## Session inbox

picode opens on the host list: every paired machine, each with how many of its sessions need Alex. Picking a host opens its inbox, one list of every session on that host, sorted by what needs Alex first, and Space h goes back to the host list. A session is one pi session file; the inbox is a view over pi’s own session store, as in PiOS, so sessions started in the pi TUI appear too.

**Each row shows:** title, project (cwd), mode badge, origin (Alex, subagent, schedule, hook), state, last line of output, unread mark.

**States, in sort order:**

1. **Needs you:** an open ask-user question, extension dialog or failed run.
2. **Done, unread:** the turn settled (`agent_settled`) and Alex hasn’t opened it.
3. **Running:** streaming, compacting or retrying.
4. **Idle:** read and settled.
5. **Archived:** hidden by default, still a pi session file.

**Grouping and filters:** by project, by origin, by host; a filter line like `is:needs-you origin:github`. Subagent sessions nest under their parent and are collapsed by default.

**Outputs:** files, PRs, links or panel items a session produced are listed on its row and in an Outputs tab, so results can be found without reopening the chat.

Picode keeps its own small metadata store (state, origin, parent, unread, archived, panel layout) next to pi’s sessions, keyed by session id. pi’s JSONL stays the source of truth for the conversation.

## Secondary panel

Each session has one docked panel beside the chat, holding tabs. Tabs belong to the session and persist with it, so reopening a session restores its browser page, terminal and open files. Every panel type is a plugin with the same small interface (a type name, a renderer, an optional server-side handler), so new types can be added without touching core.

| Panel type | What it shows | Where it comes from |
| --- | --- | --- |
| Terminal | PTY in the session’s cwd or worktree; survives disconnects | PiOS’s PTY on the daemon; drawn on desktop with libghostty-vt |
| Git | lazygit-style view: status, stage hunks, commit, branches, log, diff | PiOS git view, reused and given vim keys |
| Files | Tree, fuzzy find and viewer; files open in the editor | PiOS file browser, reused |
| Tool output | Full output of any tool call, picked from the chat | New, fed by `tool_execution_*` events |
| Markdown | Rendered `.md` file or agent-written markdown, live-reloading | New |
| Browser | A page served by the session (dev server, docs, preview) | New; see below |
| Agent content | Whatever the agent places with the panel tool: markdown, a file, a URL, a diff, an image | New, via the harness |
| Editor | Files with vim keys and Copilot ghost text | New: picode’s own editor; see Editor |

**Browser, the hard one.** On the desktop app the panel docks the system webview, and loads `localhost` directly when the host is local; Native clients compares the options. On the phone, and from any remote client, the webview can’t reach `localhost:3000` on the dev machine. The daemon therefore proxies session ports: it forwards `/<session>/port/3000/` to the dev server, through the same authenticated channel (inferred approach; dev servers that hard-code absolute URLs will break). A later option is a headless browser on the host that streams screenshots and lets the agent drive it, which also gives the agent a browser tool.

**Layout:** chat and panel side by side on desktop; on the phone the panel becomes a second screen swiped to. The panel can be maximized, hidden, or popped into its own window on desktop.

### Custom tab types

Alex can build reusable tab types outside core, such as a GitHub pull request tab or an issue tab, the same way trigger plugins are built. picode loads them from `~/.picode/tabs/` or as npm or git packages, and the built-in tabs use the same interface.

A tab type (sketch) exports:

- `type` and `match`: a name such as `gh-pr`, and the references it opens, such as a GitHub pull request link or `owner/repo#214`.
- `load(ref, ctx)`: runs on the daemon and fetches the data, here with `gh api`. `ctx.every` and `ctx.state` work as they do for triggers, so the tab stays fresh without a separate poller.
- `view(data)`: a description built from picode’s own blocks (header, fields, list, checks, diff, markdown, buttons) rather than free HTML, so GTK4, SwiftUI and the web client draw it with their own widgets and the theme applies. A tab that needs more can fall back to a web view (inferred trade-off).
- `actions`: named actions with keys, such as `c` comment, `r` mark ready or `d` open the diff in the git tab. Actions that post, approve or merge go through `ask_user` when pi runs them, the same safety rule as trigger sessions.
- `context(ref)`: what @ adds to the chat when the tab is referenced, such as the PR’s title, description and failing checks.

A tab opens from the panel’s tab picker, by pasting a link that a type matches, from a trigger (a review-requested session opens with its PR tab), or by pi through the panel tool, for example `panel.open({ type: "gh-pr", ref: "burneikis/PiOS#214" })`. It belongs to the session like any other tab. `gh-pr` and `gh-issue` ship as examples; a Phabricator revision tab can be Alex’s own, kept out of the repo like the Phabricator trigger. The Custom tab mockup shows `gh-pr` for the session’s own draft PR.

### Editor

Pick: picode’s own editor. The vim engine lives in `picode-core`, and each client draws the text natively, so the editor behaves the same everywhere and needs nothing installed on the host. Neovim isn’t built in; when you want your full config, run nvim in the terminal panel.

| Option | What you get | Catch |
| --- | --- | --- |
| Own editor, vim engine in picode-core (pick) | One set of keys on every client, native drawing and clipboard, and the agent can open a file at a line | picode builds the vim core and the Copilot client itself, so it starts with the core of your setup |
| Each platform’s own editor | GtkSourceView has a vim mode on Linux ([VimIMContext](https://gnome.pages.gitlab.gnome.org/gtksourceview/gtksourceview5/class.VimIMContext.html)) | Nothing like it in SwiftUI, so Linux and Apple would behave differently |
| Neovim in the terminal panel | Your whole config, any time you want it | Stays a terminal program, outside picode’s editor |

How it’s built:

- **Core:** `picode-core` holds the text (a rope, such as ropey), the vim engine, undo, search and tree-sitter highlighting. Each client draws lines, cursor, selections, gutter and ghost text in GTK4 or SwiftUI.
- **Files:** the daemon reads and writes files on the host. Open buffers reload when the agent edits them.
- **Clipboard:** y copies to your device’s clipboard, and d keeps text in a register only, as in your config.
- **Composer:** its optional vim mode runs on the same engine.

The first vim scope, taken from the core of burneikis/nvim:

- **Modes:** Normal, Insert, Visual, Visual line and Visual block, with counts and `.` to repeat.
- **Motions:** h j k l, w b e, 0 ^ $, gg G, f t ; and ,, %, { }, and / ? n N \* with smartcase.
- **Edits:** d c y < > with text objects for words, quotes, brackets and paragraphs.
- **Your habits:** relative numbers, scrolloff 8, 2-space indent, Ctrl-d and Ctrl-u centred, Alt-j and Alt-k move lines, and < > keep the selection.
- **Commands:** :w, :q, :e, :s and :N, plus s to jump to a label, like flash.
- **Later:** gd, gr, K and diagnostics through language servers on the host, format on save, and \]g \[g for git hunks.
- **Left out:** plugins, a config language, macros and splits. Neovim in the terminal covers those.

**Copilot:** picode talks to GitHub’s [Copilot language server](https://npmjs.com/package/@github/copilot-language-server), which other editors use too. The daemon runs it on each host over stdio, from its native binary or with Node 20.8 or later, and signs in with a device code that picode shows you. As you type, `picode-core` sends `textDocument/inlineCompletion` requests and tells the server which suggestions were shown and accepted; the client draws the suggestion as ghost text. The keys follow your copilot.lua: Tab accepts, Alt-w takes a word, Alt-e a line, Alt-\] and Alt-\[ cycle, and Alt-c dismisses. Scope is ghost text only, with no Copilot chat, since pi is the agent. It needs a Copilot plan on your GitHub account.

On the iPhone, the editor works fully with a hardware keyboard. With the on-screen keyboard it suits reading and small fixes (inferred).

### Terminal vi mode

The terminal gets a vi mode like Alacritty’s ([Alacritty’s features](https://github.com/alacritty/alacritty/blob/master/docs/features.md)):

- **Enter and leave:** Ctrl-Shift-Space. The view freezes while output keeps arriving underneath, and leaving jumps back to the bottom.
- **Move:** h j k l, w b e, 0 ^ $, gg G, H M L, Ctrl-u Ctrl-d, and / ? n N to search, across the screen and scrollback.
- **Select and copy:** v, V and Ctrl-v select by character, line or block, Alt-v selects a word, and y copies to your device’s clipboard.
- **Open:** Enter on a URL opens it in the browser panel, and on a file path with a line number opens it in the editor.

Ghostty has no vi mode as of 1.4 ([Ghostty 1.4 notes](https://ghostty.org/docs/install/release-notes/1-4-0)), so picode writes this over libghostty-vt’s screen and scrollback. alacritty\_terminal ships a vi mode in the crate, so the terminal spike should compare the two again. I couldn’t read your Alacritty config because your .config repo isn’t public, so these are Alacritty’s default keys.

## Harness tools

The harness adds three tools and no system prompt text, through one pi extension (`picode-harness`) loaded only in full-harness sessions. Target budget: under 400 tokens for all three schemas together (a target, not yet measured).

| Tool | Arguments | Returns | GUI effect |
| --- | --- | --- | --- |
| `agent` | `action`: spawn, status, result, send, stop; `prompt`; `mode` (default plain); `cwd` or `worktree`; `wait` (default true) | On spawn with wait: the child’s final answer, capped at about 2,000 characters, plus its session id. Otherwise a one-line status | Child appears in the inbox nested under the parent and can be opened, steered or stopped by Alex |
| `ask_user` | `question`; optional `options`; `multi` | Alex’s answer as text, or `no answer` after a timeout | Question card in the chat, the session jumps to Needs you, phone push |
| `panel` | `action`: show, update, close; `kind`: markdown, file, url, diff, image; `content` or `path`; `title` | `ok` and a tab id | Opens or updates a tab in this session’s panel |

**Rules that keep context tight:**

- One tool per job, with an `action` field, instead of a tool per verb. Descriptions are one sentence each.
- Tool results are short by default. A child’s full transcript never enters the parent; the parent asks for more with `agent result` and an offset.
- Children start in plain mode (no harness tools), so they can’t spawn further. Depth is capped at 1 unless Alex raises it per session.
- `panel` returns only a tab id; content shown to Alex is never echoed back to the model.
- `ask_user` reuses pi’s own dialog request (`select`, `input`) under the hood, so the GUI handles it exactly like any extension dialog.
- Nothing is injected per turn. The agent learns about picode only from the three tool descriptions.

Alex’s own extensions can already raise dialogs and widgets through pi’s RPC `extension_ui_request`; the GUI renders those natively, so existing extensions gain a GUI without changes.

## Session modes

A mode is a named preset that becomes pi startup flags; nothing else differs between sessions. Picking a mode is one keypress in the new-session prompt, and each preset can be edited.

| Mode | pi flags (sketch) | Use for |
| --- | --- | --- |
| Full | `-e picode-harness` plus Alex’s usual extensions, skills and AGENTS.md | Real dev work, subagents, panel, ask-user |
| Plain | Alex’s usual pi setup, no `picode-harness` | Simple tasks; exactly what the pi TUI would do. Default for subagents |
| Bare | `--no-tools --no-skills --no-extensions --no-context-files --no-session` | Quick questions with no tools or context. Not saved unless Alex pins it |
| Custom | Any mix of the toggles below | Anything else |

**Per-session toggles,** shown before the first prompt and locked once the session starts (pi reads them at startup):

- Skills: all, none, or a picked list (`--no-skills` plus `--skill <path>` per pick).
- Context files: on or off (`--no-context-files`).
- Extensions: all, none, or picked (`--no-extensions` plus `-e` per pick).
- Tools: all, none, or an allowlist (`--tools`, `--no-tools`).
- Model and thinking level (`set_model`, `set_thinking_level`; these can change mid-session).
- Workspace: the project folder, or a fresh git worktree (as t3code does).

Modes and toggle defaults can be set per project in a `.picode/` file, so a repo can say “bare by default here” or “never load this skill”.

## Scheduled tasks and event hooks

Core ships only a trigger API; schedules, GitHub and Phabricator are all plugins on that API. Picode loads trigger plugins from `~/.picode/triggers/` or as npm or git packages, the same way pi loads extensions.

**The trigger API (sketch):** a plugin exports `start(ctx)` and gets:

- `ctx.session.create({ prompt, mode, cwd, worktree, title, key })`: start a session, tagged with the plugin as its origin.
- `ctx.session.find(key)` and `ctx.session.send(id, text)`: route a follow-up event into the session already handling it (one session per PR, not one per comment).
- `ctx.every(cron, fn)`: a timer, so polling and schedules need no separate scheduler.
- `ctx.config`, `ctx.log`, `ctx.state` (a small key-value store for cursors and dedupe).

**Bundled plugins:**

1. **schedule:** cron entries in config, each with a prompt, cwd and mode. Example: “weekdays 08:30, summarize overnight CI failures in repo X.”
2. **github (example):** polls GitHub with `gh api` on a timer, so it works behind NAT with no public webhook. Default rules: PR review requested from Alex, new issue assigned to Alex, a reply on one of Alex’s PRs or issues. Each rule maps to a prompt template and a mode. Webhooks through the relay can come later.

**Phabricator** is the same pattern, written by Alex and kept out of the repo: poll Conduit (for example `differential.revision.search` and `feed.query`) with `ctx.every`, map revisions to session keys, and create or follow up sessions. Nothing in core knows about Phabricator.

**Safety default:** text from issues, PRs and comments is written by other people and can try to steer the agent. Trigger sessions default to plain mode in a fresh worktree, and outward actions (posting a comment, pushing, merging) go through `ask_user` unless Alex turns that off per rule.

## Keyboard navigation

Every action has a key, and the mouse is optional. The model is vim’s, with lazygit’s panes:

- **Two modes:** Normal for moving and acting, Insert for typing in the composer, editor or terminal. Esc returns to Normal. In the editor, Esc goes to the editor’s own Normal mode, where its keys win. In the terminal, where programs use Esc themselves, Ctrl-\\ Ctrl-n hands keys back to picode.
- **Contexts:** a key means one thing per pane, and a pane’s keys win over global ones, as in lazygit. The contexts are global, inbox, chat, panel, and each panel type.
- **Leader:** Space, with a which-key popup after 300 ms, matching your timeoutlen.
- **Settings:** a Keys page lists every action with its bind, and you can change any of them there. Binds live in one keymap file in `picode-core`, shared by every client, with your preferences as the defaults, and a bind that clashes with a pane’s own key is flagged when you set it.

| Keys | Where | Does |
| --- | --- | --- |
| j k, gg G, Ctrl-d Ctrl-u | Lists, chat | Move, top, bottom, half a page |
| Ctrl-h j k l | Anywhere | Move focus between inbox, chat and panel |
| Enter, Esc | Inbox | Open a session, go back |
| r | Inbox, chat | Resolve the session, which archives it |
| u | Inbox | Mark unread |
| J K | Outside the editor and terminal | Next or previous session, opened in place |
| H L | Outside the editor and terminal | Previous or next tab in the sidebar or panel |
| \] \[ | Inbox | Next or previous session that needs you |
| i a | Chat | Type in the composer |
| Space a, Space 1 to 5 | Anywhere | Pin this session; jump to a pinned one, like harpoon |
| Space ff, Space ft | Anywhere | Find a session; search all transcripts |
| Space n, Space m, Space h | Anywhere | New session, mode; back to the host list |
| Space g, Space e, Space t | Anywhere | Git, editor or terminal in the panel |
| 1 to 9, Space p | Panel | Switch tab; pick a panel type |
| Space z | Anywhere | Maximize or restore the panel |
| y n, 1 to 9 | Ask-user card | Answer yes, no, or pick an option |
| /, : | Anywhere | Filter the current list; command palette |
| q, ? | Anywhere | Close the current view; show keys |

### Git panel

The git panel copies lazygit’s layout and keys, since lazygit is the git tool you already use:

| Keys | Does |
| --- | --- |
| 1 to 5 | Status, files, branches, commits, stash |
| j k, Enter | Move; open a file’s hunks or a commit’s diff |
| Space, a | Stage or unstage; stage everything |
| c | Commit, writing the message in the editor or the composer |
| P, p | Push, after asking; pull |
| d | Discard, after asking |
| \]g \[g | Next or previous hunk, as in your gitsigns keys |
| gm | Diff against the merge base, like your Space tm toggle in Neovim |
| @ | Send the selected hunk, file or diff to the chat |
| /, ? | Filter; show keys |

Push, force-push and other outward git actions ask for confirmation.

### Composer and context pills

The composer is a normal text box by default, with an optional vim mode that runs on the editor’s engine. Pills at its start show where the next prompt runs: folder, branch or worktree, mode, model, and how many skills and context files are loaded. The host isn’t a pill, because you pick it before you reach its sessions. Each pill opens a fuzzy picker. Folder, mode and skills can’t change once a pi session starts, so those pills lock after the first prompt; model and thinking level stay changeable. The branch pill also shows uncommitted changes and commits not yet pushed, and Bare sessions show only the model.

**@ references the selection:** typing @ in the composer opens a picker whose first entry is whatever is selected in the panel right now: lines in the editor, a vi-mode selection in the terminal, a hunk in the git panel, or a passage in the markdown or browser tab. Picking it adds a chip such as `@ inbox.rs:54` or `@ terminal · 3 lines`, and the text goes to pi with where it came from when the prompt is sent. The chip holds a copy taken at that moment, so later edits or scrolling don’t change it. Pressing @ in the panel does the same in one key and moves to the composer, as the git panel already does for hunks. The picker’s other entries are files in the session’s folder.

| Platform | Where pills sit | How you use them |
| --- | --- | --- |
| Desktop (Linux, macOS) | On the composer’s row, before the text | Tab from the start of the composer moves into the pills; Enter opens a picker |
| iOS | A scrolling row just above the keyboard, with short labels | Tap; with a hardware keyboard, the desktop keys work |
| Web and Android | The same row above the input | Tap |

## Theming

picode is themable, and ships with Alex’s three themes: **Minimal** (the default), **Nord** and **Tokyo Night Storm**. One theme colours the whole app: the inbox and chat, the side panel, the terminal, the editor and the git panel.

- **One token set in `picode-core`:** a theme is about 30 named colours (backgrounds, lines, three text levels, accent, needs-you, ok, danger, selection, diff backgrounds, syntax colours) plus the terminal’s 16 ANSI colours, background, foreground, cursor and selection. The core loads and checks themes and hands the active one to each client as data, the same way it hands over keys.
- **GTK4:** builds a stylesheet of named colours from the tokens and swaps it at runtime, so a theme change needs no restart. **SwiftUI:** the tokens become an environment value of colours. **Web and Android:** CSS custom properties, which is also how the mockups switch themes.
- **Terminal:** the theme’s ANSI palette goes to the libghostty surface. A setting lets the terminal keep its own 16 colours instead.
- **Editor:** highlight groups (keyword, type, function, string, number, comment) map to tokens, and Copilot ghost text uses the muted text colour.
- **Git panel and diffs:** added, removed and changed lines and their backgrounds come from the theme.
- **Status never rests on colour alone:** needs-you sessions sort to the top with a filled dot, running ones show a ring and idle ones a faint hollow ring, so states still read in Minimal.

**Your own themes:** theme files in `~/.picode/themes/*.toml`, picked in Settings › Appearance beside the built-in three. A file can start from a built-in theme and change only some tokens, and picode can import the 16 colours from an Alacritty, kitty or Ghostty colour file and derive the rest (inferred; the derivation needs trying). The chosen theme is stored with your other settings, so every client uses it.

| Token | Minimal | Nord | Tokyo Night Storm |
| --- | --- | --- | --- |
| Background | `#0B0B0B` | `#2E3440` (nord0) | `#24283B` (bg) |
| Raised surface | `#161616` | `#3B4252` (nord1) | `#292E42` (bg\_highlight) |
| Text | `#EDEDED` | `#ECEFF4` (nord6) | `#C0CAF5` (fg) |
| Muted text | `#8C8C8C` | `#A5ABB6` | `#A9B1D6` (fg\_dark) |
| Accent | `#FFFFFF` | `#88C0D0` (nord8) | `#7AA2F7` (blue) |
| Needs you | `#FFFFFF`, filled dot | `#EBCB8B` (nord13) | `#FF9E64` (orange) |
| Added and removed | grey, with + and − | `#A3BE8C` and `#BF616A` | `#9ECE6A` and `#F7768E` |
| Terminal colours | low-saturation tints | Nord’s Alacritty port | tokyonight’s kitty extra |

The Nord and Tokyo Night Storm colours come from each project’s own palette files, listed in Sources. Two changes are for legibility: both themes’ own comment greys are too faint for interface text (about 2.4:1 and 3.5:1 contrast), so muted text uses Nord’s Alacritty dim foreground and Tokyo Night’s fg\_dark, while code comments keep each theme’s own colour. Minimal’s terminal keeps faint colour rather than pure grey, so test output and file listings stay readable; this is a choice Alex may want to change.

The Themes row in the mockups shows the session with the git panel in all three themes, plus Settings › Appearance.

## Phone and remote access

The phone gets the same app, laid out for one column: inbox, then chat, then the panel as a swipe-over screen. PiOS already runs as an installable web app on iPhone, with push and offline-safe sending, so the phone client is mostly PiOS’s existing client restyled.

**What works well on the phone:** triaging the inbox, answering ask-user questions, reading results, steering a running session, glancing at a diff, approving a push.

**What stays desktop-first:** the browser panel and the terminal (both work, but are cramped), and editing files.

**On the work machine:** picode runs on one work machine, fully local for now: the app and daemon on the same machine, over the unix socket, with no relay or remote access.

## First milestone

Milestone 1 is a native desktop client for PiOS with an inbox, modes and ask-user, started once the spikes in Native clients pass: small enough to build on what exists, useful enough to replace the pi TUI for a day of home work.

- [ ] Branch PiOS into picode, keeping the daemon, `pi-host`, relay, pairing and client core as they are.
- [ ] picode-core plus the GTK4 app on Wayland and the SwiftUI app on macOS, over the local unix socket: inbox, chat and panel side by side, with vim keys for lists and focus.
- [ ] Inbox states (needs you, done unread, running, idle, archived) from RPC events plus a small metadata store.
- [ ] New-session prompt with Full, Plain and Bare modes, mapped to pi flags at spawn, and folder, branch and mode pills in the composer.
- [ ] `picode-harness` extension with `ask_user` only, rendered as a card in the chat and a push on the phone.
- [ ] Panel with three tabs: terminal and git moved from PiOS’s existing screens, and the browser docked for local dev servers. The terminal has vi mode, and the git tab uses lazygit’s keys.
- [ ] Host list: picode opens on your paired hosts, and picking one opens its inbox.
- [ ] Theme tokens in `picode-core`, with Minimal as the default and Nord and Tokyo Night Storm built in.

**Done when:** Alex does a full evening of personal dev work in picode without opening the pi TUI or a separate terminal, and answers at least one `ask_user` from the phone.

**After that, in order:**

1. iOS app from the shared SwiftUI code: inbox, chat, ask-user and terminals, installed with a free Apple account. Push stays with the web app until a paid account.
2. Editor panel: picode’s own editor with the core vim keys from your config, and Copilot ghost text through Copilot’s language server.
3. `agent` and `panel` tools; markdown, files and tool-output panel types.
4. Trigger API with the bundled schedule and GitHub plugins.
5. Browser panel for remote hosts, through the port proxy; per-session skill and extension pickers.
6. `picode-core` in the web app through WebAssembly, so every client shares one core.
7. Editor language features: go to definition, references, hover, diagnostics and format on save through language servers on the host.

## Open questions

The first five change the build order; each has a default I’d go with if Alex has no preference.

| Question | Recommended default | Why |
| --- | --- | --- |
| Is picode the next version of PiOS, or a new repo? | Grow PiOS in place and rename later | Daemon, relay, pairing, git, files and terminal already exist and are tested |
| Desktop client: native or web? | GTK4 on Linux, SwiftUI on macOS and iOS, one Rust core; web app for tier two | A docked browser on every platform from day one, faster than a web app, no network hop on the host; see Native clients |
| Which systems will the desktop client run on? | Answered: tier one Wayland, macOS, iOS; tier two web, Android, X11 | Alex’s answer, Dec 17. Wayland and iOS shape the browser panel and the iOS app |
| Remote access: relay, Tailscale, or both? | Unix socket on the host; direct over Tailscale when reachable; PiOS’s relay otherwise | No networking when local; Tailscale is fast and private; the relay covers networks where Tailscale isn’t allowed |
| How is picode used on the work machine? | One machine, fully local for now | No remote access needed there yet |
| How do subagents run? | One pi RPC process per child, through the existing `pi-host` | Simple, isolated, crash-safe, and each child is a normal session Alex can open |
| May trigger sessions post or push without asking? | No; outward actions go through `ask_user` per rule | Issue and PR text is written by others and can steer the agent |
| Should picode share pi’s session store with the TUI? | Yes, as PiOS does | Sessions started in either place show up in both |
| On Wayland, is a separate browser window fine until docking works? | Answered: no; the browser docks from day one | Alex’s answer, Dec 18. This moved the Linux app from GPUI to GTK4 |
| Is an Apple developer account fine for the iOS app? | Answered: free account for now; paid once others use picode | Alex’s answer, Dec 18. Free installs last 7 days and get no native push; see Native clients |
| Did you change Alacritty’s default vi-mode keys? | Use Alacritty’s defaults | Your .config repo isn’t public, so I couldn’t read your Alacritty config |
| Should the editor load your full Neovim config? | Answered: no. picode has its own editor, and Neovim stays in the terminal | Your answer, Dec 18 |

## Sources

- [PiOS README](https://github.com/burneikis/PiOS)
- [t3code README](https://raw.githubusercontent.com/pingdotgg/t3code/HEAD/README.md) and [t3code architecture notes](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md)
- [pi coding agent README, v0.83.0](https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/README.md) and [pi RPC docs](https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/docs/rpc.md)
- Native client research, Dec 17: [GPUI](https://gpui.rs), [GPUI’s own repo](https://zed.dev/blog/gpui-own-repository), [libghostty 1.0](https://nextdiff.com/posts/ghostty-terminal-libghostty-1-0-jetbrains/), [alacritty\_terminal](https://docs.rs/crate/alacritty_terminal/latest), [wry](https://docs.rs/crate/wry/latest/source/README.md), [cef-rs](https://github.com/tauri-apps/cef-rs), [Servo 0.1.0](https://servo.org/blog/2026/04/13/servo-0.1.0-release/), [iced releases](https://github.com/iced-rs/iced/releases), [egui](https://docs.rs/crate/egui/latest), [Slint 1.17](https://slint.dev/blog/slint-1.17-released)

* Native client research, Dec 18: [Apple’s membership comparison](https://developer.apple.com/support/compare-memberships/), [Apple’s iOS capabilities by membership](https://developer.apple.com/help/account/reference/supported-capabilities-ios/), [webkit6 crate](https://lib.rs/crates/webkit6), [Ghostty’s GTK rewrite](https://mitchellh.com/writing/ghostty-gtk-rewrite), [WPE WebKit 2.54](https://wpewebkit.org/blog/2026-09-16-wpewebkit-2.54.html)

- Editor, terminal and repo research, Dec 18: [burneikis/nvim](https://github.com/burneikis/nvim), [Neovim’s UI docs](https://neo.vimhelp.org/ui.txt.html), [nvim-rs](https://lib.rs/crates/nvim-rs), [GtkSourceView VimIMContext](https://gnome.pages.gitlab.gnome.org/gtksourceview/gtksourceview5/class.VimIMContext.html), [Copilot language server](https://npmjs.com/package/@github/copilot-language-server), [Alacritty’s features](https://github.com/alacritty/alacritty/blob/master/docs/features.md), [Ghostty 1.4 notes](https://ghostty.org/docs/install/release-notes/1-4-0), [GitHub’s rename docs](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository), [GitHub’s fork docs](https://docs.github.com/en/pull-requests/reference/forks)

* Theme palettes, Dec 18: [nordtheme/nord](https://github.com/nordtheme/nord) (its nord.css), [Nord for Alacritty](https://github.com/nordtheme/alacritty), [folke/tokyonight.nvim](https://github.com/folke/tokyonight.nvim) (Storm colours and its kitty extra)

PiOS’s own spec.md couldn’t be read, so its design notes may already answer some open questions.
