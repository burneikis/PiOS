# picode M1 decisions

Defaults taken from the build spec, plus places where the spec met the real
repo and something had to give. One line each on why. Change any of them;
each names where it lives.

## Spec defaults, as built

| Question | Answer used | Where |
|---|---|---|
| Socket path | `~/.picode/run/picode.sock`, dir 0700, socket 0600 | `packages/server/src/unix-socket.ts` |
| Framing on the socket | Newline-delimited JSON, same objects as WebSocket text frames | same |
| Starting the daemon | Client spawns `picode-daemon` detached, logs to `~/.picode/logs/daemon.log`, retries 5 s | `crates/picode-core/src/daemon.rs` |
| systemd / launchd unit | Documented in `docs/picode/daemon.md`, not installed | |
| Schema tool | JSON Schema in `packages/protocol/schema/`, TS via `json-schema-to-typescript`, Rust via `typify`, generated code checked in, `pnpm schema:check` in CI | see "Schema source" below |
| Metadata store | SQLite at `~/.picode/picode.db`, `sessions` table, migrations by `PRAGMA user_version` | `packages/server/src/metadata.ts` |
| Mode presets | `~/.picode/modes.toml` with the spec's values | `packages/server/src/modes.ts` |
| Worktrees | `~/.picode/worktrees/<repo>/<short-id>`, new branch `picode/<short-id>` from HEAD | `packages/server/src/worktrees.ts` |
| `ask_user` timeout | 24 h, `ask_user_timeout_hours` in `~/.picode/config.toml` | `packages/picode-harness` |
| Keymap overrides | `~/.picode/keymap.toml`, sections per context | `crates/picode-core/src/keymap.rs` |
| `Space b` | Added for the browser tab (not in the long design doc) | keymap defaults |
| Theme choice | `theme = "minimal"` in `~/.picode/config.toml`, watched live | `crates/picode-core/src/theme.rs` |
| Vi-mode keys | Alacritty's defaults | terminal vi mode |
| Minimal terminal palette | Low-saturation tints, as in the mockups | themes |
| Remote hosts in native clients | Direct WebSocket over Tailscale only; relay-only hosts show "relay: use the web app for now" | host list |
| Browser on a remote host | One-line note, no proxy | browser tab |
| Renaming packages | Not in M1 | |
| Frame names | snake_case like PiOS's: `inbox_subscribe`, `session_create`, `session_open`, `session_close`, `session_resolve`, `session_mark_unread`, `panel_set_layout`; replies `inbox_snapshot`, `inbox_upsert`, `inbox_remove`, `session_created`, `panel_layout`. The spec's `session.prompt`/`session.abort`/`ui.respond`/`ui.request`/`ui.resolved` are PiOS's existing `prompt`, `interrupt`, `extension_ui_response`, `extension_ui_request`, `extension_ui_closed` | `packages/protocol/src/wire.ts` |
| `ask_user` schema size | ~60 tokens (58 cl100k, 60 o200k) for name, description and parameters | `packages/picode-harness/index.ts` |

## Where the spec met the repo

