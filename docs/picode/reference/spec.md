# picode: build spec for milestone 1

You are working in Alex's PiOS repo (github.com/burneikis/PiOS). PiOS becomes picode. Your job is **milestone 1 (M1)**: native desktop clients for the existing PiOS daemon, with a session inbox, session modes, an `ask_user` tool and a three-tab side panel.

Three reference files come with this spec. Use them for visuals and the reasons behind decisions; this file is the contract for what to build.

- **picode spec** (the long design doc): the full design and the reasons for each choice. Section names are given in brackets below, e.g. [Session inbox].
- **picode mockups** (a design canvas): every screen. Board names are given in brackets below, e.g. [board: App].
- **picode in slides**: a short tour of the same material. Slide "m1" summarises this milestone.

Where this file and the references disagree, this file wins. Where something here is marked **Default:**, it is an open question with the answer to use. Build with that answer and list it in `docs/decisions.md` so Alex can change it later. Don't stop to ask.

---

## 1. Product in one paragraph

picode is one keyboard-first GUI for all of Alex's agentic dev work, built on the pi coding agent and Alex's existing pi setup. A daemon on each dev machine owns everything: pi processes, terminals, git, files and state. Clients only render and send commands. The app opens on a list of hosts (Alex's personal and work machines). Picking a host opens its **inbox**: one list of sessions, sorted by what needs Alex. Each session has a chat and a docked **side panel** of tabs (terminal, git, browser, more later). Everything can be done from the keyboard with vim-style keys. [Goal] [Architecture] [slides: cover, pillars, arch]

## 2. Decisions already made (do not reopen)

| Area | Decision |
|---|---|
| Agent | pi only. Each session is a real `pi --mode rpc` process started by PiOS's existing `pi-host`. Sessions share pi's store in `~/.pi/agent/sessions/`, so sessions started in the pi TUI show up too. pi's JSONL is the source of truth for conversations. |
| Repo | Grow PiOS in place. Keep the daemon, `pi-host`, `protocol`, `client-core`, relay, pairing, git, files, terminal and push code as they are. Don't rename existing packages in M1. Alex renames the GitHub repo and tags `pios-v1` himself. [Moving from PiOS to picode] |
| Daemon | Today's PiOS server (Node user service). New for M1: a unix-socket listener, a metadata store, inbox states, modes at spawn. |
| Shared core | One Rust crate, `picode-core`: protocol types, transports, sync and outbox, inbox model, keymap, themes, terminal state. Clients only draw. [What the clients share] |
| Linux client | GTK4 through gtk4-rs, on Wayland (and X11 for free). Browser is WebKitGTK 6 through the `webkit6` crate, docked as a normal widget. |
| macOS client | SwiftUI, with `picode-core` linked through UniFFI. Browser is WKWebView, docked. The same SwiftUI code becomes the iOS app after M1. |
| Terminal | PTY stays on the daemon (as in PiOS). Each client runs **libghostty-vt** on the raw PTY bytes and draws the grid itself: OpenGL (GtkGLArea) on GTK4, Metal on macOS. Fallback core: `alacritty_terminal`. |
| Transports | Same frames on every path. Local: unix domain socket, no TCP, no TLS, socket permissions are the access check. Remote: WebSocket direct over Tailscale, else PiOS's relay (daemon dials out). Pairing and device tokens as PiOS has them. |
| Tier two | Web and Android keep PiOS's React web app. The phone part of M1 uses that web app. |
| Session modes | Full, Plain, Bare (and Custom later). A mode is only a set of pi flags at spawn. [Session modes] |
| Harness | One pi extension, `picode-harness`, loaded only in Full mode. It adds tools and no system-prompt text. M1 ships `ask_user` only. [Harness tools] |
| Keys | vim model: Normal and Insert modes, per-pane contexts, Space leader with a which-key popup after 300 ms. Defaults are Alex's binds (section 6.7). All binds are data in `picode-core`. [Keyboard navigation] |
| Themes | Tokens in `picode-core`. Minimal is the default; Nord and Tokyo Night Storm are built in. [Theming] |

## 3. Milestone 1 scope

**Goal:** Alex can do a full evening of personal dev work in picode on Linux and macOS without opening the pi TUI or a separate terminal, and answer at least one `ask_user` from his phone.

**In scope**

1. Spikes 1–3 (section 4), before the real clients.
2. Protocol schema, shared by the daemon (TS) and `picode-core` (Rust).
3. Daemon: unix socket, metadata store, inbox states, mode-to-flags spawn, worktrees.
4. `picode-harness` with `ask_user`.
5. `picode-core`: transports (unix socket and direct WebSocket), sync and outbox, inbox model, keymap, themes, terminal state.
6. GTK4 app and SwiftUI macOS app, each with: host list, inbox, chat, composer with folder, branch and mode pills, new-session prompt, ask-user card, and a panel with terminal (with vi mode), git (lazygit keys) and browser (local dev servers) tabs.
7. Phone: the existing web app shows the `ask_user` card and gets a push when a session enters Needs you.

**Out of scope for M1** (all designed in the spec; don't build them yet)

- iOS app, native push, the relay client in Rust. **Default:** the native clients reach remote hosts by direct WebSocket over Tailscale only. Remote hosts that need the relay show as "relay: use the web app for now".
- Editor panel, Copilot, composer vim mode, `@` selection references.
- `agent` and `panel` harness tools, subagents, and the files, markdown, tool-output and agent-content tabs.
- Custom tab types, trigger plugins, schedules, GitHub hooks.
- Browser for remote hosts (port proxy). In M1 the browser tab loads `localhost` only when the host is local, and says so otherwise.
- Custom mode and the per-session skill, extension and tool pickers. Model and thinking-level pills.
- Settings UI pages (Keys, Appearance). Binds and theme come from files in M1 (sections 6.7 and 6.8).
- Pins (Space a, Space 1–5), transcript search (Space ft), command palette (`:`), Outputs tab, grouping and filters.
- `picode-core` compiled to WebAssembly for the web app.

## 4. Build order

Work in this order. Each step lists what "done" means. Keep commits small; one PR per step is fine.

### Step 0: Orient
- Read the repo: the daemon, `pi-host`, `protocol`, `client-core` and the web app. Run the existing tests.
- Write `docs/picode/repo-map.md`: where each existing piece lives, and how the frames are framed today.
- **Done when:** the existing tests pass on a branch `picode`, and the map exists.

### Step 1: Spikes (throwaway, riskiest first)
Put them in `spikes/`. Record the results in `spikes/RESULTS.md`: what passed, numbers, and anything that changes this plan. Don't polish spike code; the real clients are written fresh in steps 5–6.

- **S1, Linux shell.** A gtk4-rs app over a minimal `picode-core` on a unix socket, on Wayland: a session list with j/k, a 2,000-message transcript with a streaming reply, and a WebKitGTK pane showing a real dev server. A window-level shortcut takes focus back from the page.
  - **Pass:** scrolling the transcript while a reply streams keeps frames under 16 ms on Alex's machine (check with GTK's frame-clock stats or the GTK inspector), and focus returns from the webview on the shortcut every time.
  - **If it fails:** stop and write up why in RESULTS.md. The fallback is GPUI with WPE WebKit [Browser panel]; it needs Alex's go-ahead.
- **S2, Apple shell.** One SwiftUI codebase over `picode-core` through UniFFI, running on macOS with WKWebView docked and the same session list and transcript test.
  - **Pass:** builds from one Xcode project; the transcript test is smooth.
  - The iPhone install with a free Apple account is Alex's to try on his device. Leave him a short `spikes/S2-ios.md` with the steps.
- **S3, Terminal.** libghostty-vt (via a small Rust binding, `crates/ghostty-vt-sys`) fed by a real PTY, drawn in GtkGLArea and in Metal. Run `vim`, `lazygit` and `cat` of a 50 MB file.
  - **Pass:** correct rendering in vim and lazygit; throughput within 2× of Ghostty itself on the same file.
  - Also try `alacritty_terminal`'s vi mode and note whether it would save work over writing vi mode on libghostty-vt.

### Step 2: Protocol schema
- One schema for every frame (section 6.2), generated into TS for the daemon and web app and into Rust for `picode-core`.
- **Default:** JSON Schema files in `packages/protocol/schema/`. Generate TS with `json-schema-to-typescript` and Rust with `typify`. Check the generated code in, and add a CI check that it is up to date.
- **Done when:** existing PiOS frames and the new frames are all in the schema; the daemon and web app build against the generated TS with no behaviour change.

### Step 3: Daemon additions
See section 6 for the detail.
- Unix socket listener.
- Metadata store.
- Inbox state machine.
- `session.create` with modes and worktrees.
- Ask-user routing and the needs-you push.
- **Done when:** the daemon tests cover each state change in 6.4 and each mode's flags in 6.5, and a scripted client over the socket can create, open, prompt and resolve a session.

### Step 4: `picode-harness` (ask_user)
- **Done when:** a Full-mode session calling `ask_user` blocks until it gets an answer from any client. A Plain session doesn't have the tool.

### Step 5: `picode-core`
- **Done when:** unit tests cover keymap parsing and context resolution, theme loading and inheritance, the inbox model's sort order, and outbox replay after a dropped connection. A headless CLI, `picode-core-cli`, can list the inbox and answer an ask over the socket.

### Step 6: GTK4 app

### Step 7: SwiftUI macOS app
Steps 6 and 7 can run in parallel. Each is done when it meets every acceptance item in section 7.

### Step 8: Phone path and dogfood
- Confirm the web app handles the ask and the push.
- Write `docs/picode/m1-checklist.md` so Alex can walk the "done when" evening himself.

## 5. Repo layout (target)

Fit this around what Step 0 finds; keep existing package names and paths.

```
packages/                  existing TS packages (daemon, pi-host, protocol, client-core, relay, web)
  protocol/schema/         NEW: the one schema; generated code beside it
  picode-harness/          NEW: pi extension (TS), ask_user
crates/
  picode-core/             NEW: shared Rust core
  picode-core-cli/         NEW: headless test client
  ghostty-vt-sys/          NEW: FFI binding + zig build for libghostty-vt
apps/
  linux/                   NEW: gtk4-rs app, binary `picode`
  apple/                   NEW: Xcode project, SwiftUI (macOS target in M1, iOS target later)
spikes/                    NEW: S1–S3 and RESULTS.md
docs/picode/               NEW: repo-map.md, decisions.md, m1-checklist.md
```

Use a Cargo workspace at the root for `crates/*` and `apps/linux`. Build the UniFFI Swift bindings from `picode-core` as part of the Xcode build.

## 6. Interfaces

### 6.1 Local transport
- **Socket path. Default:** `~/.picode/run/picode.sock`. Create the directory with mode 0700 and the socket with mode 0600. This short path stays under macOS's 104-byte limit.
- **Framing. Default:** newline-delimited JSON. Each line carries the same JSON object a WebSocket text frame carries remotely. The socket needs no auth beyond its file permissions.
- **Starting the daemon:** if the socket is missing or refuses the connection, the client starts the daemon and retries for 5 seconds.
  - **Default:** run `picode-daemon` (a thin wrapper on today's server entry point), detached, logging to `~/.picode/logs/daemon.log`.
  - Installing a systemd or launchd unit is Alex's choice. Document the unit in the README and don't install it.
- **Local host entry:** a daemon on the same machine always appears in the host list as "This machine", without pairing.
- **Browser tab:** when the host is local, load `http://localhost:<port>` directly.

### 6.2 New and changed frames
Add these to the existing PiOS frame envelope; don't invent a second envelope. Names below are suggestions; match PiOS's naming style.

**Client → daemon**

| Frame | Fields | Effect |
|---|---|---|
| `inbox.subscribe` | – | Replies with `inbox.snapshot`, then streams `inbox.upsert` and `inbox.remove`. |
| `session.create` | `cwd`, `branch?`, `worktree: bool`, `mode: "full"\|"plain"\|"bare"`, `prompt`, `title?` | Spawns pi with the mode's flags (6.5) and sends the first prompt. Replies with `session.created {id}`. |
| `session.open` | `id` | Subscribes to the session's stream (existing PiOS frames) and clears unread. |
| `session.close` | `id` | Unsubscribes. pi keeps running. |
| `session.prompt` / `session.abort` | `id`, `text` | Existing PiOS behaviour. A prompt to an archived session unarchives it. |
| `session.resolve` | `id` | Archives. |
| `session.markUnread` | `id` | Sets unread. |
| `ui.respond` | `id`, `requestId`, `value` | Answers a pending pi `extension_ui_request`, including `ask_user`. |
| `panel.setLayout` | `id`, `tabs`, `active`, `maximized` | Saved per session in the metadata store. |
| `git.*`, `term.*`, `files.*` | as PiOS today | Reused unchanged. |

**Daemon → client**

| Frame | Fields |
|---|---|
| `inbox.snapshot` | `rows: SessionRow[]` |
| `inbox.upsert` / `inbox.remove` | `row` / `id` |
| `session.created` | `id` |
| `ui.request` | the pi `extension_ui_request` passed through, plus `sessionId` and `requestId` |
| `ui.resolved` | `sessionId`, `requestId` (sent when any client answered, so the other clients close their card) |
| `panel.layout` | the saved layout when a session opens |

**`SessionRow`**

```
id, title, cwd, branch?, worktree?, mode, origin: "alex"|"tui"|"subagent"|"schedule"|"hook",
state: "needs_you"|"done_unread"|"running"|"idle", archived: bool, unread: bool,
needsReason?: "ask"|"dialog"|"error", lastLine, parentId?, updatedAt
```

- `lastLine` is at most 120 characters.
- Sessions found in pi's store with no metadata row get `origin: "tui"` and `state: "idle"`.
- `title` is pi's session name, else the first line of the first prompt.

### 6.3 Metadata store
**Default:** SQLite at `~/.picode/picode.db`. One `sessions` table keyed by pi session id:

```
id, origin, parent_id, mode, worktree_path, unread, archived,
last_settled_at, last_seen_at, panel_layout (JSON), created_at, updated_at
```

- Use migrations from day one.
- The store never holds conversation content.

### 6.4 Inbox states
The daemon derives each state from pi's RPC events. Use the event names in pi's `docs/rpc.md` (v0.83.0) and in what PiOS's `pi-host` already emits; check both before you rely on a name.

| State | When |
|---|---|
| `needs_you` | A pending `extension_ui_request` (select, confirm, input, editor, or `ask_user`), or the last run ended in an error after retries. Wins over every other state. |
| `running` | Between the start and the end of an agent run, including compaction and retry. |
| `done_unread` | The run settled, and no client has opened the session since (`last_settled_at > last_seen_at`), or `u` was pressed. |
| `idle` | Settled and seen. |
| `archived` | A flag, not a state. Hidden by default; a new prompt clears it. |

**Sort:** needs you, done unread, running, idle. Within each group, newest `updatedAt` first. Show group headers with counts [board: App, Phone].

**Unread rule:** when a run settles while a client has the session open and focused, it goes straight to idle.

**Bare sessions** (`--no-session`) have no pi file. Keep them as in-memory rows that disappear when the daemon restarts.

### 6.5 Modes to pi flags
| Mode | Flags added to Alex's normal pi invocation |
|---|---|
| Full | `-e <path to picode-harness>` |
| Plain | none (exactly what the pi TUI does) |
| Bare | `--no-tools --no-skills --no-extensions --no-context-files --no-session` |

- Mode, folder and worktree are fixed at spawn. The pills lock after the first prompt.
- **Default:** the mode presets live in `~/.picode/modes.toml` with these values. Per-project `.picode/` overrides come after M1.

**Worktree and branch.** Picking a branch other than the folder's current one never switches the folder's checkout. It creates a worktree instead.
- **Default location:** `~/.picode/worktrees/<repo>/<short-id>`.
- **Default for a new branch:** `picode/<short-id>`, made from the current HEAD.

### 6.6 `ask_user` (picode-harness)
- Schema: `question: string`, `options?: string[]`, `multi?: boolean`. Description: one sentence.
- It returns the answer as text, or `no answer` after the timeout. **Default timeout:** 24 hours, settable in `~/.picode/config.toml`.
- It is built on pi's own extension dialog request (`select`, or `input` when there are no options), so every client handles it like any extension dialog.
- **UI:** a card in the chat [board: Ask, P-Ask].
  - Keys: `y` and `n` for yes/no questions, `1`–`9` to pick an option, `i` to type a free answer.
  - While it waits, the session's state is `needs_you`, with `needsReason: "ask"`.
- **Push:** on entering `needs_you`, the daemon sends PiOS's existing web push with the session title and the question. Tapping it opens the web app on that card.
- The whole schema stays under about 150 tokens; measure it and note the number in decisions.md.

### 6.7 Keymap
- All actions and default binds live as data in `picode-core`. Clients map platform key events to binds and call the actions; no client hard-codes a key.
- **User overrides. Default:** `~/.picode/keymap.toml`, with sections per context: `[global]`, `[inbox]`, `[chat]`, `[panel]`, `[panel.git]`, `[panel.terminal]`, `[panel.browser]`, `[ask]`. Entries look like `"Space n" = "session.new"`.
- A pane's binds win over global ones.
- In Insert mode, and in a focused terminal or webview, only the escape binds below reach picode.

Defaults to ship in M1 (Alex's own):

| Keys | Context | Action |
|---|---|---|
| j k, gg G, Ctrl-d Ctrl-u | lists, chat | move, top, bottom, half page |
| Ctrl-h Ctrl-j Ctrl-k Ctrl-l | anywhere, including over the webview | move focus between inbox, chat and panel |
| Enter, Esc | inbox | open session, back |
| J K | outside terminal and Insert | next or previous session, opened in place |
| H L | outside terminal and Insert | previous or next panel tab |
| ] [ | inbox | next or previous session that needs you |
| r | inbox, chat | resolve (archive) |
| u | inbox | mark unread |
| i a | chat | focus the composer (Insert) |
| Esc | composer | back to Normal |
| Space n / Space m / Space h | anywhere | new session / change mode (before the first prompt) / host list |
| Space g / Space t / Space b | anywhere | git / terminal / browser tab |
| 1–9 | panel | switch tab |
| Space z | anywhere | maximize or restore the panel |
| y n, 1–9, i | ask card | answer |
| q, ? | anywhere | close view, show keys |
| Ctrl-\ Ctrl-n | terminal, browser | hand keys back to picode |
| Ctrl-Shift-Space | terminal | enter or leave vi mode |

- `Space b` is not in the long design doc. **Default:** add it for the browser tab, and note it in decisions.md.
- **Which-key:** after Space, wait 300 ms, then show a popup of the next keys [board: WhichKey].
- The status bar shows the mode (NORMAL, INSERT, ASK) and the focused pane [board: App].

### 6.8 Themes
A theme is a flat map of named colours plus the terminal's colours. Use the token names the mockups already use. The full values for all three themes are the `THEMES` map in the mockups' App board source; copy them from there.

```
bg term-bg panel side surface raised line line2 text code text2 muted gutter
accent needs ok danger sel visual cursorline accent-soft needs-soft needs-line
add-bg del-bg kw type num comment
term: ansi0..ansi15, term-fg, term-cursor, term-sel
```

- **Built-in ids:** `minimal` (the default), `nord`, `tokyo-storm`.
- **User themes:** `~/.picode/themes/*.toml`, each with `inherits = "<id>"` and only the tokens it changes.
- **Choosing a theme. Default:** `theme = "minimal"` in `~/.picode/config.toml`. The client watches the file, so a change applies live without a restart.
- **Applying it:**
  - GTK4: generate a CSS provider of named colours and swap it at runtime.
  - SwiftUI: an environment value of colours.
  - Terminal: pass the ANSI palette to the libghostty-vt surface.
- Status never relies on colour alone: needs you is a filled dot, running is a ring, idle is a faint hollow ring [Theming] [boards: Theme-Minimal, Theme-Nord, Theme-Tokyo].
- Terminal ANSI palettes: Nord's from nordtheme/alacritty, Tokyo Night Storm's from tokyonight.nvim's kitty extra, and low-saturation tints for Minimal. Sources are in the spec's Sources section.

## 7. Acceptance criteria (both desktop apps)

Each item must work on GTK4/Wayland and on SwiftUI/macOS, against a local daemon over the unix socket.

1. **Host list** [board: Main]
   - The app opens on the host list, showing "This machine" and any paired Tailscale hosts, each with its counts of sessions that need Alex and sessions running.
   - Enter opens a host's inbox; Space h comes back.
   - An unreachable host shows as offline and doesn't block the list.
2. **Inbox** [board: App]
   - Rows show title, project, mode badge, state dot and last line, in the 6.4 order with group headers.
   - Changes made from another client (the web app or the pi TUI) appear within 1 second.
   - j/k, ]/[, Enter, r and u all work as listed in 6.7.
3. **Chat**
   - Streams pi's output, including tool calls collapsed to one line.
   - Sending works; Esc during a run aborts it after a confirm.
   - A 2,000-message session opens in under 1 second and scrolls smoothly.
4. **New session** [board: New]
   - Space n opens the prompt with folder, branch and mode pills. Tab moves into the pills, Enter opens a fuzzy picker, and 1–3 picks Full, Plain or Bare.
   - The session starts with exactly the 6.5 flags; a test checks the spawned argv.
   - Choosing another branch makes a worktree.
   - The pills lock after the first prompt.
5. **Ask user** [board: Ask]
   - In a Full session, `ask_user` shows the card and moves the session to Needs you. Answering by key unblocks the tool.
   - The same ask answered from the phone's web app closes the desktop card (`ui.resolved`) and pushes to the phone.
   - Other extension dialogs (`select`, `confirm`, `input`, `editor`) render the same way.
6. **Panel layout**
   - Chat and panel sit side by side. Ctrl-h/l move focus; H L and 1–9 switch tabs; Space z maximizes.
   - Tabs and the active tab are restored when the session is reopened, including after an app restart.
7. **Terminal tab** [board: Terminal]
   - Uses the daemon PTY in the session's cwd or worktree and survives closing the app.
   - Drawn with libghostty-vt; vim and lazygit render correctly.
   - Vi mode works: Ctrl-Shift-Space enters it and freezes the view; h j k l, w b e, 0 ^ $, gg G, H M L, Ctrl-u/d and / ? n N all move; v, V, Ctrl-v and Alt-v select; y copies to the system clipboard; leaving vi mode jumps back to the bottom. [Terminal vi mode]
   - Ctrl-\ Ctrl-n returns keys to picode.
8. **Git tab** [board: App with the git dock]
   - Built on PiOS's git backend, with lazygit's keys: 1–5 for status, files, branches, commits and stash; j k and Enter; Space and a to stage; c to commit; p to pull; P to push and d to discard, both after a confirm; ]g [g for hunks; gm to diff against the merge base. [Git panel]
9. **Browser tab** [board: Browser]
   - A docked webview with an address bar, back, reload and a devtools button. It loads `localhost:<port>` on a local host.
   - Ctrl-h/l and Ctrl-\ Ctrl-n always take focus back, even when the page has focus.
   - On a remote host it shows a one-line note that remote browsing comes later.
10. **Keys**
    - Every bind in 6.7 works and comes from `picode-core`.
    - An override in `keymap.toml` takes effect on restart.
    - The which-key popup appears after 300 ms.
11. **Themes**
    - All three built-in themes apply to the whole window, the terminal and the git diff.
    - Changing `theme` in config.toml applies live.
    - A user theme that inherits from `nord` and changes one token works.
12. **Resilience**
    - Killing and restarting the daemon makes the client reconnect and replay its outbox, with no lost prompt.
    - Closing the client doesn't stop running sessions.

**M1 is done when** all twelve pass on both apps, the daemon and core tests pass in CI, and `docs/picode/m1-checklist.md` lets Alex run his evening test.

## 8. Open questions and the defaults to use

| Question | Default |
|---|---|
| How do native clients reach relay-only hosts? | Not in M1; use the web app. Rust relay client after M1. |
| What is the socket path, and how are frames framed? | `~/.picode/run/picode.sock`, newline-delimited JSON (6.1). |
| How should the client start the daemon? | Spawn `picode-daemon` detached. Document a systemd/launchd unit but don't install it. |
| Which schema tool? | JSON Schema, generated into TS and Rust, with generated code checked in. |
| Where do worktrees go? | `~/.picode/worktrees/<repo>/<short-id>`, on branch `picode/<short-id>`. |
| How long does `ask_user` wait? | 24 hours, then `no answer`. |
| Which key returns focus from the webview? | Ctrl-h/l and Ctrl-\ Ctrl-n, caught at window level before the page sees them. |
| Which vi-mode keys? | Alacritty's defaults; Alex's Alacritty config isn't public. |
| Does the Minimal terminal use colour? | Yes, low-saturation tints, as in the mockups. |
| Should packages be renamed `pios-*` → `picode-*`? | Not in M1. |
| Should GPUI be considered if S1 fails? | Stop and report. Don't switch the Linux UI without Alex's go-ahead. |

## 9. Ground rules

- Don't rename the GitHub repo, push tags, publish packages, or install system services; those are Alex's.
- Don't change Alex's pi config or extensions. picode only adds flags at spawn.
- Keep pi's session files untouched. picode's own data lives in `~/.picode/`.
- Outward git actions (push, force-push, discard) always confirm first.
- When something here turns out to be wrong in the real repo, fix the plan in `docs/picode/decisions.md` with one line on why, and carry on.
