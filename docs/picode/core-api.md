# picode-core: module contracts

`crates/picode-core` is everything below the screen, shared by the GTK app
(Rust, direct) and the SwiftUI app (through `crates/picode-ffi`, UniFFI).
Clients only draw and map platform key events to `Key`s. This file is the
contract between the core and the two apps; keep it in step with the code.

Paths: `Paths::from_env()` roots everything at `$PICODE_HOME`, default
`~/.picode`: `run/picode.sock`, `logs/`, `config.toml`, `keymap.toml`,
`modes.toml`, `themes/*.toml`, `hosts.toml`, `client/` (outbox, per host).

## config (`src/config.rs`)

`Config::load(&Paths) -> Config` reads `config.toml` (missing file = defaults):
`theme = "minimal"`, `ask_user_timeout_hours = 24`. `ConfigWatcher::spawn(paths,
callback)` watches the file (`notify`) and calls back with the new `Config` on
change (debounced ~100 ms), so a theme switch applies live.

## theme (`src/theme.rs`)

- `Theme { id, name, colors: BTreeMap<String, Rgb>, terminal: TerminalPalette }`;
  `TerminalPalette { ansi: [Rgb; 16], fg, bg, cursor, selection }`.
- Tokens (all required in a resolved theme): `bg term-bg panel side surface
  raised line line2 text code text2 muted gutter accent needs ok danger sel
  visual cursorline accent-soft needs-soft needs-line add-bg del-bg kw type num
  comment`, and terminal `ansi0..ansi15 term-fg term-cursor term-sel`
  (`term-bg` is the terminal background).
- Built-ins `minimal` (default), `nord`, `tokyo-storm`, values from the mockups'
  `THEMES`, `COMMENT` and `ANSI` maps; brights from nordtheme/alacritty and
  tokyonight.nvim's kitty extra (Storm); Minimal uses low-saturation tints.
- `ThemeSet::load(&Paths) -> ThemeSet` = built-ins + `themes/*.toml`. A user file:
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
- Bind syntax: keys separated by spaces, chords with `-`: `"Space n"`, `"Ctrl-h"`,
  `"Ctrl-\\ Ctrl-n"`, `"g g"` and `"gg"` (a run of plain letters with no space is
  split into keys, so `gg`, `]g`, `gm` work), `"Ctrl-Shift-Space"`. `Key::parse_seq`
  and `Key::label()` round-trip.
- Actions are string ids with a description, registered as data
  (`ACTIONS: &[(&str, &str)]`). Unknown action ids in a user file are reported,
  not fatal. The value `"none"` unbinds.
- Contexts: `global hosts inbox chat composer new ask panel panel.git
  panel.terminal panel.browser`. `keymap.toml` sections use the same names.
- `Keymap::load(&Paths) -> (Keymap, Vec<Warning>)`: defaults, then overrides.
- `Keymap::binds_for(context) -> Vec<(seq, action)>` for help screens.
- `KeyState` is the resolver: `feed(&mut self, key, &Focus) -> Outcome`.
  `Focus { contexts: Vec<Context> (most specific first, global last),
  mode: Normal | Insert | Passthrough }`.
  - `Outcome::Action(action_id)`, `Outcome::Pending { prefix: Vec<Key>, next:
    Vec<WhichKeyEntry{ key_label, action, description }> }`, `Outcome::Unhandled`
    (client lets the widget have the key; any pending prefix is dropped and the
    keys swallowed so far are NOT replayed), `Outcome::Cancelled` (Escape during a
    pending prefix).
  - Precedence: the first context in `contexts` with a matching bind (or
    prefix) wins, so a pane's binds beat global ones. A full match that is also
    a prefix of a longer bind in the same context waits for the next key.
  - Insert and Passthrough: only *escape actions* are considered:
    `focus.left/down/up/right`, `mode.normal`, `keys.release`,
    `terminal.vi_toggle` (an action property, so a rebound escape action stays
    one). Everything else goes to the widget.
  - `which_key_delay_ms() == 300`: the client shows `Pending.next` as a popup if
    no key arrives within that time.
- Default binds (Alex's): see `keymap_defaults.toml`; every row of the spec's
  table is there.

## inbox (`src/inbox.rs`)

- `InboxModel` holds `SessionRow`s (from `picode_protocol`) keyed by id and
  applies `inbox_snapshot` (replace), `inbox_upsert`, `inbox_remove`.
- `rows() -> Vec<&SessionRow>` in display order: needs_you, done_unread,
  running, idle; newest `updatedAt` first within a group; archived rows only
  when `show_archived`.
- `groups() -> Vec<Group { state, label, rows }>` with labels "Needs you",
  "Done, unread", "Running", "Idle"; empty groups omitted.
- `counts() -> Counts { needs_you, running, done_unread, idle }` (host list).
- Navigation helpers over display order: `next(id)`, `prev(id)`,
  `next_needs_you(after)` / `prev_needs_you(before)` (wrapping), so J/K and ]/[
  behave the same in every client.

## terminal (`src/terminal/`)

- `Terminal::new(cols, rows, &TerminalPalette)` wraps a libghostty-vt terminal
  (`ghostty-vt-sys`). `feed(&[u8])`, `resize(cols, rows)`, `set_palette(&TerminalPalette)`.
- `snapshot() -> Grid { cols, rows, cells: Vec<Cell>, cursor: Option<Cursor>,
  scrollback: Scrollbar, generation: u64 }`. `Cell { text: String (grapheme,
  empty for blank, wide spacer = ""), width: u8, fg: Rgb, bg: Rgb, bold,
  italic, faint, underline, strike, inverse_applied, selected, search_match }`.
  Colours are resolved (palette, defaults, inverse) so clients just paint.
- `encode_key(&TermKey) -> Vec<u8>` through libghostty-vt's key encoder, following
  the terminal's modes; `TermKey` carries a key name, the text it produced and
  modifiers. `paste(&str) -> Vec<u8>` (bracketed paste when enabled).
- `scroll_viewport(delta_rows)`, `scroll_to_bottom()`.
- Replies the terminal wants to send to the PTY (DA, DSR) come out of
  `take_pty_replies() -> Vec<u8>`.
- Vi mode (`src/terminal/vi.rs`), Alacritty's default keys:
  `toggle_vi()`; while on, output keeps arriving but the view stays frozen
  where it was; `vi_key(&Key) -> ViOutcome { None, Copy(String), Exit }`.
  Motions `h j k l w b e W B E 0 ^ $ gg G H M L Ctrl-u Ctrl-d`, search
  `/ ? n N` (substring), selections `v V Ctrl-v Alt-v`, `y` copies (and leaves
  the selection), `Escape` clears a selection, `Ctrl-Shift-Space` or `i`
  leaves. Leaving scrolls back to the bottom. `vi_state() -> Option<ViView {
  cursor, mode label ("VI", "VISUAL", "VISUAL LINE", "VISUAL BLOCK"), search }>`
  for the status line.

## client (`src/client/`) and `crates/picode-core-cli`

Specified separately once the daemon socket exists (transports, outbox,
transcript model, hosts).
