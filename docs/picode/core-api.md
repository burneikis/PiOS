# picode-core: module contracts

`crates/picode-core` is everything below the screen, shared by the GTK app
(Rust, direct) and the SwiftUI app (through `crates/picode-ffi`, UniFFI).
Clients only draw and map platform key events to `Key`s. This file is the
contract between the core and the two apps; keep it in step with the code.

Paths: `Paths::from_env()` roots everything at `$PICODE_HOME`, default
`~/.picode`: `run/picode.sock`, `logs/`, `config.toml`, `keymap.toml`,
`modes.toml`, `themes/*.toml`, `hosts.toml`, `client/` (outbox, per host).

## config (`src/config.rs`)

`Config::load(&Paths) -> Config` reads `config.toml` (missing file or parse error
= defaults, error logged; `Config::load_checked` also returns the error text):
`theme = "minimal"`, `ask_user_timeout_hours = 24`, `inbox_width = 296`,
`panel_width = 580`, `enter_while_running = "steer"` (or `"follow-up"`),
`vim_mode = true` (the prompt), `editor_vim_mode` (the file editor; unset follows
`vim_mode`, read it through `Config::editor_vim()`). `Config::store(paths, key, value)` changes one key and leaves
comments, order and unknown keys alone; it refuses a file that doesn't parse. `ConfigWatcher::spawn(paths,
callback)` watches the file (`notify`) and calls back with the new `Config` on
change (debounced ~100 ms, only when the parsed value differs; a file that fails
to parse keeps the last good config), so a theme switch applies live. It watches
the parent directory and stops when the `ConfigWatcher` is dropped.

## settings (`src/settings.rs`)

What a settings screen lists. For each `Setting::ALL`: `title()`, `about()`,
`current(&config, &themes)` in words, and `step(&config, &themes, forward,
&paths)`, which writes the next choice to `config.toml`. The client then loads
and applies the file as if it had been edited by hand.

## theme (`src/theme.rs`)

- `Theme { id, name, colors: BTreeMap<String, Rgb>, terminal: TerminalPalette }`;
  `TerminalPalette { ansi: [Rgb; 16], fg, bg, cursor, selection }`.
- Tokens (all required in a resolved theme): `bg term-bg panel side surface
  raised line line2 text code text2 muted gutter accent needs ok danger sel
  visual cursorline accent-soft needs-soft needs-line add-bg del-bg kw type num
  comment reply aside` (`reply` is what the agent says, `aside` its tool calls and
  thinking), and terminal `ansi0..ansi15 term-fg term-cursor term-sel`
  (`term-bg` is the terminal background).
- `Theme::colors` holds the interface tokens (`UI_TOKENS`, including `comment`
  and `term-bg`); the terminal ones live in `terminal`. Built-ins are TOML files
  in `crates/picode-core/themes/` in the same flat format as user themes.
- Built-ins `minimal` (default), `nord`, `tokyo-storm`, values from the mockups'
  `THEMES`, `COMMENT` and `ANSI` maps; brights from nordtheme/alacritty and
  tokyonight.nvim's kitty extra (Storm); Minimal uses low-saturation tints.
- `ThemeSet::load(&Paths) -> ThemeSet` = built-ins + `themes/*.toml`; per-file
  problems are in `ThemeSet::errors`, `ids()` lists the usable themes. A user file:
  `id`? (default: file stem), `name`?, `inherits = "<id>"`, then tokens as
  `accent = "#88C0D0"` (terminal tokens use the same flat names). Inheritance
  chains resolve; cycles and unknown parents are errors reported per file, and
  a bad file never hides the good ones.
- `ThemeSet::resolve(id) -> Theme` falls back to `minimal` for an unknown id.
- `Theme::gtk_css() -> String`: `@define-color <token_with_underscores> #rrggbb;`
  for every token, for a GTK CSS provider swapped at runtime.
- `Rgb { r, g, b }` with `hex()` and `from_hex("#rgb" | "#rrggbb")`.

## keymap (`src/keymap.rs`, defaults in `src/keymap_defaults.toml`)

- `Key { name: String, ctrl, alt, shift, super_ }`. Names: single printable
  chars as typed (`j`, `J`, `]`, `?`, `1`), and `Space Enter Escape Tab
  Backspace Up Down Left Right Home End PageUp PageDown F1..F12`. Shift is
  implied by an uppercase letter or symbol and never set for those; it is set
  for named keys (`Ctrl-Shift-Space`).
- Bind syntax: keys separated by spaces, chords with `-`: `"Space n"`, `"Ctrl-Shift-n"`,
  `"g g"` and `"gg"` (a run of plain letters with no space is split into keys, so
  `gg` works), `"Ctrl-Shift-Space"`. `Key::parse_seq` and `Key::label()` round-trip;
  a chord on a capital is labelled as pressed (`Ctrl-Shift-n`, the same key as `Ctrl-N`).
- Actions are string ids with a description, registered as data
  (`ACTIONS: &[(&str, &str)]`). Unknown action ids in a user file are reported,
  not fatal; one renamed in the Dec 23 reset says what took its place, as does
  an old context name (`[composer] is now [text]`). The value `"none"` unbinds.
- Contexts: `global hosts chat ask new text new.text picker confirm help settings
  panel panel.terminal panel.browser panel.view`. `chat` is the chat side
  (transcript and inbox), `text` every text box picode draws, `new.text` the new
  session's prompt on top of it. `keymap.toml` sections use the same names.
- `Keymap::load(&Paths) -> (Keymap, Vec<Warning>)`: defaults, then overrides
  (`Keymap::defaults()`, `with_overrides(text)` for tests). `[panel.view]` is read
  as the nested table `panel` -> `view`. `Warning { message }`.
- `Keymap::binds_for(context) -> Vec<(seq, action)>` for help screens.
- `Keymap::hint(&Focus, &[action]) -> Option<String>`: the keys that run these
  with that focus (`j k`, `Ctrl-Shift-j k`, `1-9`), None when none does.
- `KeyState::new(Arc<Keymap>)` is the resolver: `feed(&mut self, key, &Focus) -> Outcome`.
  `Focus { contexts: Vec<Context> (most specific first, global last),
  mode: Normal | Typing }`: moving, or a text box, the terminal, lazygit, a page or
  the file editor has the keyboard.
  - `Outcome::Action(action_id)`, `Outcome::Pending { prefix: Vec<Key>, next:
    Vec<WhichKeyEntry{ key_label, action, description }> }`, `Outcome::Unhandled`
    (client lets the widget have the key; any pending prefix is dropped and the
    keys swallowed so far are NOT replayed), `Outcome::Cancelled` (Escape during a
    pending prefix).
  - Precedence: the first context in `contexts` with a matching bind (or
    prefix) wins, so a pane's binds beat global ones. A full match that is also
    a prefix of a longer bind in the same context waits for the next key.
  - Typing: only the binds of the text contexts (`text new.text picker`) and the
    `global` binds that start with a Ctrl, Alt or Super chord are considered.
    Everything else goes to the widget. So each global action has a `Space` key for
    moving and a `Ctrl-Shift` chord for anywhere. Leaving a terminal program or a
    page (two Escapes) and the prompt's vim (Escape from Normal) are the client's,
    as only it knows the widget.
  - `which_key_delay_ms() == 300`: the client shows `Pending.next` as a popup if
    no key arrives within that time.
- Default binds (Alex's): see `keymap_defaults.toml`; every row of the spec's
  table is there.

## numbers (`src/numbers.rs`)

- `SessionNumbers::update(&mut self, shown: &[&str], now_ms) -> bool`: up to nine
  sessions on display get a number, the first free in display order. A number
  stays with its session while it is listed, nobody shifts up when one leaves,
  and a freed number waits `COOLDOWN_MS` (5 s) before another session gets it.
  `number_of(id)`, `session(n)`, `next_ready_in(now_ms)` (when to update again).
  The ffi has the same as the `SessionNumbers` object.

## inbox (`src/inbox.rs`)

- `InboxModel::apply(&WireServer) -> bool` (true if changed) plus `replace`,
  `upsert`, `remove`, `set_show_archived`.
- `InboxModel` holds `SessionRow`s (from `picode_protocol`) keyed by id and
  applies `inbox_snapshot` (replace), `inbox_upsert`, `inbox_remove`.
- `rows() -> Vec<&SessionRow>` in display order: needs_you, done_unread,
  running, idle; newest `updatedAt` first within a group; archived rows only
  when `show_archived`. A session's agents (`parentId`) are left out until
  `toggle_agents(id)` lists them under it (`is_expanded`, `is_nested`,
  `agents(id)`); one that needs you is always a row of its own.
  `agents_label(id)` is the line under the parent's row, "▸ 2 agents · 1 asking", counting
  asking, done and running agents. Clients toggle
  through `Client::toggle_agents`, which outlives the copies `inbox()` gives.
- `groups() -> Vec<Group { state, label, rows }>` with labels "Needs you",
  "Done", "Running", "Resolved" (state `idle`); empty groups omitted.
- `counts() -> Counts { needs_you, running, done_unread, idle }` (host list).
- `set_folded(&[InboxState])`: those groups keep their heading and `count` but list no
  rows, and leave the display order; `sessions()` still has them.
- Navigation helpers over display order: `next(id)`, `prev(id)`,
  `next_needs_you(after: Option<&str>)` / `prev_needs_you(before: Option<&str>)` (wrapping), so J/K and ]/[
  behave the same in every client.

## terminal (`src/terminal/`)

- `Terminal::new(cols, rows, &TerminalPalette)` wraps a libghostty-vt terminal
  (`ghostty-vt-sys`); it is `Send`, not `Sync`. `feed(&[u8])`, `resize(cols, rows)`,
  `set_palette(&TerminalPalette)` (applies the 16 ANSI colours and default
  fg/bg/cursor to the library, so programs that query colours see them, and
  snapshots resolve against them). `TerminalPalette { ansi: [Rgb; 16], fg, bg,
  cursor, selection }` and `Rgb` are defined in the module until unified with
  `theme.rs`.
- `snapshot(&mut self) -> Grid { cols, rows, cells: Vec<Cell>, cursor: Option<Cursor>,
  scrollback: Scrollbar, generation: u64 }` (row-major, `grid.cell(col, row)`,
  `grid.text()` for tests). `Cell { text: String (grapheme, empty for blank and
  for a wide-char tail), width: u8 (1, 2, or 0 for the tail), fg: Rgb, bg: Rgb,
  bold, italic, faint, underline, strike, inverse_applied, selected,
  search_match, vi_cursor }`. Colours are resolved (palette, defaults, inverse
  already swapped; faint is only a flag), so clients just paint. `Cursor { col,
  row, visible, style: Block | Bar | Underline | BlockHollow }`, `None` when
  the program's cursor is outside the viewport. `Scrollbar { total, offset, len,
  from_bottom }` (`offset` = screen row at the top of the viewport, 0 = oldest;
  `from_bottom` = 0 when following output). `generation` changes on feed, resize,
  palette, scroll and any vi state change; two snapshots with the same value are
  identical.
- `encode_key(&TermKey) -> Vec<u8>` through libghostty-vt's key encoder, following
  the terminal's modes. `TermKey { name, text: Option<String>, ctrl, alt, shift,
  super_ }` uses the keymap's key names (single chars as typed, `Enter Escape
  Space Tab Backspace Up Down Left Right Home End PageUp PageDown Insert Delete
  F1..F12`); shift is implied by uppercase and shifted symbols. Builders:
  `TermKey::new(name).ctrl().alt().shift().with_text(t)`.
  `paste(&str) -> Vec<u8>` (bracketed when the program enabled mode 2004;
  `bracketed_paste()`). Also `alt_screen()`, `mouse_tracking()`.
- `scroll_viewport(delta_rows: i32)` (negative = toward older output),
  `scroll_to_bottom()`.
- Replies the terminal wants to send to the PTY (DA, DSR, colour queries) come out
  of `take_pty_replies() -> Vec<u8>`.
- Vi mode (`src/terminal/vi.rs`), Alacritty's default keys. State is `Terminal`
  methods: `toggle_vi() -> bool`, `is_vi()`, `vi_key(&TermKey) -> ViOutcome`
  (`None | Copy(String) | Exit`), `vi_state() -> Option<ViView { cursor:
  Option<(col, row)> in the viewport, screen_row, col, mode, search:
  Option<ViSearch { input, query, forward, total, current (1-based) }> }>`.
  `mode` is `VI`, `VISUAL`, `VISUAL LINE` or `VISUAL BLOCK`. The snapshot marks
  the vi cursor (`vi_cursor`), selection and visible search matches.
  - Entering starts at the program's cursor. The viewport top is pinned while
    output keeps arriving (the vi cursor and selection are in absolute screen rows,
    so they stay on their content); blank rows of the active area at the bottom
    of the pinned view fill in when new output lands there. `scroll_viewport`
    still works; the next motion scrolls back to the cursor.
  - Motions `h j k l` (arrows too), `w b e` (Alacritty semantic words: only
    `,|:"' ()[]{}<>` and tab and blank separate, so `a.b-c` is one word),
    `W B E` (blank separated), `0 ^ $` (`$` goes to the last occupied cell, then
    along a soft-wrapped line, then the last column), `gg G` (keep the column),
    `H M L` (first occupied column of the top, middle, bottom viewport row),
    `Ctrl-u Ctrl-d` (half a page; viewport and cursor move together, land on the
    first occupied column). Words and `Alt-v` follow soft wraps.
  - Search: `/` and `?` read a query (printable keys, Backspace, Enter commits,
    Escape cancels), `n` repeats in that direction, `N` reverses; wraps around.
    Plain substring over the whole scrollback and soft-wrapped lines, smart case
    (case-insensitive unless the query has an ASCII uppercase letter). The
    cursor moves to the match start and the viewport scrolls just enough.
  - Selections `v` char, `V` line, `Ctrl-v` block, `Alt-v` word, extended by
    motions; the same key again clears, another kind switches keeping the anchor.
    `y` returns `Copy(text)` and keeps the selection; soft-wrapped rows are
    joined, trailing blanks trimmed per row, a line selection ends with `\n`.
    `Escape` clears the selection (vi mode stays). `Ctrl-Shift-Space` or `i` leaves
    (`Exit`) and scrolls to the bottom.
  - Selection and search are implemented in the crate over screen rows, not through
    libghostty-vt's selection/search objects, so highlight, cursor and copied text
    share one coordinate system.

- `encode_mouse(&MouseEvent)` and `encode_focus(bool)` give the bytes that tell the
  program, empty when it didn't ask.

## client (`src/client/`)

The public signatures in `src/client/mod.rs`, `blocks.rs` and `hosts.rs` are
frozen: add methods if needed, don't change existing ones (both apps and the
FFI compile against them).

- **Threading.** `Client::connect` spawns one runtime thread per host (tokio
  current-thread is enough). Every method is non-blocking: it posts to that
  thread. `ClientListener::on_event` is called on that thread; apps hop to
  their UI thread. Models (`inbox()`, `blocks()`, `pending_ui()`, `waiting_prompts()`) are read
  under a lock and returned as copies.
- **Transports** (`transport.rs`): `Local { socket }` = unix socket, one JSON
  object per LF-terminated line (split on LF only, never on U+2028/9);
  `Direct { url, token }` = WebSocket text frames (tokio-tungstenite, plain
  `ws://`, which is fine over Tailscale's WireGuard); `Relay` is never dialled
  (`ConnectionState::Unsupported { reason: "relay: use the web app for now" }`).
  Both send `hello` first (empty token locally) and wait for `welcome`.
- **Reconnect.** On any drop: `Offline`, backoff 250 ms doubling to 5 s, then
  reconnect, re-`hello`, re-`inbox_subscribe`, re-`session_open` every open
  session (with `sinceSeq` of the last event seen) and `get_entries --since`
  the last entry id to resync, then replay the outbox. Local hosts run
  `daemon::ensure_running` before each attempt.
- **Outbox** (`outbox.rs`): `~/.picode/client/<host-id>/outbox.json`,
  `{ "version": 1, "entries": [ <client frame JSON>, ... ] }`, written before
  sending. Holds `session_create`, `prompt`, `interrupt`, `session_resolve`,
  `session_archive`, `session_mark_unread`, `panel_set_layout`. An entry leaves when a reply with
  its `commandId` arrives (`ack`, `session_created`, or `error` other than
  `internal`). Replayed in order after every (re)connect; the daemon dedupes
  by `commandId` and by the client-made session id. `prompt` carries
  `messageId` + `commandId`, and `streamingBehavior: "followUp"` when the
  session is running. Dialog answers, terminal input and `http_request` are
  never queued: stale ones are wrong.
- **Daemon start** (`daemon.rs`): `ensure_running(&Paths) -> Result<(), String>`:
  connect to the socket; if missing or refused, spawn the daemon detached
  (`setsid`), stdout+stderr appended to `~/.picode/logs/daemon.log`, then retry
  for 5 s. Command: `$PICODE_DAEMON`, else `picode-daemon` on `PATH`. The
  spawned daemon gets `PICODE_HOME` = the client's `Paths.root`.
- **Pairing** (`pair.rs`): `pair::pair(&Paths, link, label)` redeems a `picode://host:port/#pt=token`
  link and saves the host in `hosts.toml`; `pair::forget(&Paths, id)` removes it. Both block.
- **Hosts** (`hosts.rs`): `HostList::load(&Paths)` = "This machine" (`id
  "local"`, group "Personal", `Local { socket: paths.socket() }`) + `hosts.toml`:
  `[[host]] id, name, group, url, token` (Direct) or `relay = "https://..."`
  (Relay). Bad entries become warnings.
- **Blocks** (`blocks.rs`): `get_entries` (tail first: `limit: 400`, then pages
  further back with `before` in the background, announced as `Insert { index: 0 }`)
  plus live `agent_event`s become blocks. User prompt = one `User` block.
  Assistant text splits on blank lines outside fences; fenced code becomes a
  `Code` block; thinking one `Thinking` block; each tool call one `Tool` block
  (summary from the args: `read <path>`, `bash <command, its lines joined>`,
  `edit <path>`, else the tool name + compact args; `command` is all of what a
  shell call ran; status from
  `tool_execution_*`; `detail` is the result text, capped at 64 KB). Retries,
  compaction and errors are `Notice` blocks. Streaming only touches the tail:
  the last block updates (`Update`) and new ones append (`Insert`). A
  `session_recovered` or a moved `leafId` refetches (`Reset`). Block ids are
  stable (`<entry id>:<n>`, live ones `live:<n>` until their entry lands, then
  replaced in place).
- **Dialogs.** `extension_ui_request` with a dialog method becomes a
  `UiRequest` (`is_ask` when the session's presentation has status key
  `picode-ask`; `multi` when the title ends with " (pick any)", which is then
  stripped). `extension_ui_closed` removes it and emits `UiClosed`.
- **CLI** (`crates/picode-core-cli`, binary `picode-core-cli`): `inbox`
  (grouped rows), `watch` (inbox changes as they come), `create --cwd DIR
  --mode full|plain|bare [--branch B] [--worktree] PROMPT`, `prompt ID TEXT`,
  `asks` (pending dialogs across open sessions), `answer ID VALUE` (answers the
  session's pending dialog: option text, or `y`/`n` for confirm), `resolve ID`.
  `--home DIR` overrides `PICODE_HOME`; `--url URL --token T` uses a Direct host.
  `watch [SECONDS]` runs until Ctrl-C, or that long.
- **Initial state events.** `connect` stores `Connecting` (or `Unsupported` for
  a relay host) before the thread starts, and the actor still announces it as
  the first `Connection` event, so a listener always sees the full sequence.
- **Replaying prompts.** A prompt queued offline can't know whether the agent
  will be running on arrival. At send time the outbox adds
  `streamingBehavior: "followUp"` (on the wire only, the stored entry is
  unchanged) to a prompt that sits behind another prompt for the same session
  or whose session is running, so a replayed batch is never refused.

## `picode_core::editor`

A vim-style editor without a screen. Positions are characters from the start
of the text, as in GTK's and Apple's text views; the text has no newline of
its own at the end (the client adds the file's back on saving).

- `Editor::new(text)`; `key(&Key) -> Vec<Effect>` for every key,
  `insert_text` for input methods and accepted suggestions, `point(from, to)`
  for clicks and drags.
- `Effect`: `Copy`, `PasteClipboard` (answer with `paste`), `Save`, `Quit`,
  `Open(path)`, `Reload` (answer with `reload`), `Scroll`.
- To draw: `take_edits()` (replacements in order, for a view that mirrors the
  text), `cursor`, `mode`, `selections`, `search_matches`, `labels` (for `s`),
  `prompt` (`/ ? :`), `message`. Tell it what is in view with `set_view`.
- `is_mid_command()`: the next key belongs to something begun, so it must not
  be taken for a shortcut. `is_modified`, `mark_saved`.
- `set_vim(false)` makes it a plain editor (`editor/plain.rs`): `mode` stays
  Insert, Shift with a motion selects, Ctrl-c/x/a/z/Shift-z/s/f do the usual,
  F3 finds the next, Ctrl-r takes the file on disk and Ctrl-Shift-s saves over
  it. Escape drops the selection, then the matches, then gives `Effect::Leave`.
- In scope: the spec's motions, operators, text objects, Visual modes, counts,
  `.`, undo, registers `"`, `"+` and `"_`, jumps, `/ ? n N * #`, and
  `:w :q :wq :e :s :N :noh`. Not: macros, marks, splits.
- Checked against nvim with random keys; it differs on purpose in keeping the
  selection after `>`, in looking ahead for a bracket only on the same line,
  and in `aw` on an empty line.

## After M1: batched `ask_user` (M1.1, not built yet)

Spec: `reference/ask-user-batch.md`. Nothing below is built; M1's single-question `ask_user` above is what runs today.

- **Dialogs.** A `picode.ask` request becomes a batch `UiRequest`: questions (`id`, `question`, `options`, `multi`, `custom`), the latest draft and its step. A new `UiDraft` event carries another client's draft. The client sends `draft(session, request, answers)` and `answer_batch(session, request, answers)`; answers are per question `picks`, `text` or `skipped`.
- **Formatting and checks** in core, unit-tested: the text the tool returns (`q1 Which database? -> Postgres`, `Other: "..."`, `+ note: "..."`, `(skipped)`, `(no answer)`), and rejecting answers whose ids don't match the request.
- **keymap** `[ask]` gains `Tab`, `Shift-Tab`, `a` (note), `s` (skip), `Ctrl-Enter` (review, then submit); `1-9` on Review edits that answer. `i`, `y`, `n`, `Esc` keep their M1 meaning.
- **CLI**: `picode-core-cli answer ID` takes a batch answer as JSON, and `asks` lists every question of a batch.