- **Schema source.** PiOS's single schema is already Zod, with runtime validation on every frame. Rewriting it as hand-written JSON Schema would have changed behaviour, so Zod stays the authoring format and the JSON Schema in `packages/protocol/schema/` is emitted from it. TS (`json-schema-to-typescript`) and Rust (`typify`, `crates/picode-protocol`) are generated from that JSON and checked in; `pnpm schema:check` fails CI when stale, and a compile-time test proves the generated TS equals the Zod types. The daemon and web app keep importing the Zod-inferred types, which are the same types.
- **Rust reads one combined document** (`wire.schema.json`) with output shapes, so every shared shape is one Rust type; TS gets one file per direction because optional fields differ between what is sent and what arrives.
- **Rust frames ignore unknown fields** (`deny_unknown_fields` stripped), so a newer daemon doesn't break an older client.
- **Git, files over the socket.** PiOS serves git and files as HTTP routes, and the socket carries only frames, so a new `http_request` frame carries a route call and the daemon answers it from the same handler (an in-memory token stands in for the device token). Every transport reaches git the same way.
- **Session ids are the client's.** `session_create` carries a client-made id, as PiOS drafts already do, so an outbox replay after a daemon restart finds the session instead of making a second one.
- **Metadata store columns.** Added `cwd`, `branch` and `trusted` beside the spec's list: a worktree's folder and trust are picode's doing, and pi has never been asked to trust `~/.picode/worktrees/...`. Still no conversation content. SQLite is Node's built-in `node:sqlite`, so no native module.
- **Which pi-store sessions show.** All sessions with a picode row, every live one, and pi-store sessions active in the last 14 days (max 300). Alex's store has thousands; the inbox is for work in flight.
- **Needs you (error)** counts only once a run settles: a failed attempt pi is still retrying is `running`.
- **Needs you (ask vs dialog).** The harness sets the extension status `picode-ask` while it waits; a pending dialog with that status is `ask`, any other is `dialog`.
- **Unread rule.** "Open and focused" uses PiOS's `activity` frames (foreground + session ids), the same signal PiOS uses to skip pushes.
- **Bare sessions** never sleep (nothing on disk to wake from) and their rows go when the process does.
- **`ask_user` with `multi`.** pi's `select` returns one string, so a multi question appends " (pick any)" to the title; picode's cards let you pick several and send them joined with ", ". Other clients see a single-choice list.
- **`ask_user` timeout.** pi-host cancelled every dialog after 10 minutes; a dialog that carries its own `timeout` now keeps it (pi enforces it), with pi-host's cancel only as a backstop past it.
- **Daemon beside PiOS.** `picode-daemon` is today's server with picode switched on, rooted at `~/.picode` (auth, push, db, socket), port 4141, and it never inherits `PIOS_RELAY_URL`: two daemons enrolled at one relay take it from each other. Moving Alex's phone to it means pairing it with this daemon (or later pointing `PICODE_HOME` at `~/.pios`).
- **S1 frame budget.** Failed as specified at extreme scroll speeds, passed at normal ones; continued on GTK4 with block rows instead of switching to GPUI (see `spikes/RESULTS.md`). GPUI remains Alex's call.
- **The git tab is lazygit** on the desktop and the Mac (`Space g`, or `Ctrl-Shift-g` from anywhere), in a terminal of its own, not picode's take on it. The daemon starts it through the user's interactive login shell, to find the one their own prompt would. It has every key but the `Ctrl-Shift` chords and `Ctrl-Tab`; two quick Escapes leave it and `q` closes the tab. One nobody looks at for ten minutes is closed, as it keeps polling the repository, and it doesn't count towards the limit on open shells. A machine without lazygit says so in the tab. The iPhone keeps a view of its own over `/git/*`.
- **A terminal passes the mouse on** to a program that asks for it (SGR reports only), and tells it when it gains or loses the keyboard. Switching to a session starts its shell or lazygit only if that tab is the one it shows.
- **Half a page is Ctrl-d Ctrl-u everywhere**, as in the spec. The chat and the viewers had plain `d` `u` for a while; one rule is easier to remember than one per pane.
- **Switching tabs doesn't start typing.** H L (or `Ctrl-Tab` from anywhere) show a tab and leave the keyboard with picode; `i`, `Space t`/`b` or a click goes in. Otherwise a second `L` was typed into the shell.
- **`Ctrl-Shift-j`/`k` and `Ctrl-Tab`/`Ctrl-Shift-Tab`** are J K and L H from anywhere, including the prompt, terminal and page. From the prompt they land in the chat; what was typed waits in the prompt of its own session.
- **Escape leaves typing.** A text box at once; the prompt and the file editor from vim's resting Normal mode; a shell, lazygit or a page, which don't say when they are done with Escape, with a second Escape within 300 ms (the first still reaches them). `Ctrl-\` and the Alt chords did this before the Dec 23 reset.
- **Ctrl keys in the terminal are the shell's** (backspace, newline, kill, clear, `Ctrl-\`), but for the `Ctrl-Shift` chords, `Ctrl-1`-`9` and `Ctrl-Tab`.
- **The terminal has a Normal mode** once left: j k gg G Ctrl-d Ctrl-u scroll, `v` selects (vi mode, also `Ctrl-Shift-Space` from anywhere), `i` types again, into insert mode when the shell was left in its normal mode.
- **Composer vim mode** is GtkSourceView's emulation (`libgtksourceview-5`), not our own. It can't start in Insert, so the composer opens as a plain text view and the first Escape attaches vim.
- **Diffs look like delta, without delta.** `apps/linux/src/panel/diff.rs` colours code (syntect with bat's grammars) and marks changed words itself, so it follows the picode theme and works for hosts and machines without delta installed.
- **Images and files in a prompt.** Pasted or dropped images travel with the prompt (scaled to 1568 px, like the web app) instead of as a temp-file path, so they work on other hosts and in Bare mode. Other files go in as `@path` text, which is all pi's TUI does with them too.
- **`@` paths match as in pi-fzfp**: the daemon runs fd and `fzf --filter` (its own matcher when either is missing), reads the same `~/.pi/agent/.fzfpignore`, and follows `~/`, `/` and `../` out of the project. That lists names only, to a device that can already open a shell.
- **Slash commands.** pi reports only the ones it runs from a prompt; `apps/linux/src/commands.rs` runs picode's equals of the TUI's own, and refuses the rest rather than sending them to the model as text.
- **`e` on the chat side edits waiting prompts** (it was Alt-Up, as in pi's TUI): all of them come back to the composer as one, ahead of what is typed (`clear_queue`). pi returns text only, so the client puts back the images it sent.
- **Selecting chat text** is our own (`apps/linux/src/ui/select.rs`): GTK selects within one label, and every paragraph is a row. Copies are the text as shown, not its markdown; `/copy` gives markdown.
- **Hover** is one style, on what can be clicked and only that; key hints like `J K` stay plain.
- **Context usage** is asked of pi only for sessions that are awake; a sleeping one shows the tokens its last reply reported, since asking would start pi for every session looked at. **Plan usage** is the daemon's `/usage`, polled each minute from a five-minute cache.
- **Triggers are a command, not plugins.** The design doc has picode load trigger plugins and run their timers. The programs that watch things already run on their own, so picode only takes events (`picode-daemon trigger`, or the `trigger` frame) and keeps one session per `source` and `key`. No plugin loader, schedule or integration lives in the repo.
- **Trigger sessions are Full, in a new worktree**, not the design doc's Plain: Plain has no `ask_user`, which the same doc wants them to ask through.
- **The `agent` tool** is a frame the harness sends over the local socket, so a child is started by the daemon like any session. It runs in the parent's folder on the parent's model, Plain unless asked otherwise. Children can't start agents, whatever their mode.
- **Interrupting a parent that waits on an agent stops the agent too.** One started with `wait: false` keeps going; the parent only learns its answer by asking.
- **A subagent's failure isn't "needs you", and its settling sends no push**: both go to the parent. A question or dialog still does both, and puts the agent at the top of the inbox instead of under its parent.
- **`o` in the inbox** lists a session's agents under it, or folds them. Resolving or archiving a session does the same to its agents.
- **A session's agents line says what they are doing**, as in "▸ 3 agents · 1 asking · 1 running": asking, done (unread) and running are counted, resolved ones only in the total. Folded agents would otherwise show nothing. It is a third line under the parent's row, not a badge, because a badge that long pushed the folder and last line out of the sidebar (Alex picked it from three layouts, Dec 23). picode-core writes it, so the apps agree.
- **Several tabs of a kind.** Git, terminal and browser stay one each; everything shown through `panel` is a tab of its own, known by id. A file shown twice goes back to its tab. `kind` is told from the path when left out.
- **A tab an agent opens comes forward only while the keyboard is elsewhere.** With the panel in use it waits in the tab bar.
- **Open tabs follow their file** by asking every two seconds while visible, with an etag so that an unchanged one costs a `stat`. A diff against HEAD runs git each time.
- **The panel is only there while it has a tab.** A new session has none; Space g/t/b/e, `o` or an agent showing something opens it, `x` closes a tab, and each session keeps its own. Closing the terminal tab ends its shell, unless a command is running in it, and a shell that exits closes the tab; archiving the session always does. `>_` in the inbox marks sessions with a live shell.
- **Done stays until you resolve it.** Opening a finished session only reads it; `r` or the tick on its row resolves it, a failed one too, and `x` archives (hides) it. On the wire the states are still `done_unread` and `idle`. An agent resolves when its parent reads the answer.
- **`o` in the chat** opens the last tool call in view in the panel: the file for read, edit and write, the output for the rest.
- **Patterns in the editor are Rust's regex**, not vim's: `(\w+)`, not `\(\w\+\)`. What doesn't parse is searched for literally. `:s` takes vim's `&` and `\1` in the replacement.
- **`:w` drops trailing blanks**, and the indent follows the file, two spaces when it doesn't say: the first is Alex's nvim config, the second its better half.
- **No Alt and no `Ctrl-\`.** Since the Dec 23 reset every bind is a plain key, Shift and a letter, `Space` and a key, or a Ctrl chord. `editor.line_down` and `editor.line_up` went with it.
- **One key per action where two did the same.** Gone: `a` beside `i` for the composer, `q` beside Esc and `x`, and 1-9 for panel tabs, which clashed with the git sections'. Their actions can be bound in `keymap.toml`. `Ctrl-c` went too and came back: it copies beside `y` in the chat and the viewers, as everywhere else, and also while an ask has `y` for yes. The Dec 23 reset keeps two keys only where one works while moving and the other from anywhere (`Space g`, `Ctrl-Shift-g`).
- **Vim can be turned off** with `vim_mode = false` for the prompt and `editor_vim_mode = false` for the file editor, each on its own; an unset `editor_vim_mode` follows `vim_mode`, so a file from before the split keeps doing what it did. Escape then leaves the prompt at once, and the editor is a plain one with absolute line numbers. picode's own keys (j k, `i`, Space) stay, and so does the terminal's vi mode: that one is asked for each time, and is how to select there.
- **Settings are `config.toml`.** The screen (`Space ,` or `/settings`) writes one key and applies the file, so there is no second place to look. It lists what one flips while working; widths are dragged, and the rest is edited by hand.
- **Hints are looked up, not written.** `Keymap::hint` names the keys that work with the current focus, so a rebound key shows as rebound and an unreachable one not at all. Vim's own keys (`i`, `:w`) are the only literal ones.
- **The window turns urgent** when a session, on any host, asks something or finishes while picode isn't focused; a finished subagent doesn't, as its parent reads it. On X11 that is the urgency hint. Wayland has none, so picode asks to be activated, which sway shows as urgent unless `focus_on_window_activation` says otherwise.
- **`auto_resolve` in `config.toml`** resolves finished runs by where the session came from (`agent`, `trigger`, `trigger:<source>`), and is empty unless you fill it. It goes by origin only: what a source means is its program's business, not picode's.
- **`x` closes the panel's tab** on the panel side, as it archives a session on the chat side; `Ctrl-w` deletes a word wherever one types.
- **What git has pending sits in the branch pill**, in the web app's shorthand (`main MERGE !2 ↓1 ↑2 ±5`), with the words in its tooltip. It is asked of the daemon every three seconds, only while the window has focus or the session runs. Ahead and behind come from local refs: picode doesn't fetch for it. The web app keeps its chip in the header, where a phone has room.
- **A new session is an empty page: just type.** `Space n` (or `Ctrl-Shift-n` from anywhere) opens it in the folder of the session one comes from, Full, on the current branch, and Enter starts it. One quiet line in the prompt says so; Escape and then `f`, `b` or `m` changes folder, branch or mode and goes back to the prompt, `x` discards it, and `i` types again.
- **A running tool says for how long**, and of how much when its bash call set a timeout (`running 12s of 2m`; pi has no limit by itself). The daemon stamps both ends, pi doesn't. A question to the user stops the clock. Finished calls keep what they took (from a second up) only while this client has seen them end or the daemon can replay it: pi's history has no timings.
- **What is typed and not sent is kept**, across restarts too (`client/drafts.json`, readable by the user only, written within a second of a change). A new session left with something in its prompt becomes a row under Drafts, with its folder, branch and mode; Enter goes on with it, `x` discards it after asking, and one left empty is gone.
- **`Ctrl-o` finds a folder** straight from the prompt: recent ones first, then any below home (fd and fzf on the daemon, `GET /dirs/search`), or below a typed path. Tab looks inside a folder, Enter takes it. Hidden folders need their dot typed.
- **No top bar.** The inbox is headed by its host, with a word beside it only when it can't be reached; plan usage is in the status bar, and says when a window resets once it is 75% used (the tooltip always does). Hints are cut off there before anything widens the window.
- **One outline at a time**: the pane, or the composer or ask card while one types in it.
- **The composer's locked pills** (folder, mode) show only while it has the keyboard, after the others so that those stay put. The chat's header says the same all the time.
- **Inbox sections fold** with `z` (the open session's section) or a click on the heading, kept per client in `client/folds.json`; Resolved starts folded. J/K and `]`/`[` pass over what is folded. Only Plain and Bare get a mode badge, as Full is the default.
- **Key hints are off until `?`**, which turns them on everywhere at once, until picode closes. A second `?` opens the full list; `?` there closes it and hides the hints again, Esc closes it and keeps them. Keys that are the choice itself (an ask's 1-9, a confirm's y and n) always show.
- **Two sides and two states** (the Dec 23 keymap reset). One is moving or typing, on the chat side (transcript, prompt, inbox) or the panel side; `Tab` flips the side, `i` types on it, Escape leaves. While typing only the box's own binds and the global chords reach picode, so the resolver has no special cases left: no action lists that pass through typing, no by-word or close-tab exceptions, no idle-shell guess.
- **Every global action has a `Space` key and a `Ctrl-Shift` chord**: `n g t b e h z` (`Ctrl-,` for settings). None needs a session open first: they use the open one, or the most recent, and say so when there is none. `Ctrl-Shift-z` takes redo from text boxes outside vim.
- **The inbox has no cursor.** J K open the next session straight away; `r x u ] [ a z` act on the open one. Up to nine rows carry a number that belongs to the session (`Space 1`-`9` while moving, `Ctrl-1`-`9` from anywhere; plain digits stay an ask's options). A number never moves to another row, nobody shifts up when one leaves, and a freed number waits 5 s before another session gets it, so a late press does nothing rather than open the wrong one (`picode-core/src/numbers.rs`).
- **The iPhone and iPad have no key binds and no vim**: touch only. Their terminal shows output but takes no typing.
- **A file tab is always the editor**, in Normal mode, so there is no separate viewer to leave. Markdown opens rendered; `e` there opens its source.
- **Saving never overwrites what the editor hasn't seen.** A file the agent changed reloads by itself while there are no unsaved changes, and otherwise waits for `:e!` or `:w!`.
- **Native clients pair over Tailscale with plain http.** `picode-daemon pair` publishes the loopback port with `tailscale serve --http`, since the Rust core has no TLS and WireGuard already encrypts the route. The link is `picode://host:port/#pt=token`, so a phone's camera opens the app; the core redeems it (`client/pair.rs`) and keeps the token in `hosts.toml`, mode 0600.

## After M1: batched `ask_user` (M1.1, not built yet)

Spec: `reference/ask-user-batch.md`. Nothing below is built; M1's single-question `ask_user` above is what runs today.

Defaults to take from the spec when M1.1 starts, and the M1 lines above that they replace:

| Question | Answer | Where |
|---|---|---|
| Questions per call | 1 to 5; more is an error telling the agent to split or trim | `packages/picode-harness` |
| `ask_user` schema size | Under ~250 tokens; measure it and replace the ~60-token row above | `packages/picode-harness/index.ts` |
| Timeout | 24 h for the whole batch, not per question; unanswered questions return `(no answer)` | `packages/picode-harness` |
| Skipping | Allowed, returns `(skipped)` | ask card |
| Custom answer | On by default (`custom: true`): every question with options gets an Other row | ask card |
| Partial answers | None: the agent gets all answers on Submit or timeout | daemon |
| Drafts | Kept in memory and the session's state dir, dropped when the request resolves | daemon |

- **The batch goes over the harness's socket**, not through pi: pi's extension UI offers fixed dialogs (`select`, `input`, `confirm`, `editor`), so the harness sends an `ask_user` frame to the daemon, as `agent` and `panel` do, and the daemon shows it to clients as an `extension_ui_request` with method `picode.ask`. Check pi's extension UI first; if it can carry a custom method, keep the frame anyway so the harness and daemon agree on one route.
- **Needs you (ask vs dialog)** then knows an ask from the frame itself; the `picode-ask` status key stays only for the fallback below.
- **`ask_user` with `multi`**: the " (pick any)" marker stays only for the fallback. A `picode.ask` request carries `multi` per question.
- **Fallback**: when the socket can't be reached, or no connected client knows `picode.ask`, the harness asks each question as its own `select` or `input`, with an Other option, and still returns the batch's text format.
- **New frame names**, snake_case like the rest: harness `ask_user` and its `ask_user_result`; client `extension_ui_draft`; answers still go in `extension_ui_response`.
- **`i` types an Other answer**, as on M1's card, not the spec draft's `o`, which opens a tool call in the panel from the chat.
